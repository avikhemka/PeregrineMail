//! B1 / B3: the first-page fast path returns exactly the snapshot's first rows (order, pins,
//! dedupe), and `threads_pages` serves several pages from one snapshot. Small fixture.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

use rusqlite::Connection;

use super::queries::{PageKeys, Snapshot};
use super::{Db, InboxPin, PinSource, ViewKey};
use crate::types::View;

fn repo() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..")
}

struct Tmp(PathBuf);
impl Drop for Tmp {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn small_db() -> (Tmp, PathBuf) {
    use std::sync::atomic::{AtomicU32, Ordering};
    static N: AtomicU32 = AtomicU32::new(0);
    let dir = std::env::temp_dir().join(format!("peregrine-prefix-test-{}-{}", std::process::id(), N.fetch_add(1, Ordering::SeqCst)));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("edgehill.db");
    std::fs::copy(repo().join("tests/fixtures/db/small.db"), &path).unwrap();
    (Tmp(dir), path)
}

fn role(r: &str) -> View {
    View::Role { role: r.to_string() }
}

/// (key, sort ts) of every row; key is the id, or the rowid for rowid-mode snapshots.
fn rows(s: &Snapshot) -> Vec<(String, i64)> {
    let (keys, ts) = s.page(0, s.len());
    let keys: Vec<String> = match keys {
        PageKeys::Ids(v) => v.into_iter().map(str::to_string).collect(),
        PageKeys::Rowids(v) => v.iter().map(|r| format!("#{r}")).collect(),
    };
    keys.into_iter().zip(ts.iter().copied()).collect()
}

fn views(db: &Db) -> Vec<View> {
    let mut v: Vec<View> = ["inbox", "sent", "trash", "spam", "snoozed", "archive", "important", "all", "starred", "drafts", "bogus"]
        .iter()
        .map(|r| role(r))
        .collect();
    v.extend(db.mailboxes_list().unwrap().into_iter().map(|m| View::Mailbox { id: m.id }));
    v
}

/// Every prefix length agrees with the snapshot built the slow way.
fn assert_prefixes_match(db: &Db, what: &str) {
    let version = db.data_version().unwrap().unwrap();
    for view in views(db) {
        db.clear_snapshots();
        let full = db.snapshot_for(&view, version).unwrap().unwrap();
        let want = rows(&full);
        for need in [1usize, 2, 3, 5, 8, 13, 21, 34, 55, 600] {
            let Some(p) = db.fast_prefix(&view, version, need).unwrap() else {
                assert!(matches!(&view, View::Role { role } if role == "drafts"), "{what} {view:?}: no fast path");
                continue;
            };
            let got = rows(&p.snap);
            if p.complete {
                assert_eq!(got, want, "{what} {view:?} need={need}: complete");
            } else {
                assert_eq!(got, want[..need].to_vec(), "{what} {view:?} need={need}");
            }
            if p.total_exact {
                assert_eq!(p.total as usize, want.len(), "{what} {view:?} need={need} total");
            }
        }
    }
}

#[test]
fn fast_prefix_equals_snapshot_prefix() {
    let (_d, path) = small_db();
    let db = Db::new(path);
    assert_prefixes_match(&db, "no pins");
}

struct Pins(HashMap<String, InboxPin>);
impl PinSource for Pins {
    fn inbox_pins(&self) -> HashMap<String, InboxPin> {
        self.0.clone()
    }
}

#[test]
fn fast_prefix_applies_pins_like_the_snapshot() {
    let (_d, path) = small_db();
    let raw = Connection::open(&path).unwrap();
    let db = Db::new(path.clone());
    let version = db.data_version().unwrap().unwrap();
    let inbox = rows(&db.snapshot_for(&role("inbox"), version).unwrap().unwrap());
    assert!(inbox.len() > 20, "fixture inbox too small");
    let top = inbox[0].1;
    // A thread that is in no inbox (for inject), and one in the archive only.
    let outside: Vec<String> = raw
        .prepare("SELECT id FROM Thread WHERE id NOT IN (SELECT TC.id FROM ThreadCategory TC WHERE TC.value IN (SELECT id FROM Folder WHERE role='inbox' UNION ALL SELECT id FROM Label WHERE role='inbox')) ORDER BY id LIMIT 3")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .map(|r| r.unwrap())
        .collect();
    assert_eq!(outside.len(), 3);
    let mut pins = HashMap::new();
    // The oldest inbox thread returns to the top; one deep thread lifted to the middle; one
    // pinned below its own time (no move); injected follow-ups; a non-injected outsider.
    pins.insert(inbox[inbox.len() - 1].0.clone(), InboxPin { sort_ts: top + 100, inject: false });
    pins.insert(inbox[inbox.len() - 3].0.clone(), InboxPin { sort_ts: inbox[6].1, inject: false });
    pins.insert(inbox[2].0.clone(), InboxPin { sort_ts: 1, inject: false });
    pins.insert(outside[0].clone(), InboxPin { sort_ts: top + 50, inject: true });
    pins.insert(outside[1].clone(), InboxPin { sort_ts: inbox[10].1 - 1, inject: true });
    pins.insert(outside[2].clone(), InboxPin { sort_ts: top + 70, inject: false });
    db.set_pin_source(Arc::new(Pins(pins)));
    assert_prefixes_match(&db, "pins");
    // The lifted ones are really on top.
    let v = db.data_version().unwrap().unwrap();
    let p = db.fast_prefix(&role("inbox"), v, 3).unwrap().unwrap();
    let ids: Vec<String> = rows(&p.snap).into_iter().map(|r| r.0).collect();
    assert_eq!(ids[0], inbox[inbox.len() - 1].0);
    assert_eq!(ids[1], outside[0]);
    assert!(!rows(&db.snapshot_for(&role("inbox"), v).unwrap().unwrap()).iter().any(|r| r.0 == outside[2]));
}

#[test]
fn threads_pages_match_single_pages_and_report_unchanged() {
    let (_d, path) = small_db();
    let db = Arc::new(Db::new(path));
    let me: Vec<String> = Vec::new();
    for view in views(&db) {
        db.clear_snapshots();
        // Cold: fast path (pages ending within FAST_MAX).
        let cold = db.threads_pages(&view, &[0, 5, 10], 5, &me, None).unwrap();
        let pages = cold.pages.clone().unwrap();
        assert_eq!(pages.len(), 3);
        for p in &pages {
            let single = db.threads_page(&view, p.offset, 5, &me).unwrap();
            assert_eq!(
                p.rows.iter().map(|r| (&r.id, r.last_message_at)).collect::<Vec<_>>(),
                single.rows.iter().map(|r| (&r.id, r.last_message_at)).collect::<Vec<_>>(),
                "{view:?} offset {}",
                p.offset
            );
            assert_eq!(p.total, cold.total);
        }
        // threads_page built the snapshot: now exact, and "unchanged" since that version.
        let warm = db.threads_pages(&view, &[0, 5, 10], 5, &me, None).unwrap();
        assert!(warm.total_exact && warm.build_at.is_none(), "{view:?}");
        assert_eq!(warm.version, cold.version);
        let same = db.threads_pages(&view, &[0, 5, 10], 5, &me, Some(&warm.version)).unwrap();
        assert!(same.pages.is_none(), "{view:?}: unchanged");
        assert_eq!(same.total, warm.total);
        let other = db.threads_pages(&view, &[0], 5, &me, Some("stale")).unwrap();
        assert!(other.pages.is_some());
    }
}

#[test]
fn background_build_makes_the_total_exact() {
    let (_d, path) = small_db();
    let db = Arc::new(Db::new(path));
    let r = db.threads_pages(&role("all"), &[0], 3, &[], None).unwrap();
    assert!(!r.total_exact, "all view is longer than 3 rows: estimate first");
    let at = r.build_at.expect("asks for a background build");
    db.build_in_background(role("all"), at);
    db.build_in_background(role("all"), at); // deduped
    db.wait_background();
    let r2 = db.threads_pages(&role("all"), &[0], 3, &[], Some(&r.version)).unwrap();
    assert!(r2.pages.is_none() && r2.total_exact);
    assert_eq!(r2.total, db.threads_page(&role("all"), 0, 1, &[]).unwrap().total);
}

/// A refresh is one call: an engine commit between two pages can't tear them (a moved
/// thread is neither duplicated nor lost across the page boundary).
#[test]
fn batched_pages_are_never_torn() {
    let (_d, path) = small_db();
    Connection::open(&path).unwrap().execute_batch("PRAGMA journal_mode=WAL").unwrap();
    let db = Db::new(path.clone());
    let w = Connection::open(&path).unwrap();
    let full = db.threads_page(&role("inbox"), 0, 1000, &[]).unwrap();
    for (k, row) in full.rows.iter().rev().take(5).enumerate() {
        // The engine bumps a thread from the last page to the top.
        let ts = 1_900_000_000 + k as i64;
        w.execute("UPDATE ThreadCategory SET lastMessageReceivedTimestamp = ?1 WHERE id = ?2", rusqlite::params![ts, row.id]).unwrap();
        w.execute("UPDATE Thread SET lastMessageReceivedTimestamp = ?1 WHERE id = ?2", rusqlite::params![ts, row.id]).unwrap();
        let r = db.threads_pages(&role("inbox"), &[0, 10, 20, 30], 10, &[], None).unwrap();
        let ids: Vec<String> = r.pages.unwrap().into_iter().flat_map(|p| p.rows.into_iter().map(|r| r.id)).collect();
        let uniq: std::collections::HashSet<&String> = ids.iter().collect();
        assert_eq!(uniq.len(), ids.len(), "duplicate across pages");
        assert_eq!(ids.len(), full.rows.len().min(40), "row lost across pages");
        assert_eq!(ids[0], row.id);
    }
}

#[test]
fn concurrent_first_requests_share_one_snapshot_build() {
    let (_d, path) = small_db();
    let db = Arc::new(Db::new(path));
    let v = db.data_version().unwrap().unwrap();
    let snaps: Vec<_> = (0..8)
        .map(|_| {
            let db = db.clone();
            std::thread::spawn(move || db.snapshot_for(&role("all"), v).unwrap().unwrap())
        })
        .collect::<Vec<_>>()
        .into_iter()
        .map(|h| h.join().unwrap())
        .collect();
    assert!(snaps.iter().all(|s| Arc::ptr_eq(s, &snaps[0])), "one build, shared");
}

/// `PRAGMA data_version` restarts low on a new connection. A reopened watcher (after a failed
/// query) must still hand out a higher version, or the "an older build never replaces a newer
/// snapshot" guard would refuse every new snapshot until restart.
#[test]
fn versions_keep_growing_across_a_watcher_reopen() {
    let (_d, path) = small_db();
    let db = Db::new(path.clone());
    let w = Connection::open(&path).unwrap();
    let v0 = db.data_version().unwrap().unwrap();
    for i in 0..20 {
        w.execute("UPDATE Thread SET unread = ?1 WHERE rowid = 1", [i % 2]).unwrap();
        db.data_version().unwrap();
    }
    let high = db.data_version().unwrap().unwrap();
    assert!(high > v0);
    db.threads_page(&role("inbox"), 0, 5, &[]).unwrap(); // snapshot at `high`
    db.reopen_watcher_for_test();
    let after = db.data_version().unwrap().unwrap();
    assert!(after > high, "version went back from {high} to {after}");
    assert_eq!(db.data_version().unwrap().unwrap(), after, "stable without commits");
    // The new version's snapshot is cached (served as exact, "unchanged" on the next ask).
    let r = db.threads_pages(&role("inbox"), &[0], 1000, &[], None).unwrap();
    assert!(r.total_exact);
    assert!(db.snapshot_get(&ViewKey::from(&role("inbox")), after).is_some());
    let same = db.threads_pages(&role("inbox"), &[0], 1000, &[], Some(&r.version)).unwrap();
    assert!(same.pages.is_none());
    w.execute("UPDATE Thread SET unread = 1 WHERE rowid = 1", []).unwrap();
    assert!(db.data_version().unwrap().unwrap() > after);
}

/// B1: while a view's snapshot is rebuilt after a commit, the provisional total is the last
/// snapshot's exact count rather than the plan's estimate.
#[test]
fn provisional_total_is_the_previous_exact_count() {
    let (_d, path) = small_db();
    let db = Db::new(path.clone());
    let exact = db.threads_page(&role("all"), 0, 1, &[]).unwrap().total;
    let w = Connection::open(&path).unwrap();
    w.execute("UPDATE Thread SET unread = 1 - unread WHERE rowid = 1", []).unwrap();
    let r = db.threads_pages(&role("all"), &[0], 3, &[], None).unwrap();
    assert!(!r.total_exact && r.build_at.is_some(), "fast path after the commit");
    assert_eq!(r.total, exact);
}
