//! Undo history: a bounded ring (newest `UNDO_CAPACITY` rows) of reversible actions.
//! The payload is whatever the caller needs to build the inverse task
//! (e.g. the original ChangeFolderTask plus its `undoPlacements`).

use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::{Deserialize, Serialize};

use super::{json_col, to_json, AppDb, AppDbError, Result};

pub const UNDO_CAPACITY: i64 = 100;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UndoEntry {
    pub id: i64,
    pub account_id: Option<String>,
    pub kind: String,
    pub payload: serde_json::Value,
    pub created_at: i64,
    pub undone: bool,
}

const COLS: &str = "id, account_id, kind, payload_json, created_at, undone";

fn from_row(r: &Row) -> rusqlite::Result<UndoEntry> {
    Ok(UndoEntry {
        id: r.get("id")?,
        account_id: r.get("account_id")?,
        kind: r.get("kind")?,
        payload: json_col(r, "payload_json")?,
        created_at: r.get("created_at")?,
        undone: r.get("undone")?,
    })
}

fn get_in(c: &Connection, id: i64) -> Result<UndoEntry> {
    c.query_row(&format!("SELECT {COLS} FROM undo_history WHERE id=?1"), [id], from_row)
        .optional()?
        .ok_or_else(|| AppDbError::NotFound { kind: "undo entry", id: id.to_string() })
}

impl AppDb {
    /// Record a reversible action; drops the oldest beyond `UNDO_CAPACITY`.
    pub fn undo_push(
        &self,
        kind: &str,
        account_id: Option<&str>,
        payload: &serde_json::Value,
        now: i64,
    ) -> Result<UndoEntry> {
        let p = to_json(payload)?;
        self.write(|tx| {
            tx.execute(
                "INSERT INTO undo_history (account_id, kind, payload_json, created_at) VALUES (?1,?2,?3,?4)",
                params![account_id, kind, p, now],
            )?;
            let id = tx.last_insert_rowid();
            tx.execute(
                "DELETE FROM undo_history WHERE id <= ?1 - ?2",
                params![id, UNDO_CAPACITY],
            )?;
            get_in(tx, id)
        })
    }

    /// Replace an entry's payload (e.g. once `undoPlacements` arrives in the Task delta).
    pub fn undo_update_payload(&self, id: i64, payload: &serde_json::Value) -> Result<UndoEntry> {
        let p = to_json(payload)?;
        self.write(|tx| {
            if tx.execute("UPDATE undo_history SET payload_json=?2 WHERE id=?1", params![id, p])? == 0 {
                return Err(AppDbError::NotFound { kind: "undo entry", id: id.to_string() });
            }
            get_in(tx, id)
        })
    }

    /// The newest entry not yet undone.
    pub fn undo_peek(&self) -> Result<Option<UndoEntry>> {
        self.read(|c| {
            Ok(c.query_row(
                &format!("SELECT {COLS} FROM undo_history WHERE undone=0 ORDER BY id DESC LIMIT 1"),
                [],
                from_row,
            )
            .optional()?)
        })
    }

    /// Mark undone. Refuses an entry that was already undone.
    pub fn undo_mark_undone(&self, id: i64) -> Result<UndoEntry> {
        self.write(|tx| {
            let cur = get_in(tx, id)?;
            if cur.undone {
                return Err(AppDbError::IllegalTransition {
                    kind: "undo",
                    id: id.to_string(),
                    from: "undone".into(),
                    to: "undone".into(),
                });
            }
            tx.execute("UPDATE undo_history SET undone=1 WHERE id=?1", [id])?;
            get_in(tx, id)
        })
    }

    /// Newest first.
    pub fn undo_recent(&self, limit: i64) -> Result<Vec<UndoEntry>> {
        self.read(|c| {
            let mut s = c.prepare_cached(&format!(
                "SELECT {COLS} FROM undo_history ORDER BY id DESC LIMIT ?1"
            ))?;
            Ok(s.query_map([limit], from_row)?.collect::<rusqlite::Result<Vec<_>>>()?)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::appdb::testutil;
    use serde_json::json;

    #[test]
    fn ring_is_bounded_and_peek_skips_undone() {
        let t = testutil::open();
        for i in 0..(UNDO_CAPACITY + 25) {
            t.db.undo_push("archive", Some("acc"), &json!({"n": i}), i).unwrap();
        }
        let all = t.db.undo_recent(1000).unwrap();
        assert_eq!(all.len() as i64, UNDO_CAPACITY);
        assert_eq!(all[0].payload, json!({"n": UNDO_CAPACITY + 24}));
        assert_eq!(all.last().unwrap().payload, json!({"n": 25}));

        let top = t.db.undo_peek().unwrap().unwrap();
        t.db.undo_mark_undone(top.id).unwrap();
        assert!(t.db.undo_mark_undone(top.id).is_err());
        assert_eq!(t.db.undo_peek().unwrap().unwrap().payload, json!({"n": UNDO_CAPACITY + 23}));
        let e = t.db.undo_update_payload(top.id, &json!({"undoPlacements": {}})).unwrap();
        assert_eq!(e.payload, json!({"undoPlacements": {}}));
    }
}
