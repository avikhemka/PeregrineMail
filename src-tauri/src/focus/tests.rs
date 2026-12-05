//! Focus queue (docs/delight-and-focus.md §15): Smart routing (sections, tiers, batches), the
//! frozen session and its invariants I1-I7, the §1.3 repros on the small fixture, and an ignored
//! timing test on the 100k fixture: `cargo test --release --lib focus::tests::timing_100k -- --ignored --nocapture`.

use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::Ordering::SeqCst;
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


const H: i64 = 3600;

fn sess(id: &str, t0: i64) -> SessionArg {
    SessionArg { id: id.into(), t0: t0 * 1000, tz_offset_min: 0 }
}

fn q(focus: &Focus, src: &Sources, s: &SessionArg, o: Order, skip: &[&str], limit: usize) -> FocusQueue {
    let skip: HashSet<String> = skip.iter().map(|x| x.to_string()).collect();
    focus.queue(src, &inbox(), s, o, &skip, &HashSet::new(), limit, None, &HashSet::new()).unwrap()
}

fn row(id: &str, when: i64, person: Option<bool>, direct: Option<bool>, waiting: bool, primary: Option<&str>) -> RoutedRow {
    RoutedRow {
        id: id.into(),
        ts: when,
        when,
        signals: Signals { person, direct, waiting, ..Default::default() },
        primary: primary.map(str::to_string),
        pile: None,
    }
}

fn walk(rows: &[RoutedRow], o: Order, c: &Clock) -> Vec<String> {
    build(rows, o, c).idx.iter().map(|&i| rows[i as usize].id.clone()).collect()
}

fn secs(rows: &[RoutedRow], o: Order, c: &Clock) -> Vec<(String, u32)> {
    build(rows, o, c).sections.iter().map(|(s, _, n)| (s.id(), *n)).collect()
}

/// 2026-12-02 10:00 UTC (a Wednesday).
const T0: i64 = 1_796_205_600;

#[test]
fn civil_dates() {
    assert_eq!(civil_from_days(0), (1970, 1, 1));
    assert_eq!(civil_from_days(T0 / DAY), (2026, 12, 2));
    assert_eq!(civil_from_days(-1), (1969, 12, 31));
}

#[test]
fn sections_assignment() {
    let c = Clock::new(T0 * 1000, 0);
    let mid = c.midnight();
    assert_eq!(mid, T0 - 10 * H);
    let p = |id, when| row(id, when, Some(true), Some(false), false, None);
    let rows = vec![
        p("today-edge", mid),
        p("week-edge", mid - 7 * DAY),
        p("before-week", mid - 7 * DAY - 1),
        // Needs you: exactly 14 days back is in, a second more is the backlog.
        row("needs-edge", T0 - 14 * DAY, Some(true), Some(true), true, None),
        row("needs-out", T0 - 14 * DAY - 1, Some(true), Some(true), true, None),
    ];
    let got: HashMap<String, String> = rows.iter().map(|r| (r.id.clone(), smart_section(r, &c).id())).collect();
    assert_eq!(got["today-edge"], "today");
    assert_eq!(got["week-edge"], "week");
    assert_eq!(got["before-week"], "m:2026-11");
    assert_eq!(got["needs-edge"], "needs");
    assert_eq!(got["needs-out"], "m:2026-11");
    // Month edges in the zone passed in: 23:30 local on 31 Oct is October, east or west of UTC.
    for tz in [-300, 0, 330] {
        let c = Clock::new(T0 * 1000, tz);
        let oct31_2330 = 1_793_404_800 /* 2026-10-31 00:00 UTC */ + 23 * H + 30 * 60 - tz as i64 * 60;
        assert_eq!(smart_section(&p("x", oct31_2330), &c).id(), "m:2026-10", "tz {tz}");
        assert_eq!(smart_section(&p("y", oct31_2330 + 31 * 60), &c).id(), "m:2026-11", "tz {tz}");
    }
    // The year is in the label only when it is not t0's year.
    assert_eq!(Sec::month(2026 * 12 + 7).label(2026, false), "Backlog · Aug");
    assert_eq!(Sec::month(2025 * 12 + 7).label(2026, false), "Backlog · Aug 2025");
    // Newest / Oldest: months hold recent mail too, so no "Backlog".
    assert_eq!(Sec::month(2026 * 12 + 11).label(2026, true), "December");
    assert_eq!(Sec::month(2025 * 12 + 7).label(2026, true), "August 2025");
    assert_eq!(Sec::Today.label(2026, true), "New today");
}

