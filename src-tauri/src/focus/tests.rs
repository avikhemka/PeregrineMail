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
