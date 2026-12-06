//! Workflow tests against a copy of tests/fixtures/db/small.db (Gmail + Microsoft 365, both
//! with a `Peregrine/Snoozed` category) and a fake engine that validates every task exactly
//! as the stdin writer would.

use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::Arc;

use parking_lot::Mutex;
use rusqlite::{Connection, params};
use serde_json::{Value, json};

use super::*;
use crate::appdb::{NewOutboxItem, OutboxState, SendMode};
use crate::compose::{AccountInfo, Compose, ComposeEvents};
use crate::engine::protocol::OutPacket;
use crate::types::{OutboxLateEvent, OutboxUpdateEvent, Provider, View};

const G: &str = "g7f3a9c1";
const M: &str = "m2e8b4d6";
const G_ME: &str = "alex@acme-workspace.test";
const M_ME: &str = "alex.rivera@contoso-corp.test";
const G_INBOX: &str = "9jAvXbNUiBKmyUZPyZACRwbrsgD2TkfZP7pxrQXVg";
const G_SNOOZED: &str = "2ui9PBuCFxiEBHCMQi5UGQK2rAca1WzbPev4RSiq9";
const M_INBOX: &str = "CbgEDaKqah3t2bv9kqyHJAp1UugictFgzV4M3oRmk";
const M_SNOOZED: &str = "FAv1bPNjbEJXzVZSJVqWKGef8xz7waF9TBMxLc9LS";
const M_ARCHIVE: &str = "GviKXYPnpMoZtgcngrbNmyRBGEi8qvbuJb229d47U";
const NOW: i64 = 2_000_000_000;

#[derive(Default)]
struct FakeEngine {
    not_ready: Mutex<HashSet<String>>,
    queued: Mutex<Vec<Value>>,
}

impl EngineQueue for FakeEngine {
    fn ready(&self, a: &str) -> bool {
        !self.not_ready.lock().contains(a)
    }
    fn queue(&self, task: Task) -> anyhow::Result<()> {
        let aid = task.aid.clone();
        let line = OutPacket::QueueTask { task }.to_line(&aid)?;
        let v: Value = serde_json::from_str(&line)?;
        // Also accepted by the UI-facing allowlist (tasks_queue).
        crate::engine::tasks::task_from_json(&v["task"]).map_err(anyhow::Error::msg)?;
        self.queued.lock().push(v["task"].clone());
        Ok(())
    }
}

impl FakeEngine {
    fn take(&self) -> Vec<Value> {
        std::mem::take(&mut *self.queued.lock())
    }
}

#[derive(Default)]
struct FakeEvents {
    returned: Mutex<Vec<SnoozeReturnedEvent>>,
    changed: Mutex<usize>,
}

impl WorkflowEvents for FakeEvents {
    fn returned(&self, ev: SnoozeReturnedEvent) {
        self.returned.lock().push(ev);
    }
    fn changed(&self) {
        *self.changed.lock() += 1;
    }
}

impl FakeEvents {
    fn take(&self) -> Vec<SnoozeReturnedEvent> {
        std::mem::take(&mut *self.returned.lock())
    }
}

#[derive(Default)]
struct FakeComposeEvents {
    late: Mutex<Vec<OutboxLateEvent>>,
}
impl ComposeEvents for FakeComposeEvents {
    fn outbox_update(&self, _ev: OutboxUpdateEvent) {}
    fn outbox_late(&self, ev: OutboxLateEvent) {
        self.late.lock().push(ev);
    }
}

struct FakeAccounts;
impl AccountsView for FakeAccounts {
    fn accounts(&self) -> Vec<AccountInfo> {
        vec![
            AccountInfo { id: G.into(), provider: Provider::Google, email: G_ME.into(), display_name: "Alex".into() },
            AccountInfo { id: M.into(), provider: Provider::Microsoft, email: M_ME.into(), display_name: "Alex".into() },
        ]
    }
}

struct Env {
    w: Arc<Workflow>,
    appdb: Arc<AppDb>,
    mail: Arc<Db>,
    engine: Arc<FakeEngine>,
    events: Arc<FakeEvents>,
    dir: tempfile::TempDir,
}

fn env() -> Env {
    let dir = tempfile::tempdir().unwrap();
    let repo = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..");
    std::fs::copy(repo.join("tests/fixtures/db/small.db"), dir.path().join("edgehill.db")).unwrap();
    let appdb = Arc::new(AppDb::open(&dir.path().join("peregrine.db")).unwrap());
    let mail = Arc::new(Db::new(dir.path().join("edgehill.db")));
    let engine = Arc::new(FakeEngine::default());
    let events = Arc::new(FakeEvents::default());
    let w = Workflow::new(appdb.clone(), mail.clone(), Arc::new(FakeAccounts), engine.clone(), events.clone());
    mail.set_pin_source(w.clone());
    // Both accounts have finished a sync pass (R16 is tested on its own).
    w.note_sync_state(G, SyncState::Idle);
    w.note_sync_state(M, SyncState::Idle);
    Env { w, appdb, mail, engine, events, dir }
}

