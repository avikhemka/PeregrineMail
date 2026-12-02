//! The in-memory evaluator against the SQL reference (`compile` + `run`), the search
//! service on the committed small fixture, recent searches, and an ignored 100k timing test.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Instant;

use rusqlite::Connection;

use super::compile::{compile, Ctx};
use super::eval::{evaluate, Base, EvalError, FtsMap};
use super::service::{SearchError, SearchService, RECENT_MAX};
use super::tests::{ctx, fixture};
use super::{parse, run};
use crate::db::Db;
use crate::types::View;

fn reference(db: &Connection, q: &str) -> Vec<String> {
    run(db, &compile(&parse(q), 100_000, 0, &ctx())).unwrap_or_else(|e| panic!("{q:?}: {e}"))
}

fn fast(db: &Connection, base: &Base, q: &str) -> Vec<String> {
    evaluate(db, base, &parse(q), &ctx(), &|| false)
        .unwrap_or_else(|e| panic!("{q:?}: {e}"))
        .into_iter()
        .map(|p| base.id(p).to_string())
        .collect()
}

const QUERIES: &[&str] = &[
    "", "invoice", "invo", "invo ", "invoice in:spam", "invoice in:anywhere", "from:alice", "from:ali",
    "from:alice@example.com", "to:alice", "subject:report", "\"quarterly report\"", "\"report quarterly\" ",
    "is:unread", "is:read", "is:unread in:inbox", "is:starred", "is:unstarred", "in:starred", "has:attachment",
    "in:inbox", "in:INBOX", "in:receipts", "in:work", "label:Work", "in:sent", "in:\"Sent Mail\"", "in:drafts",
    "in:trash", "-invoice", "invoice -acme", "-in:inbox", "lunch OR quarterly", "is:starred OR has:attachment",
    "(lunch OR is:unread) -acme", "after:2026-11-01", "before:nov 2026", "after:dec 2026", "after:7d",
    "after:today", "after:2026-10-01 before:2026-12-01 report", "after:2026-09-01 before:2026-12-01 report",
    "is:unr", "from:", "-is:unread -has:attachment", "NOT (in:inbox OR in:sent)", "in:spam OR in:trash",
    "-(invoice OR lunch) in:all", "report OR -invoice",
];

#[test]
fn evaluator_matches_sql_reference() {
    let db = fixture();
    let base = Base::build_all(&db, 1).unwrap();
    for q in QUERIES {
        assert_eq!(fast(&db, &base, q), reference(&db, q), "query {q:?}");
    }
}

#[test]
fn evaluator_matches_sql_reference_fuzz() {
    let db = fixture();
    let base = Base::build_all(&db, 1).unwrap();
    let atoms = [
        "invoice", "inv", "report", "lunch", "a", "\"", "(", ")", "-", " ", " ", " ", "OR", "NOT", "from:alice", "to:",
        "subject:", "in:inbox", "in:spam", "in:all", "in:work", "is:unread", "is:starred", "is:read", "has:attachment",
        "before:2026-11-01", "after:2026-10-01", "after:7d", "*", "é", "%",
    ];
    let mut seed: u64 = 0x2545_F491_4F6C_DD1D;
    for _ in 0..3000 {
        let mut q = String::new();
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        for _ in 0..(seed % 9) as usize {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            q.push_str(atoms[(seed % atoms.len() as u64) as usize]);
        }
        assert_eq!(fast(&db, &base, &q), reference(&db, &q), "query {q:?}");
    }
}

#[test]
fn evaluator_stops_when_cancelled() {
    let db = fixture();
    let base = Base::build_all(&db, 1).unwrap();
    let r = evaluate(&db, &base, &parse("invoice is:unread"), &ctx(), &|| true);
    assert!(matches!(r, Err(EvalError::Superseded)));
}

