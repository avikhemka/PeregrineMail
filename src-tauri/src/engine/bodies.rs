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
}