impl Env {
    fn conn(&self) -> Connection {
        Connection::open(self.dir.path().join("edgehill.db")).unwrap()
    }
    fn one(&self, sql: &str) -> String {
        self.conn().query_row(sql, [], |r| r.get(0)).unwrap()
    }
    /// Oldest thread in the account's inbox (so a lift to the top is visible).
    fn inbox_thread(&self, inbox: &str) -> String {
        self.one(&format!(
            "SELECT id FROM ThreadCategory WHERE value = '{inbox}' ORDER BY lastMessageReceivedTimestamp ASC LIMIT 1"
        ))
    }
    fn insert_msg(&self, acct: &str, thread: &str, id: &str, date: i64, from: &str, draft: bool) {
        self.insert_msg_with(acct, thread, id, date, from, draft, json!({}));
    }
    /// `extra` is merged into the Message JSON (subject, hPrec, extraHeaders, …).
    #[allow(clippy::too_many_arguments)]
    fn insert_msg_with(&self, acct: &str, thread: &str, id: &str, date: i64, from: &str, draft: bool, extra: Value) {
        let mut data = json!({"id": id, "aid": acct, "hMsgId": format!("{id}@x.test"), "date": date, "threadId": thread,
            "from": [{"name": "", "email": from}], "to": [], "cc": [], "bcc": [], "draft": draft});
        for (k, v) in extra.as_object().unwrap() {
            data[k] = v.clone();
        }
        self.conn()
            .execute(
                "INSERT INTO Message (id, accountId, data, headerMessageId, subject, date, draft, unread, starred, threadId)
                 VALUES (?1, ?2, ?3, ?4, 's', ?5, ?6, 1, 0, ?7)",
                params![id, acct, data.to_string(), format!("{id}@x.test"), date, draft as i64, thread],
            )
            .unwrap();
    }
    fn changed(&self, acct: &str, ids: &[&str]) -> MailChangedEvent {
        MailChangedEvent {
            account_id: acct.into(),
            classes: vec!["Message".into()],
            thread_ids: vec![],
            message_ids: ids.iter().map(|s| s.to_string()).collect(),
        }
    }
    fn inbox_ids(&self) -> Vec<String> {
        self.mail
            .threads_page(&View::Role { role: "inbox".into() }, 0, 500, &[])
            .unwrap()
            .rows
            .into_iter()
            .map(|r| r.id)
            .collect()
    }
}

fn target(acct: &str, thread: &str) -> SnoozeTarget {
    SnoozeTarget { account_id: acct.into(), thread_id: thread.into() }
}

fn ids(v: &Value, key: &str) -> Vec<String> {
    v[key].as_array().unwrap().iter().map(|x| x["id"].as_str().map(String::from).unwrap_or_else(|| x.as_str().unwrap().to_string())).collect()
}

#[test]
fn snooze_task_shapes_per_provider() {
    let e = env();
    let gt = e.inbox_thread(G_INBOX);
    let mt = e.inbox_thread(M_INBOX);
    let v = e.w.snooze_set(&[target(G, &gt), target(M, &mt)], NOW + 3600, NOW).unwrap();
    assert_eq!(v.len(), 2);
    assert!(!v[0].subject.is_empty());
    let tasks = e.engine.take();
    assert_eq!(tasks.len(), 2);

    // Gmail: +Peregrine/Snoozed −INBOX labels, thread-scoped.
    let g = &tasks[0];
    assert_eq!(g["__cls"], "ChangeLabelsTask");
    assert_eq!(g["aid"], G);
    assert_eq!(g["threadIds"], json!([gt]));
    assert_eq!(ids(g, "labelsToAdd"), [G_SNOOZED]);
    assert_eq!(g["labelsToAdd"][0]["role"], "snoozed");
    assert_eq!(ids(g, "labelsToRemove"), [G_INBOX]);
    assert!(g.get("messageIds").is_none());

    // Microsoft 365: ChangeFolderTask to the Snoozed folder, from the thread's inbox copy.
    let m = &tasks[1];
    assert_eq!(m["__cls"], "ChangeFolderTask");
    assert_eq!(m["folder"]["id"], M_SNOOZED);
    assert_eq!(m["folder"]["__cls"], "Folder");
    let src = ids(m, "sourceFolderIds");
    assert!(src.contains(&M_INBOX.to_string()), "{src:?}");
    assert!(!src.contains(&M_SNOOZED.to_string()));

    // Listed (SNZ-6), original placement recorded.
    let list = e.w.snoozes_list().unwrap();
    assert_eq!(list.len(), 2);
    let s = e.appdb.snooze_active_for_thread(G, &gt).unwrap().unwrap();
    assert!(s.original_label_ids.contains(&G_INBOX.to_string()));

    // Re-snooze only changes the time (no second move); edit too.
    let again = e.w.snooze_set(&[target(G, &gt)], NOW + 7200, NOW).unwrap();
    assert_eq!(again[0].id, s.id);
    assert!(e.engine.take().is_empty());
    assert_eq!(e.w.snooze_edit(&s.id, NOW + 60, NOW).unwrap().until, NOW + 60);
    assert!(matches!(e.w.snooze_edit(&s.id, NOW - 1, NOW), Err(WorkflowError::Invalid(_))));

    // Errors: past time, unknown thread, account without a Snoozed folder.
    assert!(matches!(e.w.snooze_set(&[target(G, &gt)], NOW, NOW), Err(WorkflowError::Invalid(_))));
    assert!(matches!(e.w.snooze_set(&[target(G, "t:nope")], NOW + 9, NOW), Err(WorkflowError::NotFound(_))));
    e.conn().execute("UPDATE Folder SET role = '' WHERE id = ?1", [M_SNOOZED]).unwrap();
    let other = e.one(&format!("SELECT id FROM ThreadCategory WHERE value = '{M_INBOX}' ORDER BY lastMessageReceivedTimestamp DESC LIMIT 1"));
    assert!(matches!(e.w.snooze_set(&[target(M, &other)], NOW + 9, NOW), Err(WorkflowError::Unavailable(_))));
    assert!(e.engine.take().is_empty());
}