#[test]
fn base_orders_newest_first() {
    let db = fixture();
    let base = Base::build_all(&db, 7).unwrap();
    assert_eq!(base.len(), 5);
    let ids: Vec<&str> = (0..5).map(|i| base.id(i)).collect();
    assert_eq!(ids, ["t1", "t4", "t2", "t3", "t5"]);
    assert!((0..4).all(|i| base.ts(i) >= base.ts(i + 1)));
}

// ------------------------------------------------------------------ service (small fixture)

fn repo() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..")
}

struct Tmp(PathBuf);
impl Drop for Tmp {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn small_db() -> (Tmp, Db) {
    use std::sync::atomic::{AtomicU32, Ordering};
    static N: AtomicU32 = AtomicU32::new(0);
    let dir = std::env::temp_dir().join(format!("peregrine-search-test-{}-{}", std::process::id(), N.fetch_add(1, Ordering::SeqCst)));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("edgehill.db");
    std::fs::copy(repo().join("tests/fixtures/db/small.db"), &path).unwrap();
    (Tmp(dir), Db::new(path))
}

const ME: [&str; 2] = ["alex@acme-workspace.test", "alex.rivera@contoso-corp.test"];
fn me() -> Vec<String> {
    ME.iter().map(|s| s.to_string()).collect()
}

fn now() -> Ctx {
    Ctx::local_now()
}

#[test]
fn search_threads_rows_match_threads_page() {
    let (_t, db) = small_db();
    let svc = SearchService::new(None);
    let me = me();
    // in:inbox is exactly the unified inbox (same date order, same row hydration).
    let s = svc.page(&db, "in:inbox", 0, 1000, &me, &now()).unwrap();
    let v = db.threads_page(&View::Role { role: "inbox".into() }, 0, 1000, &me).unwrap();
    assert!(s.total > 0);
    assert_eq!(s.total, v.total);
    let mut a: Vec<_> = s.rows.iter().map(|r| serde_json::to_value(r).unwrap()).collect();
    let mut b: Vec<_> = v.rows.iter().map(|r| serde_json::to_value(r).unwrap()).collect();
    let key = |x: &serde_json::Value| x["id"].as_str().unwrap().to_string();
    a.sort_by_key(key);
    b.sort_by_key(key);
    assert_eq!(a, b);
    // newest first
    assert!(s.rows.windows(2).all(|w| w[0].last_message_at >= w[1].last_message_at));
}

#[test]
fn search_threads_agrees_with_reference_and_pages() {
    let (_t, db) = small_db();
    let svc = SearchService::new(None);
    let me = me();
    for q in ["budget", "bu", "from:bob", "is:unread", "has:attachment -receipt", "in:trash", "subject:re", "notes OR legal"] {
        let want: Vec<String> = db.with_conn(|c| Ok(super::search_thread_ids(c, q, 100_000, 0)?)).unwrap().unwrap();
        let all = svc.page(&db, q, 0, 1000, &me, &now()).unwrap();
        assert_eq!(all.total as usize, want.len(), "{q}");
        let mut got: Vec<String> = all.rows.iter().map(|r| r.id.clone()).collect();
        let mut want_sorted = want.clone();
        got.sort();
        want_sorted.sort();
        assert_eq!(got, want_sorted, "{q}");
        // paging is a slice of the same ordered list
        let p1 = svc.page(&db, q, 0, 3, &me, &now()).unwrap();
        let p2 = svc.page(&db, q, 3, 3, &me, &now()).unwrap();
        let joined: Vec<&str> = p1.rows.iter().chain(&p2.rows).map(|r| r.id.as_str()).collect();
        let first6: Vec<&str> = all.rows.iter().take(6).map(|r| r.id.as_str()).collect();
        assert_eq!(joined, first6, "{q}");
        assert_eq!(p2.offset, 3);
    }
    assert_eq!(svc.page(&db, "   ", 0, 50, &me, &now()).unwrap().total, 0);
}

#[test]
fn search_threads_sees_engine_writes() {
    let (t, db) = small_db();
    let svc = SearchService::new(None);
    let me = me();
    let before = svc.page(&db, "is:starred", 0, 1000, &me, &now()).unwrap().total;
    let rw = Connection::open(t.0.join("edgehill.db")).unwrap();
    let n = rw.execute("UPDATE Thread SET starred = 1 WHERE starred = 0 AND inAllMail = 1 AND rowid IN (SELECT rowid FROM Thread WHERE starred = 0 AND inAllMail = 1 LIMIT 2)", []).unwrap();
    assert_eq!(n, 2);
    let after = svc.page(&db, "is:starred", 0, 1000, &me, &now()).unwrap().total;
    assert_eq!(after, before + 2);
}

/// Accepts every packet (the server search's engine side).
struct AcceptAll;
impl super::remote::RemoteEngine for AcceptAll {
    fn running(&self, _: &str) -> bool {
        true
    }
    fn send(&self, _: &str, _: &crate::engine::protocol::OutPacket) -> anyhow::Result<()> {
        Ok(())
    }
}

#[test]
fn server_results_follow_local_results() {
    use crate::engine::delta::SearchResult;
    use crate::types::Provider;
    let (t, db) = small_db();
    let svc = SearchService::new(None);
    let me = me();
    let q = "budget";
    let local = svc.page(&db, q, 0, 1000, &me, &now()).unwrap();
    assert!(local.total > 0 && local.rows.iter().all(|r| !r.server));
    let local_ids: Vec<String> = local.rows.iter().map(|r| r.id.clone()).collect();
    // Threads the local query doesn't match, as a server would report them (oldest first, to
    // check the ordering), plus one local hit and an id the DB doesn't have.
    let others: Vec<String> = svc
        .page(&db, "-budget", 0, 1000, &me, &now())
        .unwrap()
        .rows
        .iter()
        .map(|r| r.id.clone())
        .take(5)
        .collect();
    assert_eq!(others.len(), 5);
    let accounts = vec![("acct".to_string(), Provider::Microsoft)];
    let st = svc.remote.start(q, &accounts, &|_| Vec::new(), &AcceptAll, &now()).unwrap();
    let mut reported: Vec<String> = others.iter().rev().cloned().collect();
    reported.push(local_ids[0].clone());
    reported.push("t:not-in-db".into());
    svc.remote.on_result(SearchResult {
        id: st.search_id.clone(),
        account_id: "acct".into(),
        done: true,
        thread_ids: reported,
        ..Default::default()
    });

    let all = svc.page(&db, q, 0, 1000, &me, &now()).unwrap();
    assert_eq!(all.total, local.total + 5);
    assert_eq!((all.server_total, local.server_total), (5, 0));
    let (head, tail) = all.rows.split_at(local.rows.len());
    assert_eq!(head.iter().map(|r| r.id.clone()).collect::<Vec<_>>(), local_ids);
    assert!(head.iter().all(|r| !r.server));
    assert!(tail.iter().all(|r| r.server));
    assert_eq!(tail.iter().map(|r| r.id.clone()).collect::<Vec<_>>(), others, "server rows newest first");
    let v = serde_json::to_value(&tail[0]).unwrap();
    assert_eq!(v["server"], true);
    assert!(serde_json::to_value(&head[0]).unwrap().get("server").is_none());

    // Pages straddling the boundary are slices of the same list.
    let n = local.rows.len() as u32;
    let p = svc.page(&db, q, n - 1, 3, &me, &now()).unwrap();
    let want: Vec<&str> = all.rows[(n - 1) as usize..(n + 2) as usize].iter().map(|r| r.id.as_str()).collect();
    assert_eq!(p.rows.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(), want);
    assert_eq!(p.total, all.total);

    // A thread that becomes a local hit (its body got indexed) leaves the server section.
    let rw = Connection::open(t.0.join("edgehill.db")).unwrap();
    rw.execute(
        "INSERT INTO ThreadSearch (content_id, subject, to_, from_, categories, body) VALUES (?1, 'x', '', '', '', 'budget')",
        [&others[0]],
    )
    .unwrap();
    let after = svc.page(&db, q, 0, 1000, &me, &now()).unwrap();
    assert_eq!(after.total, all.total);
    assert_eq!(after.rows.iter().filter(|r| r.server).count(), 4);
    assert!(after.rows.iter().any(|r| r.id == others[0] && !r.server));

    // Another query text, or a cancelled server search: local results only.
    assert!(svc.page(&db, "budge", 0, 1000, &me, &now()).unwrap().rows.iter().all(|r| !r.server));
    svc.remote.cancel(&AcceptAll, None);
    assert_eq!(svc.page(&db, q, 0, 1000, &me, &now()).unwrap().total, after.total - 4);
}

#[test]
fn search_threads_sees_newly_indexed_threads() {
    let (t, db) = small_db();
    let svc = SearchService::new(None);
    assert_eq!(svc.page(&db, "zebracorn", 0, 10, &[], &now()).unwrap().total, 0);
    let rw = Connection::open(t.0.join("edgehill.db")).unwrap();
    rw.execute(
        "INSERT INTO Thread (id, accountId, version, data, subject, unread, starred, lastMessageReceivedTimestamp, inAllMail, hasAttachments)
         VALUES ('t:new', 'a1', 1, '{}', 'zebracorn sighting', 1, 0, 4102444800, 1, 0)",
        [],
    )
    .unwrap();
    rw.execute("INSERT INTO ThreadSearch (content_id, subject, to_, from_, categories, body) VALUES ('t:new', 'zebracorn sighting', '', '', '', '')", [])
        .unwrap();
    let p = svc.page(&db, "zebracorn", 0, 10, &[], &now()).unwrap();
    assert_eq!(p.total, 1);
    assert_eq!(p.rows[0].id, "t:new");
    // and a removal from the index drops it again
    rw.execute("DELETE FROM ThreadSearch WHERE content_id = 't:new'", []).unwrap();
    assert_eq!(svc.page(&db, "zebracorn", 0, 10, &[], &now()).unwrap().total, 0);
}

/// B9: after an engine commit, a keystroke (new query text) is answered from the previous
/// base while the new one builds in the background; the same query's refresh (what
/// `mail:changed` triggers) waits for the current base and sees the commit.
#[test]
fn keystroke_after_commit_uses_previous_base_until_rebuilt() {
    let (t, db) = small_db();
    let db = Arc::new(db);
    let svc = SearchService::new(None);
    svc.set_background_db(db.clone());
    assert_eq!(svc.page(&db, "zebra", 0, 10, &[], &now()).unwrap().total, 0);
    let rw = Connection::open(t.0.join("edgehill.db")).unwrap();
    index_thread(&rw, "t:zebra", "zebracorn sighting");
    // New text after the commit: served at once from the old base (no new thread yet).
    let stale = svc.page(&db, "zebrac", 0, 10, &[], &now()).unwrap();
    assert_eq!(stale.total, 0, "keystroke answered from the previous base");
    svc.wait_background();
    // The same query again (the refresh): current base.
    let fresh = svc.page(&db, "zebrac", 0, 10, &[], &now()).unwrap();
    assert_eq!(fresh.total, 1);
    assert_eq!(fresh.rows[0].id, "t:zebra");
    // Without a background DB every call waits for the current base.
    let inline = SearchService::new(None);
    inline.page(&db, "a", 0, 10, &[], &now()).unwrap();
    index_thread(&rw, "t:zebra2", "zebracorn again");
    assert_eq!(inline.page(&db, "zebraco", 0, 10, &[], &now()).unwrap().total, 2);
}

/// B9: pages and refreshes of a query answered from the previous base read that base too
/// (pages agree) until the background base lands; then `on_base_ready` fires once and the
/// same query sees the commit.
#[test]
fn stale_answer_pins_its_pages_and_announces_the_new_base() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let (t, db) = small_db();
    let db = Arc::new(db);
    let svc = SearchService::new(None);
    svc.set_background_db(db.clone());
    let ready = Arc::new(AtomicUsize::new(0));
    let r2 = ready.clone();
    svc.set_on_base_ready(Arc::new(move || {
        r2.fetch_add(1, Ordering::SeqCst);
    }));
    svc.page(&db, "zebra", 0, 10, &[], &now()).unwrap();
    let rw = Connection::open(t.0.join("edgehill.db")).unwrap();
    // Hold the base build lock so the background build can't finish while we page.
    let gate = svc.hold_build_for_test();
    index_thread(&rw, "t:zebra", "zebracorn sighting");
    assert_eq!(svc.page(&db, "zebrac", 0, 1, &[], &now()).unwrap().total, 0);
    // Page 1 and a same-query refresh read the same (pinned) base: no blocking, same total.
    assert_eq!(svc.page(&db, "zebrac", 1, 1, &[], &now()).unwrap().total, 0);
    assert_eq!(svc.page(&db, "zebrac", 0, 1, &[], &now()).unwrap().total, 0);
    assert_eq!(ready.load(Ordering::SeqCst), 0);
    drop(gate);
    svc.wait_background();
    assert_eq!(ready.load(Ordering::SeqCst), 1, "the UI is told to re-run the query");
    assert_eq!(svc.page(&db, "zebrac", 0, 10, &[], &now()).unwrap().total, 1);
}

