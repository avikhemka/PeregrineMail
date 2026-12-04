use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::Arc;

use rusqlite::{Connection, params};
use serde_json::{Value, json};

use super::*;

const ME: &str = "alex@acme-workspace.test";
const NOW: i64 = 1_796_000_000;
const D: i64 = 86_400;

struct T {
    dir: tempfile::TempDir,
}

impl T {
    fn new() -> T {
        let dir = tempfile::tempdir().unwrap();
        let repo = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..");
        std::fs::copy(repo.join("tests/fixtures/db/small.db"), dir.path().join("edgehill.db")).unwrap();
        let c = Connection::open(dir.path().join("edgehill.db")).unwrap();
        // Start from an empty mailbox: only what each test inserts counts.
        c.execute("DELETE FROM Message", []).unwrap();
        T { dir }
    }
    fn conn(&self) -> Connection {
        Connection::open(self.dir.path().join("edgehill.db")).unwrap()
    }
    fn path(&self) -> PathBuf {
        self.dir.path().join("edgehill.db")
    }
}

fn ps(l: &[(&str, &str)]) -> Value {
    Value::Array(l.iter().map(|(n, e)| json!({"name": n, "email": e})).collect())
}

#[allow(clippy::too_many_arguments)]
fn msg(c: &Connection, id: &str, thread: &str, subject: &str, date: i64, from: (&str, &str), to: &[(&str, &str)], extra: Value) {
    let mut data = json!({
        "id": id, "aid": "g7f3a9c1", "hMsgId": format!("<{id}@x.test>"), "subject": subject, "date": date,
        "threadId": thread, "from": ps(&[from]), "to": ps(to), "cc": [], "bcc": [], "draft": false,
        "labels": [], "folders": {}
    });
    for (k, v) in extra.as_object().unwrap() {
        data[k] = v.clone();
    }
    c.execute(
        "INSERT INTO Message (id, accountId, data, headerMessageId, subject, date, draft, unread, starred, threadId)
         VALUES (?1, 'g7f3a9c1', ?2, ?3, ?4, ?5, ?6, 0, 0, ?7)",
        params![id, data.to_string(), data["hMsgId"].as_str().unwrap(), subject, date, data["draft"].as_bool().unwrap() as i64, thread],
    )
    .unwrap();
}

fn sent(c: &Connection, id: &str, thread: &str, subject: &str, date: i64, to: &[(&str, &str)]) {
    msg(c, id, thread, subject, date, ("Alex Rivera", ME), to, json!({"labels": ["\\Sent"]}));
}

fn me() -> HashSet<String> {
    [ME.to_string()].into_iter().collect()
}

/// Ana Ruiz has three addresses: work (you write to it), personal (she writes from it), old.
fn ana(c: &Connection) {
    sent(c, "s1", "t-q3", "Q3 plan", NOW - 2 * D, &[("Ana Ruiz", "ana@larkhill.test")]);
    sent(c, "s2", "t-off", "Offsite dates", NOW - 10 * D, &[("Ana Ruiz", "ana@larkhill.test"), ("Ben", "ben@x.test")]);
    sent(c, "s3", "t-old", "Budget 2024", NOW - 400 * D, &[("Ana Ruiz", "aruiz@oldco.test")]);
    msg(c, "r1", "t-pic", "Photos", NOW - D, ("Ana Ruiz", "ana.ruiz@mail.test"), &[("", ME)], json!({}));
    msg(c, "r2", "t-q3", "Re: Q3 plan", NOW - D - 3600, ("Ana", "ana@larkhill.test"), &[("", ME)], json!({}));
}