#[test]
fn returns_at_due_time_to_the_top_of_the_inbox() {
    let e = env();
    let gt = e.inbox_thread(G_INBOX);
    let mt = e.inbox_thread(M_INBOX);
    e.w.snooze_set(&[target(G, &gt)], NOW + 100, NOW).unwrap();
    e.w.snooze_set(&[target(M, &mt)], NOW + 200, NOW).unwrap();
    e.engine.take();
    assert_eq!(e.appdb.next_due_at().unwrap(), Some(NOW + 100));

    e.w.tick(NOW + 99);
    assert!(e.engine.take().is_empty() && e.events.take().is_empty());

    // Overdue after sleep / restart: both come back in one pass (SNZ-3).
    e.w.tick(NOW + 500);
    let tasks = e.engine.take();
    assert_eq!(tasks.len(), 2);
    let g = tasks.iter().find(|t| t["aid"] == G).unwrap();
    assert_eq!(g["__cls"], "ChangeLabelsTask");
    assert_eq!(ids(g, "labelsToAdd"), [G_INBOX]);
    assert_eq!(ids(g, "labelsToRemove"), [G_SNOOZED]);
    let m = tasks.iter().find(|t| t["aid"] == M).unwrap();
    assert_eq!(m["__cls"], "ChangeFolderTask");
    assert_eq!(m["folder"]["id"], M_INBOX);
    assert_eq!(ids(m, "sourceFolderIds"), [M_SNOOZED]);

    let ev = e.events.take();
    assert_eq!(ev.len(), 1);
    assert_eq!(ev[0].thread_ids.len(), 2);
    assert!(ev[0].items.iter().all(|i| i.reason == REASON_SNOOZE && i.returned_at == NOW + 500));
    assert!(e.appdb.snooze_list_active().unwrap().is_empty());
    assert_eq!(e.appdb.next_due_at().unwrap(), None);
    assert_eq!(e.w.returned_list().len(), 2);

    // "Returned" lifts both to the top of the unified inbox.
    let top: HashSet<String> = e.inbox_ids().into_iter().take(2).collect();
    assert_eq!(top, HashSet::from([gt.clone(), mt.clone()]));
    e.w.returned_clear(&[gt.clone(), mt.clone()]).unwrap();
    assert!(e.w.returned_list().is_empty());
    assert!(!e.inbox_ids().iter().take(2).any(|t| *t == gt));
}

#[test]
fn cancel_moves_back_without_badge() {
    let e = env();
    let mt = e.inbox_thread(M_INBOX);
    e.w.snooze_set(&[target(M, &mt)], NOW + 100, NOW).unwrap();
    e.engine.take();
    e.w.snooze_cancel(&[mt.clone()], NOW + 1).unwrap();
    let t = e.engine.take();
    assert_eq!(t.len(), 1);
    assert_eq!(t[0]["folder"]["id"], M_INBOX);
    assert!(e.w.returned_list().is_empty());
    assert!(e.appdb.snooze_list_active().unwrap().is_empty());
}

#[test]
fn reply_from_someone_else_returns_early() {
    let e = env();
    let gt = e.inbox_thread(G_INBOX);
    e.w.snooze_set(&[target(G, &gt)], NOW + 86_400, NOW).unwrap();
    e.engine.take();

    // Own message, a draft, an old message, and another thread: nothing happens.
    e.insert_msg(G, &gt, "m-own", NOW + 10, G_ME, false);
    e.insert_msg(G, &gt, "m-draft", NOW + 10, "bob@x.test", true);
    e.insert_msg(G, &gt, "m-old", NOW - 10, "bob@x.test", false);
    e.w.on_mail_changed(&e.changed(G, &["m-own", "m-draft", "m-old"]), NOW + 20);
    assert!(e.engine.take().is_empty());
    assert_eq!(e.appdb.snooze_list_active().unwrap().len(), 1);

    e.insert_msg(G, &gt, "m-reply", NOW + 30, "Bob@X.test", false);
    e.w.on_mail_changed(&e.changed(G, &["m-reply"]), NOW + 40);
    let t = e.engine.take();
    assert_eq!(t.len(), 1);
    assert_eq!(ids(&t[0], "labelsToAdd"), [G_INBOX]);
    let ev = e.events.take();
    assert_eq!(ev[0].items[0].reason, REASON_REPLY);
    assert!(e.appdb.snooze_list_active().unwrap().is_empty());
}