/// B9: a base that was last current long ago (search not used for a while) is never used
/// for a keystroke: the first query after that waits for the current base.
#[test]
fn old_base_is_not_served_to_a_keystroke() {
    let (t, db) = small_db();
    let db = Arc::new(db);
    let svc = SearchService::new(None);
    svc.set_background_db(db.clone());
    svc.page(&db, "zebra", 0, 10, &[], &now()).unwrap();
    let rw = Connection::open(t.0.join("edgehill.db")).unwrap();
    index_thread(&rw, "t:zebra", "zebracorn sighting");
    svc.age_base_for_test();
    assert_eq!(svc.page(&db, "zebrac", 0, 10, &[], &now()).unwrap().total, 1);
}

fn index_thread(rw: &Connection, id: &str, subject: &str) {
    rw.execute(
        "INSERT INTO Thread (id, accountId, version, data, subject, unread, starred, lastMessageReceivedTimestamp, inAllMail, hasAttachments)
         VALUES (?1, 'a1', 1, '{}', ?2, 1, 0, 4102444800, 1, 0)",
        rusqlite::params![id, subject],
    )
    .unwrap();
    rw.execute("INSERT INTO ThreadSearch (content_id, subject, to_, from_, categories, body) VALUES (?1, ?2, '', '', '', '')", rusqlite::params![id, subject])
        .unwrap();
}