#[test]
fn smart_walks_needs_today_week_then_months_newest_first() {
    let c = Clock::new(T0 * 1000, 0);
    let rows = vec![
        row("aug", T0 - 120 * DAY, Some(true), Some(false), false, None),
        row("today", T0 - H, Some(true), Some(false), false, None),
        row("needs", T0 - 3 * DAY, Some(true), Some(true), true, None),
        row("oct", T0 - 50 * DAY, Some(true), Some(false), false, None),
        row("week", T0 - 3 * DAY, Some(true), Some(false), false, None),
    ];
    assert_eq!(walk(&rows, Order::Smart, &c), ["needs", "today", "week", "oct", "aug"]);
    assert_eq!(secs(&rows, Order::Smart, &c).iter().map(|s| s.0.as_str()).collect::<Vec<_>>(), ["needs", "today", "week", "m:2026-10", "m:2026-08"]);
    // Newest / Oldest: New today and months only.
    assert_eq!(secs(&rows, Order::Newest, &c).iter().map(|s| s.0.as_str()).collect::<Vec<_>>(), ["today", "m:2026-11", "m:2026-10", "m:2026-08"]);
    assert_eq!(walk(&rows, Order::Oldest, &c)[0], "aug");
}

#[test]
fn needs_you_longest_wait_first() {
    let c = Clock::new(T0 * 1000, 0);
    let rows = vec![
        row("n1", T0 - DAY, Some(true), Some(true), true, None),
        row("n3", T0 - 9 * DAY, Some(true), Some(true), true, None),
        row("n2", T0 - 4 * DAY, Some(true), Some(true), true, None),
        // An AI "asks you" counts like To you; Cc without one does not.
        RoutedRow { signals: Signals { person: Some(true), direct: Some(false), waiting: true, ask: true, ..Default::default() }, ..row("ask", T0 - 2 * DAY, None, None, true, None) },
        row("cc", T0 - 2 * DAY, Some(true), Some(false), true, None),
        // Unread never changes the order.
        RoutedRow { signals: Signals { unread: true, ..row("x", 0, Some(true), Some(true), true, None).signals }, ..row("unread", T0 - 5 * DAY, Some(true), Some(true), true, None) },
    ];
    let w = walk(&rows, Order::Smart, &c);
    assert_eq!(&w[..5], ["n3", "unread", "n2", "ask", "n1"]);
    assert_eq!(w[5], "cc");
}

