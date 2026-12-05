//! Focus queue: order, signals, paging on the small fixture, and an ignored timing test on the
//! 100k fixture: `cargo test --release --lib focus::tests::timing_100k -- --ignored --nocapture`.

use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Instant;

use super::*;
use crate::reading::trust::TrustSet;

const ME: [&str; 2] = ["alex@acme-workspace.test", "alex.rivera@contoso-corp.test"];

fn repo() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..")
}

struct Env {
    _dir: tempfile::TempDir,
    db: Arc<Db>,
    splits: Arc<SplitEngine>,
    mail: PathBuf,
}

fn env(mail: PathBuf, copy: bool) -> Env {
    let dir = tempfile::tempdir().unwrap();
    let mail = if copy {
        let p = dir.path().join("edgehill.db");
        std::fs::copy(&mail, &p).expect("fixture missing: run tools/fixtures/gen_mailbox.py");
        p
    } else {
        mail
    };
    let appdb = Arc::new(AppDb::open(&dir.path().join("peregrine.db")).unwrap());
    let splits = Arc::new(SplitEngine::new(appdb, Box::new(|| ME.iter().map(|s| s.to_string()).collect())));
    let db = Arc::new(Db::new(mail.clone()));
    db.set_split_source(splits.clone());
    Env { _dir: dir, db, splits, mail }
}

fn me() -> Vec<String> {
    ME.iter().map(|s| s.to_string()).collect()
}

fn inbox() -> View {
    View::Role { role: "inbox".into() }
}

fn r(id: &str, ts: i64, person: bool, direct: bool, waiting: bool) -> Ranked {
    Ranked { id: id.into(), ts, signals: Signals { person, direct, waiting, ..Default::default() }.scored() }
}

#[test]
fn score_weights_people_then_to_you_then_waiting() {
    let all = Signals { person: true, direct: true, waiting: true, ask: true, known: true, unread: true, score: 0 }.scored();
    assert_eq!(all.score, 63);
    // A person always outranks automated mail, whatever else the automated mail has.
    let bot = Signals { person: false, direct: true, waiting: true, ask: true, known: true, unread: true, score: 0 }.scored();
    let person = Signals { person: true, ..Default::default() }.scored();
    assert!(person.score > bot.score);
    // To you beats Cc, among people.
    let to = Signals { person: true, direct: true, ..Default::default() }.scored();
    let cc = Signals { person: true, waiting: true, ask: true, known: true, unread: true, ..Default::default() }.scored();
    assert!(to.score > cc.score);
}

#[test]
fn rank_orders() {
    let rows = vec![
        r("bot-new", 50, false, true, true),
        r("cc-old", 10, true, false, true),
        r("to-me-old", 20, true, true, true),
        r("to-me-new", 40, true, true, true),
        r("to-me-replied", 30, true, true, false),
    ];
    let mut smart = rows.clone();
    rank(&mut smart, Order::Smart);
    let ids: Vec<&str> = smart.iter().map(|x| x.id.as_str()).collect();
    assert_eq!(ids, ["to-me-new", "to-me-old", "to-me-replied", "cc-old", "bot-new"]);
    let mut newest = rows.clone();
    rank(&mut newest, Order::Newest);
    assert_eq!(newest[0].id, "bot-new");
    let mut oldest = rows;
    rank(&mut oldest, Order::Oldest);
    assert_eq!(oldest[0].id, "cc-old");
}

#[test]
fn queue_pages_the_whole_view_in_signal_order() {
    let e = env(repo().join("tests/fixtures/db/small.db"), true);
    let trust = TrustSet::default();
    let me = me();
    let focus = Focus::default();
    let src = Sources { db: &e.db, splits: &e.splits, appdb: e.splits.appdb(), trust: &trust, me: &me };
    let view_total = e.db.threads_page(&inbox(), 0, 1000, &me).unwrap().total;
    assert!(view_total > 3, "fixture inbox too small");

    let q = focus.queue(&src, &inbox(), &HashSet::new(), 3, Order::Smart).unwrap();
    assert_eq!(q.total, view_total);
    assert_eq!(q.items.len(), 3);
    // Every page is in score order (newest first among equals).
    let all = focus.queue(&src, &inbox(), &HashSet::new(), 1000, Order::Smart).unwrap();
    for w in all.items.windows(2) {
        let (a, b) = (&w[0], &w[1]);
        assert!(
            a.signals.score > b.signals.score || (a.signals.score == b.signals.score && a.row.last_message_at >= b.row.last_message_at),
            "{:?} before {:?}",
            a.signals,
            b.signals
        );
    }
    // The fixture has people and automated mail.
    assert!(all.items.iter().any(|i| i.signals.person));
    assert!(all.items.iter().any(|i| !i.signals.person));

    // Paging: skip what was served; the total counts what is left.
    let first: HashSet<String> = q.items.iter().map(|i| i.row.id.clone()).collect();
    let next = focus.queue(&src, &inbox(), &first, 3, Order::Smart).unwrap();
    assert_eq!(next.total, view_total - 3);
    assert!(next.items.iter().all(|i| !first.contains(&i.row.id)));
    assert_eq!(next.items[0].row.id, all.items[3].row.id);

    // Newest first is the view's own order.
    let newest = focus.queue(&src, &inbox(), &HashSet::new(), 5, Order::Newest).unwrap();
    let list: Vec<String> = e.db.threads_page(&inbox(), 0, 5, &me).unwrap().rows.into_iter().map(|r| r.id).collect();
    assert_eq!(newest.items.iter().map(|i| i.row.id.clone()).collect::<Vec<_>>(), list);
}