#[test]
fn build_counts_both_directions() {
    let t = T::new();
    let c = t.conn();
    ana(&c);
    // Not counted: a draft, a From of yours without Sent evidence, spam-only mail, a deletion stub.
    msg(&c, "d1", "t-d", "Draft", NOW, ("Alex Rivera", ME), &[("", "draft@x.test")], json!({"draft": true}));
    msg(&c, "f1", "t-f", "Forged", NOW, ("Alex Rivera", ME), &[("", "forged@x.test")], json!({}));
    let spam: String = c.query_row("SELECT id FROM Folder WHERE role IN ('spam','trash') UNION ALL SELECT id FROM Label WHERE role IN ('spam','trash') LIMIT 1", [], |r| r.get(0)).unwrap();
    msg(&c, "sp1", "t-sp", "Win", NOW, ("", "spammer@x.test"), &[("", ME)], json!({"folders": {spam: 0}}));
    msg(&c, "deleted-1", "t-x", "Deleting...", NOW, ("", "gone@x.test"), &[("", ME)], json!({}));
    // The same send stored twice (two accounts / Exchange): counted once.
    sent(&c, "s4", "t-dup", "Dup", NOW - 5 * D, &[("", "dup@x.test")]);
    msg(&c, "s4b", "t-dup", "Dup", NOW - 5 * D, ("Alex Rivera", ME), &[("", "dup@x.test")], json!({"labels": ["\\Sent"], "hMsgId": "<s4@x.test>"}));

    let ix = build(&c, &me()).unwrap();
    assert!(ix.built);
    for a in ["draft@x.test", "forged@x.test", "spammer@x.test", "gone@x.test", ME] {
        assert!(!ix.map.contains_key(a), "{a} must not be counted");
    }
    assert_eq!(ix.map["dup@x.test"].sent_total, 1, "one send, two rows");

    let work = ix.map["ana@larkhill.test"].recency(NOW);
    assert_eq!(work.last_sent, Some(NOW - 2 * D));
    assert_eq!(work.last_received, Some(NOW - D - 3600));
    assert_eq!((work.sent90, work.received90), (2, 1));
    // Two most recent conversations, newest first, a thread once (its newest message).
    assert_eq!(work.threads.iter().map(|t| (t.subject.as_str(), t.date)).collect::<Vec<_>>(), vec![("Re: Q3 plan", NOW - D - 3600), ("Offsite dates", NOW - 10 * D)]);
    assert_eq!(ix.map["ana@larkhill.test"].name.as_deref(), Some("Ana"), "the newest name seen");

    let personal = ix.map["ana.ruiz@mail.test"].recency(NOW);
    assert_eq!((personal.last_sent, personal.last_received), (None, Some(NOW - D)));
    let old = ix.map["aruiz@oldco.test"].recency(NOW);
    assert_eq!((old.last_sent, old.sent90), (Some(NOW - 400 * D), 0));
    // Only addresses you sent to are extra candidates.
    let keys: HashSet<&str> = ix.sent_keys.iter().map(|(_, a)| a.as_str()).collect();
    assert!(keys.contains("ana@larkhill.test") && keys.contains("aruiz@oldco.test") && !keys.contains("ana.ruiz@mail.test"));
}

#[test]
fn dates_keep_the_newest_and_counts_cap() {
    let mut u = AddrUse::default();
    for i in 0..(KEEP as i64 + 10) {
        push_date(&mut u.sent, NOW - i * 3600);
    }
    push_date(&mut u.sent, NOW - 1000 * D); // older than all kept: dropped
    assert_eq!(u.sent.len(), KEEP);
    assert_eq!(u.sent[0], NOW);
    assert!(u.sent.windows(2).all(|w| w[0] >= w[1]));
    assert_eq!(u.recency(NOW).sent90 as usize, KEEP);
    // 90 days later the same dates no longer count (no drift: computed at query time).
    assert_eq!(u.recency(NOW + 91 * D).sent90, 0);
}

fn cand(name: &str, email: &str, refs: i64) -> Candidate {
    Candidate { name: Some(name.into()).filter(|n: &String| !n.is_empty()), email: email.into(), refs }
}