#[test]
fn backlog_month_tiers_then_batches() {
    let c = Clock::new(T0 * 1000, 0);
    let m = T0 - 60 * DAY; // early October
    let rows = vec![
        row("bot-a1", m + 5 * H, Some(false), Some(false), true, Some("a@x.test")),
        row("person", m + 2 * H, Some(true), Some(false), false, None),
        row("waits-old", m, Some(true), Some(true), true, None),
        row("bot-b1", m + 9 * H, Some(false), Some(false), true, Some("b@x.test")),
        row("unknown", m + 8 * H, None, None, true, None),
        row("bot-a2", m + 4 * H, Some(false), Some(false), true, Some("a@x.test")),
        row("bot-b2", m + 7 * H, Some(false), Some(false), true, Some("b@x.test")),
        row("waits-new", m + H, Some(true), Some(true), true, None),
        row("bot-a3", m + 3 * H, Some(false), Some(false), true, Some("a@x.test")),
        row("bot-b3", m + 6 * H, Some(false), Some(false), true, Some("b@x.test")),
        row("bot-a4", m + 1, Some(false), Some(false), true, Some("a@x.test")),
        row("bot-solo", m + 10 * H, Some(false), Some(false), true, Some("s@x.test")),
    ];
    let w = walk(&rows, Order::Smart, &c);
    assert_eq!(
        w,
        ["waits-old", "waits-new", "person", "bot-a1", "bot-a2", "bot-a3", "bot-a4", "bot-b1", "bot-b2", "bot-b3", "bot-solo", "unknown"],
        "still waiting (longest first), people, batches (largest first, contiguous), the rest newest first, unknown senders last"
    );
    let b = build(&rows, Order::Smart, &c);
    let at = |id: &str| b.idx.iter().position(|&i| rows[i as usize].id == id).unwrap();
    assert_eq!(b.batch_at[at("bot-a1")], Some((0, 0, 4)));
    assert_eq!(b.batch_at[at("bot-a4")], Some((0, 3, 4)));
    assert_eq!(b.batch_at[at("bot-b2")], Some((1, 1, 3)));
    assert_eq!(b.batch_at[at("bot-solo")], None);
}

#[test]
fn batches_contiguous_size_desc_and_tie_break_by_id() {
    let c = Clock::new(T0 * 1000, 0);
    let t = T0 - H;
    // Two batches of 3 with the same newest member: the sender key breaks the tie.
    let mut rows = Vec::new();
    for k in ["z", "y"] {
        for i in 0..3 {
            rows.push(row(&format!("{k}{i}"), t - i, Some(false), None, false, Some(&format!("{k}@n.test"))));
        }
    }
    // Same time, no batch: by id.
    rows.push(row("m2", t - 100, Some(false), None, false, None));
    rows.push(row("m1", t - 100, Some(false), None, false, None));
    assert_eq!(walk(&rows, Order::Smart, &c), ["y0", "y1", "y2", "z0", "z1", "z2", "m1", "m2"]);
    // I1: the same rows in any input order give the same walk.
    let mut rev = rows.clone();
    rev.reverse();
    assert_eq!(walk(&rev, Order::Smart, &c), walk(&rows, Order::Smart, &c));
    assert_eq!(walk(&rev, Order::Newest, &c), walk(&rows, Order::Newest, &c));
}

#[test]
fn partial_routing_has_null_person() {
    let c = Clock::new(T0 * 1000, 0);
    let rows = vec![row("known-bot", T0 - 2 * H, Some(false), Some(false), false, None), row("unknown", T0 - H, None, None, true, None), row("person", T0 - 3 * H, Some(true), Some(true), false, None)];
    assert_eq!(walk(&rows, Order::Smart, &c), ["person", "known-bot", "unknown"]);
    // A null person is never waiting on you.
    assert!(!rows[1].signals.waiting_on_you());
}

#[test]
fn think_later_back_then_pile() {
    let c = Clock::new(T0 * 1000, 0);
    let pile = |id: &str, back: Option<i64>, added: i64| RoutedRow { pile: Some((back, added)), ..row(id, T0 - DAY, Some(true), Some(true), true, None) };
    let rows = vec![pile("p-new", None, 50), pile("b-late", Some(20), 1), pile("p-old", None, 10), pile("b-early", Some(5), 2)];
    assert_eq!(walk(&rows, Order::Smart, &c), ["b-early", "b-late", "p-old", "p-new"]);
    assert_eq!(secs(&rows, Order::Smart, &c), [("back".to_string(), 2), ("pile".to_string(), 2)]);
}