#[test]
fn known_correspondents_and_ai_asks_raise_a_conversation() {
    let e = env(repo().join("tests/fixtures/db/small.db"), true);
    let me = me();
    let focus = Focus::default();
    let none = TrustSet::default();
    let src = Sources { db: &e.db, splits: &e.splits, appdb: e.splits.appdb(), trust: &none, me: &me };
    let before = focus.queue(&src, &inbox(), &HashSet::new(), 1000, Order::Smart).unwrap();
    assert!(before.items.iter().all(|i| !i.signals.known && !i.signals.ask));

    // Write to the sender of the last-placed person thread: it is "known" now.
    let target = before.items.iter().rev().find(|i| i.signals.person).unwrap().row.clone();
    let snap = Snapshot::from_rows(0, [(target.id.as_str(), 0)]);
    let senders = e.splits.focus_features(&e.db, &snap).unwrap().unwrap()[0].clone().unwrap().senders;
    assert!(!senders.is_empty());
    let mut trust = TrustSet::default();
    trust.sent_to.insert(senders[0].clone(), 3);
    // An AI summary said "Action for you: Yes".
    e.splits
        .appdb()
        .ai_cache_put(&crate::appdb::AiCacheEntry {
            thread_id: target.id.clone(),
            kind: "summary".into(),
            provider: "openrouter".into(),
            model: "m".into(),
            version_key: "v".into(),
            text: "x".into(),
            message_count: 1,
            created_at: 1,
            action: Some(crate::types::AiSummaryAction { action: crate::types::AiActionKind::Yes, detail: String::new() }),
        })
        .unwrap();
    let src = Sources { db: &e.db, splits: &e.splits, appdb: e.splits.appdb(), trust: &trust, me: &me };
    let after = focus.queue(&src, &inbox(), &HashSet::new(), 1000, Order::Smart).unwrap();
    let item = after.items.iter().find(|i| i.row.id == target.id).unwrap();
    assert!(item.signals.known && item.signals.ask);
    let pos = |q: &FocusQueue| q.items.iter().position(|i| i.row.id == target.id).unwrap();
    assert!(pos(&after) < pos(&before));
}

#[test]
fn starred_is_refused() {
    let e = env(repo().join("tests/fixtures/db/small.db"), true);
    let me = me();
    let trust = TrustSet::default();
    let src = Sources { db: &e.db, splits: &e.splits, appdb: e.splits.appdb(), trust: &trust, me: &me };
    let starred = View::Role { role: "starred".into() };
    if e.db.threads_page(&starred, 0, 1, &me).unwrap().total > 0 {
        assert!(Focus::default().queue(&src, &starred, &HashSet::new(), 5, Order::Smart).is_err());
    }
    let _ = &e.mail;
}

fn pct(mut v: Vec<f64>, p: f64) -> f64 {
    v.sort_by(|a, b| a.partial_cmp(b).unwrap());
    v[((v.len() as f64 - 1.0) * p).round() as usize]
}