#[test]
fn reply_while_app_was_closed_is_found_at_launch() {
    let e = env();
    let mt = e.inbox_thread(M_INBOX);
    e.w.snooze_set(&[target(M, &mt)], NOW + 86_400, NOW).unwrap();
    e.engine.take();
    e.insert_msg(M, &mt, "m-r", NOW + 5, "carol@x.test", false);
    e.w.startup(NOW + 60);
    assert_eq!(e.engine.take().len(), 1);
    assert_eq!(e.events.take()[0].items[0].reason, REASON_REPLY);
}

#[test]
fn tasks_wait_for_the_engine_and_due_items_never_spin() {
    let e = env();
    let gt = e.inbox_thread(G_INBOX);
    e.engine.not_ready.lock().insert(G.into());
    e.w.snooze_set(&[target(G, &gt)], NOW + 10, NOW).unwrap();
    assert!(e.engine.take().is_empty());
    e.w.tick(NOW + 20); // due while the engine is down: woken now, move waits
    assert!(e.engine.take().is_empty());
    assert_eq!(e.appdb.next_due_at().unwrap(), None);
    assert_eq!(e.events.take().len(), 1);
    e.engine.not_ready.lock().clear();
    e.w.tick(NOW + 30);
    let t = e.engine.take();
    assert_eq!(t.len(), 2, "snooze then unsnooze, in order");
    assert_eq!(ids(&t[0], "labelsToAdd"), [G_SNOOZED]);
    assert_eq!(ids(&t[1], "labelsToAdd"), [G_INBOX]);
}

#[test]
fn follow_up_cancels_on_reply_and_fires_otherwise() {
    let e = env();
    // Gmail thread outside the inbox (All Mail only).
    let gt = e.one(&format!(
        "SELECT id FROM Thread WHERE accountId = '{G}' AND id NOT IN (SELECT id FROM ThreadCategory WHERE value = '{G_INBOX}') LIMIT 1"
    ));
    let other = e.one(&format!(
        "SELECT id FROM Thread WHERE accountId = '{G}' AND id NOT IN (SELECT id FROM ThreadCategory WHERE value = '{G_INBOX}') AND id != '{gt}' LIMIT 1"
    ));
    let f = e.w.follow_up_set(G, &gt, NOW + 3 * 86_400, true, NOW).unwrap();
    assert_eq!(f.due, NOW + 3 * 86_400);
    e.w.follow_up_set(G, &other, NOW + 2 * 86_400, true, NOW).unwrap();
    assert!(matches!(e.w.follow_up_set(G, &gt, NOW, true, NOW), Err(WorkflowError::Invalid(_))));
    assert_eq!(e.w.follow_ups_list().unwrap().len(), 2);

    // Someone else replies on `other`: the reminder cancels itself.
    e.insert_msg(G, &other, "fu-r", NOW + 100, "dana@x.test", false);
    e.w.on_mail_changed(&e.changed(G, &["fu-r"]), NOW + 110);
    assert_eq!(e.w.follow_ups_list().unwrap().len(), 1);

    // My own follow-up message does not count; at the due time the thread resurfaces.
    e.insert_msg(G, &gt, "fu-own", NOW + 200, G_ME, false);
    e.w.on_mail_changed(&e.changed(G, &["fu-own"]), NOW + 210);
    e.w.tick(NOW + 3 * 86_400);
    let t = e.engine.take();
    assert_eq!(t.len(), 1);
    assert_eq!(t[0]["__cls"], "ChangeLabelsTask");
    assert_eq!(ids(&t[0], "labelsToAdd"), [G_INBOX]);
    assert!(t[0]["labelsToRemove"].as_array().unwrap().is_empty());
    let ev = e.events.take();
    assert_eq!(ev[0].items[0].reason, REASON_FOLLOW_UP);
    assert!(e.w.follow_ups_list().unwrap().is_empty());
    assert_eq!(e.appdb.next_due_at().unwrap(), None);
}

/// SNZ-5: an out-of-office auto-reply or a bounce joining the thread is not a reply.
#[test]
fn follow_up_survives_auto_replies_and_bounces() {
    let e = env();
    let gt = e.one(&format!(
        "SELECT id FROM Thread WHERE accountId = '{G}' AND id NOT IN (SELECT id FROM ThreadCategory WHERE value = '{G_INBOX}') LIMIT 1"
    ));
    e.w.follow_up_set(G, &gt, NOW + 2 * 86_400, true, NOW).unwrap();
    // Exchange-style OOO (Auto-Submitted header), a Gmail bounce, a Precedence auto_reply,
    // and a subject-only OOO.
    e.insert_msg_with(G, &gt, "ooo", NOW + 10, "erin@x.test", false,
        json!({"subject": "Automatic reply: Budget", "extraHeaders": {"Auto-Submitted": "auto-replied"}}));
    e.insert_msg_with(G, &gt, "dsn", NOW + 20, "mailer-daemon@googlemail.com", false,
        json!({"subject": "Delivery Status Notification (Failure)"}));
    e.insert_msg_with(G, &gt, "prec", NOW + 30, "frank@x.test", false, json!({"subject": "Re: Budget", "hPrec": "auto_reply"}));
    e.insert_msg_with(G, &gt, "ooo2", NOW + 40, "gail@x.test", false, json!({"subject": "Out of Office: Budget"}));
    e.w.on_mail_changed(&e.changed(G, &["ooo", "dsn", "prec", "ooo2"]), NOW + 50);
    assert_eq!(e.w.follow_ups_list().unwrap().len(), 1, "automated mail must not cancel the follow-up");
    // still not cancelled at the due time: the thread resurfaces
    e.w.tick(NOW + 2 * 86_400);
    assert_eq!(e.engine.take().len(), 1);
    assert_eq!(e.events.take()[0].items[0].reason, REASON_FOLLOW_UP);
}