#[test]
fn same_name_addresses_rank_by_real_use() {
    let t = T::new();
    let c = t.conn();
    ana(&c);
    let ix = build(&c, &me()).unwrap();
    // The contact list's order (refs) puts the old address first.
    let cands = || vec![cand("Ana Ruiz", "aruiz@oldco.test", 90), cand("Ana Ruiz", "ana.ruiz@mail.test", 40), cand("Ana Ruiz", "ana@larkhill.test", 5)];
    let r = rank(Some(&ix), cands(), "ana", 8, NOW);
    let order: Vec<&str> = r.iter().map(|h| h.email.as_str()).collect();
    // Sent to 2 days ago beats wrote to you yesterday; a year-old address is last.
    assert_eq!(order, vec!["ana@larkhill.test", "ana.ruiz@mail.test", "aruiz@oldco.test"]);
    assert_eq!(r[0].recency.as_ref().unwrap().last_sent, Some(NOW - 2 * D));
    // Without the index (not built yet): the contact list's order, no recency.
    let r = rank(None, cands(), "ana", 8, NOW);
    assert_eq!(r[0].email, "aruiz@oldco.test");
    assert!(r.iter().all(|h| h.recency.is_none()));
    // Built, an address never used gets an empty recency (the row can say so).
    let r = rank(Some(&ix), vec![cand("Zed", "zed@x.test", 1)], "zed", 8, NOW);
    assert_eq!(r[0].recency, Some(Recency::default()));
}

#[test]
fn use_beats_a_prefix_match() {
    let t = T::new();
    let c = t.conn();
    ana(&c);
    let ix = build(&c, &me()).unwrap();
    // "ruiz": Ana matches on her second name only, ruiz.b and nine others start with it but are
    // never mailed. The address you write to stays first (and in the list).
    let mut cands = vec![cand("Bo Ruiz", "ruiz.b@x.test", 0)];
    cands.extend((0..9).map(|i| cand(&format!("Ruiz {i}"), &format!("ruiz{i}@x.test"), 50)));
    cands.push(cand("Ana Ruiz", "ana@larkhill.test", 5));
    let r = rank(Some(&ix), cands, "ruiz", 8, NOW);
    assert_eq!(r[0].email, "ana@larkhill.test", "real use beats a prefix match");
    // A domain: the person at that company you write to beats an unused address starting with it.
    let r = rank(Some(&ix), vec![cand("", "larkhill-billing@x.test", 30), cand("Ana Ruiz", "ana@larkhill.test", 5)], "larkhill", 8, NOW);
    assert_eq!(r[0].email, "ana@larkhill.test");
    // Among addresses never used, the one that starts with what was typed comes first.
    let r = rank(Some(&ix), vec![cand("Cy Ruiz", "cy@x.test", 40), cand("Bo Ruiz", "ruiz.b@x.test", 0)], "ruiz", 8, NOW);
    assert_eq!(r[0].email, "ruiz.b@x.test", "the prefix bonus orders unused addresses");
    // The exact address typed is first whatever the use.
    let r = rank(Some(&ix), vec![cand("Ana Ruiz", "ana@larkhill.test", 5), cand("", "ana@larkhill.tes", 0)], "ana@larkhill.tes", 8, NOW);
    assert_eq!(r[0].email, "ana@larkhill.tes");
    assert_eq!(tier(Some("Ana Ruiz"), "x@y.test", "ana r"), 2);
    assert_eq!(tier(None, "ana@y.test", "ANA@Y.TEST"), 3);
    assert!(words_match("ana ruiz ana.ruiz@mail.test", "ruiz mail"));
    assert!(words_match("ana ruiz ana.ruiz@mail.test", "ana r"));
    assert!(!words_match("banana split b@x.test", "nana"));
}

#[test]
fn addresses_you_write_to_join_the_candidates() {
    let t = T::new();
    let c = t.conn();
    ana(&c);
    let ix = build(&c, &me()).unwrap();
    // The contact list returned only the personal address (refs too low for the others).
    let r = rank(Some(&ix), vec![cand("Ana Ruiz", "ana.ruiz@mail.test", 40)], "ana", 8, NOW);
    let order: Vec<&str> = r.iter().map(|h| h.email.as_str()).collect();
    assert_eq!(order[0], "ana@larkhill.test", "added from the index, and ranked first");
    assert!(order.contains(&"aruiz@oldco.test"));
    assert_eq!(r[0].name.as_deref(), Some("Ana"), "the index's name");
    assert_eq!(rank(Some(&ix), vec![], "nobody", 8, NOW).len(), 0);
    assert_eq!(rank(Some(&ix), vec![], "", 8, NOW).len(), 0);
}