/// Entering focus on the 100k fixture's inbox (fresh order: features, Thread times, AI asks,
/// rank, first page hydrated) and a later page (cached order).
#[test]
#[ignore]
fn timing_100k() {
    let path = std::env::var_os("PEREGRINE_BENCH_DB")
        .map(PathBuf::from)
        .unwrap_or_else(|| repo().join("build/fixtures/edgehill.db"));
    assert!(path.exists(), "generate {} first", path.display());
    let e = env(path, false);
    let me = me();
    let trust = TrustSet::default();
    let src = Sources { db: &e.db, splits: &e.splits, appdb: e.splits.appdb(), trust: &trust, me: &me };
    let focus = Focus::default();
    // Launch state: the inbox snapshot and split features are warm (the launch warm-up).
    let v = e.db.data_version().unwrap().unwrap();
    e.splits.membership(&e.db, v).unwrap();
    let mut first = Vec::new();
    let mut total = 0;
    for _ in 0..15 {
        let t = Instant::now();
        let q = focus.queue(&src, &inbox(), &HashSet::new(), 50, Order::Smart).unwrap();
        first.push(t.elapsed().as_secs_f64() * 1e3);
        total = q.total;
    }
    let skip: HashSet<String> = focus.queue(&src, &inbox(), &HashSet::new(), 50, Order::Smart).unwrap().items.into_iter().map(|i| i.row.id).collect();
    let mut later = Vec::new();
    for _ in 0..15 {
        let t = Instant::now();
        focus.queue(&src, &inbox(), &skip, 50, Order::Smart).unwrap();
        later.push(t.elapsed().as_secs_f64() * 1e3);
    }
    println!("focus queue over {total} inbox threads");
    println!("BENCH focus.queue_first p50 {:.2} ms p95 {:.2} ms max {:.2} ms", pct(first.clone(), 0.5), pct(first.clone(), 0.95), pct(first, 1.0));
    println!("BENCH focus.queue_page p50 {:.2} ms p95 {:.2} ms max {:.2} ms", pct(later.clone(), 0.5), pct(later.clone(), 0.95), pct(later, 1.0));
}

// ── Repros of the Smart drift (docs/delight-and-focus.md §1.3) ──
//
// The temp copy of the small fixture is edited so four person, To-you threads sit far from the
// rest: A (130 days before t0, unread, an AI "asks you"), B (121 days, read), C (122 days,
// read), D (an hour before t0, read). Everything else in the fixture is at least 30 days older
// than t0. Only the temp copy is written, never a real mail DB.

const DAY: i64 = 86_400;

fn mail_write(e: &Env, sql: &str, p: impl rusqlite::Params) {
    let c = rusqlite::Connection::open(&e.mail).unwrap();
    c.execute(sql, p).unwrap();
}

/// Set a thread's received time, read state and "waiting" (sent 0), bumping its version so the
/// feature cache re-reads it.
fn set_thread(e: &Env, id: &str, lmrt: i64, unread: bool) {
    mail_write(
        e,
        "UPDATE Thread SET lastMessageReceivedTimestamp = ?2, lastMessageTimestamp = ?2, lastMessageSentTimestamp = 0, unread = ?3, version = version + 1 WHERE id = ?1",
        rusqlite::params![id, lmrt, unread as i64],
    );
    mail_write(
        e,
        "UPDATE ThreadCategory SET lastMessageReceivedTimestamp = ?2, lastMessageSentTimestamp = 0, unread = ?3 WHERE id = ?1",
        rusqlite::params![id, lmrt, unread as i64],
    );
}

fn set_unread(e: &Env, id: &str, unread: bool) {
    mail_write(e, "UPDATE Thread SET unread = ?2, version = version + 1 WHERE id = ?1", rusqlite::params![id, unread as i64]);
    mail_write(e, "UPDATE ThreadCategory SET unread = ?2 WHERE id = ?1", rusqlite::params![id, unread as i64]);
}

fn add_ask(e: &Env, id: &str) {
    e.splits
        .appdb()
        .ai_cache_put(&crate::appdb::AiCacheEntry {
            thread_id: id.into(),
            kind: "summary".into(),
            provider: "openrouter".into(),
            model: "m".into(),
            version_key: "v".into(),
            text: "x".into(),
            message_count: 1,
            created_at: 1,
            action: Some(crate::types::AiSummaryAction { action: crate::types::AiActionKind::Yes, detail: String::new() }),
        })
        .unwrap();
}

/// Person, To-you inbox threads of the fixture (at least `n`).
fn people_to_me(e: &Env, n: usize) -> Vec<String> {
    let v = e.db.data_version().unwrap().unwrap();
    let snap = e.db.snapshot_for(&inbox(), v).unwrap().unwrap();
    let feats = e.splits.focus_features(&e.db, &snap).unwrap().unwrap();
    let ids: Vec<String> = (0..snap.len())
        .filter(|&i| feats[i].as_ref().is_some_and(|f| f.person && f.direct))
        .filter_map(|i| snap.id_at(i).map(str::to_string))
        .collect();
    assert!(ids.len() >= n, "fixture has {} person, To-you inbox threads", ids.len());
    ids
}

