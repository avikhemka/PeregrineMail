//! Compose / send tests: header and recipient rules, quoting, task JSON shapes, the outbox
//! flow against a fake engine, attachments, and contacts search (timing test ignored).

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;

use parking_lot::Mutex;
use rusqlite::{Connection, params};
use serde_json::{Value, json};

use super::load::SourceMessage;
use super::reply::{Me, reply_recipients};
use super::*;
use crate::appdb::{AppDb, OutboxState};
use crate::engine::protocol::{OutPacket, Task};
use crate::engine::tasks::task_from_json;
use crate::identity::AddressOptions;
use crate::types::{
    AccountStateEvent, DraftCreateArgs, DraftKind, DraftPatch, MailChangedEvent, OutboxUpdateEvent,
    Participant, Provider, SendOptions, SyncState, TaskError, TaskStatus, TaskUpdateEvent,
};

const G: &str = "g7f3a9c1"; // Google account in tests/fixtures/db/small.db
const M: &str = "m2e8b4d6"; // Microsoft 365 account
const G_ME: &str = "alex@acme-workspace.test";
const M_ME: &str = "alex.rivera@contoso-corp.test";
const G_SENT: &str = "A8XrJXC3XK8pg3G5YckWhAyg6QoabQ1wfscYjKC4B";

fn p(name: &str, email: &str) -> Participant {
    Participant {
        name: (!name.is_empty()).then(|| name.to_string()),
        email: email.into(),
    }
}

fn em(l: &[Participant]) -> Vec<&str> {
    l.iter().map(|p| p.email.as_str()).collect()
}

// ---- fakes ---------------------------------------------------------------------------------

#[derive(Default)]
struct FakeEngine {
    not_ready: Mutex<HashSet<String>>,
    queued: Mutex<Vec<Value>>,
    fail: AtomicBool,
    /// `need-bodies` asks (message ids).
    bodies: Mutex<Vec<String>>,
}

impl EngineQueue for FakeEngine {
    fn ready(&self, a: &str) -> bool {
        !self.not_ready.lock().contains(a)
    }
    fn queue(&self, task: Task) -> anyhow::Result<()> {
        if self.fail.load(Ordering::SeqCst) {
            anyhow::bail!("engine not running");
        }
        let aid = task.aid.clone();
        // Exactly what would be written to stdin, validated the same way.
        let line = OutPacket::QueueTask { task }.to_line(&aid)?;
        let v: Value = serde_json::from_str(&line)?;
        self.queued.lock().push(v["task"].clone());
        Ok(())
    }
    fn need_bodies(&self, _a: &str, ids: &[String]) {
        self.bodies.lock().extend(ids.iter().cloned());
    }
}

impl FakeEngine {
    fn take(&self) -> Vec<Value> {
        std::mem::take(&mut *self.queued.lock())
    }
}

#[derive(Default)]
struct FakeEvents(
    Mutex<Vec<OutboxUpdateEvent>>,
    Mutex<Vec<crate::types::OutboxNoticeEvent>>,
    Mutex<Vec<crate::types::OutboxLateEvent>>,
    std::sync::atomic::AtomicUsize,
);
impl ComposeEvents for FakeEvents {
    fn follow_ups_changed(&self) {
        self.3.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    }
    fn outbox_update(&self, ev: OutboxUpdateEvent) {
        self.0.lock().push(ev);
    }
    fn outbox_notice(&self, ev: crate::types::OutboxNoticeEvent) {
        self.1.lock().push(ev);
    }
    fn outbox_late(&self, ev: crate::types::OutboxLateEvent) {
        self.2.lock().push(ev);
    }
}
impl FakeEvents {
    fn states(&self) -> Vec<String> {
        std::mem::take(&mut *self.0.lock()).into_iter().map(|e| e.state).collect()
    }
    fn notices(&self) -> Vec<String> {
        std::mem::take(&mut *self.1.lock()).into_iter().map(|e| e.kind).collect()
    }
    fn late(&self) -> Vec<crate::types::OutboxLateEvent> {
        std::mem::take(&mut *self.2.lock())
    }
}

struct FakeAccounts(Vec<AccountInfo>);
impl AccountsView for FakeAccounts {
    fn accounts(&self) -> Vec<AccountInfo> {
        self.0.clone()
    }
}

struct Env {
    c: Arc<Compose>,
    engine: Arc<FakeEngine>,
    events: Arc<FakeEvents>,
    dir: tempfile::TempDir,
}

impl Env {
    fn mail(&self) -> Connection {
        Connection::open(self.dir.path().join("edgehill.db")).unwrap()
    }
    fn files(&self) -> PathBuf {
        self.dir.path().join("files")
    }
    /// A second Compose over the same files (an app restart: AppDb::open runs recovery).
    fn restart(&self) -> Arc<Compose> {
        make(self.dir.path(), self.engine.clone(), self.events.clone())
    }
}

fn make(dir: &Path, engine: Arc<FakeEngine>, events: Arc<FakeEvents>) -> Arc<Compose> {
    let appdb = Arc::new(AppDb::open(&dir.join("peregrine.db")).unwrap());
    let mail = Arc::new(crate::db::Db::new(dir.join("edgehill.db")));
    let accounts = Arc::new(FakeAccounts(vec![
        AccountInfo {
            id: G.into(),
            provider: Provider::Google,
            email: G_ME.into(),
            display_name: "Alex Rivera".into(),
        },
        AccountInfo {
            id: M.into(),
            provider: Provider::Microsoft,
            email: M_ME.into(),
            display_name: "Alex Rivera (MS)".into(),
        },
    ]));
    let c = Compose::new(appdb, mail, accounts, engine, events, dir.join("files"));
    c.startup(now_unix()).unwrap();
    c
}

fn env() -> Env {
    let dir = tempfile::tempdir().unwrap();
    let repo = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..");
    std::fs::copy(repo.join("tests/fixtures/db/small.db"), dir.path().join("edgehill.db")).unwrap();
    let engine = Arc::new(FakeEngine::default());
    let events = Arc::new(FakeEvents::default());
    let c = make(dir.path(), engine.clone(), events.clone());
    Env { c, engine, events, dir }
}

fn contacts(l: &[(&str, &str)]) -> Value {
    Value::Array(l.iter().map(|(n, e)| json!({"name": n, "email": e})).collect())
}

/// Insert a thread (if new) and a message into the copied engine DB.
#[allow(clippy::too_many_arguments)]
fn insert_msg(
    conn: &Connection,
    acct: &str,
    thread: &str,
    id: &str,
    date: i64,
    from: &[(&str, &str)],
    to: &[(&str, &str)],
    cc: &[(&str, &str)],
    extra: Value,
    body: Option<&str>,
) {
    conn.execute(
        "INSERT OR IGNORE INTO Thread (id, accountId, subject, data) VALUES (?1, ?2, 'Budget', '{}')",
        params![thread, acct],
    )
    .unwrap();
    let mut data = json!({
        "id": id, "aid": acct, "hMsgId": format!("{id}@ext.test"), "subject": "Budget",
        "date": date, "threadId": thread, "from": contacts(from), "to": contacts(to),
        "cc": contacts(cc), "bcc": [], "replyTo": [], "draft": false, "plaintext": false,
        "snippet": "snippet text", "files": []
    });
    for (k, v) in extra.as_object().unwrap() {
        data[k] = v.clone();
    }
    conn.execute(
        "INSERT INTO Message (id, accountId, data, headerMessageId, subject, date, draft, unread, starred, threadId)
         VALUES (?1, ?2, ?3, ?4, 'Budget', ?5, ?6, 0, 0, ?7)",
        params![id, acct, data.to_string(), data["hMsgId"].as_str().unwrap(), date, data["draft"].as_bool().unwrap() as i64, thread],
    )
    .unwrap();
    if let Some(b) = body {
        conn.execute("INSERT INTO MessageBody (id, value) VALUES (?1, ?2)", params![id, b]).unwrap();
    }
}

fn reply_args(kind: DraftKind, thread: &str) -> DraftCreateArgs {
    DraftCreateArgs {
        kind,
        thread_id: Some(thread.into()),
        message_id: None,
        to: vec![],
        subject: None,
        body_html: None,
    }
}

fn new_args(to: &[&str]) -> DraftCreateArgs {
    DraftCreateArgs {
        kind: DraftKind::New,
        thread_id: None,
        message_id: None,
        to: to.iter().map(|e| p("", e)).collect(),
        subject: Some("Hi".into()),
        body_html: None,
    }
}

// ---- pure header rules ---------------------------------------------------------------------

fn src(from: Vec<Participant>, to: Vec<Participant>, cc: Vec<Participant>, reply_to: Vec<Participant>) -> SourceMessage {
    SourceMessage {
        from,
        to,
        cc,
        reply_to,
        ..Default::default()
    }
}

fn me() -> Me {
    Me::new([G_ME, M_ME], AddressOptions::default())
}

#[test]
fn reply_goes_to_sender_or_reply_to() {
    let m = src(vec![p("Bob", "bob@ext.test")], vec![p("", G_ME), p("", "carol@ext.test")], vec![], vec![]);
    let (to, cc) = reply_recipients(&m, false, &me());
    assert_eq!(em(&to), ["bob@ext.test"]);
    assert!(cc.is_empty());

    let m = src(vec![p("Bob", "bob@ext.test")], vec![p("", G_ME)], vec![], vec![p("List", "list@ext.test")]);
    assert_eq!(em(&reply_recipients(&m, false, &me()).0), ["list@ext.test"]);

    // A Reply-To pointing at the user is ignored.
    let m = src(vec![p("Bob", "bob@ext.test")], vec![p("", G_ME)], vec![], vec![p("", "ALEX@acme-workspace.test")]);
    assert_eq!(em(&reply_recipients(&m, false, &me()).0), ["bob@ext.test"]);
}

#[test]
fn reply_all_dedupes_and_excludes_every_own_address() {
    // Owner's two-identity case: the message went to both of the user's addresses.
    let m = src(
        vec![p("Bob", "bob@ext.test")],
        vec![p("", G_ME), p("Alex MS", "Alex.Rivera@Contoso-Corp.test"), p("Carol", "carol@ext.test")],
        vec![p("Dave", "dave@ext.test"), p("Bob again", "BOB@ext.test"), p("", "CAROL@ext.test")],
        vec![],
    );
    let (to, cc) = reply_recipients(&m, true, &me());
    assert_eq!(em(&to), ["bob@ext.test"]);
    assert_eq!(em(&cc), ["carol@ext.test", "dave@ext.test"]);
}

#[test]
fn reply_to_own_message_keeps_its_recipients() {
    let m = src(
        vec![p("Alex", M_ME)],
        vec![p("Carol", "carol@ext.test"), p("", G_ME)],
        vec![p("", "dave@ext.test"), p("", M_ME)],
        vec![],
    );
    let (to, cc) = reply_recipients(&m, false, &me());
    assert_eq!(em(&to), ["carol@ext.test"]);
    assert!(cc.is_empty());
    let (to, cc) = reply_recipients(&m, true, &me());
    assert_eq!(em(&to), ["carol@ext.test"]);
    assert_eq!(em(&cc), ["dave@ext.test"]);
    // A note to self stays addressed to self.
    let m = src(vec![p("", G_ME)], vec![p("", G_ME)], vec![], vec![]);
    assert_eq!(em(&reply_recipients(&m, false, &me()).0), [G_ME]);
}

// ---- quoting -------------------------------------------------------------------------------

#[test]
fn quote_cleaning() {
    let html = r#"<p onclick="x()" style="color:red">Hi <script>alert(1)</script><img src="cid:abc@x"><img src="https://img.test/a.png"><a href="javascript:alert(1)">l</a></p><style>p{}</style><iframe src="https://x"></iframe>"#;
    let out = quote::clean_for_quote(html, false);
    assert!(out.contains("style=\"color:red\""), "{out}");
    assert!(out.contains("https://img.test/a.png"), "{out}");
    for bad in ["script", "onclick", "cid:", "javascript", "<style", "iframe"] {
        assert!(!out.contains(bad), "{bad} in {out}");
    }
    assert_eq!(quote::clean_for_quote("a < b\n> q", true), "a &lt; b<br>&gt; q");

    let m = SourceMessage {
        from: vec![p("Bob <B>", "bob@ext.test")],
        to: vec![p("", G_ME)],
        subject: "S & T".into(),
        date: 1_700_000_000,
        body: Some("<b>orig</b>".into()),
        ..Default::default()
    };
    let r = quote::reply_body(&m);
    assert!(
        r.starts_with("<div><br></div><div class=\"gmail_quote gmail_quote_container\" data-peregrine-quote=\"reply\"><div dir=\"ltr\" class=\"gmail_attr\">On "),
        "{r}"
    );
    // Local time zone: Nov 14 or 15 2023.
    assert!(r.contains("On Nov 1") && r.contains(" 2023, at "), "{r}");
    assert!(r.contains("Bob &lt;B&gt; &lt;bob@ext.test&gt; wrote:"), "{r}");
    assert!(r.contains("<blockquote class=\"gmail_quote\""), "{r}");
    assert!(r.contains("<b>orig</b>"), "{r}");
    let f = quote::forward_body(&m);
    assert!(f.contains("---------- Forwarded message ---------"), "{f}");
    assert!(f.contains("Subject: S &amp; T"), "{f}");
    assert!(f.contains(&format!("To: {G_ME}")), "{f}");
    assert!(!f.contains("Cc:"), "{f}");
    // Body not downloaded: the snippet is quoted.
    let m2 = SourceMessage { snippet: "just <snip>".into(), ..m };
    let m2 = SourceMessage { body: None, ..m2 };
    assert!(quote::reply_body(&m2).contains("just &lt;snip&gt;"));
}

// ---- drafts from the engine DB -------------------------------------------------------------