#[test]
fn incremental_updates_and_rebuild() {
    let t = T::new();
    let c = t.conn();
    ana(&c);
    let db = Arc::new(crate::db::Db::new(t.path()));
    let ix = RecencyIndex::new(db, Arc::new(me));
    // Before the first build: nothing, and updates wait for it.
    assert!(!ix.snapshot().built);
    ix.apply(&["s1".into()]).unwrap();
    assert!(ix.snapshot().map.is_empty());
    ix.build_now().unwrap();
    let before = ix.snapshot();
    assert_eq!(before.map["ana@larkhill.test"].sent_total, 2);

    // New mail arrives: a send to a new address and a reply from Ana's personal address.
    sent(&c, "s9", "t-new", "Dinner", NOW + 60, &[("Cleo", "cleo@x.test"), ("Ana Ruiz", "ana.ruiz@mail.test")]);
    msg(&c, "r9", "t-new", "Re: Dinner", NOW + 120, ("Ana Ruiz", "ana.ruiz@mail.test"), &[("", ME)], json!({}));
    ix.apply(&["s9".into(), "r9".into(), "missing".into()]).unwrap();
    let after = ix.snapshot();
    let p = after.map["ana.ruiz@mail.test"].recency(NOW + 200);
    assert_eq!((p.last_sent, p.last_received), (Some(NOW + 60), Some(NOW + 120)));
    assert_eq!(p.threads[0].subject, "Re: Dinner");
    assert!(after.sent_keys.iter().any(|(k, a)| a == "cleo@x.test" && k.contains("cleo")));
    // The old snapshot a search may still hold is untouched (copy on write).
    assert!(!before.map.contains_key("cleo@x.test"));
    drop(before);
    drop(after);
    // With no snapshot held, an update is in place (no copy of the index).
    let ptr = Arc::as_ptr(&ix.snapshot());
    sent(&c, "s10", "t-10", "More", NOW + 300, &[("", "eve@x.test")]);
    ix.apply(&["s10".into()]).unwrap();
    assert_eq!(Arc::as_ptr(&ix.snapshot()), ptr, "updated in place");
    assert!(ix.snapshot().map.contains_key("eve@x.test"));
    // The same ids again: nothing counted twice.
    ix.apply(&["s9".into(), "r9".into()]).unwrap();
    assert_eq!(ix.snapshot().map["cleo@x.test"].sent_total, 1);
    // A deleted message is settled by the next full build.
    c.execute("DELETE FROM Message WHERE id = 's9'", []).unwrap();
    ix.build_now().unwrap();
    assert!(!ix.snapshot().map.contains_key("cleo@x.test"));
    // A recency serialises the way the UI reads it.
    let v = serde_json::to_value(ContactHit { name: None, email: "a@b.test".into(), recency: Some(p) }).unwrap();
    assert_eq!(v["recency"]["lastSent"], json!(NOW + 60));
    assert_eq!(v["recency"]["threads"][0]["threadId"], json!("t-new"));
    assert!(serde_json::to_value(ContactHit { name: None, email: "a@b.test".into(), recency: None }).unwrap().get("recency").is_none());
}