/// A, B, C, D (see above) and t0 (unix seconds).
fn abcd(e: &Env) -> ([String; 4], i64) {
    let c = rusqlite::Connection::open(&e.mail).unwrap();
    let newest: i64 = c.query_row("SELECT MAX(lastMessageReceivedTimestamp) FROM Thread", [], |r| r.get(0)).unwrap();
    drop(c);
    let t0 = newest + 30 * DAY;
    let ids = people_to_me(e, 4);
    let [a, b, cc, d] = [ids[0].clone(), ids[1].clone(), ids[2].clone(), ids[3].clone()];
    set_thread(e, &a, t0 - 130 * DAY, true);
    set_thread(e, &b, t0 - 121 * DAY, false);
    set_thread(e, &cc, t0 - 122 * DAY, false);
    set_thread(e, &d, t0 - 3600, false);
    add_ask(e, &a);
    ([a, b, cc, d], t0)
}

fn ids(q: &FocusQueue) -> Vec<String> {
    q.items.iter().map(|i| i.row.id.clone()).collect()
}

#[test]
fn smart_start_is_stable_across_reads_and_asks() {
    let e = env(repo().join("tests/fixtures/db/small.db"), true);
    let me = me();
    let trust = TrustSet::default();
    let src = Sources { db: &e.db, splits: &e.splits, appdb: e.splits.appdb(), trust: &trust, me: &me };
    let focus = Focus::default();
    let ([a, b, _c, _d], _t0) = abcd(&e);
    let first = focus.queue(&src, &inbox(), &HashSet::new(), 50, Order::Smart).unwrap();
    assert_eq!(first.items[0].row.id, a, "the walk starts at A");
    // Opening A marks it read; an auto-summary lands on B.
    set_unread(&e, &a, false);
    add_ask(&e, &b);
    let again = focus.queue(&src, &inbox(), &HashSet::new(), 50, Order::Smart).unwrap();
    assert_eq!(again.items[0].row.id, a, "reading A and an AI line on B must not move the start");
}

#[test]
fn smart_toggle_back_same_order() {
    let e = env(repo().join("tests/fixtures/db/small.db"), true);
    let me = me();
    let trust = TrustSet::default();
    let src = Sources { db: &e.db, splits: &e.splits, appdb: e.splits.appdb(), trust: &trust, me: &me };
    let focus = Focus::default();
    let ([_a, b, c, d], _t0) = abcd(&e);
    let smart = focus.queue(&src, &inbox(), &HashSet::new(), 1000, Order::Smart).unwrap();
    focus.queue(&src, &inbox(), &HashSet::new(), 1000, Order::Newest).unwrap();
    set_unread(&e, &smart.items[0].row.id, false);
    for id in [&b, &c, &d] {
        add_ask(&e, id);
    }
    let back = focus.queue(&src, &inbox(), &HashSet::new(), 1000, Order::Smart).unwrap();
    assert_eq!(ids(&back), ids(&smart), "Smart, Newest, Smart in one session: the same order");
}

#[test]
fn stale_membership_still_supplies_features() {
    let dir = tempfile::tempdir().unwrap();
    let mail = dir.path().join("edgehill.db");
    std::fs::copy(repo().join("tests/fixtures/db/small.db"), &mail).unwrap();
    let appdb = Arc::new(AppDb::open(&dir.path().join("peregrine.db")).unwrap());
    let splits = Arc::new(SplitEngine::new(appdb, Box::new(|| ME.iter().map(|s| s.to_string()).collect())).with_focus_read_max(10));
    let db = Arc::new(Db::new(mail.clone()));
    db.set_split_source(splits.clone());
    let v = db.data_version().unwrap().unwrap();
    splits.membership(&db, v).unwrap();
    // An engine delta: the data version moves, the splits have not refreshed yet.
    let c = rusqlite::Connection::open(&mail).unwrap();
    c.execute("UPDATE Thread SET isSearchIndexed = 1 - IFNULL(isSearchIndexed, 0) WHERE rowid = (SELECT MIN(rowid) FROM Thread)", []).unwrap();
    drop(c);
    let v2 = db.data_version().unwrap().unwrap();
    assert_ne!(v, v2);
    let snap = db.snapshot_for(&inbox(), v2).unwrap().unwrap();
    assert!(snap.len() > 10, "inbox past the test cap");
    let feats = splits.focus_features(&db, &snap).unwrap().unwrap();
    let missing = feats.iter().filter(|f| f.is_none()).count();
    assert_eq!(missing, 0, "{missing} of {} inbox rows lost their features", snap.len());
}