#[test]
fn queue_pages_a_session_by_section() {
    let e = env(repo().join("tests/fixtures/db/small.db"), true);
    let trust = TrustSet::default();
    let me = me();
    let focus = Focus::default();
    let src = Sources { db: &e.db, splits: &e.splits, appdb: e.splits.appdb(), trust: &trust, me: &me };
    let view_total = e.db.threads_page(&inbox(), 0, 1000, &me).unwrap().total;
    assert!(view_total > 3, "fixture inbox too small");
    let s = sess("p", T0);
    let all = q(&focus, &src, &s, Order::Smart, &[], 200);
    assert_eq!(all.total, view_total);
    assert_eq!(all.items.len() as u32, view_total);
    assert_eq!(all.sections.iter().map(|x| x.total).sum::<u32>(), view_total, "every conversation is in one section");
    assert!(all.sections.iter().all(|x| x.total > 0), "no empty sections");
    for w in all.items.windows(2) {
        assert_eq!(w[1].pos, w[0].pos + 1);
    }
    // Each item's section is the one whose range holds its position.
    for it in &all.items {
        let sec = all.sections.iter().find(|x| x.id == it.section).unwrap();
        assert!(it.pos >= sec.start && it.pos < sec.start + sec.total);
    }
    // Paging: skip what was served.
    let first = q(&focus, &src, &s, Order::Smart, &[], 3);
    let served: Vec<String> = ids(&first);
    let skip: Vec<&str> = served.iter().map(String::as_str).collect();
    let next = q(&focus, &src, &s, Order::Smart, &skip, 3);
    assert_eq!(next.items[0].row.id, all.items[3].row.id);
    assert_eq!(first.span, (0, 3));
    // `from` starts a page at a section's first row.
    let last = all.sections.last().unwrap();
    let skip: HashSet<String> = HashSet::new();
    let from = focus.queue(&src, &inbox(), &s, Order::Smart, &skip, &HashSet::new(), 5, Some(&last.id), &HashSet::new()).unwrap();
    assert_eq!(from.items[0].pos, last.start);
    // Decided conversations leave `left` and the page.
    let decided: HashSet<String> = [all.items[0].row.id.clone()].into();
    let d = focus.queue(&src, &inbox(), &s, Order::Smart, &skip, &decided, 5, None, &HashSet::new()).unwrap();
    assert_eq!(d.total, view_total - 1);
    assert_eq!(d.items[0].row.id, all.items[1].row.id);
    let sec0 = &all.sections[0];
    assert_eq!(d.sections[0].left, sec0.left - 1);
    // `include` returns a conversation at its own position, outside the page's span (Z of one
    // decided in another order).
    let far = all.items.last().unwrap();
    let inc: HashSet<String> = [far.row.id.clone()].into();
    let p = focus.queue(&src, &inbox(), &s, Order::Smart, &skip, &HashSet::new(), 2, None, &inc).unwrap();
    assert_eq!(p.items.len(), 3);
    assert_eq!(p.span, (0, 2));
    let got = p.items.iter().find(|i| i.row.id == far.row.id).unwrap();
    assert_eq!((got.pos, &got.section), (far.pos, &far.section));
    // Newest is the view's own order.
    let newest = q(&focus, &src, &s, Order::Newest, &[], 5);
    let list: Vec<String> = e.db.threads_page(&inbox(), 0, 5, &me).unwrap().rows.into_iter().map(|r| r.id).collect();
    assert_eq!(ids(&newest), list);
    // The fixture has people and automated mail.
    assert!(all.items.iter().any(|i| i.signals.person == Some(true)));
    assert!(all.items.iter().any(|i| i.signals.person == Some(false)));
}

