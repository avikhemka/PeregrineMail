//! Body requests (docs/engine-protocol.md §3.2, §7 item 8). `bodies_request` only receives
//! message ids, so the supervisor looks up each message's `accountId` with a short read-only
//! query on edgehill.db (decision: callers don't need to pass account ids; the UI may not
//! track them per message). The same query prunes ids whose body has arrived
//! (`MessageBody.value` non-NULL) or whose message no longer exists, so the pending set
//! converges even when a body delta was missed across an engine restart.

use std::collections::{HashMap, HashSet};
use std::path::Path;

use anyhow::Result;
use rusqlite::{Connection, OpenFlags};

use crate::types::BodyProgress;

/// Per message id: (account id, has body). Missing ids are not in the map.
pub fn lookup(db: &Path, ids: &[String]) -> Result<HashMap<String, (String, bool)>> {
    let mut out = HashMap::new();
    if ids.is_empty() {
        return Ok(out);
    }
    let conn = Connection::open_with_flags(
        db,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    conn.busy_timeout(std::time::Duration::from_secs(2))?;
    for chunk in ids.chunks(400) {
        let placeholders = vec!["?"; chunk.len()].join(",");
        let sql = format!(
            "SELECT m.id, m.accountId, b.value IS NOT NULL FROM Message m \
             LEFT JOIN MessageBody b ON b.id = m.id WHERE m.id IN ({placeholders})"
        );
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(rusqlite::params_from_iter(chunk.iter()), |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, bool>(2)?,
            ))
        })?;
        for row in rows {
            let (id, acct, has) = row?;
            out.insert(id, (acct, has));
        }
    }
    Ok(out)
}

/// Groups ids that still need a body by account.
pub fn group_needing_bodies(db: &Path, ids: &[String]) -> Result<HashMap<String, Vec<String>>> {
    let found = lookup(db, ids)?;
    let mut by_acct: HashMap<String, Vec<String>> = HashMap::new();
    let mut seen = HashSet::new();
    for id in ids {
        if !seen.insert(id) {
            continue;
        }
        if let Some((acct, false)) = found.get(id) {
            by_acct.entry(acct.clone()).or_default().push(id.clone());
        }
    }
    Ok(by_acct)
}

/// Of `pending`, the ids that still exist and have no body.
pub fn still_needed(db: &Path, pending: &[String]) -> Result<Vec<String>> {
    let found = lookup(db, pending)?;
    Ok(pending
        .iter()
        .filter(|id| matches!(found.get(*id), Some((_, false))))
        .cloned()
        .collect())
}