#[test]
fn reply_and_reply_all_from_thread() {
    let e = env();
    let db = e.mail();
    // Held by the Google account; addressed to the M365 address (CMP-3 → reply as M365).
    insert_msg(&db, G, "tq1", "q1", 1000, &[("Bob", "bob@ext.test")], &[("", M_ME), ("Carol", "carol@ext.test")],
        &[("Dan", "dan@ext.test"), ("", "BOB@ext.test")], json!({"subject": "Re: Budget"}), Some("<p>numbers</p>"));
    let d = e.c.draft_create(reply_args(DraftKind::ReplyAll, "tq1")).unwrap();
    assert_eq!(d.from.email, M_ME);
    assert_eq!(d.account_id, M);
    assert_eq!(d.from_reason["kind"], "addressedTo");
    assert!(d.from_warning.is_none());
    assert_eq!(d.subject, "Re: Budget");
    assert_eq!(em(&d.to), ["bob@ext.test"]);
    assert_eq!(em(&d.cc), ["carol@ext.test", "dan@ext.test"]);
    assert_eq!(d.reply_to_message_id.as_deref(), Some("q1"));
    assert_eq!(d.thread_id.as_deref(), Some("tq1"));
    assert!(d.body_html.contains("<p>numbers</p>"));
    assert!(d.header_message_id.ends_with("@contoso-corp.test"), "{}", d.header_message_id);

    let rec = e.c.load(&d.draft_id).unwrap();
    let m = rec.engine_draft();
    assert_eq!(m.rth_msg_id.as_deref(), Some("q1@ext.test"));
    assert_eq!(m.fwd_msg_id, None);
    assert_eq!(m.thread_id, "", "thread belongs to the Google account; the M365 draft starts its own");
    assert_eq!(m.id.as_deref(), Some(engine_draft_id(M, &d.header_message_id).as_str()));

    // A later message to the Google address wins (latest addressed to the user).
    insert_msg(&db, G, "tq1", "q2", 2000, &[("Carol", "carol@ext.test")], &[("", G_ME)], &[], json!({}), None);
    let d2 = e.c.draft_create(reply_args(DraftKind::Reply, "tq1")).unwrap();
    assert_eq!(d2.from.email, G_ME);
    assert_eq!(em(&d2.to), ["carol@ext.test"]);
    assert_eq!(e.c.load(&d2.draft_id).unwrap().engine_draft().thread_id, "tq1");
    // Body not downloaded → snippet quoted; signature-less identity → no signature block.
    assert!(d2.body_html.contains("snippet text"));

    // Replying to the older message explicitly uses the evidence up to it.
    let d3 = e
        .c
        .draft_create(DraftCreateArgs { message_id: Some("q1".into()), thread_id: None, ..reply_args(DraftKind::Reply, "") })
        .unwrap();
    assert_eq!(d3.from.email, M_ME);

    // Owner's two-identity case: one message to both addresses → the identity of the account
    // holding the copy (identity::pick_reply_from), and reply-all copies neither address.
    insert_msg(&db, M, "tq2", "b1", 3000, &[("Eve", "eve@ext.test")], &[("", G_ME), ("", M_ME)],
        &[("Fay", "fay@ext.test")], json!({}), None);
    let d4 = e.c.draft_create(reply_args(DraftKind::ReplyAll, "tq2")).unwrap();
    assert_eq!(d4.from.email, M_ME);
    assert_eq!(em(&d4.to), ["eve@ext.test"]);
    assert_eq!(em(&d4.cc), ["fay@ext.test"]);

    // CMP-10: switching a reply to the other identity warns.
    let u = e
        .c
        .draft_update(&d2.draft_id, DraftPatch { from_identity_id: Some(d.from.id.clone()), ..Default::default() })
        .unwrap();
    assert_eq!(u.from.email, M_ME);
    assert!(u.from_pinned);
    let w = u.from_warning.expect("mismatch warning");
    assert_eq!(w["threadEmail"], G_ME);
    assert_eq!(w["chosenEmail"], M_ME);
}

#[test]
fn forward_carries_attachments() {
    let e = env();
    let db = e.mail();
    let files = json!([
        {"__cls": "File", "id": "OrigFileA1", "aid": G, "filename": "plan:v2.pdf", "size": 5, "contentType": "application/pdf", "messageId": "f1", "partId": "2"},
        {"__cls": "File", "id": "OrigFileB2", "aid": G, "filename": "missing.txt", "size": 3, "contentType": "text/plain", "messageId": "f1", "partId": "3"}
    ]);
    insert_msg(&db, G, "tf", "f1", 1000, &[("Bob", "bob@ext.test")], &[("", G_ME)], &[("Dan", "dan@ext.test")],
        json!({"files": files, "subject": "Plan"}), Some("<p>see attached</p>"));
    let src = ids::file_path(&e.files(), "OrigFileA1", "plan-v2.pdf");
    std::fs::create_dir_all(src.parent().unwrap()).unwrap();
    std::fs::write(&src, b"%PDF-").unwrap();

    let d = e.c.draft_create(reply_args(DraftKind::Forward, "tf")).unwrap();
    assert_eq!(d.subject, "Fwd: Plan");
    assert!(d.to.is_empty() && d.cc.is_empty());
    assert!(d.body_html.contains("Forwarded message"));
    assert!(d.body_html.contains("Cc: Dan &lt;dan@ext.test&gt;"), "{}", d.body_html);
    assert_eq!(d.attachments.len(), 2);
    let copied = &d.attachments[0];
    assert_ne!(copied.id, "OrigFileA1");
    let path = copied.path.as_deref().unwrap();
    assert_eq!(std::fs::read(path).unwrap(), b"%PDF-");
    assert!(path.ends_with("/plan-v2.pdf"));
    assert!(d.attachments[1].path.is_none(), "not on disk: carried as-is");

    let m = e.c.load(&d.draft_id).unwrap().engine_draft();
    assert_eq!(m.fwd_msg_id.as_deref(), Some("f1@ext.test"));
    assert_eq!(m.rth_msg_id, None);
    let f0 = serde_json::to_value(&m.files[0]).unwrap();
    assert_eq!(f0["localFilename"], "plan-v2.pdf");
    assert_eq!(f0["messageId"], Value::Null);
    assert!(f0.get("partId").is_none());
    let f1 = serde_json::to_value(&m.files[1]).unwrap();
    assert_eq!(f1["id"], "OrigFileB2");
    assert_eq!(f1["partId"], "3");
}

// ---- identities and new-mail From (CMP-4) --------------------------------------------------

#[test]
fn identities_seeded_and_new_from_rules() {
    let e = env();
    let ids = e.c.identities().unwrap();
    assert_eq!(ids.len(), 2);
    assert_eq!(ids[0].email, G_ME, "default (Google) first");
    assert!(ids[0].is_default && !ids[1].is_default);
    assert!(ids.iter().all(|i| i.account_default));
    let rules = e.c.appdb.from_rule_list().unwrap();
    let doms: Vec<&str> = rules.iter().map(|r| r.domain.as_str()).collect();
    assert_eq!(doms, ["msi.com.np", "msinp.com"]);
    assert!(rules.iter().all(|r| r.identity_id == ids[1].id));
    // Idempotent.
    assert_eq!(e.c.identities().unwrap(), ids);

    let d = e.c.draft_create(new_args(&[])).unwrap();
    assert_eq!(d.from.email, G_ME);
    assert_eq!(d.from_reason["kind"], "noRecipients");
    let d = e.c.draft_update(&d.draft_id, DraftPatch { to: Some(vec![p("", "ram@hr.msinp.com")]), ..Default::default() }).unwrap();
    assert_eq!((d.from.email.as_str(), d.account_id.as_str()), (M_ME, M));
    assert_eq!(d.from_reason["kind"], "domainRule");
    let d = e
        .c
        .draft_update(&d.draft_id, DraftPatch { cc: Some(vec![p("", "x@gmail.com")]), ..Default::default() })
        .unwrap();
    assert_eq!(d.from.email, G_ME, "an external recipient → default identity");
    // Manual pick sticks.
    let d = e.c.draft_update(&d.draft_id, DraftPatch { from_identity_id: Some(ids[1].id.clone()), ..Default::default() }).unwrap();
    let d = e.c.draft_update(&d.draft_id, DraftPatch { cc: Some(vec![]), to: Some(vec![p("", "a@b.test")]), ..Default::default() }).unwrap();
    assert_eq!(d.from.email, M_ME);
    assert!(d.from_pinned);
    // created with recipients
    let d = e.c.draft_create(new_args(&["sita@msi.com.np"])).unwrap();
    assert_eq!(d.from.email, M_ME);
}

#[test]
fn from_switch_moves_draft_and_swaps_signature() {
    let e = env();
    let ids = e.c.identities().unwrap();
    e.c.appdb.identity_update(&ids[0].id, "Alex", "<p>G sig</p>").unwrap();
    e.c.appdb.identity_update(&ids[1].id, "Alex", "<p>MS sig</p>").unwrap();
    let d = e.c.draft_create(new_args(&["bob@ext.test"])).unwrap();
    assert!(d.body_html.contains("G sig"));
    e.c.draft_update(&d.draft_id, DraftPatch { body_html: Some(format!("<p>hello</p>{}", d.body_html)), ..Default::default() }).unwrap();
    e.c.flush_saves(Instant::now(), true);
    let q = e.engine.take();
    assert_eq!(q.len(), 1);
    assert_eq!(q[0]["__cls"], "SyncbackDraftTask");
    assert_eq!(q[0]["aid"], G);

    let d = e.c.draft_update(&d.draft_id, DraftPatch { from_identity_id: Some(ids[1].id.clone()), ..Default::default() }).unwrap();
    assert_eq!(d.account_id, M);
    assert!(d.body_html.contains("MS sig") && !d.body_html.contains("G sig"));
    assert!(d.body_html.contains("<p>hello</p>"));
    let q = e.engine.take();
    assert_eq!(q.len(), 1, "old engine draft destroyed");
    assert_eq!(q[0]["__cls"], "DestroyDraftTask");
    assert_eq!(q[0]["aid"], G);
    assert_eq!(q[0]["messageIds"], json!([engine_draft_id(G, &d.header_message_id)]));
    e.c.flush_saves(Instant::now(), true);
    let q = e.engine.take();
    assert_eq!(q[0]["__cls"], "SyncbackDraftTask");
    assert_eq!(q[0]["aid"], M);
    assert_eq!(q[0]["draft"]["id"], engine_draft_id(M, &d.header_message_id));
    // The engine reads draft["v"] with .get<int>(); null fails every save on a real engine.
    assert_eq!(q[0]["draft"]["v"], json!(0));
}

// ---- task JSON shapes vs engine-protocol §3.5, accepted by tasks.rs -----------------------

#[test]
fn draft_task_shapes() {
    let e = env();
    let d = e.c.draft_create(new_args(&["bob@ext.test", "typing@"])).unwrap();
    e.c.draft_update(&d.draft_id, DraftPatch { to: Some(vec![p("Bob", "bob@ext.test"), p("", "half-typed")]), ..Default::default() }).unwrap();
    e.c.flush_saves(Instant::now(), true);
    let t = e.engine.take().remove(0);
    let keys: HashSet<&str> = t.as_object().unwrap().keys().map(String::as_str).collect();
    assert_eq!(keys, HashSet::from(["__cls", "id", "aid", "status", "v", "metadata", "source", "headerMessageId", "draft"]));
    let dr = &t["draft"];
    let dkeys: HashSet<&str> = dr.as_object().unwrap().keys().map(String::as_str).collect();
    assert_eq!(
        dkeys,
        HashSet::from(["__cls", "v", "aid", "id", "hMsgId", "subject", "body", "plaintext", "draft", "from", "to", "cc", "bcc",
            "replyTo", "files", "rthMsgId", "fwdMsgId", "threadId", "metadata"])
    );
    assert_eq!(t["headerMessageId"], dr["hMsgId"]);
    assert_eq!(dr["__cls"], "Message");
    assert_eq!(dr["draft"], true);
    assert_eq!(dr["plaintext"], false);
    assert_eq!(dr["rthMsgId"], Value::Null);
    assert_eq!(dr["threadId"], "");
    assert_eq!(dr["to"], json!([{"name": "Bob", "email": "bob@ext.test"}]), "half-typed address left out of saves");
    assert_eq!(dr["from"], json!([{"name": "Alex Rivera", "email": G_ME}]));
    // tasks.rs accepts it as-is and rebuilds the same JSON.
    let parsed = task_from_json(&t).unwrap();
    let line = OutPacket::QueueTask { task: parsed }.to_line(G).unwrap();
    assert_eq!(serde_json::from_str::<Value>(&line).unwrap()["task"], t);

    // A send of a draft with an invalid address is refused up front.
    let err = e.c.draft_send(&d.draft_id, SendOptions::default()).unwrap_err();
    assert!(err.to_string().contains("half-typed"), "{err}");
    e.c.draft_update(&d.draft_id, DraftPatch { to: Some(vec![p("Bob", "bob@ext.test")]), ..Default::default() }).unwrap();
    let r = e.c.draft_send(&d.draft_id, SendOptions { undo_window_sec: Some(0), ..Default::default() }).unwrap();
    e.c.tick(now_unix());
    let q = e.engine.take();
    let send = q.iter().find(|t| t["__cls"] == "SendDraftTask").expect("send queued");
    assert_eq!(send["perRecipientBodies"], Value::Null);
    assert_eq!(send["silent"], false);
    assert_eq!(send["draft"]["id"], engine_draft_id(G, &d.header_message_id));
    assert_eq!(send["draft"]["v"], json!(0), "the engine needs a numeric draft version");
    assert_eq!(send["id"], e.c.appdb.outbox_get(&r.outbox_id).unwrap().engine_task_id.unwrap());
    task_from_json(send).unwrap();

    // Rejections.
    let mut bad = send.clone();
    bad["perRecipientBodies"] = json!({"self": "x"});
    assert!(task_from_json(&bad).is_err());
    let mut bad = send.clone();
    bad["draft"]["hMsgId"] = json!("other@x");
    assert!(task_from_json(&bad).is_err(), "headerMessageId must equal draft.hMsgId");
    let mut bad = send.clone();
    bad["draft"]["to"] = json!([]);
    assert!(task_from_json(&bad).is_err(), "no recipients");
    let mut bad = send.clone();
    bad["draft"]["folders"] = json!({});
    assert!(task_from_json(&bad).is_err(), "unknown draft key");
    let mut bad = send.clone();
    bad["draft"]["files"] = json!([{"__cls": "File", "id": "x", "aid": G, "filename": "a", "size": 1, "localFilename": "../a"}]);
    assert!(task_from_json(&bad).is_err());
    let mut bad = send.clone();
    bad["draft"]["aid"] = json!(M);
    assert!(task_from_json(&bad).is_err());
    let destroy = json!({"__cls": "DestroyDraftTask", "id": "t", "aid": G, "status": "local", "messageIds": ["m"]});
    task_from_json(&destroy).unwrap();
    let mut bad = destroy.clone();
    bad["messageIds"] = json!([]);
    assert!(task_from_json(&bad).is_err());
    bad["threadIds"] = json!(["t"]);
    assert!(task_from_json(&bad).is_err());
}

// ---- outbox flow ---------------------------------------------------------------------------

fn complete(task_id: &str, aid: &str, error: Option<TaskError>) -> Inbound {
    Inbound::Task(TaskUpdateEvent {
        id: task_id.into(),
        aid: aid.into(),
        account_id: aid.into(),
        cls: "SendDraftTask".into(),
        status: TaskStatus::Complete,
        error,
        undo_placements: None,
        deleted: false,
    })
}

fn file_sent_copy(conn: &Connection, acct: &str, hmid: &str) {
    let id = format!("sent-{hmid}");
    let data = json!({"id": id, "aid": acct, "hMsgId": hmid, "draft": false, "folders": {G_SENT: 0}, "labels": ["\\Sent"]});
    conn.execute(
        "INSERT INTO Message (id, accountId, data, headerMessageId, subject, date, draft, unread, starred, threadId)
         VALUES (?1, ?2, ?3, ?4, 's', 1, 0, 0, 0, 't-sent')",
        params![id, acct, data.to_string(), hmid],
    )
    .unwrap();
}