/// The engine deletes a thread's search row by rowid and indexes with automatic rowids
/// (max + 1): a deleted top row's rowid is reused with (max, count) unchanged.
#[test]
fn reused_top_rowid_still_maps_to_the_new_thread() {
    let (t, db) = small_db();
    let svc = SearchService::new(None);
    let rw = Connection::open(t.0.join("edgehill.db")).unwrap();
    index_thread(&rw, "t:draft", "zebracorn draft");
    assert_eq!(svc.page(&db, "zebracorn", 0, 10, &[], &now()).unwrap().total, 1);
    let top: i64 = rw.query_row("SELECT max(rowid) FROM ThreadSearch", [], |r| r.get(0)).unwrap();
    rw.execute("DELETE FROM ThreadSearch WHERE rowid = ?1", [top]).unwrap();
    index_thread(&rw, "t:sent", "yakwhistle sent");
    let again: i64 = rw.query_row("SELECT max(rowid) FROM ThreadSearch", [], |r| r.get(0)).unwrap();
    assert_eq!(again, top, "rowid reused (the case under test)");
    let p = svc.page(&db, "yakwhistle", 0, 10, &[], &now()).unwrap();
    assert_eq!(p.total, 1);
    assert_eq!(p.rows[0].id, "t:sent");
    assert_eq!(svc.page(&db, "zebracorn", 0, 10, &[], &now()).unwrap().total, 0);
}