#[test]
fn known_correspondents_and_ai_asks_are_captured_at_start() {
    let e = env(repo().join("tests/fixtures/db/small.db"), true);
    let me = me();
    let none = TrustSet::default();
    let src = Sources { db: &e.db, splits: &e.splits, appdb: e.splits.appdb(), trust: &none, me: &me };
    let focus = Focus::default();
    let before = q(&focus, &src, &sess("a", T0), Order::Smart, &[], 200);
    assert!(before.items.iter().all(|i| !i.signals.known && !i.signals.ask));
    let target = before.items.iter().rev().find(|i| i.signals.person == Some(true)).unwrap().row.clone();
    let snap = Snapshot::from_rows(0, [(target.id.as_str(), 0)]);
    let senders = e.splits.focus_features(&e.db, &snap).unwrap().unwrap()[0].clone().unwrap().senders;
    let mut trust = TrustSet::default();
    trust.sent_to.insert(senders[0].clone(), 3);
    add_ask(&e, &target.id);
    let src = Sources { db: &e.db, splits: &e.splits, appdb: e.splits.appdb(), trust: &trust, me: &me };
    // The running session keeps what it captured; a new one sees the ask and the trust.
    let same = q(&focus, &src, &sess("a", T0), Order::Smart, &[], 200);
    assert!(!same.items.iter().find(|i| i.row.id == target.id).unwrap().signals.ask);
    let fresh = q(&focus, &src, &sess("b", T0), Order::Smart, &[], 200);
    let item = fresh.items.iter().find(|i| i.row.id == target.id).unwrap();
    assert!(item.signals.known && item.signals.ask);
}

#[test]
fn new_mail_waits_and_archived_mail_drops_out() {
    let e = env(repo().join("tests/fixtures/db/small.db"), true);
    let me = me();
    let trust = TrustSet::default();
    let src = Sources { db: &e.db, splits: &e.splits, appdb: e.splits.appdb(), trust: &trust, me: &me };
    let focus = Focus::default();
    let all = q(&focus, &src, &sess("pre", T0), Order::Newest, &[], 200);
    let (late, gone) = (all.items[0].row.id.clone(), all.items[1].row.id.clone());
    // `late` is out of every folder when the session starts (its category rows are kept aside).
    let c = rusqlite::Connection::open(&e.mail).unwrap();
    c.execute("CREATE TABLE aside AS SELECT * FROM ThreadCategory WHERE id = ?1", [&late]).unwrap();
    c.execute("DELETE FROM ThreadCategory WHERE id = ?1", [&late]).unwrap();
    let s = sess("s", T0);
    let start = q(&focus, &src, &s, Order::Smart, &[], 200);
    assert!(!ids(&start).contains(&late));
    // I6: it arrives after t0: not inserted mid-walk.
    c.execute("INSERT INTO ThreadCategory SELECT * FROM aside", []).unwrap();
    // I7: `gone` is archived elsewhere: it drops out of the page and of `left`.
    c.execute("DELETE FROM ThreadCategory WHERE id = ?1", [&gone]).unwrap();
    drop(c);
    let later = q(&focus, &src, &s, Order::Smart, &[], 200);
    assert!(!ids(&later).contains(&late), "I6");
    assert!(!ids(&later).contains(&gone), "I7");
    assert_eq!(later.total, start.total - 1);
}

#[test]
fn sessions_lru_end_and_unknown_session() {
    let e = env(repo().join("tests/fixtures/db/small.db"), true);
    let me = me();
    let trust = TrustSet::default();
    let src = Sources { db: &e.db, splits: &e.splits, appdb: e.splits.appdb(), trust: &trust, me: &me };
    let focus = Focus::default();
    let first = q(&focus, &src, &sess("s1", T0), Order::Smart, &[], 200);
    for k in 2..=5 {
        q(&focus, &src, &sess(&format!("s{k}"), T0), Order::Smart, &[], 1);
    }
    assert_eq!(focus.session_ids(), ["s5", "s4", "s3", "s2"], "the least recently used is dropped");
    focus.end("s3");
    assert_eq!(focus.session_ids(), ["s5", "s4", "s2"]);
    // An unknown session (restart, evicted) routes again with the t0 it was given: same walk.
    let again = q(&focus, &src, &sess("s1", T0), Order::Smart, &[], 200);
    assert_eq!(ids(&again), ids(&first));
    assert_eq!(again.sections.iter().map(|s| (s.id.clone(), s.total)).collect::<Vec<_>>(), first.sections.iter().map(|s| (s.id.clone(), s.total)).collect::<Vec<_>>());
}