fn mail_changed(acct: &str) -> Inbound {
    Inbound::MailChanged(MailChangedEvent {
        account_id: acct.into(),
        classes: vec!["Message".into()],
        thread_ids: vec![],
        message_ids: vec![],
    })
}

#[test]
fn outbox_undo_send_and_full_delivery() {
    let e = env();
    let d = e.c.draft_create(new_args(&["bob@ext.test"])).unwrap();
    e.c.draft_update(&d.draft_id, DraftPatch { subject: Some("Plan".into()), ..Default::default() }).unwrap();
    assert_eq!(e.c.undo_window(), 10);

    // Held → undo: nothing ever reached the engine; the draft comes back.
    let t0 = now_unix();
    let r = e.c.draft_send(&d.draft_id, SendOptions::default()).unwrap();
    assert!(r.release_at >= t0 + 10 && r.release_at <= t0 + 11);
    assert_eq!(e.c.outbox_list().unwrap()[0].state, "held");
    assert!(e.c.draft_update(&d.draft_id, DraftPatch::default()).is_err(), "not editable while held");
    e.c.flush_saves(Instant::now(), true);
    e.c.tick(t0 + 5);
    assert!(e.engine.take().is_empty(), "no save or send while held");
    let back = e.c.send_undo(&r.outbox_id).unwrap();
    assert_eq!(back.subject, "Plan");
    assert!(back.outbox_id.is_none());
    assert!(e.c.outbox_list().unwrap().is_empty());
    assert_eq!(e.events.states(), ["held", "cancelled"]);

    // Send again: held → (window) queued → sending → complete → confirm-pending → sent.
    let r = e.c.draft_send(&d.draft_id, SendOptions { archive_thread: true, ..Default::default() }).unwrap();
    assert_eq!(r.archive_thread_id, None, "new mail has no thread to archive");
    let release = r.release_at;
    e.c.tick(release - 1);
    assert!(e.engine.take().iter().all(|t| t["__cls"] != "SendDraftTask"));
    e.c.tick(release);
    let q = e.engine.take();
    assert_eq!(q.len(), 1);
    let task_id = q[0]["id"].as_str().unwrap().to_string();
    assert!(e.c.send_undo(&r.outbox_id).is_err(), "too late once sending");
    assert_eq!(e.events.states(), ["held", "queued", "sending"]);

    e.c.handle_inbound(complete(&task_id, G, None), release + 1);
    assert_eq!(e.c.appdb.outbox_get(&r.outbox_id).unwrap().state, OutboxState::ConfirmPending);
    // Not in Sent yet: polling keeps it pending inside the window.
    e.c.tick(release + 30);
    assert_eq!(e.c.appdb.outbox_get(&r.outbox_id).unwrap().state, OutboxState::ConfirmPending);
    file_sent_copy(&e.mail(), G, &d.header_message_id);
    e.c.handle_inbound(mail_changed(G), release + 40);
    assert_eq!(e.c.appdb.outbox_get(&r.outbox_id).unwrap().state, OutboxState::Sent);
    assert_eq!(e.events.states(), ["confirm-pending", "sent"]);
    assert!(e.c.draft_get(&d.draft_id).is_err(), "draft cache cleared once delivered");
    // No re-send ever happens on its own.
    e.c.tick(release + 500);
    assert!(e.engine.take().is_empty());
}

#[test]
fn outbox_failure_and_engine_unavailable() {
    let e = env();
    let d = e.c.draft_create(new_args(&["bob@ext.test"])).unwrap();
    let now = now_unix();
    e.engine.not_ready.lock().insert(G.into());
    let r = e.c.draft_send(&d.draft_id, SendOptions { undo_window_sec: Some(0), ..Default::default() }).unwrap();
    e.c.tick(now);
    assert_eq!(e.c.appdb.outbox_get(&r.outbox_id).unwrap().state, OutboxState::Queued, "waits for the engine");
    e.engine.not_ready.lock().clear();
    e.c.tick(now + 1);
    let task_id = e.engine.take()[0]["id"].as_str().unwrap().to_string();
    let err = TaskError { key: Some("send-failed".into()), what: Some("550 rejected".into()), ..Default::default() };
    e.c.handle_inbound(complete(&task_id, G, Some(err)), now + 2);
    let item = e.c.appdb.outbox_get(&r.outbox_id).unwrap();
    assert_eq!(item.state, OutboxState::Failed);
    assert_eq!(item.error.as_deref(), Some("send-failed: 550 rejected"));
    assert_eq!(e.events.states(), ["queued", "sending", "failed"]);

    // User retry → queued → a new task id; a write failure is a certain non-delivery.
    e.c.outbox_retry(&r.outbox_id, false).unwrap();
    e.engine.fail.store(true, Ordering::SeqCst);
    e.c.tick(now + 3);
    let item = e.c.appdb.outbox_get(&r.outbox_id).unwrap();
    assert_eq!(item.state, OutboxState::Failed);
    assert!(item.engine_task_id.as_deref() != Some(task_id.as_str()));
    e.engine.fail.store(false, Ordering::SeqCst);
    // Failed → reopen the draft.
    let back = e.c.send_undo(&r.outbox_id).unwrap();
    assert_eq!(back.draft_id, d.draft_id);
}

#[test]
fn outbox_crash_recovery_and_engine_exit() {
    let e = env();
    let d = e.c.draft_create(new_args(&["bob@ext.test"])).unwrap();
    let now = now_unix();
    let r = e.c.draft_send(&d.draft_id, SendOptions { undo_window_sec: Some(0), ..Default::default() }).unwrap();
    e.c.tick(now);
    let task_id = e.engine.take()[0]["id"].as_str().unwrap().to_string();
    assert_eq!(e.c.appdb.outbox_get(&r.outbox_id).unwrap().state, OutboxState::Sending);

    // App crash while sending: reopen → confirm-pending, interrupted, never re-queued.
    let c2 = e.restart();
    let item = c2.appdb.outbox_get(&r.outbox_id).unwrap();
    assert_eq!(item.state, OutboxState::ConfirmPending);
    assert!(item.interrupted);
    c2.tick(item.updated_at + 5);
    assert!(e.engine.take().is_empty());
    // The engine re-runs the remote task as a no-op success: stays confirm-pending.
    c2.handle_inbound(complete(&task_id, G, None), item.updated_at + 6);
    assert_eq!(c2.appdb.outbox_get(&r.outbox_id).unwrap().state, OutboxState::ConfirmPending);
    // Not in Sent within the window → unknown (not "not sent").
    c2.tick(item.updated_at + CONFIRM_WINDOW_SECS_T);
    assert_eq!(c2.appdb.outbox_get(&r.outbox_id).unwrap().state, OutboxState::Unknown);
    // It shows up later → sent; a leftover local draft row with that Message-ID is destroyed.
    insert_msg(&e.mail(), G, "t-left", "left1", 5, &[("", G_ME)], &[("", "bob@ext.test")], &[],
        json!({"hMsgId": d.header_message_id, "draft": true}), None);
    file_sent_copy(&e.mail(), G, &d.header_message_id);
    c2.handle_inbound(mail_changed(G), item.updated_at + 200);
    assert_eq!(c2.appdb.outbox_get(&r.outbox_id).unwrap().state, OutboxState::Sent);
    let q = e.engine.take();
    assert_eq!(q.len(), 1);
    assert_eq!(q[0]["__cls"], "DestroyDraftTask");
    assert_eq!(q[0]["messageIds"], json!(["left1"]));

    // Engine restart while a send is in flight → confirm-pending, interrupted.
    let d = c2.draft_create(new_args(&["carol@ext.test"])).unwrap();
    let r = c2.draft_send(&d.draft_id, SendOptions { undo_window_sec: Some(0), ..Default::default() }).unwrap();
    c2.tick(now_unix());
    assert_eq!(c2.appdb.outbox_get(&r.outbox_id).unwrap().state, OutboxState::Sending);
    c2.handle_inbound(
        Inbound::AccountState(AccountStateEvent { account_id: M.into(), state: SyncState::Starting, detail: None, progress: None, bodies: None }),
        now_unix(),
    );
    assert_eq!(c2.appdb.outbox_get(&r.outbox_id).unwrap().state, OutboxState::Sending, "other account");
    c2.handle_inbound(
        Inbound::AccountState(AccountStateEvent { account_id: G.into(), state: SyncState::Starting, detail: None, progress: None, bodies: None }),
        now_unix(),
    );
    let item = c2.appdb.outbox_get(&r.outbox_id).unwrap();
    assert_eq!(item.state, OutboxState::ConfirmPending);
    assert!(item.interrupted);
}

const CONFIRM_WINDOW_SECS_T: i64 = super::send::CONFIRM_WINDOW_SECS;

#[test]
fn held_send_survives_restart_and_releases() {
    let e = env();
    let d = e.c.draft_create(new_args(&["bob@ext.test"])).unwrap();
    let r = e.c.draft_send(&d.draft_id, SendOptions::default()).unwrap();
    let c2 = e.restart();
    assert_eq!(c2.appdb.outbox_get(&r.outbox_id).unwrap().state, OutboxState::Held);
    c2.tick(r.release_at);
    assert_eq!(e.engine.take()[0]["__cls"], "SendDraftTask");
    // Scheduled (send later).
    let d = c2.draft_create(new_args(&["bob@ext.test"])).unwrap();
    let at = now_unix() + 3600;
    let r = c2.draft_send(&d.draft_id, SendOptions { send_at: Some(at), ..Default::default() }).unwrap();
    assert_eq!(r.release_at, at);
    assert_eq!(c2.appdb.outbox_get(&r.outbox_id).unwrap().state, OutboxState::Scheduled);
    c2.tick(at - 1);
    assert!(e.engine.take().is_empty());
}

#[test]
fn draft_cache_survives_restart_and_saves_are_debounced() {
    let e = env();
    let d = e.c.draft_create(new_args(&["bob@ext.test"])).unwrap();
    assert!(e.engine.take().is_empty(), "create never queues anything");
    e.c.draft_update(&d.draft_id, DraftPatch { body_html: Some("<p>v1</p>".into()), ..Default::default() }).unwrap();
    e.c.draft_update(&d.draft_id, DraftPatch { body_html: Some("<p>v2</p>".into()), ..Default::default() }).unwrap();
    e.c.flush_saves(Instant::now(), false);
    assert!(e.engine.take().is_empty(), "idle delay not over");
    e.c.flush_saves(Instant::now() + e.c.save_delay, false);
    let q = e.engine.take();
    assert_eq!(q.len(), 1, "one save for a burst of edits");
    assert_eq!(q[0]["draft"]["body"], "<p>v2</p>");
    let save_id = q[0]["id"].as_str().unwrap().to_string();
    // A failed upload is reported as "not synced".
    e.c.handle_inbound(
        Inbound::Task(TaskUpdateEvent {
            id: save_id,
            aid: G.into(),
            account_id: G.into(),
            cls: "SyncbackDraftTask".into(),
            status: TaskStatus::Complete,
            error: Some(TaskError { key: Some("ErrorConnection".into()), ..Default::default() }),
            undo_placements: None,
            deleted: false,
        }),
        now_unix(),
    );
    assert_eq!(e.c.draft_get(&d.draft_id).unwrap().save_error.as_deref(), Some("ErrorConnection"));

    // Crash after an edit: the cache has it and the restart re-arms the save.
    e.c.draft_update(&d.draft_id, DraftPatch { body_html: Some("<p>v3</p>".into()), ..Default::default() }).unwrap();
    let c2 = e.restart();
    assert_eq!(c2.drafts_list().unwrap()[0].body_html, "<p>v3</p>");
    c2.flush_saves(Instant::now() + c2.save_delay, false);
    assert_eq!(e.engine.take()[0]["draft"]["body"], "<p>v3</p>");

    // Discard: DestroyDraftTask for the saved engine draft; cache gone.
    c2.draft_discard(&d.draft_id).unwrap();
    let q = e.engine.take();
    assert_eq!(q[0]["__cls"], "DestroyDraftTask");
    assert_eq!(q[0]["messageIds"], json!([engine_draft_id(G, &d.header_message_id)]));
    assert!(c2.draft_get(&d.draft_id).is_err());
}

#[test]
fn attach_and_detach() {
    let e = env();
    let d = e.c.draft_create(new_args(&["bob@ext.test"])).unwrap();
    let src = e.dir.path().join("Q3 report?.pdf");
    std::fs::write(&src, vec![7u8; 1234]).unwrap();
    let s = e.c.draft_attach(&d.draft_id, vec![src.to_string_lossy().into()], false).unwrap();
    let a = &s.attachments[0];
    assert_eq!((a.filename.as_str(), a.size, a.content_type.as_str()), ("Q3 report?.pdf", 1234, "application/pdf"));
    let path = PathBuf::from(a.path.clone().unwrap());
    assert!(path.starts_with(e.files()));
    assert!(path.ends_with(format!("{}/Q3 report-.pdf", a.id)));
    assert_eq!(std::fs::read(&path).unwrap().len(), 1234);
    let s2 = e.c.draft_attach(&d.draft_id, vec![src.to_string_lossy().into()], true).unwrap();
    assert!(s2.attachments[1].content_id.as_deref().is_some_and(|c| c.ends_with("@peregrine")));
    assert!(e.c.draft_attach(&d.draft_id, vec![e.dir.path().to_string_lossy().into()], false).is_err());
    let s3 = e.c.draft_detach(&d.draft_id, &a.id).unwrap();
    assert_eq!(s3.attachments.len(), 1);
    assert!(!path.exists() && !path.parent().unwrap().exists());
}

#[test]
fn contacts_search_small_fixture() {
    let e = env();
    let r = e.c.contacts_search("trent", 5).unwrap();
    assert_eq!(r[0].email, "trent.smith@wayne.test");
    assert_eq!(r[0].name.as_deref(), Some("Trent Smith"));
    let r = e.c.contacts_search("leila.h", 5).unwrap();
    assert_eq!(r[0].email, "leila.haddad@example.org");
    let r = e.c.contacts_search("smith", 20).unwrap();
    let mut refs_sorted = r.clone();
    refs_sorted.dedup_by(|a, b| a.email == b.email);
    assert_eq!(r.len(), refs_sorted.len(), "one row per address");
    assert!(e.c.contacts_search("  ", 5).unwrap().is_empty());
    e.c.contacts_search("\"*)( AND OR", 5).expect("no FTS syntax error");
}