/// The incremental map equals a full rebuild through inserts, deletes and rowid reuse.
#[test]
fn incremental_fts_map_matches_a_full_build() {
    let (t, db) = small_db();
    let rw = Connection::open(t.0.join("edgehill.db")).unwrap();
    let mut map = db.with_conn(|c| Ok(Arc::new(FtsMap::build(c)?))).unwrap().unwrap();
    let check = |map: &Arc<FtsMap>| -> Arc<FtsMap> {
        let next = db.with_conn(|c| Ok(map.refreshed(c)?)).unwrap().unwrap();
        let full = db.with_conn(|c| Ok(FtsMap::build(c)?)).unwrap().unwrap();
        assert_eq!(next.rows_for_test(), full.rows_for_test());
        assert_eq!(next.fingerprint, full.fingerprint);
        assert!(Arc::ptr_eq(&next, map) || next.incremental, "updated in place, not rebuilt");
        next
    };
    // unchanged: the same map comes back
    let same = check(&map);
    assert!(Arc::ptr_eq(&same, &map));
    // new rows
    for i in 0..5 {
        index_thread(&rw, &format!("t:n{i}"), "fresh mail");
    }
    let next = check(&map);
    assert!(!Arc::ptr_eq(&next, &map));
    map = next;
    // a delete in the middle and one at the top, then new rows (one reuses the top rowid)
    rw.execute("DELETE FROM ThreadSearch WHERE rowid = (SELECT min(rowid) + 3 FROM ThreadSearch)", []).unwrap();
    rw.execute("DELETE FROM ThreadSearch WHERE rowid = (SELECT max(rowid) FROM ThreadSearch)", []).unwrap();
    map = check(&map);
    index_thread(&rw, "t:r1", "reuse one");
    index_thread(&rw, "t:r2", "reuse two");
    map = check(&map);
    // the top few deleted and re-indexed as other threads
    rw.execute("DELETE FROM ThreadSearch WHERE rowid > (SELECT max(rowid) - 3 FROM ThreadSearch)", []).unwrap();
    index_thread(&rw, "t:x1", "x");
    index_thread(&rw, "t:x2", "x");
    index_thread(&rw, "t:x3", "x");
    check(&map);
}