#[test]
fn focus_counts_equal_a_session_opened_now() {
    let e = env(repo().join("tests/fixtures/db/small.db"), true);
    let me = me();
    let trust = TrustSet::default();
    let src = Sources { db: &e.db, splits: &e.splits, appdb: e.splits.appdb(), trust: &trust, me: &me };
    let focus = Focus::default();
    // The fixture's newest mail is "now".
    let c = rusqlite::Connection::open(&e.mail).unwrap();
    let newest: i64 = c.query_row("SELECT MAX(lastMessageReceivedTimestamp) FROM Thread", [], |r| r.get(0)).unwrap();
    drop(c);
    let now = newest + H;
    let counts = focus.counts(&src, &inbox(), now * 1000, 0).unwrap();
    let s = q(&focus, &src, &sess("c", now), Order::Smart, &[], 1);
    let total = |id: &str| s.sections.iter().find(|x| x.id == id).map(|x| x.total).unwrap_or(0);
    assert_eq!(counts.needs, total("needs"));
    assert_eq!(counts.today, total("today"));
    assert!(counts.needs + counts.today > 0, "the fixture has recent mail");
    assert_eq!(counts.needs_ids.len(), (counts.needs as usize).min(COUNT_IDS_MAX), "ids come with the counts");
    assert_eq!(counts.today_ids.len(), (counts.today as usize).min(COUNT_IDS_MAX));
}

#[test]
fn starred_is_refused() {
    let e = env(repo().join("tests/fixtures/db/small.db"), true);
    let me = me();
    let trust = TrustSet::default();
    let src = Sources { db: &e.db, splits: &e.splits, appdb: e.splits.appdb(), trust: &trust, me: &me };
    let starred = View::Role { role: "starred".into() };
    if e.db.threads_page(&starred, 0, 1, &me).unwrap().total > 0 {
        let none = HashSet::new();
        assert!(Focus::default().queue(&src, &starred, &sess("x", T0), Order::Smart, &none, &none, 5, None, &HashSet::new()).is_err());
    }
    let _ = &e.mail;
}

#[test]
fn partial_when_a_view_is_past_the_read_cap() {
    let dir = tempfile::tempdir().unwrap();
    let mail = dir.path().join("edgehill.db");
    std::fs::copy(repo().join("tests/fixtures/db/small.db"), &mail).unwrap();
    let appdb = Arc::new(AppDb::open(&dir.path().join("peregrine.db")).unwrap());
    let splits = Arc::new(SplitEngine::new(appdb, Box::new(|| ME.iter().map(|s| s.to_string()).collect())).with_focus_read_max(5));
    let db = Arc::new(Db::new(mail.clone()));
    db.set_split_source(splits.clone());
    let me = me();
    let trust = TrustSet::default();
    let src = Sources { db: &db, splits: &splits, appdb: splits.appdb(), trust: &trust, me: &me };
    // No membership was ever computed and the inbox is past the cap: dates only.
    let none = HashSet::new();
    let page = Focus::default().queue(&src, &inbox(), &sess("p", T0), Order::Smart, &none, &none, 200, None, &HashSet::new()).unwrap();
    assert!(page.partial);
    assert!(page.items.iter().all(|i| i.signals.person.is_none() && i.signals.direct.is_none()));
    assert!(page.total > 0);
}

fn pct(mut v: Vec<f64>, p: f64) -> f64 {
    v.sort_by(|a, b| a.partial_cmp(b).unwrap());
    v[((v.len() as f64 - 1.0) * p).round() as usize]
}