#[test]
fn a_real_reply_after_an_auto_reply_still_cancels() {
    let e = env();
    let mt = e.inbox_thread(M_INBOX);
    e.w.follow_up_set(M, &mt, NOW + 1 * 86_400, true, NOW).unwrap();
    e.insert_msg_with(M, &mt, "ooo", NOW + 10, "erin@x.test", false, json!({"subject": "Automatic reply: hi", "extraHeaders": {"X-Autoreply": "yes"}}));
    e.w.on_mail_changed(&e.changed(M, &["ooo"]), NOW + 20);
    assert_eq!(e.w.follow_ups_list().unwrap().len(), 1);
    e.insert_msg_with(M, &mt, "human", NOW + 30, "erin@x.test", false, json!({"subject": "Re: hi", "extraHeaders": {"Auto-Submitted": "no"}}));
    e.w.on_mail_changed(&e.changed(M, &["human"]), NOW + 40);
    assert!(e.w.follow_ups_list().unwrap().is_empty());
}

#[test]
fn automated_message_detection() {
    use super::moves::is_automated;
    let none = serde_json::Map::new();
    let hdr = |k: &str, v: &str| {
        let mut m = serde_json::Map::new();
        m.insert(k.into(), json!(v));
        m
    };
    let from = |e: &str| vec![e.to_string()];
    assert!(!is_automated(&from("dana@x.test"), "Re: budget", None, &none));
    assert!(is_automated(&from("dana@x.test"), "Re: budget", None, &hdr("auto-submitted", "auto-replied")));
    assert!(!is_automated(&from("dana@x.test"), "Re: budget", None, &hdr("Auto-Submitted", "no")));
    assert!(is_automated(&from("dana@x.test"), "Re: budget", Some("bulk"), &none));
    assert!(is_automated(&from("postmaster@x.test"), "x", None, &none));
    assert!(is_automated(&from("mailer-daemon@googlemail.com"), "x", None, &none));
    assert!(is_automated(&from("dana@x.test"), "Undeliverable: budget", None, &none));
    assert!(is_automated(&from("dana@x.test"), "x", None, &hdr("Content-Type", "multipart/report; report-type=delivery-status; boundary=b")));
    assert!(!is_automated(&from("dana@x.test"), "Automation ideas", None, &none));
}

#[test]
fn follow_up_reply_found_at_due_time_resolves_without_resurfacing() {
    let e = env();
    let mt = e.inbox_thread(M_INBOX);
    e.w.follow_up_set(M, &mt, NOW + 1 * 86_400, true, NOW).unwrap();
    e.insert_msg(M, &mt, "late-r", NOW + 50, "erin@x.test", false); // missed by mail:changed
    e.w.tick(NOW + 86_400);
    assert!(e.engine.take().is_empty());
    assert!(e.events.take().is_empty());
    assert!(e.w.follow_ups_list().unwrap().is_empty());
}

#[test]
fn follow_up_on_microsoft_moves_from_archive_or_lifts_locally() {
    let e = env();
    let archived = e.one(&format!(
        "SELECT id FROM Thread WHERE accountId = '{M}' AND json_extract(data, '$.folders[0].role') = 'archive' LIMIT 1"
    ));
    // A new message nobody answered: its only copy is in Sent Items.
    let sent_only = "t:sentonly".to_string();
    let data = json!({"subject": "Proposal", "lmrt": 1, "folders": [{"__cls": "Folder", "id": "4U8gzi1hoQwP2DnnU5iARBo9t8K4X5bUX4tz7h64B", "path": "Sent Items", "role": "sent"}], "labels": []});
    e.conn()
        .execute("INSERT INTO Thread (id, accountId, subject, data) VALUES (?1, ?2, 'Proposal', ?3)", params![sent_only, M, data.to_string()])
        .unwrap();
    e.w.follow_up_set(M, &archived, NOW + 1 * 86_400, true, NOW).unwrap();
    e.w.follow_up_set(M, &sent_only, NOW + 1 * 86_400, true, NOW).unwrap();
    e.w.tick(NOW + 86_400);
    let t = e.engine.take();
    assert_eq!(t.len(), 1, "only the archived thread has a copy to move");
    assert_eq!(t[0]["__cls"], "ChangeFolderTask");
    assert_eq!(t[0]["folder"]["id"], M_INBOX);
    assert_eq!(ids(&t[0], "sourceFolderIds"), [M_ARCHIVE]);
    // The sent-only thread is injected into the unified inbox locally, at the top.
    let pins = e.w.inbox_pins();
    assert!(pins[&sent_only].inject && !pins[&archived].inject);
    let top = e.inbox_ids();
    assert!(top.iter().take(2).any(|t| *t == sent_only), "{:?}", &top[..3]);
}