/// The offline body download of one account (engine-protocol §4.4): how many messages the
/// engine wants a body for, and how many of them still have none. "Wanted" mirrors the
/// engine's prefetch (patch 0002 window, `shouldCacheBodiesInFolder`): messages with a server
/// copy in a folder other than spam or trash, dated inside the window (`window` is
/// `BODY_SYNC_MAX_AGE_DAYS`: whole days or `all`), plus drafts of any age. A message counts
/// as done once it has a `MessageBody` row: a stored body, a fetch that failed for good, or
/// one being fetched right now. The missing side is an index probe per message (no body
/// pages are read): ~0.3 s on 30k messages, so callers run it off the async runtime, cache
/// it and throttle it (see `BODY_PROGRESS_EVERY` in mod.rs).
pub fn progress(db: &Path, account_id: &str, window: &str, now_unix: i64) -> Result<BodyProgress> {
    let conn = Connection::open_with_flags(
        db,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    conn.busy_timeout(std::time::Duration::from_secs(2))?;
    let days = window.trim().parse::<i64>().ok().filter(|d| *d >= 1);
    let in_window = if days.is_some() { "(m.date > ?2 OR m.draft = 1) AND " } else { "" };
    let sql = format!(
        "SELECT COUNT(*), TOTAL(NOT EXISTS (SELECT 1 FROM MessageBody b WHERE b.id = m.id)) \
         FROM Message m WHERE m.accountId = ?1 AND {in_window}\
         EXISTS (SELECT 1 FROM MessageFolder mf WHERE mf.messageId = m.id AND mf.remoteUID > 0 \
         AND mf.folderId NOT IN (SELECT id FROM Folder WHERE accountId = ?1 AND role IN ('spam', 'trash')))"
    );
    let mut stmt = conn.prepare(&sql)?;
    let row = |r: &rusqlite::Row| Ok((r.get::<_, i64>(0)?, r.get::<_, f64>(1)?));
    let (want, missing) = match days {
        Some(d) => stmt.query_row(rusqlite::params![account_id, (now_unix - d * 86_400) as f64], row)?,
        None => stmt.query_row(rusqlite::params![account_id], row)?,
    };
    Ok(BodyProgress::new((want - missing as i64).max(0) as u64, want.max(0) as u64))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn groups_and_prunes() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("edgehill.db");
        let c = Connection::open(&db).unwrap();
        c.execute_batch(
            "CREATE TABLE Message (id VARCHAR(40) PRIMARY KEY, accountId VARCHAR(8), threadId VARCHAR(40));
             CREATE TABLE MessageBody (id VARCHAR(40) PRIMARY KEY, value TEXT, fetchedAt DATETIME);
             INSERT INTO Message VALUES ('m1','a','t1'),('m2','a','t2'),('m3','b','t3'),('m4','b','t4');
             INSERT INTO MessageBody VALUES ('m2','<p>x</p>',0),('m4',NULL,0);",
        )
        .unwrap();
        drop(c);
        let ids: Vec<String> = ["m1", "m2", "m3", "m4", "gone", "m1"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        let g = group_needing_bodies(&db, &ids).unwrap();
        assert_eq!(g.get("a").unwrap(), &vec!["m1".to_string()]);
        assert_eq!(
            g.get("b").unwrap(),
            &vec!["m3".to_string(), "m4".to_string()]
        );
        let s = still_needed(&db, &ids[..5]).unwrap();
        assert_eq!(s, vec!["m1", "m3", "m4"]);
    }

    #[test]
    fn body_progress_counts_the_window() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("edgehill.db");
        let c = Connection::open(&db).unwrap();
        let now = 1_000 * 86_400_i64;
        let old = (now - 400 * 86_400) as f64;
        let new = (now - 10 * 86_400) as f64;
        c.execute_batch(&format!(
            "CREATE TABLE Folder (id VARCHAR(40) PRIMARY KEY, accountId VARCHAR(8), role VARCHAR(255));
             CREATE TABLE Message (id VARCHAR(40) PRIMARY KEY, accountId VARCHAR(8), date DATETIME, draft TINYINT(1));
             CREATE TABLE MessageBody (id VARCHAR(40) PRIMARY KEY, value TEXT, fetchedAt DATETIME);
             CREATE TABLE MessageFolder (rowid INTEGER PRIMARY KEY, accountId VARCHAR(8), messageId VARCHAR(40), folderId VARCHAR(40), remoteUID INTEGER);
             CREATE INDEX MessageFolderMessageIndex ON MessageFolder (messageId);
             INSERT INTO Folder VALUES ('all','a','all'),('spam','a','spam'),('trash','a','trash'),('b-in','b','inbox');
             -- a: n1 stored, n2 missing, n3 failed for good (row, NULL value, stamped), o1 old stored,
             -- o2 old missing, d1 old draft missing, s1 spam-only missing, t1 trash + All Mail stored,
             -- g1 no server copy (remoteUID 0), missing.
             INSERT INTO Message VALUES ('n1','a',{new},0),('n2','a',{new},0),('n3','a',{new},0),
               ('o1','a',{old},0),('o2','a',{old},0),('d1','a',{old},1),('s1','a',{new},0),('t1','a',{new},0),
               ('g1','a',{new},0),('x1','b',{new},0);
             INSERT INTO MessageFolder (accountId, messageId, folderId, remoteUID) VALUES
               ('a','n1','all',1),('a','n2','all',2),('a','n3','all',3),('a','o1','all',4),('a','o2','all',5),
               ('a','d1','all',6),('a','s1','spam',7),('a','t1','trash',8),('a','t1','all',9),('a','g1','all',0),
               ('b','x1','b-in',1);
             INSERT INTO MessageBody VALUES ('n1','<p>x</p>','2026-01-01'),('n3',NULL,'2026-01-01'),
               ('o1','<p>y</p>','2026-01-01'),('t1','<p>z</p>','2026-01-01');"
        ))
        .unwrap();
        drop(c);
        // All: n1 n2 n3 o1 o2 d1 t1 wanted (s1 spam-only, g1 no copy, x1 other account);
        // n2 o2 d1 missing.
        let p = progress(&db, "a", "all", now).unwrap();
        assert_eq!((p.have, p.want), (4, 7), "{p:?}");
        assert_eq!(p.fraction, 0.57);
        assert!(!p.complete());
        // 90 days: n1 n2 n3 t1 plus the old draft d1; n2 d1 missing.
        let p = progress(&db, "a", "90", now).unwrap();
        assert_eq!((p.have, p.want), (3, 5), "{p:?}");
        assert_eq!(p.fraction, 0.6);
        // Nothing wanted reads complete.
        let p = progress(&db, "zz", "all", now).unwrap();
        assert_eq!((p.have, p.want, p.fraction), (0, 0, 1.0));
        assert!(p.complete());
        assert_eq!(BodyProgress::new(995, 1000).fraction, 0.99, "floored");
    }
}