#[test]
fn removed_account_leaves_autocomplete_at_once() {
    let e = env();
    let conn = e.mail();
    // You wrote from the Microsoft account to an address nobody else knows.
    let now = now_unix();
    insert_msg(&conn, M, "t-rm", "m-rm", now - 3600, &[("Alex Rivera", M_ME)], &[("Quinn Vale", "quinn@removed-only.test")], &[], json!({"labels": ["\\Sent"]}), None);
    e.c.recency.build_now().unwrap();
    let r = e.c.contacts_search("quinn", 5).unwrap();
    assert_eq!(r.first().map(|h| h.email.as_str()), Some("quinn@removed-only.test"), "suggested from the index");
    assert!(r[0].recency.as_ref().unwrap().last_sent.is_some());
    // Removal: the engine reset deletes the account's mail rows, then compose forgets it.
    conn.execute("DELETE FROM Message WHERE accountId = ?1", params![M]).unwrap();
    e.c.forget_account(M).unwrap();
    assert!(e.c.contacts_search("quinn", 5).unwrap().iter().all(|h| h.email != "quinn@removed-only.test"), "gone before any rebuild");
}

/// CMP-5 timing on the 100k fixture (build/fixtures/edgehill.db or PEREGRINE_FIXTURE_DB).
/// `cargo test --lib compose::tests::contacts_search_timing -- --ignored --nocapture`
#[test]
#[ignore]
fn contacts_search_timing() {
    let path = std::env::var("PEREGRINE_FIXTURE_DB")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../build/fixtures/edgehill.db"));
    let db = crate::db::Db::new(path);
    // The recency index the app builds in the background (timed, not part of the budget).
    let me: std::collections::HashSet<String> = [G_ME, M_ME, "alex@acme-workspace.test"].iter().map(|s| s.to_string()).collect();
    let t = Instant::now();
    let ix = db.with_conn(|c| Ok(super::recency::build(c, &me)?)).unwrap().unwrap();
    println!("recency build: {} addresses ({} you sent to) in {:?}", ix.map.len(), ix.sent_keys.len(), t.elapsed());
    let now = now_unix();
    let queries = ["m", "me", "mei", "mei.c", "chen", "victor ro", "xavier.shah@acme", "a", "zz", "umbrella"];
    let mut all = Vec::new();
    for q in queries {
        let mut ts = Vec::new();
        for i in 0..21 {
            let t = Instant::now();
            let r = db.with_conn(|c| load::contacts_ranked(c, q, 8, Some(&ix), now)).unwrap().unwrap();
            let el = t.elapsed();
            if i > 0 {
                ts.push(el);
            }
            if i == 0 {
                println!("{q:>18}: {} hits, first {:?}", r.len(), r.first().map(|p| &p.email));
            }
        }
        ts.sort();
        println!("{q:>18}: p50 {:?} max {:?}", ts[ts.len() / 2], ts[ts.len() - 1]);
        all.extend(ts);
    }
    all.sort();
    let p95 = all[all.len() * 95 / 100];
    println!("overall p50 {:?} p95 {:?} max {:?}", all[all.len() / 2], p95, all[all.len() - 1]);
    assert!(p95.as_millis() < 30, "p95 {p95:?}");
}

/// draft_create latency (contract: < 50 ms, no network).
/// `cargo test --lib compose::tests::draft_create_timing -- --ignored --nocapture`
#[test]
#[ignore]
fn draft_create_timing() {
    let e = env();
    let body = "<p>".to_string() + &"lorem ipsum dolor sit amet ".repeat(4000) + "</p>"; // ~100 KB
    // The forward carries 5 attachments, 10 MB in all (docs/attachments.md §4).
    let files: Vec<Value> = (0..5)
        .map(|i| json!({"__cls": "File", "id": format!("BenchFile{i}"), "aid": G, "filename": format!("Invoice-{i}.pdf"), "size": 2_000_000, "contentType": "application/pdf", "messageId": "t1"}))
        .collect();
    insert_msg(&e.mail(), G, "tt", "t1", 1000, &[("Bob", "bob@ext.test")], &[("", G_ME), ("", "c@ext.test")],
        &[], json!({"files": files}), Some(&body));
    for i in 0..5 {
        let p = ids::file_path(&e.files(), &format!("BenchFile{i}"), &format!("Invoice-{i}.pdf"));
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, vec![1u8; 2_000_000]).unwrap();
    }
    // A forward whose body shows 6 photos of 1.5 MB (9 MB inline, under the 10 MB cap): each
    // read, hashed and sent to the editor as a data: URI.
    let imgs: Vec<Value> = (0..6)
        .map(|i| json!({"__cls": "File", "id": format!("BenchImg0{i}"), "aid": G, "filename": format!("photo{i}.jpg"), "size": 1_500_000, "contentType": "image/jpeg", "contentId": format!("p{i}@mail"), "messageId": "ti1"}))
        .collect();
    let img_body: String = (0..6).map(|i| format!(r#"<p>shot {i}</p><img src="cid:p{i}@mail">"#)).collect();
    insert_msg(&e.mail(), G, "tti", "ti1", 1000, &[("Bob", "bob@ext.test")], &[("", G_ME)], &[], json!({"files": imgs}), Some(&img_body));
    for i in 0..6 {
        let p = ids::file_path(&e.files(), &format!("BenchImg0{i}"), &format!("photo{i}.jpg"));
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, vec![i as u8; 1_500_000]).unwrap();
    }
    e.c.identities().unwrap(); // first-run seeding is not part of the per-draft cost
    for (name, args) in [
        ("new", new_args(&["bob@ext.test"])),
        ("replyAll (100 KB quote)", reply_args(DraftKind::ReplyAll, "tt")),
        ("forward (5 files, 10 MB)", reply_args(DraftKind::Forward, "tt")),
        ("forward inline (6 body photos, 9 MB)", reply_args(DraftKind::Forward, "tti")),
    ] {
        let mut ts: Vec<_> = (0..20)
            .map(|_| {
                let t = Instant::now();
                e.c.draft_create(args.clone()).unwrap();
                t.elapsed()
            })
            .collect();
        ts.sort();
        println!("draft_create {name}: p50 {:?} max {:?}", ts[10], ts[19]);
        // 9 MB of body photos is base64-encoded for the editor: budgeted on its own.
        let limit = if name.starts_with("forward inline") { 150 } else { 50 };
        assert!(ts[10].as_millis() < limit);
    }
}

// ---- review fixes (M2–M5 send/outbox) -------------------------------------------------------

/// Send with undo window 0 and drive it to `unknown` (completed, never seen in Sent).
fn send_to_unknown(e: &Env, draft_id: &str) -> (String, String) {
    let now = now_unix();
    let r = e.c.draft_send(draft_id, SendOptions { undo_window_sec: Some(0), ..Default::default() }).unwrap();
    e.c.tick(now);
    let task_id = e.engine.take().iter().find(|t| t["__cls"] == "SendDraftTask").unwrap()["id"].as_str().unwrap().to_string();
    e.c.handle_inbound(complete(&task_id, G, None), now + 1);
    let item = e.c.appdb.outbox_get(&r.outbox_id).unwrap();
    e.c.tick(item.updated_at + CONFIRM_WINDOW_SECS_T);
    assert_eq!(e.c.appdb.outbox_get(&r.outbox_id).unwrap().state, OutboxState::Unknown);
    (r.outbox_id, task_id)
}

#[test]
fn retry_of_possibly_delivered_send_needs_confirmation() {
    let e = env();
    let d = e.c.draft_create(new_args(&["bob@ext.test"])).unwrap();
    let (oid, _) = send_to_unknown(&e, &d.draft_id);
    let err = e.c.outbox_retry(&oid, false).unwrap_err();
    assert!(matches!(err, ComposeError::Conflict(_)), "{err}");
    assert_eq!(e.c.appdb.outbox_get(&oid).unwrap().state, OutboxState::Unknown, "nothing re-sent");
    assert_eq!(e.c.outbox_retry(&oid, true).unwrap().state, "queued");

    // Partially failed: some recipients may have it.
    let d = e.c.draft_create(new_args(&["carol@ext.test", "dan@ext.test"])).unwrap();
    let now = now_unix();
    let r = e.c.draft_send(&d.draft_id, SendOptions { undo_window_sec: Some(0), ..Default::default() }).unwrap();
    e.c.tick(now);
    let tid = e
        .engine
        .take()
        .iter()
        .find(|t| t["__cls"] == "SendDraftTask" && t["headerMessageId"] == d.header_message_id.as_str())
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    let err = TaskError { key: Some("send-partially-failed".into()), what: Some("dan rejected".into()), ..Default::default() };
    e.c.handle_inbound(complete(&tid, G, Some(err)), now + 2);
    assert!(e.c.outbox_retry(&r.outbox_id, false).is_err());
    assert!(e.c.outbox_retry(&r.outbox_id, true).is_ok());
}

#[test]
fn reopened_unknown_send_gets_a_fresh_message_id() {
    let e = env();
    let d = e.c.draft_create(new_args(&["bob@ext.test"])).unwrap();
    e.c.flush_saves(Instant::now(), true);
    let (oid, _) = send_to_unknown(&e, &d.draft_id);
    e.engine.take();
    let back = e.c.send_undo(&oid).unwrap();
    assert_eq!(back.draft_id, d.draft_id);
    assert_ne!(back.header_message_id, d.header_message_id, "new Message-ID for the re-edited draft");

    // Edit and send again; the OLD attempt's copy now shows up in Sent.
    e.c.draft_update(&d.draft_id, DraftPatch { subject: Some("Edited".into()), ..Default::default() }).unwrap();
    let now = now_unix();
    let r2 = e.c.draft_send(&d.draft_id, SendOptions { undo_window_sec: Some(0), ..Default::default() }).unwrap();
    e.c.tick(now);
    let tid2 = e.engine.take().iter().find(|t| t["__cls"] == "SendDraftTask").unwrap()["id"].as_str().unwrap().to_string();
    file_sent_copy(&e.mail(), G, &d.header_message_id);
    e.c.handle_inbound(mail_changed(G), now + 1);
    assert_eq!(e.c.appdb.outbox_get(&r2.outbox_id).unwrap().state, OutboxState::Sending, "old copy confirms nothing");
    assert!(e.c.draft_get(&d.draft_id).is_ok(), "edited draft kept");
    // The new send's real failure is reported.
    let err = TaskError { key: Some("send-failed".into()), ..Default::default() };
    e.c.handle_inbound(complete(&tid2, G, Some(err)), now + 2);
    assert_eq!(e.c.appdb.outbox_get(&r2.outbox_id).unwrap().state, OutboxState::Failed);
}

#[test]
fn send_applies_the_final_patch_atomically() {
    let e = env();
    let ids = e.c.identities().unwrap();
    let d = e.c.draft_create(new_args(&["bob@ext.test"])).unwrap();
    // The last autosave never reached the backend; the send carries it.
    let patch = DraftPatch {
        to: Some(vec![p("Carol", "carol@ext.test")]),
        subject: Some("Final".into()),
        body_html: Some("<p>final words</p>".into()),
        from_identity_id: Some(ids[1].id.clone()),
        ..Default::default()
    };
    let r = e.c.draft_send(&d.draft_id, SendOptions { patch: Some(patch), ..Default::default() }).unwrap();
    let item = e.c.appdb.outbox_get(&r.outbox_id).unwrap();
    assert_eq!(item.draft["subject"], "Final");
    assert_eq!(item.draft["to"][0]["email"], "carol@ext.test");
    assert!(item.draft["body"].as_str().unwrap().contains("final words"));
    assert_eq!(item.account_id, ids[1].account_id, "From switch applied before the send");

    // A patch that cannot be applied fails the send: nothing is recorded.
    let d2 = e.c.draft_create(new_args(&["bob@ext.test"])).unwrap();
    let bad = DraftPatch { from_identity_id: Some("no-such-identity".into()), ..Default::default() };
    assert!(e.c.draft_send(&d2.draft_id, SendOptions { patch: Some(bad), ..Default::default() }).is_err());
    assert_eq!(e.c.outbox_list().unwrap().len(), 1);
    assert!(e.c.draft_get(&d2.draft_id).unwrap().outbox_id.is_none());
}

#[test]
fn stale_destroy_does_not_delete_a_draft_saved_again() {
    let e = env();
    let ids = e.c.identities().unwrap();
    let (gi, mi) = (ids.iter().find(|i| i.account_id == G).unwrap(), ids.iter().find(|i| i.account_id == M).unwrap());
    let d = e.c.draft_create(new_args(&["bob@ext.test"])).unwrap();
    assert_eq!(d.account_id, G);
    e.c.draft_update(&d.draft_id, DraftPatch { subject: Some("x".into()), ..Default::default() }).unwrap();
    e.c.flush_saves(Instant::now(), true);
    e.engine.take();
    // G goes offline; From moves G → M → G.
    e.engine.not_ready.lock().insert(G.into());
    e.c.draft_update(&d.draft_id, DraftPatch { from_identity_id: Some(mi.id.clone()), ..Default::default() }).unwrap();
    e.c.draft_update(&d.draft_id, DraftPatch { from_identity_id: Some(gi.id.clone()), ..Default::default() }).unwrap();
    e.engine.take();
    // G is back: the run loop saves first, then ticks (flush_destroys).
    e.engine.not_ready.lock().clear();
    e.c.flush_saves(Instant::now(), true);
    e.c.tick(now_unix());
    let q = e.engine.take();
    let gid = engine_draft_id(G, &d.header_message_id);
    assert!(q.iter().any(|t| t["__cls"] == "SyncbackDraftTask" && t["aid"] == G && t["draft"]["id"] == gid.as_str()));
    assert!(
        !q.iter().any(|t| t["__cls"] == "DestroyDraftTask" && t["aid"] == G && t["messageIds"] == json!([gid])),
        "stale destroy dropped: {q:?}"
    );
}

#[test]
fn resume_returns_cached_draft_or_adopts_the_engine_draft() {
    let e = env();
    // A cached draft whose engine copy is in a thread: resume returns the cached one.
    let d = e.c.draft_create(new_args(&["bob@ext.test"])).unwrap();
    insert_msg(&e.mail(), G, "t-dr", "dr1", 5, &[("", G_ME)], &[("", "bob@ext.test")], &[],
        json!({"hMsgId": d.header_message_id, "draft": true}), None);
    assert_eq!(e.c.draft_resume("dr1").unwrap().draft_id, d.draft_id);

    // A draft written elsewhere (or whose cache row was lost) is adopted under its own ids.
    insert_msg(&e.mail(), M, "t-other", "other1", 6, &[("", M_ME)], &[("Bob", "bob@ext.test")], &[],
        json!({"hMsgId": "abc@contoso-corp.test", "draft": true, "subject": "From the web", "rthMsgId": "orig@ext.test"}),
        Some("<p>typed in OWA</p>"));
    let a = e.c.draft_resume("other1").unwrap();
    assert_eq!(a.header_message_id, "abc@contoso-corp.test");
    assert_eq!(a.account_id, M);
    assert_eq!(a.from.email, M_ME);
    assert_eq!(a.kind, DraftKind::Reply);
    assert_eq!(a.body_html, "<p>typed in OWA</p>");
    assert_eq!(em(&a.to), ["bob@ext.test"]);
    assert_eq!(e.c.draft_resume("other1").unwrap().draft_id, a.draft_id, "adopted once");
    // Saving it updates the same engine draft (no fork).
    e.c.draft_update(&a.draft_id, DraftPatch { subject: Some("Edited here".into()), ..Default::default() }).unwrap();
    e.c.flush_saves(Instant::now(), true);
    let q = e.engine.take();
    assert_eq!(q.last().unwrap()["draft"]["id"], "other1");
    // Not a draft → refused.
    insert_msg(&e.mail(), G, "t-x", "plain1", 7, &[("", "bob@ext.test")], &[("", G_ME)], &[], json!({}), None);
    assert!(e.c.draft_resume("plain1").is_err());
}