/// The shared scheduler: compose's pass runs the workflow hook; due times of sends, snoozes
/// and follow-ups all arm the same `next_due_at`.
#[test]
fn one_scheduler_for_sends_snoozes_and_follow_ups() {
    let e = env();
    let compose = Compose::new(
        e.appdb.clone(),
        e.mail.clone(),
        Arc::new(FakeAccounts),
        e.engine.clone(),
        Arc::new(FakeComposeEvents::default()),
        e.dir.path().join("files"),
    );
    let w = e.w.clone();
    compose.set_tick_hook(Arc::new(move |now| w.tick(now)));
    let gt = e.inbox_thread(G_INBOX);
    let now = crate::appdb::now_unix();
    e.appdb
        .outbox_create(
            NewOutboxItem {
                account_id: G.into(),
                header_message_id: "s@x".into(),
                draft: json!({}),
                attachments: vec![],
                mode: SendMode::At { at: now + 300 },
            },
            now,
        )
        .unwrap();
    e.w.follow_up_set(G, &gt, now + 1 * 86_400, true, now).unwrap();
    assert_eq!(e.appdb.next_due_at().unwrap(), Some(now + 300));
    e.w.snooze_set(&[target(G, &gt)], now + 100, now).unwrap();
    assert_eq!(e.appdb.next_due_at().unwrap(), Some(now + 100), "earliest of all three");
    e.engine.take();

    compose.tick(now + 150);
    assert_eq!(e.events.take().len(), 1, "snooze returned through compose's pass");
    assert_eq!(e.appdb.next_due_at().unwrap(), Some(now + 300));
}

#[test]
fn late_scheduled_sends_are_held_past_the_threshold() {
    let e = env();
    let events = Arc::new(FakeComposeEvents::default());
    let compose = Compose::new(
        e.appdb.clone(),
        e.mail.clone(),
        Arc::new(FakeAccounts),
        e.engine.clone(),
        events.clone(),
        e.dir.path().join("files"),
    );
    e.engine.not_ready.lock().insert(G.into()); // keep released rows in `queued`
    let mk = |h: &str, at: i64| {
        e.appdb
            .outbox_create(
                NewOutboxItem {
                    account_id: G.into(),
                    header_message_id: h.into(),
                    draft: json!({}),
                    attachments: vec![],
                    mode: SendMode::At { at },
                },
                NOW - 10_000,
            )
            .unwrap()
    };
    let on_time = mk("a@x", NOW - 59 * 60); // 59 min late: sends (SND-5)
    let late = mk("b@x", NOW - 61 * 60); // 61 min late: held, user asked
    let undo = e
        .appdb
        .outbox_create(
            NewOutboxItem {
                account_id: G.into(),
                header_message_id: "c@x".into(),
                draft: json!({}),
                attachments: vec![],
                mode: SendMode::UndoWindow { until: NOW - 5 * 3600 },
            },
            NOW - 10_000,
        )
        .unwrap();
    compose.tick(NOW);
    assert_eq!(e.appdb.outbox_get(&on_time.id).unwrap().state, OutboxState::Queued);
    assert_eq!(e.appdb.outbox_get(&undo.id).unwrap().state, OutboxState::Queued, "undo-window holds always go");
    let held = e.appdb.outbox_get(&late.id).unwrap();
    assert_eq!((held.state, held.send_at), (OutboxState::Scheduled, None));
    let ev = events.late.lock().clone();
    assert_eq!(ev.len(), 1);
    assert_eq!((ev[0].outbox_id.as_str(), ev[0].send_at, ev[0].late_by_sec), (late.id.as_str(), NOW - 61 * 60, 61 * 60));
    assert_eq!(e.appdb.next_due_at().unwrap(), None, "a held send arms no timer");
    let v = compose.outbox_list().unwrap();
    let hv = v.iter().find(|i| i.id == late.id).unwrap();
    assert!(hv.needs_confirmation);
    assert_eq!(hv.late_send_at, Some(NOW - 61 * 60));
    compose.tick(NOW + 5);
    assert_eq!(events.late.lock().len(), 1, "asked once");

    // The user answers "send anyway".
    let sent = compose.outbox_send_now(&late.id).unwrap();
    assert_eq!(sent.state, "queued");
    assert!(!sent.needs_confirmation);

    // Threshold is a setting (minutes).
    e.appdb.setting_set(crate::compose::LATE_THRESHOLD_KEY, &5).unwrap();
    let late2 = mk("d@x", crate::appdb::now_unix() - 6 * 60);
    compose.tick(crate::appdb::now_unix());
    assert_eq!(e.appdb.outbox_get(&late2.id).unwrap().send_at, None);
    let r = compose.outbox_reschedule(&late2.id, crate::appdb::now_unix() + 600).unwrap();
    assert!(!r.needs_confirmation && r.send_at.is_some());
}

// ---- 0.2.11: Remind (docs/m1-design.md "Send later and Remind") ------------------------------

fn outside_inbox(e: &Env, acct: &str, inbox: &str, n: usize) -> String {
    e.one(&format!(
        "SELECT id FROM Thread WHERE accountId = '{acct}' AND id NOT IN (SELECT id FROM ThreadCategory WHERE value = '{inbox}') ORDER BY id LIMIT 1 OFFSET {n}"
    ))
}