#[test]
fn missing_db_is_empty() {
    let db = Db::new(std::env::temp_dir().join("peregrine-search-nope/edgehill.db"));
    let svc = SearchService::new(None);
    let p = svc.page(&db, "invoice", 0, 50, &[], &now()).unwrap();
    assert_eq!(p.total, 0);
}

#[test]
fn newer_query_supersedes_older() {
    let svc = Arc::new(SearchService::new(None));
    let (_t, db) = small_db();
    // Same text never supersedes itself (paging / live refresh of the current query).
    assert!(svc.page(&db, "budget", 0, 10, &[], &now()).is_ok());
    assert!(svc.page(&db, "budget", 10, 10, &[], &now()).is_ok());
    // A generation taken for "a" is stale once "ab" arrives.
    let g_a = svc.generation_for_test("a");
    let g_ab = svc.generation_for_test("ab");
    assert!(g_ab > g_a);
    assert_eq!(svc.generation_for_test("ab"), g_ab);
    assert!(matches!(svc.page_at_generation_for_test(&db, "a", g_a), Err(SearchError::Superseded)));
}

#[test]
fn recent_searches_are_deduped_and_capped() {
    let t = crate::appdb::testutil::open();
    let app = Arc::new(t.db);
    let svc = SearchService::new(Some(app));
    assert!(svc.recent().unwrap().is_empty());
    svc.recent_add("from:alice").unwrap();
    svc.recent_add("  invoice  ").unwrap();
    let l = svc.recent_add("from:alice").unwrap();
    assert_eq!(l, ["from:alice", "invoice"]);
    svc.recent_add("   ").unwrap();
    for i in 0..30 {
        svc.recent_add(&format!("q{i}")).unwrap();
    }
    let l = svc.recent().unwrap();
    assert_eq!(l.len(), RECENT_MAX);
    assert_eq!(l[0], "q29");
    svc.recent_clear().unwrap();
    assert!(svc.recent().unwrap().is_empty());
}