/// The 100k fixture's inbox: a new session (capture, route, first 50 hydrated), a later page,
/// another order of the same session, and the inbox chip's counts.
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
    let v = e.db.data_version().unwrap().unwrap();
    e.splits.membership(&e.db, v).unwrap();
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs() as i64;
    let (mut first, mut cold, mut later, mut reorder, mut counts) = (Vec::new(), Vec::new(), Vec::new(), Vec::new(), Vec::new());
    let mut total = 0;
    for k in 0..15 {
        // The inbox chip's idle capture, then G F (the path in the app).
        *focus.counts.lock() = None;
        let t = Instant::now();
        focus.counts(&src, &inbox(), now * 1000, 0).unwrap();
        counts.push(t.elapsed().as_secs_f64() * 1e3);
        let s = sess(&format!("t{k}"), now);
        let t = Instant::now();
        let p = q(&focus, &src, &s, Order::Smart, &[], 50);
        first.push(t.elapsed().as_secs_f64() * 1e3);
        total = p.total;
        let served = ids(&p);
        let skip: Vec<&str> = served.iter().map(String::as_str).collect();
        let t = Instant::now();
        q(&focus, &src, &s, Order::Smart, &skip, 50);
        later.push(t.elapsed().as_secs_f64() * 1e3);
        let t = Instant::now();
        q(&focus, &src, &s, if k % 2 == 0 { Order::Newest } else { Order::Oldest }, &[], 50);
        reorder.push(t.elapsed().as_secs_f64() * 1e3);
        // No idle capture to reuse (G F before the chip answered).
        *focus.warm.lock() = None;
        let t = Instant::now();
        q(&focus, &src, &sess(&format!("c{k}"), now), Order::Smart, &[], 50);
        cold.push(t.elapsed().as_secs_f64() * 1e3);
    }
    println!("focus queue over {total} inbox threads");
    for (name, xs) in [("focus.queue_first", first), ("focus.queue_first_cold", cold), ("focus.queue_page", later), ("focus.queue_reorder", reorder), ("focus.counts", counts)] {
        println!("BENCH {name} p50 {:.2} ms p95 {:.2} ms max {:.2} ms", pct(xs.clone(), 0.5), pct(xs.clone(), 0.95), pct(xs, 1.0));
    }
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
    let ([a, b, _c, d], t0) = abcd(&e);
    // A session started on 8 Aug of the backlog's year would see A..C as recent; this one starts
    // 130 days after A, so A heads its month and D (an hour old, waiting on the user) leads.
    let first = q(&focus, &src, &sess("s1", t0), Order::Smart, &[], 50);
    assert_eq!(first.items[0].row.id, d, "a new session starts in Needs you, at D");
    let a_pos = first.items.iter().position(|i| i.row.id == a).unwrap();
    // Opening A marks it read; an auto-summary lands on B.
    set_unread(&e, &a, false);
    add_ask(&e, &b);
    let again = q(&focus, &src, &sess("s1", t0), Order::Smart, &[], 50);
    assert_eq!(ids(&again), ids(&first), "reading A and an AI line on B must not reorder the session (I2)");
    assert_eq!(again.items[a_pos].row.id, a);
    // Replying to D (someone else no longer wrote last) does not move it either.
    mail_write(&e, "UPDATE Thread SET lastMessageSentTimestamp = ?2, version = version + 1 WHERE id = ?1", rusqlite::params![d, t0]);
    let after_reply = q(&focus, &src, &sess("s1", t0), Order::Smart, &[], 50);
    assert_eq!(ids(&after_reply), ids(&first));
}

#[test]
fn smart_toggle_back_same_order() {
    let e = env(repo().join("tests/fixtures/db/small.db"), true);
    let me = me();
    let trust = TrustSet::default();
    let src = Sources { db: &e.db, splits: &e.splits, appdb: e.splits.appdb(), trust: &trust, me: &me };
    let focus = Focus::default();
    let ([_a, b, c, d], t0) = abcd(&e);
    let s = sess("s1", t0);
    let smart = q(&focus, &src, &s, Order::Smart, &[], 200);
    q(&focus, &src, &s, Order::Newest, &[], 200);
    set_unread(&e, &smart.items[0].row.id, false);
    for id in [&b, &c, &d] {
        add_ask(&e, id);
    }
    let back = q(&focus, &src, &s, Order::Smart, &[], 200);
    assert_eq!(ids(&back), ids(&smart), "Smart, Newest, Smart in one session: the same order");
    assert_eq!(focus.captures.load(SeqCst), 1, "a reorder is a sort of the frozen rows, never a new capture");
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