#[test]
fn pasted_images_are_sent_as_inline_parts() {
    let e = env();
    let png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
    let d = e.c.draft_create(new_args(&["bob@ext.test"])).unwrap();
    let body = format!(r#"<p>see</p><img src="data:image/png;base64,{png}">"#);
    let s = e.c.draft_update(&d.draft_id, DraftPatch { body_html: Some(body.clone()), ..Default::default() }).unwrap();
    assert!(s.body_html.contains("data:image/png"), "editor still sees the image");
    assert_eq!(s.attachments.len(), 1);
    let cid = s.attachments[0].content_id.clone().unwrap();
    // Autosave again with the same data: URI: no second part.
    let s = e.c.draft_update(&d.draft_id, DraftPatch { body_html: Some(body), ..Default::default() }).unwrap();
    assert_eq!(s.attachments.len(), 1);
    let r = e.c.draft_send(&d.draft_id, SendOptions { undo_window_sec: Some(0), ..Default::default() }).unwrap();
    let item = e.c.appdb.outbox_get(&r.outbox_id).unwrap();
    let sent_body = item.draft["body"].as_str().unwrap();
    assert!(sent_body.contains(&format!("cid:{cid}")) && !sent_body.contains("data:"), "{sent_body}");
    assert_eq!(item.draft["files"][0]["contentId"], cid.as_str());
}

/// CMP-6 + CMP-9: a signature with a pasted (data:) image, e.g. imported from Gmail or typed
/// in Settings, goes through the same inline path: the draft gets a cid: part at create, the
/// editor still sees the image, and the sent body has no data: URI. Switching From drops the
/// old signature's part.
#[test]
fn data_image_signature_becomes_a_cid_part() {
    let e = env();
    let png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
    let ids = e.c.identities().unwrap();
    // Stored through the signature sanitiser, which keeps data:image sources.
    let sig = crate::settings::clean_signature(&format!(r#"<p>Alex</p><img src="data:image/png;base64,{png}" alt="logo">"#));
    assert!(sig.contains("data:image/png;base64,"), "{sig}");
    e.c.appdb.identity_update(&ids[0].id, "Alex", &sig).unwrap();
    e.c.appdb.identity_update(&ids[1].id, "Alex", "<p>MS sig</p>").unwrap();

    let d = e.c.draft_create(new_args(&["bob@ext.test"])).unwrap();
    assert_eq!(d.attachments.len(), 1, "the signature image is an inline part");
    let cid = d.attachments[0].content_id.clone().unwrap();
    assert!(cid.ends_with(super::inline::CID_SUFFIX));
    assert!(d.body_html.contains("data:image/png"), "editor still sees the image");

    let r = e.c.draft_send(&d.draft_id, SendOptions { undo_window_sec: Some(0), ..Default::default() }).unwrap();
    let item = e.c.appdb.outbox_get(&r.outbox_id).unwrap();
    let sent = item.draft["body"].as_str().unwrap();
    assert!(sent.contains(&format!("cid:{cid}")) && !sent.contains("data:"), "{sent}");
    assert_eq!(item.draft["files"][0]["contentId"], cid.as_str());

    // From switch: the other signature has no image, so the part goes.
    let d2 = e.c.draft_create(new_args(&["bob@ext.test"])).unwrap();
    assert_eq!(d2.attachments.len(), 1);
    let d2 = e.c.draft_update(&d2.draft_id, DraftPatch { from_identity_id: Some(ids[1].id.clone()), ..Default::default() }).unwrap();
    assert!(d2.body_html.contains("MS sig"));
    assert!(d2.attachments.is_empty(), "old signature image dropped");
}

/// Signature library: a new email starts with the From identity's new-email default, a reply
/// or forward with its reply default (the same one unless chosen otherwise); switching From
/// keeps to the draft's kind.
#[test]
fn new_and_reply_drafts_use_their_own_library_defaults() {
    use crate::appdb::{ReplySigChoice, SigChoice};
    let e = env();
    let ids = e.c.identities().unwrap();
    let long = e.c.appdb.signature_add("Long", "<p>Long sig</p>", "manual").unwrap();
    let short = e.c.appdb.signature_add("Short", "<p>Short sig</p>", "manual").unwrap();
    let m_id = ids.iter().find(|i| i.email == M_ME).unwrap().id.clone();
    let g_id = ids.iter().find(|i| i.email == G_ME).unwrap().id.clone();
    e.c.appdb.identity_set_signatures(&m_id, Some(&SigChoice::Entry(long.id.clone())), &ReplySigChoice::Entry(short.id.clone())).unwrap();
    // Google: the same saved signature for everything (one pulled from Gmail, used anywhere).
    e.c.appdb.identity_set_signatures(&g_id, Some(&SigChoice::Entry(short.id.clone())), &ReplySigChoice::SameAsNew).unwrap();

    let db = e.mail();
    insert_msg(&db, G, "tq1", "q1", 1000, &[("Bob", "bob@ext.test")], &[("", M_ME)], &[], json!({"subject": "Plans"}), Some("<p>q</p>"));
    let r = e.c.draft_create(reply_args(DraftKind::Reply, "tq1")).unwrap();
    assert_eq!(r.from.email, M_ME);
    assert!(r.body_html.contains("Short sig") && !r.body_html.contains("Long sig"), "{}", r.body_html);
    assert_eq!(r.from.reply_signature_html, "<p>Short sig</p>");
    let f = e.c.draft_create(reply_args(DraftKind::Forward, "tq1")).unwrap();
    assert!(f.body_html.contains("Short sig"), "{}", f.body_html);

    let n = e.c.draft_create(new_args(&["bob@ext.test"])).unwrap();
    let n = e.c.draft_update(&n.draft_id, DraftPatch { from_identity_id: Some(m_id.clone()), ..Default::default() }).unwrap();
    assert!(n.body_html.contains("Long sig") && !n.body_html.contains("Short sig"), "{}", n.body_html);
    // A reply switched to Google takes Google's (same as new) signature.
    let r = e.c.draft_update(&r.draft_id, DraftPatch { from_identity_id: Some(g_id.clone()), ..Default::default() }).unwrap();
    assert!(r.body_html.contains("Short sig"));
    // An older draft record (no reply field) still loads.
    let mut v = serde_json::to_value(&r.from).unwrap();
    v.as_object_mut().unwrap().retain(|k, _| !["replySignatureHtml", "signatureId", "replySignatureId", "replySameAsNew"].contains(&k.as_str()));
    let old: crate::types::SendIdentity = serde_json::from_value(v).unwrap();
    assert!(old.reply_same_as_new && old.reply_signature_html.is_empty());
}

/// "Change signature…" for one email edits the body in the composer; the core keeps the
/// inline parts right: the new signature's pasted image becomes a cid: part, the old one's
/// goes, and "No signature" leaves none.
#[test]
fn changing_the_signature_of_one_email_keeps_inline_parts_right() {
    let e = env();
    let png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
    let gif = "R0lGODlhAQABAAAAACw=";
    let ids = e.c.identities().unwrap();
    let a = format!(r#"<p>A</p><img src="data:image/png;base64,{png}" alt="">"#);
    let b = format!(r#"<p>B</p><img src="data:image/gif;base64,{gif}" alt="">"#);
    e.c.appdb.identity_update(&ids[0].id, "Alex", &a).unwrap();
    let d = e.c.draft_create(new_args(&["bob@ext.test"])).unwrap();
    assert_eq!(d.attachments.len(), 1);
    let first = d.attachments[0].content_id.clone().unwrap();
    // The composer replaces the inside of the signature wrapper.
    let body = d.body_html.replace(&d.body_html[d.body_html.find("<p>A</p>").unwrap()..d.body_html.rfind("</div>").unwrap()], &b);
    let body = format!("<p>typed</p>{body}");
    let d = e.c.draft_update(&d.draft_id, DraftPatch { body_html: Some(body), ..Default::default() }).unwrap();
    assert_eq!(d.attachments.len(), 1, "{:?}", d.attachments);
    assert_ne!(d.attachments[0].content_id.as_deref(), Some(first.as_str()), "the old image's part went");
    assert!(d.body_html.contains("<p>typed</p>") && d.body_html.contains("<p>B</p>"));
    // No signature: the wrapper goes, and with it the part.
    let body = crate::identity::remove_signature(&d.body_html);
    let d = e.c.draft_update(&d.draft_id, DraftPatch { body_html: Some(body), ..Default::default() }).unwrap();
    assert!(d.attachments.is_empty());
    assert_eq!(d.body_html.matches("<p>typed</p>").count(), 1);
}

/// SND-3: editing a scheduled send (send_undo) hands back its time and follow-up, so the
/// reopened composer can re-queue it for the same moment; an undo-window hold has no time.
#[test]
fn editing_a_scheduled_send_keeps_its_time() {
    let e = env();
    let d = e.c.draft_create(new_args(&["bob@ext.test"])).unwrap();
    let at = now_unix() + 3600;
    let r = e
        .c
        .draft_send(&d.draft_id, SendOptions { send_at: Some(at), follow_up_days: Some(3), ..Default::default() })
        .unwrap();
    assert_eq!(e.c.appdb.outbox_get(&r.outbox_id).unwrap().state, OutboxState::Scheduled);
    let back = e.c.send_undo(&r.outbox_id).unwrap();
    assert_eq!(back.scheduled_for, Some(at));
    assert_eq!(back.follow_up_days, Some(3));
    assert!(back.outbox_id.is_none());
    let json = serde_json::to_value(&back).unwrap();
    assert_eq!(json["scheduledFor"], at);
    assert_eq!(json["followUpDays"], 3);

    // Re-sending with that time schedules it again for the same moment.
    let r2 = e.c.draft_send(&back.draft_id, SendOptions { send_at: back.scheduled_for, ..Default::default() }).unwrap();
    let item = e.c.appdb.outbox_get(&r2.outbox_id).unwrap();
    assert_eq!((item.state, item.send_at), (OutboxState::Scheduled, Some(at)));
    assert_eq!(r2.release_at, at);

    // A late hold (SND-5) gives back the original time, not "now".
    e.c.tick(at + e.c.late_threshold_secs() + 5);
    let held = e.c.appdb.outbox_get(&r2.outbox_id).unwrap();
    assert_eq!((held.state, held.send_at), (OutboxState::Scheduled, None), "held for confirmation");
    let back = e.c.send_undo(&r2.outbox_id).unwrap();
    assert_eq!(back.scheduled_for, Some(at));
    assert_eq!(back.follow_up_days, None);

    // An undo-window hold is not a schedule.
    let r3 = e.c.draft_send(&back.draft_id, SendOptions::default()).unwrap();
    assert_eq!(e.c.appdb.outbox_get(&r3.outbox_id).unwrap().state, OutboxState::Held);
    let back = e.c.send_undo(&r3.outbox_id).unwrap();
    assert_eq!(back.scheduled_for, None);
    assert!(serde_json::to_value(&back).unwrap().get("scheduledFor").is_none());
}

/// Scheduled lists only explicit schedules: `outbox_list` reports `scheduledFor` for a
/// send-later row and null for an ordinary send in its undo window.
#[test]
fn outbox_list_reports_scheduled_for_only_for_send_later() {
    let e = env();
    let at = now_unix() + 3600;
    let d1 = e.c.draft_create(new_args(&["bob@ext.test"])).unwrap();
    let later = e.c.draft_send(&d1.draft_id, SendOptions { send_at: Some(at), ..Default::default() }).unwrap();
    let d2 = e.c.draft_create(new_args(&["carol@ext.test"])).unwrap();
    let plain = e.c.draft_send(&d2.draft_id, SendOptions::default()).unwrap();
    let list = e.c.outbox_list().unwrap();
    let find = |id: &str| list.iter().find(|i| i.id == id).unwrap();
    assert_eq!(find(&later.outbox_id).scheduled_for, Some(at));
    assert_eq!(find(&plain.outbox_id).scheduled_for, None);
    let json = serde_json::to_value(find(&later.outbox_id)).unwrap();
    assert_eq!(json["scheduledFor"], at);
    let json = serde_json::to_value(find(&plain.outbox_id)).unwrap();
    assert!(json["scheduledFor"].is_null());
}

/// CMP-6: a pasted file (bytes, no path) becomes an ordinary attachment; a name with a path in
/// it, or a payload over 25 MB, is refused and leaves nothing behind.
#[test]
fn attach_bytes_from_paste() {
    let e = env();
    let d = e.c.draft_create(new_args(&["bob@ext.test"])).unwrap();
    let s = e.c.draft_attach_bytes(&d.draft_id, "Budget: Q3?.xlsx", &[9u8; 4321]).unwrap();
    assert_eq!(s.attachments.len(), 1);
    let a = &s.attachments[0];
    assert_eq!(a.filename, "Budget: Q3?.xlsx");
    assert_eq!(a.size, 4321);
    assert_eq!(a.content_type, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    assert!(a.content_id.is_none(), "an attachment, not an inline part");
    let path = PathBuf::from(a.path.clone().unwrap());
    assert!(path.starts_with(e.files()));
    assert!(path.ends_with(format!("{}/Budget- Q3-.xlsx", a.id)));
    assert_eq!(std::fs::read(&path).unwrap(), vec![9u8; 4321]);
    // Files on disk under files/ (the two-level shard folders may stay behind, empty).
    fn count_files(p: &Path) -> usize {
        std::fs::read_dir(p)
            .map(|d| d.flatten().map(|e| if e.path().is_dir() { count_files(&e.path()) } else { 1 }).sum())
            .unwrap_or(0)
    }
    let folders = || count_files(&e.files());
    let before = folders();

    let long = "x".repeat(256);
    for bad in ["../../etc/passwd", "a/b.txt", "a\\b.txt", "", "  ", "..", "nul\0.txt", "a\r\nBcc: x@y.test.txt", "tab\t.txt", long.as_str()] {
        assert!(e.c.draft_attach_bytes(&d.draft_id, bad, b"x").is_err(), "{bad:?} refused");
    }
    let big = vec![0u8; (MAX_ATTACHMENT_BYTES + 1) as usize];
    assert!(e.c.draft_attach_bytes(&d.draft_id, "big.bin", &big).is_err());
    // Together over the limit: refused, and the staged copy is removed again.
    let near = vec![0u8; (MAX_ATTACHMENT_BYTES - 1000) as usize];
    assert!(e.c.draft_attach_bytes(&d.draft_id, "near.bin", &near).is_err());
    assert_eq!(folders(), before, "refused payloads leave no files behind");
    assert_eq!(e.c.draft_get(&d.draft_id).unwrap().attachments.len(), 1);
}

#[test]
fn percent_decode_round_trips_encode_uri_component() {
    use super::commands::percent_decode;
    assert_eq!(percent_decode("Q3%20report%E2%80%94final.pdf").as_deref(), Some("Q3 report\u{2014}final.pdf"));
    assert_eq!(percent_decode("plain").as_deref(), Some("plain"));
    assert!(percent_decode("bad%2").is_none());
    assert!(percent_decode("bad%zz").is_none());
    assert!(percent_decode("%FF").is_none(), "not UTF-8");
}

// ---- 0.2.11: reliable send later and Remind (docs/m1-design.md "Send later and Remind") ----

use crate::types::RemindOptions;

fn remind_after(secs: i64, if_no_reply: bool) -> Option<RemindOptions> {
    Some(RemindOptions { at: None, after_send_secs: Some(secs), if_no_reply })
}

/// Send `d` now (no undo window) and deliver it: task complete, copy in Sent.
fn deliver(e: &Env, outbox_id: &str, hmid: &str) {
    e.c.tick(now_unix());
    let q = e.engine.take();
    let task = q.iter().find(|t| t["__cls"] == "SendDraftTask").expect("send task");
    e.c.handle_inbound(complete(task["id"].as_str().unwrap(), G, None), now_unix());
    file_sent_copy(&e.mail(), G, hmid);
    e.c.handle_inbound(mail_changed(G), now_unix());
    assert_eq!(e.c.appdb.outbox_get(outbox_id).unwrap().state, OutboxState::Sent);
}

/// R12–R14: the reminder is stored on the outbox row with the send, comes back on undo, and
/// starts at the confirmed send (relative) on the sent copy's thread.
#[test]
fn remind_rides_on_the_send_and_starts_when_it_is_confirmed() {
    let e = env();
    let d = e.c.draft_create(new_args(&["bob@ext.test"])).unwrap();
    let r = e
        .c
        .draft_send(&d.draft_id, SendOptions { undo_window_sec: Some(5), remind: remind_after(2 * 86_400, false), ..Default::default() })
        .unwrap();
    let row = e.c.appdb.outbox_get(&r.outbox_id).unwrap();
    let rm = row.remind.clone().expect("written with the send");
    assert_eq!((rm.after_send_secs, rm.if_no_reply), (Some(2 * 86_400), false));
    assert!(e.c.appdb.setting_get::<Value>("compose.pendingFollowUps").unwrap().is_none(), "no side blob");
    // Undo carries it back (R14).
    let back = e.c.send_undo(&r.outbox_id).unwrap();
    assert_eq!(back.remind, Some(RemindOptions { at: None, after_send_secs: Some(2 * 86_400), if_no_reply: false }));
    assert_eq!(serde_json::to_value(&back).unwrap()["remind"]["afterSendSecs"], 2 * 86_400);

    let r = e
        .c
        .draft_send(&back.draft_id, SendOptions { undo_window_sec: Some(0), remind: remind_after(2 * 86_400, true), ..Default::default() })
        .unwrap();
    assert!(e.c.appdb.follow_up_list_active().unwrap().is_empty(), "nothing before the send is confirmed");
    let before = now_unix();
    let changed = e.events.3.load(Ordering::SeqCst);
    deliver(&e, &r.outbox_id, &back.header_message_id);
    assert_eq!(e.events.3.load(Ordering::SeqCst), changed + 1, "snooze:changed: the Reminders list refreshes");
    let f = e.c.appdb.follow_up_list_active().unwrap();
    assert_eq!(f.len(), 1);
    assert!(f[0].due >= before + 2 * 86_400 && f[0].due <= now_unix() + 2 * 86_400, "counts from the confirmed send");
    assert!(f[0].cancel_on_reply);
    assert_eq!(f[0].sent_hmid.as_deref(), Some(back.header_message_id.as_str()));
    assert_eq!(f[0].thread_id, "t-sent", "the thread the sent copy landed in");
}

/// R13: an absolute reminder keeps its time; if that passed before the send was confirmed
/// (a late or retried send), no reminder is made and the user is told.
#[test]
fn absolute_remind_time_that_passed_before_confirmation_is_skipped() {
    let e = env();
    let d = e.c.draft_create(new_args(&["bob@ext.test"])).unwrap();
    let now = now_unix();
    // Validation: not before the send time, not both kinds.
    let bad = SendOptions {
        send_at: Some(now + 3600),
        remind: Some(RemindOptions { at: Some(now + 1800), after_send_secs: None, if_no_reply: true }),
        ..Default::default()
    };
    assert!(matches!(e.c.draft_send(&d.draft_id, bad), Err(ComposeError::Invalid(_))));
    let both = SendOptions { remind: Some(RemindOptions { at: Some(now + 99_999), after_send_secs: Some(60), if_no_reply: true }), ..Default::default() };
    assert!(matches!(e.c.draft_send(&d.draft_id, both), Err(ComposeError::Invalid(_))));

    let r = e
        .c
        .draft_send(
            &d.draft_id,
            SendOptions { undo_window_sec: Some(0), remind: Some(RemindOptions { at: Some(now + 86_400), after_send_secs: None, if_no_reply: true }), ..Default::default() },
        )
        .unwrap();
    // Time passes (the engine was down for a day): the reminder's time is now behind us.
    let mut rm = e.c.appdb.outbox_get(&r.outbox_id).unwrap().remind.unwrap();
    rm.at = Some(now - 10);
    e.c.appdb.outbox_set_remind(&r.outbox_id, Some(&rm)).unwrap();
    e.events.notices();
    deliver(&e, &r.outbox_id, &d.header_message_id);
    assert!(e.c.appdb.follow_up_list_active().unwrap().is_empty());
    assert_eq!(e.events.notices(), ["remind-skipped"]);
}

/// R12 review fix: a crash after the row became `sent` but before its follow-up was written
/// does not lose the reminder: the next start (or pass) creates it, once.
#[test]
fn reminder_of_a_sent_row_is_recovered_after_a_crash() {
    let e = env();
    let d = e.c.draft_create(new_args(&["bob@ext.test"])).unwrap();
    let r = e
        .c
        .draft_send(&d.draft_id, SendOptions { undo_window_sec: Some(0), remind: remind_after(3 * 86_400, true), ..Default::default() })
        .unwrap();
    // The confirmation commits; the app dies before the follow-up is inserted.
    let now = now_unix();
    e.c.appdb.outbox_mark_sending(&r.outbox_id, "task-x", now).unwrap();
    let sent = e.c.appdb.outbox_confirm_sent(&r.outbox_id, now).unwrap();
    file_sent_copy(&e.mail(), G, &d.header_message_id);
    assert!(e.c.appdb.follow_up_list_active().unwrap().is_empty());
    let changed = e.events.3.load(Ordering::SeqCst);
    let c2 = e.restart();
    let f = c2.appdb.follow_up_list_active().unwrap();
    assert_eq!(f.len(), 1, "started at the next launch");
    assert_eq!(f[0].due, sent.updated_at + 3 * 86_400, "from the confirmation, not the relaunch");
    assert!(e.events.3.load(Ordering::SeqCst) > changed);
    // Idempotent: further passes and launches do not add or replace it.
    c2.tick(now_unix());
    let c3 = e.restart();
    let g = c3.appdb.follow_up_list_active().unwrap();
    assert_eq!((g.len(), g[0].id.as_str()), (1, f[0].id.as_str()));
}

/// R12 migration: a reminder left in the pre-0.2.11 settings blob moves onto its row.
#[test]
fn pending_follow_up_blob_moves_onto_the_outbox_row() {
    let e = env();
    let d = e.c.draft_create(new_args(&["bob@ext.test"])).unwrap();
    let r = e.c.draft_send(&d.draft_id, SendOptions { send_at: Some(now_unix() + 3600), ..Default::default() }).unwrap();
    e.c.appdb
        .setting_set(
            "compose.pendingFollowUps",
            &json!({ d.header_message_id.clone(): {"accountId": G, "days": 3, "threadId": "t9"}, "gone@x": {"accountId": G, "days": 1} }),
        )
        .unwrap();
    let c2 = e.restart();
    let row = c2.appdb.outbox_get(&r.outbox_id).unwrap();
    let rm = row.remind.unwrap();
    assert_eq!((rm.after_send_secs, rm.if_no_reply, rm.thread_id.as_deref()), (Some(3 * 86_400), true, Some("t9")));
    assert!(c2.appdb.setting_get::<Value>("compose.pendingFollowUps").unwrap().is_none());
}

/// R6: a send-later row waiting for a down engine is announced after 30 s; when the engine
/// returns the late rule is applied again against the original time.
#[test]
fn engine_down_at_send_time_waits_then_reapplies_the_late_rule() {
    let e = env();
    let at = now_unix() + 100;
    e.engine.not_ready.lock().insert(G.into());
    let mk = |to: &str| {
        let d = e.c.draft_create(new_args(&[to])).unwrap();
        e.c.draft_send(&d.draft_id, SendOptions { send_at: Some(at), ..Default::default() }).unwrap().outbox_id
    };
    let soon = mk("a@ext.test");
    let _also = mk("b@ext.test");
    e.c.tick(at);
    assert_eq!(e.c.appdb.outbox_get(&soon).unwrap().state, OutboxState::Queued);
    assert!(e.events.notices().is_empty());
    let queued_at = e.c.appdb.outbox_get(&soon).unwrap().updated_at;
    e.c.tick(queued_at + 31);
    assert_eq!(e.events.notices(), ["waiting-engine", "waiting-engine"], "one per waiting send");
    e.c.tick(queued_at + 40);
    assert!(e.events.notices().is_empty(), "said once");
    // The engine is back 10 minutes after the time: within the threshold, it goes.
    e.engine.not_ready.lock().clear();
    e.c.tick(at + 600);
    let q = e.engine.take();
    assert_eq!(q.iter().filter(|t| t["__cls"] == "SendDraftTask").count(), 2, "both handed over");

    // Another one whose engine stays down for 2 hours: held and asked (SND-5 rule, R6).
    let d = e.c.draft_create(new_args(&["c@ext.test"])).unwrap();
    let at2 = now_unix() + 50;
    let id = e.c.draft_send(&d.draft_id, SendOptions { send_at: Some(at2), ..Default::default() }).unwrap().outbox_id;
    e.engine.not_ready.lock().insert(G.into());
    e.c.tick(at2);
    assert_eq!(e.c.appdb.outbox_get(&id).unwrap().state, OutboxState::Queued);
    e.engine.not_ready.lock().clear();
    e.c.tick(at2 + 2 * 3600);
    let row = e.c.appdb.outbox_get(&id).unwrap();
    assert_eq!((row.state, row.send_at), (OutboxState::Scheduled, None), "held for the user");
    let late_ev = e.events.late();
    assert_eq!(late_ev.len(), 1);
    assert_eq!((late_ev[0].send_at, late_ev[0].late_by_sec), (at2, 2 * 3600));
    assert!(e.engine.take().is_empty());
    // "Send anyway" is not held again while it waits.
    e.engine.not_ready.lock().insert(G.into());
    e.c.outbox_send_now(&id).unwrap();
    e.engine.not_ready.lock().clear();
    e.c.tick(at2 + 3 * 3600);
    assert_eq!(e.c.appdb.outbox_get(&id).unwrap().state, OutboxState::Sending);
}

/// R7: no task delta: "Still sending…" at 30 s; at 5 min, not in Sent → unknown.
#[test]
fn stuck_send_is_announced_then_unknown() {
    let e = env();
    let d = e.c.draft_create(new_args(&["bob@ext.test"])).unwrap();
    let r = e.c.draft_send(&d.draft_id, SendOptions { undo_window_sec: Some(0), ..Default::default() }).unwrap();
    e.c.tick(now_unix());
    let t0 = e.c.appdb.outbox_get(&r.outbox_id).unwrap().updated_at;
    e.c.tick(t0 + 29);
    assert!(e.events.notices().is_empty());
    e.c.tick(t0 + 30);
    assert_eq!(e.events.notices(), ["still-sending"]);
    for t in (60..=120).step_by(30) {
        e.c.tick(t0 + t);
    }
    assert!(e.events.notices().is_empty(), "said once");
    assert_eq!(e.c.appdb.outbox_get(&r.outbox_id).unwrap().state, OutboxState::Sending);
    for t in (150..=300).step_by(30) {
        e.c.tick(t0 + t);
    }
    assert_eq!(e.c.appdb.outbox_get(&r.outbox_id).unwrap().state, OutboxState::Unknown);
    assert_eq!(e.events.notices(), ["stuck-unknown"]);
    // A retry now needs the duplicate confirmation (R1).
    assert!(e.c.outbox_retry(&r.outbox_id, false).is_err());

    // The same, but the message did reach Sent: it is confirmed, not unknown.
    let d = e.c.draft_create(new_args(&["carol@ext.test"])).unwrap();
    let r = e.c.draft_send(&d.draft_id, SendOptions { undo_window_sec: Some(0), ..Default::default() }).unwrap();
    e.c.tick(now_unix());
    let t0 = e.c.appdb.outbox_get(&r.outbox_id).unwrap().updated_at;
    file_sent_copy(&e.mail(), G, &d.header_message_id);
    for t in (30..=300).step_by(30) {
        e.c.tick(t0 + t);
    }
    assert_eq!(e.c.appdb.outbox_get(&r.outbox_id).unwrap().state, OutboxState::Sent);
    e.engine.take();

    // A task delta (the engine is working on it) stops the stuck clock.
    let d = e.c.draft_create(new_args(&["dan@ext.test"])).unwrap();
    let r = e.c.draft_send(&d.draft_id, SendOptions { undo_window_sec: Some(0), ..Default::default() }).unwrap();
    e.c.tick(now_unix());
    let task = e.engine.take().into_iter().find(|t| t["__cls"] == "SendDraftTask").unwrap();
    let t0 = e.c.appdb.outbox_get(&r.outbox_id).unwrap().updated_at;
    e.c.handle_inbound(
        Inbound::Task(TaskUpdateEvent {
            id: task["id"].as_str().unwrap().into(),
            aid: G.into(),
            account_id: G.into(),
            cls: "SendDraftTask".into(),
            status: TaskStatus::Remote,
            error: None,
            undo_placements: None,
            deleted: false,
        }),
        t0 + 1,
    );
    e.events.notices();
    for t in (30..=400).step_by(30) {
        e.c.tick(t0 + t);
    }
    assert_eq!(e.c.appdb.outbox_get(&r.outbox_id).unwrap().state, OutboxState::Sending);
    assert!(e.events.notices().is_empty());
}

fn send_task_event(id: &str, status: TaskStatus, error: Option<&str>) -> Inbound {
    Inbound::Task(TaskUpdateEvent {
        id: id.into(),
        aid: G.into(),
        account_id: G.into(),
        cls: "SendDraftTask".into(),
        status,
        error: error.map(|k| crate::types::TaskError { key: Some(k.into()), what: Some("550 rejected".into()), ..Default::default() }),
        undo_placements: None,
        deleted: false,
    })
}

/// R7 review fixes: sleep does not count towards the stuck timeout; a retried send (new task
/// id) gets its own stuck clock; a late failure delta settles an `unknown` row.
#[test]
fn stuck_clock_counts_awake_time_and_retries_and_late_answers() {
    let e = env();
    let d = e.c.draft_create(new_args(&["bob@ext.test"])).unwrap();
    let r = e.c.draft_send(&d.draft_id, SendOptions { undo_window_sec: Some(0), ..Default::default() }).unwrap();
    e.c.tick(now_unix());
    let t0 = e.c.appdb.outbox_get(&r.outbox_id).unwrap().updated_at;
    e.c.tick(t0 + 10);
    // The Mac sleeps for an hour: on wake the send is not stuck, only 10 s old.
    e.c.tick(t0 + 3600);
    assert_eq!(e.c.appdb.outbox_get(&r.outbox_id).unwrap().state, OutboxState::Sending);
    assert!(e.events.notices().is_empty());

    // The first attempt fails with a provider error (a task delta for it)...
    let task1 = e.engine.take().into_iter().find(|t| t["__cls"] == "SendDraftTask").unwrap();
    e.c.handle_inbound(send_task_event(task1["id"].as_str().unwrap(), TaskStatus::Complete, Some("send-failed")), t0 + 3601);
    assert_eq!(e.c.appdb.outbox_get(&r.outbox_id).unwrap().state, OutboxState::Failed);
    e.events.notices();
    // ...the user retries and the engine never answers: the new attempt is still watched.
    e.c.outbox_retry(&r.outbox_id, false).unwrap();
    let t1 = t0 + 3700;
    e.c.tick(t1);
    let task2 = e.engine.take().into_iter().find(|t| t["__cls"] == "SendDraftTask").unwrap();
    assert_ne!(task1["id"], task2["id"]);
    let start = e.c.appdb.outbox_get(&r.outbox_id).unwrap().updated_at;
    for t in (30..=300).step_by(30) {
        e.c.tick(start + t);
    }
    assert_eq!(e.c.appdb.outbox_get(&r.outbox_id).unwrap().state, OutboxState::Unknown);
    assert!(e.events.notices().contains(&"stuck-unknown".to_string()));

    // The engine answers late with a failure: the row is failed with the provider's reason.
    e.c.handle_inbound(send_task_event(task2["id"].as_str().unwrap(), TaskStatus::Complete, Some("send-failed")), start + 400);
    let row = e.c.appdb.outbox_get(&r.outbox_id).unwrap();
    assert_eq!(row.state, OutboxState::Failed);
    assert!(row.error.as_deref().unwrap_or("").contains("550 rejected"));
    assert!(e.c.outbox_retry(&r.outbox_id, false).is_ok(), "certain non-delivery: no duplicate warning");
}

/// R8 / R9: a task line that was never written retries by itself (5, 15, 45 s); after that,
/// or for a provider error, the failure is surfaced with the reason.
#[test]
fn write_failures_retry_automatically_and_failures_are_surfaced() {
    let e = env();
    let d = e.c.draft_create(new_args(&["bob@ext.test"])).unwrap();
    let r = e.c.draft_send(&d.draft_id, SendOptions { undo_window_sec: Some(0), ..Default::default() }).unwrap();
    e.engine.fail.store(true, Ordering::SeqCst);
    let mut now = now_unix();
    e.c.tick(now);
    for d in crate::appdb::AUTO_RETRY_DELAYS {
        let row = e.c.appdb.outbox_get(&r.outbox_id).unwrap();
        assert_eq!((row.state, row.auto_retry_at), (OutboxState::Failed, Some(now + d)));
        assert!(e.events.notices().is_empty(), "not surfaced while retries remain");
        assert!(e.c.appdb.next_due_at().unwrap() <= Some(now + d), "the retry arms the timer");
        now += d;
        e.c.tick(now);
    }
    let row = e.c.appdb.outbox_get(&r.outbox_id).unwrap();
    assert_eq!((row.state, row.auto_retry_at, row.auto_retries), (OutboxState::Failed, None, 3));
    assert_eq!(e.events.notices(), ["failed"]);
    e.engine.fail.store(false, Ordering::SeqCst);

    // A provider error: failed at once, with the reason, never retried automatically.
    let d = e.c.draft_create(new_args(&["carol@ext.test"])).unwrap();
    let r = e.c.draft_send(&d.draft_id, SendOptions { undo_window_sec: Some(0), ..Default::default() }).unwrap();
    e.c.tick(now_unix());
    let task = e.engine.take().into_iter().find(|t| t["__cls"] == "SendDraftTask").unwrap();
    let err = TaskError { key: Some("send-failed".into()), what: Some("550 mailbox unavailable".into()), ..Default::default() };
    e.c.handle_inbound(complete(task["id"].as_str().unwrap(), G, Some(err)), now_unix());
    let row = e.c.appdb.outbox_get(&r.outbox_id).unwrap();
    assert_eq!((row.state, row.auto_retry_at), (OutboxState::Failed, None));
    let n = std::mem::take(&mut *e.events.1.lock());
    assert_eq!(n.len(), 1);
    assert_eq!((n[0].kind.as_str(), n[0].detail.as_deref()), ("failed", Some("send-failed: 550 mailbox unavailable")));
    e.c.tick(now_unix() + 3600);
    assert!(e.engine.take().iter().all(|t| t["__cls"] != "SendDraftTask"), "no automatic resend");
}

/// R2–R4: never early; the timer is armed for the due time and never sleeps over 30 s, so a
/// clock changed by hand (or a missed wake) is noticed within 30 s.
#[test]
fn scheduler_never_releases_early_and_sleeps_at_most_30s() {
    let e = env();
    let now = now_unix();
    assert!(e.c.next_sleep_for_test(now) <= std::time::Duration::from_secs(30));
    let d = e.c.draft_create(new_args(&["bob@ext.test"])).unwrap();
    let at = now + 60;
    let r = e.c.draft_send(&d.draft_id, SendOptions { send_at: Some(at), ..Default::default() }).unwrap();
    // Armed for the due time, + 50 ms (R3): 59 s before it, the 30 s cap applies; 1 s before, 1.05 s.
    assert_eq!(e.c.next_sleep_for_test(at - 59), std::time::Duration::from_secs(30));
    let sleep = e.c.next_sleep_for_test(at - 1);
    assert!(sleep <= std::time::Duration::from_millis(1050), "armed for the due time (R3): {sleep:?}");
    // The clock goes back: still not released.
    e.c.tick(at - 3600);
    e.c.tick(at - 1);
    assert_eq!(e.c.appdb.outbox_get(&r.outbox_id).unwrap().state, OutboxState::Scheduled, "never early (R2)");
    // Far-off sends still wake the runner every 30 s at most (R4).
    let d2 = e.c.draft_create(new_args(&["carol@ext.test"])).unwrap();
    e.c.draft_send(&d2.draft_id, SendOptions { send_at: Some(now + 86_400), ..Default::default() }).unwrap();
    e.c.tick(at);
    e.engine.take();
    assert!(e.c.next_sleep_for_test(at + 5) <= std::time::Duration::from_secs(30));
    // After a sleep/wake the first pass (the wake handler kicks it) sends what came due.
    e.c.tick(at + 2);
    assert_ne!(e.c.appdb.outbox_get(&r.outbox_id).unwrap().state, OutboxState::Scheduled);
}

/// R10: what the quit warning counts.
#[test]
fn quit_warning_counts_sends_due_within_a_day() {
    let e = env();
    let now = now_unix();
    assert_eq!(e.c.sends_due_within(now, 86_400).unwrap(), (0, None));
    for (to, at) in [("a@ext.test", now + 3600), ("b@ext.test", now + 7200), ("c@ext.test", now + 3 * 86_400)] {
        let d = e.c.draft_create(new_args(&[to])).unwrap();
        e.c.draft_send(&d.draft_id, SendOptions { send_at: Some(at), ..Default::default() }).unwrap();
    }
    assert_eq!(e.c.sends_due_within(now, 86_400).unwrap(), (2, Some(now + 3600)));
}

// ---- attachments on forwards (docs/attachments.md §3.5) ------------------------------------

const PNG_1PX: &[u8] = &[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, b'I', b'H', b'D', b'R'];

/// An engine file written a while ago (settled: `attach::engine_file_settled`).
fn put_engine_file(e: &Env, id: &str, name: &str, bytes: &[u8]) {
    let p = put_fresh_engine_file(e, id, name, bytes);
    let past = std::time::SystemTime::now() - std::time::Duration::from_secs(10);
    std::fs::File::options().write(true).open(&p).unwrap().set_modified(past).unwrap();
}

/// An engine file the engine has only just written.
fn put_fresh_engine_file(e: &Env, id: &str, name: &str, bytes: &[u8]) -> PathBuf {
    let p = ids::file_path(&e.files(), id, &ids::engine_filename_on_disk(name));
    std::fs::create_dir_all(p.parent().unwrap()).unwrap();
    std::fs::write(&p, bytes).unwrap();
    p
}

#[test]
fn forward_keeps_body_images_inline_and_forwards_other_cid_parts_as_attachments() {
    let e = env();
    let db = e.mail();
    let files = json!([
        {"__cls": "File", "id": "PdfFile01", "aid": G, "filename": "Invoice.pdf", "size": 5, "contentType": "application/pdf", "messageId": "fi1"},
        {"__cls": "File", "id": "ImgFile01", "aid": G, "filename": "image001.png", "size": 16, "contentType": "image/png", "contentId": "img1@mail", "messageId": "fi1"},
        {"__cls": "File", "id": "LogoFile1", "aid": G, "filename": "logo.png", "size": 16, "contentType": "image/png", "contentId": "logo@mail", "messageId": "fi1"}
    ]);
    insert_msg(&db, G, "tfi", "fi1", 1000, &[("Bob", "bob@ext.test")], &[("", G_ME)], &[], json!({"files": files, "subject": "Plan"}),
        Some(r#"<p>chart:</p><img src="cid:img1@mail" alt="chart"><p>see attached</p>"#));
    put_engine_file(&e, "PdfFile01", "Invoice.pdf", b"%PDF-");
    put_engine_file(&e, "ImgFile01", "image001.png", PNG_1PX);
    put_engine_file(&e, "LogoFile1", "logo.png", PNG_1PX);

    let d = e.c.draft_create(reply_args(DraftKind::Forward, "tfi")).unwrap();
    assert!(d.attachments.iter().all(|a| a.state == "ready"));
    let inline: Vec<_> = d.attachments.iter().filter(|a| a.content_id.is_some()).collect();
    assert_eq!(inline.len(), 1, "only the image the body shows is inline: {:?}", d.attachments);
    let cid = inline[0].content_id.clone().unwrap();
    assert!(cid.ends_with(super::inline::CID_SUFFIX), "{cid}");
    assert_eq!(inline[0].filename, "image001.png");
    let logo = d.attachments.iter().find(|a| a.filename == "logo.png").unwrap();
    assert_eq!(logo.content_id, None, "an unreferenced cid part becomes a normal attachment");
    // The editor shows the image (data: URI); the engine gets the cid: reference.
    assert!(d.body_html.contains("data:image/png;base64,"), "{}", d.body_html);
    let m = e.c.load(&d.draft_id).unwrap().engine_draft();
    assert!(m.body.contains(&format!("cid:{cid}")), "{}", m.body);
    assert!(!m.body.contains("cid:img1@mail"));
    assert_eq!(d.earlier_files, None);
    assert!(!d.source_pending);

    // The editor saves its data: URI back: still one part, the same one.
    let d2 = e.c.draft_update(&d.draft_id, DraftPatch { body_html: Some(d.body_html.clone()), ..Default::default() }).unwrap();
    assert_eq!(d2.attachments.len(), 3);
    // Deleting the image from the body takes the part out of the draft.
    let d3 = e.c.draft_update(&d.draft_id, DraftPatch { body_html: Some("<p>fyi</p>".into()), ..Default::default() }).unwrap();
    assert_eq!(d3.attachments.iter().map(|a| a.filename.as_str()).collect::<Vec<_>>(), ["Invoice.pdf", "logo.png"]);

    // A reply still drops body images.
    let r = e.c.draft_create(reply_args(DraftKind::Reply, "tfi")).unwrap();
    assert!(!r.body_html.contains("cid:") && !r.body_html.contains("data:image"), "{}", r.body_html);
    assert!(r.attachments.is_empty());
}

#[test]
fn forward_of_a_message_not_downloaded_waits_for_its_files_and_send_says_so() {
    let e = env();
    let db = e.mail();
    // Body not downloaded: the file list is not known yet.
    insert_msg(&db, G, "tfp", "fp1", 1000, &[("Bob", "bob@ext.test")], &[("", G_ME)], &[], json!({"subject": "PO"}), None);
    let d = e.c.draft_create(reply_args(DraftKind::Forward, "tfp")).unwrap();
    assert!(d.source_pending);
    assert!(d.attachments.is_empty());
    assert_eq!(*e.engine.bodies.lock(), vec!["fp1".to_string()], "the engine is asked for the body");
    // Still not there: nothing changes; Retry asks again.
    let d = e.c.draft_refresh_files(&d.draft_id, true).unwrap();
    assert!(d.source_pending);
    assert_eq!(e.engine.bodies.lock().len(), 2);
    // The body and its file arrive.
    let files = json!([{"__cls": "File", "id": "PoFile001", "aid": G, "filename": "PO-4471.pdf", "size": 5, "contentType": "application/pdf", "messageId": "fp1"}]);
    let mut data: Value = serde_json::from_str(&db.query_row("SELECT data FROM Message WHERE id='fp1'", [], |r| r.get::<_, String>(0)).unwrap()).unwrap();
    data["files"] = files;
    db.execute("UPDATE Message SET data=?1 WHERE id='fp1'", params![data.to_string()]).unwrap();
    db.execute("INSERT INTO MessageBody (id, value) VALUES ('fp1', '<p>PO attached</p>')", []).unwrap();
    put_engine_file(&e, "PoFile001", "PO-4471.pdf", b"%PDF-");
    let before = d.body_html.clone();
    assert!(before.contains("snippet text") && !before.contains("PO attached"), "{before}");
    let d = e.c.draft_refresh_files(&d.draft_id, false).unwrap();
    assert!(!d.source_pending);
    assert_eq!(d.attachments.len(), 1);
    assert_eq!((d.attachments[0].filename.as_str(), d.attachments[0].state.as_str()), ("PO-4471.pdf", "ready"));
    assert_ne!(d.attachments[0].id, "PoFile001", "the draft owns a copy");
    // The untouched preview quote became the full original; the composer swaps on the bump.
    assert!(d.body_html.contains("PO attached"), "{}", d.body_html);
    assert_eq!((d.quote_rev, d.quote_preview), (1, false));
    let m = e.c.load(&d.draft_id).unwrap().engine_draft();
    assert!(m.body.contains("PO attached"), "the full text is sent: {}", m.body);
}

#[test]
fn forward_whose_preview_quote_was_edited_keeps_the_edit_and_sends_body_images_as_files() {
    let e = env();
    let db = e.mail();
    insert_msg(&db, G, "tfq", "fq1", 1000, &[("Bob", "bob@ext.test")], &[("", G_ME)], &[], json!({"subject": "Photos"}), None);
    let d = e.c.draft_create(reply_args(DraftKind::Forward, "tfq")).unwrap();
    assert!(d.source_pending);
    // The owner rewrites the quoted preview before the original arrives.
    let edited = d.body_html.replace("snippet text", "my own summary");
    e.c.draft_update(&d.draft_id, DraftPatch { body_html: Some(edited), ..Default::default() }).unwrap();
    let files = json!([
        {"__cls": "File", "id": "Shot00001", "aid": G, "filename": "image001.png", "size": 16, "contentType": "image/png", "contentId": "shot@mail", "messageId": "fq1"},
        {"__cls": "File", "id": "Doc000001", "aid": G, "filename": "Notes.pdf", "size": 5, "contentType": "application/pdf", "messageId": "fq1"}
    ]);
    let mut data: Value = serde_json::from_str(&db.query_row("SELECT data FROM Message WHERE id='fq1'", [], |r| r.get::<_, String>(0)).unwrap()).unwrap();
    data["files"] = files;
    db.execute("UPDATE Message SET data=?1 WHERE id='fq1'", params![data.to_string()]).unwrap();
    db.execute("INSERT INTO MessageBody (id, value) VALUES ('fq1', '<p>look <img src=\"cid:shot@mail\"></p>')", []).unwrap();
    put_engine_file(&e, "Shot00001", "image001.png", PNG_1PX);
    put_engine_file(&e, "Doc000001", "Notes.pdf", b"%PDF-");
    let d = e.c.draft_refresh_files(&d.draft_id, false).unwrap();
    assert!(!d.source_pending);
    assert!(d.quote_preview, "send asks twice: the quote is only a preview");
    assert_eq!(d.quote_rev, 0);
    assert!(d.body_html.contains("my own summary") && !d.body_html.contains("look"), "{}", d.body_html);
    let names: Vec<_> = d.attachments.iter().map(|a| (a.filename.as_str(), a.content_id.is_some())).collect();
    assert_eq!(names, [("image001.png", false), ("Notes.pdf", false)], "the body image is not dropped: it goes as a file");
}

#[test]
fn a_forwarded_original_still_being_written_is_not_copied_until_it_settles() {
    let e = env();
    let db = e.mail();
    let files = json!([{"__cls": "File", "id": "Half00001", "aid": G, "filename": "Big.pdf", "size": 1000, "contentType": "application/pdf", "messageId": "fh1"}]);
    insert_msg(&db, G, "tfh", "fh1", 1000, &[("Bob", "bob@ext.test")], &[("", G_ME)], &[], json!({"files": files}), Some("<p>big</p>"));
    // Half written (fewer bytes than the File row says, and fresh).
    let p = put_fresh_engine_file(&e, "Half00001", "Big.pdf", b"%PDF-1.7 partial");
    let d = e.c.draft_create(reply_args(DraftKind::Forward, "tfh")).unwrap();
    assert_eq!(d.attachments[0].state, "fetching");
    let d = e.c.draft_refresh_files(&d.draft_id, false).unwrap();
    assert_eq!(d.attachments[0].state, "fetching", "not adopted while being written");
    assert!(super::send::preflight_files(&e.files(), &e.c.load(&d.draft_id).unwrap().files).is_err());
    // Complete (the size the row says): adopted at once.
    std::fs::write(&p, vec![b'x'; 1000]).unwrap();
    let d = e.c.draft_refresh_files(&d.draft_id, false).unwrap();
    assert_eq!(d.attachments[0].state, "ready");
    // A size that never matches (the provider's estimate) is trusted once left alone a second.
    assert!(!attach::engine_file_settled(&p, 999));
    let past = std::time::SystemTime::now() - std::time::Duration::from_secs(5);
    std::fs::File::options().write(true).open(&p).unwrap().set_modified(past).unwrap();
    assert!(attach::engine_file_settled(&p, 999));
}

#[test]
fn forward_cid_references_match_whole_ids_and_big_body_images_go_as_files() {
    let dir = tempfile::tempdir().unwrap();
    let mk = |id: &str, cid: &str, size: usize| {
        let p = dir.path().join(format!("{id}.png"));
        std::fs::write(&p, vec![id.len() as u8 + size as u8; size]).unwrap();
        StoredFile {
            id: id.into(),
            filename: format!("{id}.png"),
            size: size as u64,
            content_type: "image/png".into(),
            content_id: Some(cid.into()),
            local_filename: Some(format!("{id}.png")),
            part_id: None,
            message_id: None,
            path: Some(p.to_string_lossy().into_owned()),
            owned: true,
        }
    };
    // cid:img1 must not match inside cid:img10.
    let mut fs = vec![mk("a", "img1", 10), mk("b", "img10", 20)];
    let body = r#"<img src="cid:img10"><img src='cid:img1'>"#;
    let out = attach::forward_inline(body, &mut fs);
    let (c1, c10) = (fs[0].content_id.clone().unwrap(), fs[1].content_id.clone().unwrap());
    assert_ne!(c1, c10);
    assert_eq!(out, format!(r#"<img src="cid:{c10}"><img src='cid:{c1}'>"#));
    assert!(attach::references_cid("x cid:img1)", "img1") && !attach::references_cid("cid:img10", "img1"));
    // Over the per-image cap: attached instead, and its <img> leaves the quote.
    let big = attach::FORWARD_INLINE_MAX as usize + 1;
    let mut fs = vec![mk("c", "huge@x", big), mk("d", "small@x", 10)];
    let out = attach::forward_inline(r#"<p><img src="cid:huge@x"><img src="cid:small@x"></p>"#, &mut fs);
    assert_eq!(fs[0].content_id, None);
    assert!(fs[1].content_id.as_deref().is_some_and(|c| c.ends_with(super::inline::CID_SUFFIX)));
    assert!(!out.contains("huge@x") && out.matches("<img").count() == 1, "{out}");
    // Past the total: the rest go as files.
    let each = (attach::FORWARD_INLINE_TOTAL / 3 + 1) as usize;
    let mut fs = vec![mk("e", "p1", each), mk("f", "p2", each), mk("g", "p3", each)];
    attach::forward_inline(r#"<img src="cid:p1"><img src="cid:p2"><img src="cid:p3">"#, &mut fs);
    assert_eq!(fs.iter().filter(|f| f.content_id.is_some()).count(), 2);
}

#[test]
fn an_attached_photo_with_a_content_id_counts_as_an_earlier_file() {
    let e = env();
    let db = e.mail();
    // Apple Mail sends attached photos with a Content-ID the body never shows.
    let f0 = json!([
        {"__cls": "File", "id": "Photo0001", "aid": G, "filename": "IMG_0042.jpeg", "size": 16, "contentType": "image/jpeg", "contentId": "photo@apple", "messageId": "fa0"},
        {"__cls": "File", "id": "Logo00001", "aid": G, "filename": "logo.png", "size": 16, "contentType": "image/png", "contentId": "logo@x", "messageId": "fa0"}
    ]);
    insert_msg(&db, G, "tfa", "fa0", 1000, &[("Bob", "bob@ext.test")], &[("", G_ME)], &[], json!({"files": f0}), Some(r#"<p>photo attached</p><img src="cid:logo@x">"#));
    insert_msg(&db, G, "tfa", "fa1", 2000, &[("Ann", "ann@ext.test")], &[("", G_ME)], &[], json!({}), Some("<p>nice</p>"));
    put_engine_file(&e, "Photo0001", "IMG_0042.jpeg", PNG_1PX);
    put_engine_file(&e, "Logo00001", "logo.png", PNG_1PX);
    let d = e.c.draft_create(reply_args(DraftKind::Forward, "tfa")).unwrap();
    assert_eq!(d.earlier_files.expect("offered").names, ["IMG_0042.jpeg"], "the logo the body shows is left out");
}

#[test]
fn forwarded_file_still_downloading_is_fetching_and_send_refuses_in_plain_words() {
    let e = env();
    let db = e.mail();
    let files = json!([{"__cls": "File", "id": "LateFile1", "aid": G, "filename": "Quote.xlsx", "size": 4, "contentType": "application/vnd.ms-excel", "messageId": "fl1", "partId": "2"}]);
    insert_msg(&db, G, "tfl", "fl1", 1000, &[("Bob", "bob@ext.test")], &[("", G_ME)], &[], json!({"files": files}), Some("<p>quote</p>"));
    let d = e.c.draft_create(reply_args(DraftKind::Forward, "tfl")).unwrap();
    assert_eq!(d.attachments[0].state, "fetching");
    assert_eq!(*e.engine.bodies.lock(), vec!["fl1".to_string()]);
    e.c.draft_update(&d.draft_id, DraftPatch { to: Some(vec![p("Dan", "dan@ext.test")]), ..Default::default() }).unwrap();
    let err = e.c.draft_send(&d.draft_id, SendOptions { undo_window_sec: Some(0), ..Default::default() }).unwrap_err().to_string();
    assert!(err.contains("Quote.xlsx") && err.contains("from the original message hasn\u{2019}t downloaded yet"), "{err}");
    assert!(!err.contains("Mailspring"));
    assert!(e.c.appdb.outbox_list(&[]).unwrap().is_empty(), "nothing queued");
    // It arrives: the draft takes its own copy and the send goes.
    put_engine_file(&e, "LateFile1", "Quote.xlsx", b"xlsx");
    let d = e.c.draft_refresh_files(&d.draft_id, false).unwrap();
    assert_eq!(d.attachments[0].state, "ready");
    assert!(d.attachments[0].path.is_some());
    e.c.draft_send(&d.draft_id, SendOptions { undo_window_sec: Some(0), ..Default::default() }).unwrap();
}

#[test]
fn forward_over_the_size_limit_is_refused_at_send() {
    let e = env();
    let db = e.mail();
    let files = json!([{"__cls": "File", "id": "BigFile01", "aid": G, "filename": "scan.pdf", "size": 30_500_000u64, "contentType": "application/pdf", "messageId": "fb1"}]);
    insert_msg(&db, G, "tfb", "fb1", 1000, &[("Bob", "bob@ext.test")], &[("", G_ME)], &[], json!({"files": files}), Some("<p>scan</p>"));
    put_engine_file(&e, "BigFile01", "scan.pdf", b"%PDF-");
    let d = e.c.draft_create(reply_args(DraftKind::Forward, "tfb")).unwrap();
    assert_eq!(d.attachments.len(), 1, "the forward opens; the composer shows the limit");
    e.c.draft_update(&d.draft_id, DraftPatch { to: Some(vec![p("Dan", "dan@ext.test")]), ..Default::default() }).unwrap();
    let err = e.c.draft_send(&d.draft_id, SendOptions::default()).unwrap_err().to_string();
    assert_eq!(err, "These attachments total 31 MB. The limit is 25 MB, so remove some to send.");
}

#[test]
fn forward_offers_files_on_earlier_messages_and_adds_them_on_request() {
    let e = env();
    let db = e.mail();
    let f0 = json!([{"__cls": "File", "id": "InvOld001", "aid": G, "filename": "Invoice.pdf", "size": 3, "contentType": "application/pdf", "messageId": "fe0"}]);
    let f1 = json!([
        {"__cls": "File", "id": "InvNew001", "aid": G, "filename": "Invoice.pdf", "size": 5, "contentType": "application/pdf", "messageId": "fe1"},
        {"__cls": "File", "id": "Sheet0001", "aid": G, "filename": "Budget.xlsx", "size": 7, "contentType": "application/vnd.ms-excel", "messageId": "fe1"},
        {"__cls": "File", "id": "SigLogo01", "aid": G, "filename": "logo.png", "size": 16, "contentType": "image/png", "contentId": "logo@x", "messageId": "fe1"}
    ]);
    insert_msg(&db, G, "tfe", "fe0", 1000, &[("Bob", "bob@ext.test")], &[("", G_ME)], &[], json!({"files": f0}), Some("<p>v1</p>"));
    insert_msg(&db, G, "tfe", "fe1", 2000, &[("Bob", "bob@ext.test")], &[("", G_ME)], &[], json!({"files": f1}), Some(r#"<p>invoice attached</p><img src="cid:logo@x">"#));
    insert_msg(&db, G, "tfe", "fe2", 3000, &[("Ann", "ann@ext.test")], &[("", G_ME)], &[], json!({}), Some("<p>approved</p>"));
    for (id, n) in [("InvOld001", "Invoice.pdf"), ("InvNew001", "Invoice.pdf"), ("Sheet0001", "Budget.xlsx"), ("SigLogo01", "logo.png")] {
        put_engine_file(&e, id, n, b"data");
    }
    let d = e.c.draft_create(reply_args(DraftKind::Forward, "tfe")).unwrap();
    assert!(d.attachments.is_empty(), "never added silently");
    let ef = d.earlier_files.clone().expect("offered");
    assert_eq!(ef.count, 3);
    assert_eq!(ef.names, ["Invoice.pdf", "Invoice.pdf", "Budget.xlsx"]);
    assert_eq!(ef.size, 15, "two different files of one name both count; the signature logo is left out");
    let d = e.c.draft_add_thread_files(&d.draft_id).unwrap();
    assert_eq!(d.earlier_files, None);
    let names: Vec<_> = d.attachments.iter().map(|a| (a.filename.as_str(), a.size)).collect();
    assert_eq!(names, [("Invoice.pdf", 3), ("Invoice.pdf", 5), ("Budget.xlsx", 7)]);
    assert!(d.attachments.iter().all(|a| a.state == "ready" && a.content_id.is_none()));
    // Again: nothing doubles.
    let d = e.c.draft_add_thread_files(&d.draft_id).unwrap();
    assert_eq!(d.attachments.len(), 3);
    // Forwarding the message that has the files offers nothing more.
    let d = e.c.draft_create(DraftCreateArgs { message_id: Some("fe1".into()), ..reply_args(DraftKind::Forward, "tfe") }).unwrap();
    assert_eq!(d.earlier_files, None);
    assert_eq!(d.attachments.len(), 3);
}