// ------------------------------------------------------------------ timing (100k fixture)

fn pct(mut v: Vec<f64>, p: f64) -> f64 {
    v.sort_by(|a, b| a.partial_cmp(b).unwrap());
    v[((v.len() as f64 - 1.0) * p).round() as usize]
}

/// `cargo test --release --lib search::eval_tests::timing_100k -- --ignored --nocapture`
/// (PEREGRINE_FIXTURE_DB or build/fixtures/edgehill.db). Every sample is a new query text
/// (no result cache), i.e. one keystroke: evaluate + hydrate the first 200 rows.
#[test]
#[ignore]
fn timing_100k() {
    let path = std::env::var_os("PEREGRINE_FIXTURE_DB")
        .map(PathBuf::from)
        .unwrap_or_else(|| repo().join("build/fixtures/edgehill.db"));
    assert!(path.exists(), "generate {} first", path.display());
    let db = Db::new(path.clone());
    let me = me();
    let ctx = now();

    let mut builds = Vec::new();
    for _ in 0..10 {
        let s = Instant::now();
        let b = db.with_conn(|c| Ok(Base::build_all(c, 0)?)).unwrap().unwrap();
        builds.push(s.elapsed().as_secs_f64() * 1e3);
        assert_eq!(b.len(), 100_000);
    }
    println!("{:<44} p50 {:>7.2} ms   p95 {:>7.2} ms", "base + FTS map build (100k threads)", pct(builds.clone(), 0.5), pct(builds, 0.95));
    let fts = db.with_conn(|c| Ok(super::eval::FtsMap::build(c)?)).unwrap().unwrap();
    let mut builds = Vec::new();
    for _ in 0..10 {
        let s = Instant::now();
        db.with_conn(|c| Ok(Base::build(c, 0, &fts)?)).unwrap().unwrap();
        builds.push(s.elapsed().as_secs_f64() * 1e3);
    }
    println!("{:<44} p50 {:>7.2} ms   p95 {:>7.2} ms", "base rebuild after a commit (FTS map kept)", pct(builds.clone(), 0.5), pct(builds, 0.95));

    // What a user types, keystroke by keystroke, plus operator-heavy queries.
    let typed = ["budget", "from:bob", "invoice report", "subject:approval", "is:unread in:inbox", "has:attachment after:30d",
        "in:receipts", "-in:inbox is:starred", "legal OR audit", "\"budget notes\"", "a", "the", "to:alex"];
    let svc = SearchService::new(None);
    svc.page(&db, "warm", 0, 200, &me, &ctx).unwrap(); // builds the base
    let mut all = Vec::new();
    for word in typed {
        let mut samples = Vec::new();
        let mut total = 0;
        for _round in 0..5 {
            for end in 1..=word.len() {
                if !word.is_char_boundary(end) {
                    continue;
                }
                let q = &word[..end];
                svc.clear_results_for_test();
                let s = Instant::now();
                let p = match svc.page(&db, q, 0, 200, &me, &ctx) {
                    Ok(p) => p,
                    Err(SearchError::Superseded) => unreachable!(),
                    Err(SearchError::Other(e)) => panic!("{q}: {e}"),
                };
                samples.push(s.elapsed().as_secs_f64() * 1e3);
                total = p.total;
            }
        }
        println!("{:<44} p50 {:>7.2} ms   p95 {:>7.2} ms   ({total} hits for the full text)", format!("typing {word:?}"), pct(samples.clone(), 0.5), pct(samples.clone(), 0.95));
        all.extend(samples);
    }
    println!("{:<44} p50 {:>7.2} ms   p95 {:>7.2} ms   max {:>7.2} ms (n={})", "ALL keystrokes (warm base)", pct(all.clone(), 0.5), pct(all.clone(), 0.95), pct(all.clone(), 1.0), all.len());

    // First keystroke in a fresh service: FTS map + base build + query (the UI pre-warms
    // this when the bar opens).
    let mut cold = Vec::new();
    for q in ["bud", "from:bo", "is:unread in:inbox", "a"] {
        for _ in 0..5 {
            let svc = SearchService::new(None);
            let s = Instant::now();
            svc.page(&db, q, 0, 200, &me, &ctx).unwrap();
            cold.push(s.elapsed().as_secs_f64() * 1e3);
        }
    }
    println!("{:<44} p50 {:>7.2} ms   p95 {:>7.2} ms", "first keystroke (FTS map + base build)", pct(cold.clone(), 0.5), pct(cold, 0.95));

    // Keystroke right after an engine commit that indexed a message, on a scratch copy of
    // the fixture. B9: served from the previous base while the new one builds in the
    // background (the app's setup); without it, FTS map update + base rebuild + query.
    for background in [false, true] {
        let dir = std::env::temp_dir().join(format!("peregrine-fts-bench-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let copy = dir.join("edgehill.db");
        std::fs::copy(&path, &copy).unwrap();
        let cdb = Arc::new(Db::new(copy.clone()));
        let rw = Connection::open(&copy).unwrap();
        let svc = SearchService::new(None);
        if background {
            svc.set_background_db(cdb.clone());
        }
        svc.page(&cdb, "warm", 0, 200, &me, &ctx).unwrap();
        let mut after_index = Vec::new();
        // The first round (8 keystrokes) warms the freshly copied file's OS cache and is not counted.
        for (i, q) in ["bud", "from:bo", "invoice", "a", "budget", "is:unread in:inbox", "legal", "the"].iter().cycle().take(32).enumerate() {
            rw.execute(
                "INSERT INTO ThreadSearch (content_id, subject, to_, from_, categories, body) VALUES (?1, 'bench new mail', '', '', '', 'body')",
                [format!("bench:{i}")],
            )
            .unwrap();
            svc.clear_results_for_test();
            let s = Instant::now();
            svc.page(&cdb, q, 0, 200, &me, &ctx).unwrap();
            if i >= 8 {
                after_index.push(s.elapsed().as_secs_f64() * 1e3);
            }
        }
        let label = if background { "keystroke after a commit" } else { "keystroke after a commit, inline rebuild" };
        println!("{:<44} p50 {:>7.2} ms   p95 {:>7.2} ms", label, pct(after_index.clone(), 0.5), pct(after_index, 0.95));
        svc.wait_background();
        drop(rw);
        let _ = std::fs::remove_dir_all(&dir);
    }

    // Paging the current query (result cache hit) = slice + hydrate.
    let svc = SearchService::new(None);
    svc.page(&db, "budget", 0, 200, &me, &ctx).unwrap();
    let mut pages = Vec::new();
    for off in (0..20).map(|i| i * 1000) {
        let s = Instant::now();
        svc.page(&db, "budget", off, 200, &me, &ctx).unwrap();
        pages.push(s.elapsed().as_secs_f64() * 1e3);
    }
    println!("{:<44} p50 {:>7.2} ms   p95 {:>7.2} ms", "page of current query (cached hits)", pct(pages.clone(), 0.5), pct(pages, 0.95));
}