fn start(e: &Env, acct: &str, thread: &str, due: i64, if_no_reply: bool, hmid: Option<&str>) -> crate::appdb::FollowUp {
    e.appdb
        .follow_up_start(
            NewFollowUp {
                account_id: acct,
                thread_id: thread,
                due,
                cancel_on_reply: if_no_reply,
                sent_message_id: None,
                sent_hmid: hmid,
                sent_at: Some(NOW),
            },
            NOW,
        )
        .unwrap()
}

/// E3: follow_up_set takes a due time and a mode, and refuses a time that has passed.
#[test]
fn follow_up_set_takes_a_time_and_a_mode() {
    let e = env();
    let gt = outside_inbox(&e, G, G_INBOX, 0);
    assert!(matches!(e.w.follow_up_set(G, &gt, NOW - 1, true, NOW), Err(WorkflowError::Invalid(_))));
    assert!(matches!(e.w.follow_up_set(G, &gt, NOW + 400 * 86_400, true, NOW), Err(WorkflowError::Invalid(_))));
    let v = e.w.follow_up_set(G, &gt, NOW + 7200, false, NOW).unwrap();
    assert_eq!((v.due, v.cancel_on_reply), (NOW + 7200, false));
    let l = e.w.follow_ups_list().unwrap();
    assert_eq!(l.len(), 1);
    assert!(!l[0].cancel_on_reply);
    assert!(l[0].sent_at.is_some());
    // A new time replaces it (one active per thread).
    e.w.follow_up_set(G, &gt, NOW + 9000, true, NOW).unwrap();
    let l = e.w.follow_ups_list().unwrap();
    assert_eq!((l.len(), l[0].due, l[0].cancel_on_reply), (1, NOW + 9000, true));
}

/// Review fix: a reminder set on a thread where someone already answered my last message
/// counts replies from now on, so it fires (instead of resolving as replied at once).
#[test]
fn reminder_on_an_already_answered_thread_counts_replies_from_now() {
    let e = env();
    let gt = outside_inbox(&e, G, G_INBOX, 0);
    e.insert_msg(G, &gt, "mine-1", NOW - 3 * 86_400, G_ME, false);
    e.insert_msg(G, &gt, "theirs-1", NOW - 2 * 86_400, "dana@x.test", false);
    e.w.follow_up_set(G, &gt, NOW + 3600, true, NOW).unwrap();
    e.w.note_sync_state(G, SyncState::Idle);
    e.w.on_mail_changed(&e.changed(G, &["theirs-1"]), NOW + 10);
    assert_eq!(e.w.follow_ups_list().unwrap().len(), 1, "the old answer does not cancel it");
    e.w.tick(NOW + 3600);
    let ev = e.events.take();
    assert_eq!(ev.len(), 1, "it fires");
    // A reply after the reminder was set still cancels a new one.
    e.w.follow_up_set(G, &gt, NOW + 7200, true, NOW + 3700).unwrap();
    e.insert_msg(G, &gt, "theirs-2", NOW + 3800, "dana@x.test", false);
    e.w.on_mail_changed(&e.changed(G, &["theirs-2"]), NOW + 3810);
    e.w.tick(NOW + 7200);
    assert!(e.events.take().is_empty());
    assert!(e.w.follow_ups_list().unwrap().is_empty(), "resolved as replied");
}

/// "Regardless": a reply does not cancel it; it fires at its time.
#[test]
fn regardless_reminder_fires_even_after_a_reply() {
    let e = env();
    let gt = outside_inbox(&e, G, G_INBOX, 0);
    e.w.follow_up_set(G, &gt, NOW + 3600, false, NOW).unwrap();
    e.insert_msg(G, &gt, "rg-r", NOW + 100, "dana@x.test", false);
    e.w.on_mail_changed(&e.changed(G, &["rg-r"]), NOW + 110);
    assert_eq!(e.w.follow_ups_list().unwrap().len(), 1);
    e.w.tick(NOW + 3600);
    let ev = e.events.take();
    assert_eq!(ev[0].items[0].reason, REASON_FOLLOW_UP);
    // Nothing of mine in the thread: the marker says "Reminder", not "No reply · sent …".
    assert_eq!((ev[0].items[0].sent_at, ev[0].items[0].sent_by_me), (None, false));
}