#[test]
fn worker_coalesces_changes() {
    let t = T::new();
    let c = t.conn();
    ana(&c);
    let ix = RecencyIndex::new(Arc::new(crate::db::Db::new(t.path())), Arc::new(me));
    // Not started: changes are ignored (the first build reads everything anyway).
    ix.changed(&["s1".into()], &msgs());
    assert!(!ix.snapshot().built);
    ix.started.store(true, Ordering::Release);
    // During the launch delay a change only queues.
    ix.changed(&["s1".into()], &msgs());
    std::thread::sleep(Duration::from_millis(50));
    assert!(!ix.snapshot().built, "nothing runs before the delay is over");
    ix.ready.store(true, Ordering::Release);
    // Before a build, a change schedules a full one on the worker.
    ix.changed(&["s1".into()], &msgs());
    let t0 = Instant::now();
    while !ix.snapshot().built {
        assert!(t0.elapsed() < Duration::from_secs(10), "worker built the index");
        std::thread::sleep(Duration::from_millis(10));
    }
    sent(&c, "s7", "t-7", "Hi", NOW, &[("", "dee@x.test")]);
    ix.changed(&["s7".into()], &msgs());
    while !ix.snapshot().map.contains_key("dee@x.test") {
        assert!(t0.elapsed() < Duration::from_secs(10), "worker applied the change");
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn msgs() -> Vec<String> {
    vec!["Message".into(), "Thread".into()]
}

fn wait(what: &str, ok: impl Fn() -> bool) {
    let t0 = Instant::now();
    while !ok() {
        assert!(t0.elapsed() < Duration::from_secs(10), "{what}");
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[test]
fn account_changes_rebuild() {
    let t = T::new();
    let c = t.conn();
    ana(&c);
    // "me" can change at run time (an account or a send-as identity added or removed).
    let mine = Arc::new(parking_lot::Mutex::new(me()));
    let m2 = mine.clone();
    let ix = RecencyIndex::new(Arc::new(crate::db::Db::new(t.path())), Arc::new(move || m2.lock().clone()));
    ix.started.store(true, Ordering::Release);
    ix.ready.store(true, Ordering::Release);
    ix.build_now().unwrap();
    assert!(ix.snapshot().map.contains_key("ana@larkhill.test"));
    let hits = |q: &str| rank(Some(&ix.snapshot()), vec![], q, 8, NOW).into_iter().map(|h| h.email).collect::<Vec<_>>();
    assert_eq!(hits("ana")[0], "ana@larkhill.test");

    // Removing an account: its rows leave the mail DB, then compose forgets it. Nothing of it is
    // suggested from that moment (not after the next rebuild).
    c.execute("DELETE FROM Message", []).unwrap();
    ix.invalidate();
    assert!(hits("ana").is_empty(), "no address of the removed account is suggested");
    wait("rebuilt after invalidate", || ix.snapshot().built);
    assert!(ix.snapshot().map.is_empty() && hits("ana").is_empty());

    // The engine's announce (Message changed, no ids) also rebuilds.
    sent(&c, "s20", "t-20", "Hello", NOW, &[("Fay", "fay@x.test")]);
    ix.changed(&[], &["Folder".into()]);
    std::thread::sleep(Duration::from_millis(50));
    assert!(!ix.snapshot().map.contains_key("fay@x.test"), "a folder change with no ids is not a rebuild");
    ix.changed(&[], &msgs());
    wait("rebuilt on a wholesale change", || ix.snapshot().map.contains_key("fay@x.test"));

    // A new account's address: its sent mail was counted as mail from a stranger; once "me"
    // knows it, the next change rebuilds and counts it as yours.
    const NEW: &str = "alex@new-account.test";
    msg(&c, "n1", "t-n1", "From the new account", NOW, ("Alex", NEW), &[("Gus", "gus@x.test")], json!({"labels": ["\\Sent"]}));
    ix.changed(&["n1".into()], &msgs());
    wait("counted", || ix.snapshot().map.contains_key(NEW));
    assert!(!ix.snapshot().map.contains_key("gus@x.test"));
    mine.lock().insert(NEW.into());
    sent(&c, "s21", "t-21", "Later", NOW + 10, &[("", "hal@x.test")]);
    ix.changed(&["s21".into()], &msgs());
    wait("rebuilt with the new address", || ix.snapshot().map.contains_key("gus@x.test"));
    let s = ix.snapshot();
    assert!(!s.map.contains_key(NEW), "your own address is not a suggestion");
    assert_eq!(s.map["gus@x.test"].last_sent(), Some(NOW));
    assert!(s.map.contains_key("hal@x.test") && s.me.contains(NEW));
}

/// The full build on the 100k fixture (background; logged by the bench).
/// `cargo test --release --lib compose::recency::tests::build_timing_100k -- --ignored --nocapture`
#[test]
#[ignore]
fn build_timing_100k() {
    let path = std::env::var("PEREGRINE_FIXTURE_DB")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../build/fixtures/edgehill.db"));
    let db = crate::db::Db::new(path);
    let me: HashSet<String> = ["alex@acme-workspace.test", "alex.rivera@contoso-corp.test"].iter().map(|s| s.to_string()).collect();
    let t = Instant::now();
    let ix = db.with_conn(|c| Ok(build(c, &me)?)).unwrap().unwrap();
    println!("recency build 100k: {} addresses, {} sent-to, in {:?}", ix.map.len(), ix.sent_keys.len(), t.elapsed());
    assert!(ix.sent_keys.len() > 10, "the fixture has sent mail");
}