/// D3 clause 5 (G4): a reply that lands on another account, naming the sent message in
/// In-Reply-To, cancels the reminder; so does one found at fire time through References.
#[test]
fn a_reply_on_another_account_cancels_the_reminder() {
    let e = env();
    let gt = outside_inbox(&e, G, G_INBOX, 0);
    start(&e, G, &gt, NOW + 86_400, true, Some("orig-1@acme-workspace.test"));
    // Dana answers to the Microsoft address (she had both); the reply carries In-Reply-To.
    let mt = e.inbox_thread(M_INBOX);
    e.insert_msg_with(M, &mt, "x-acct", NOW + 50, "dana@x.test", false, json!({"rthMsgId": "orig-1@acme-workspace.test"}));
    e.w.on_mail_changed(&e.changed(M, &["x-acct"]), NOW + 60);
    assert!(e.w.follow_ups_list().unwrap().is_empty(), "cancelled by a reply on the other account");

    // Missed by mail:changed; found at fire time through the engine's ThreadReference.
    let gt2 = outside_inbox(&e, G, G_INBOX, 1);
    start(&e, G, &gt2, NOW + 86_400, true, Some("orig-2@acme-workspace.test"));
    let mt2 = "t:m-other";
    e.conn()
        .execute("INSERT INTO ThreadReference (threadId, accountId, headerMessageId) VALUES (?1, ?2, ?3)", params![mt2, M, "orig-2@acme-workspace.test"])
        .unwrap();
    e.insert_msg(M, mt2, "x-acct2", NOW + 70, "erin@x.test", false);
    // My own message on the other account does not count.
    let gt3 = outside_inbox(&e, G, G_INBOX, 2);
    start(&e, G, &gt3, NOW + 86_400, true, Some("orig-3@acme-workspace.test"));
    e.conn()
        .execute("INSERT INTO ThreadReference (threadId, accountId, headerMessageId) VALUES ('t:m3', ?1, 'orig-3@acme-workspace.test')", params![M])
        .unwrap();
    e.insert_msg(M, "t:m3", "x-own", NOW + 80, M_ME, false);
    e.w.tick(NOW + 86_400);
    let ev = e.events.take();
    let back: Vec<&str> = ev.iter().flat_map(|x| x.items.iter().map(|i| i.thread_id.as_str())).collect();
    assert_eq!(back, [gt3.as_str()], "only the one nobody answered returns");
}

/// R16 (G8): a due reminder waits for its account's sync pass; an Idle state releases it at
/// once; without one it fires after 30 minutes of app time, marked unchecked.
#[test]
fn due_reminder_waits_for_a_sync_pass() {
    let e = env();
    let gt = outside_inbox(&e, G, G_INBOX, 0);
    let due = NOW + 3600;
    e.w.follow_up_set(G, &gt, due, true, NOW).unwrap();
    // Relaunch: the account has not synced yet.
    e.w.note_sync_state(G, SyncState::Starting);
    e.w.tick(due);
    assert!(e.events.take().is_empty(), "waits for the sync");
    assert_eq!(e.appdb.next_due_at().unwrap(), Some(due + SYNC_RECHECK_SECS), "re-armed, no spin");
    // The sync pass brings the reply that was on the server.
    e.insert_msg(G, &gt, "srv-r", NOW + 500, "dana@x.test", false);
    e.w.note_sync_state(G, SyncState::Idle);
    assert_eq!(e.appdb.next_due_at().unwrap(), Some(due), "released by the sync pass");
    e.w.tick(due + 5);
    assert!(e.events.take().is_empty());
    assert!(e.w.follow_ups_list().unwrap().is_empty(), "resolved as replied");

    // No sync within 30 minutes: it fires anyway, marked "couldn't check for replies".
    let gt2 = outside_inbox(&e, G, G_INBOX, 1);
    e.w.follow_up_set(G, &gt2, due, true, NOW).unwrap();
    e.w.on_wake();
    let mut t = due;
    while t < due + SYNC_WAIT_MAX_SECS {
        e.w.tick(t);
        assert!(e.events.take().is_empty(), "still waiting at {}", t - due);
        t = e.appdb.next_due_at().unwrap().unwrap();
    }
    e.w.tick(t);
    let ev = e.events.take();
    assert_eq!(ev.len(), 1);
    assert!(ev[0].items[0].unchecked);
    assert!(e.w.returned_list().iter().any(|r| r.thread_id == gt2 && r.unchecked));

    // A sleep is seen by the pass itself (wall clock ahead of the sleep-excluding clock), so a
    // reminder due during the sleep waits for a fresh sync even before the wake hook runs.
    e.w.note_sync_state(G, SyncState::Idle);
    let gt4 = outside_inbox(&e, G, G_INBOX, 3);
    let due4 = t + 7200;
    e.w.follow_up_set(G, &gt4, due4, true, NOW).unwrap();
    let (wall, mono) = (std::time::SystemTime::now(), std::time::Instant::now());
    e.w.detect_sleep(wall, mono);
    e.w.detect_sleep(wall + std::time::Duration::from_secs(9 * 3600), mono + std::time::Duration::from_secs(2));
    e.w.tick(due4 + 60);
    assert!(e.events.take().is_empty(), "waits for the post-wake sync");
    // The account syncs; the late wake hook does not undo that.
    e.w.note_sync_state(G, SyncState::Idle);
    e.w.on_wake();
    e.w.tick(due4 + 70);
    let ev = e.events.take();
    assert_eq!(ev.len(), 1);
    assert!(!ev[0].items[0].unchecked, "checked after the sync pass");

    // "Regardless" reminders do not wait: there is no reply to check.
    let gt3 = outside_inbox(&e, G, G_INBOX, 2);
    e.w.follow_up_set(G, &gt3, due, false, NOW).unwrap();
    e.w.note_sync_state(G, SyncState::Starting);
    e.w.tick(due);
    assert_eq!(e.events.take().len(), 1);
}

// Think later (docs/focus-mode.md §5), with the helpers above.
#[path = "thinklater_tests.rs"]
mod thinklater_tests;

// Remind me (docs/remind-me.md), with the helpers above.
#[path = "remind_tests.rs"]
mod remind_tests;
