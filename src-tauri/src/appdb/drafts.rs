//! Composer draft cache (CMP-7): the latest local state of every open draft, written on each
//! edit so a crash loses nothing. Opaque JSON owned by `crate::compose`; one row per draft,
//! `header_message_id` unique (it is fixed for a draft's life).

use rusqlite::{params, OptionalExtension};

use super::{AppDb, Result};

#[derive(Debug, Clone, PartialEq)]
pub struct DraftRow {
    pub id: String,
    pub account_id: String,
    pub header_message_id: String,
    pub state: serde_json::Value,
    pub created_at: i64,
    pub updated_at: i64,
}

fn from_row(r: &rusqlite::Row) -> rusqlite::Result<DraftRow> {
    Ok(DraftRow {
        id: r.get(0)?,
        account_id: r.get(1)?,
        header_message_id: r.get(2)?,
        state: super::json_col(r, "state_json")?,
        created_at: r.get(4)?,
        updated_at: r.get(5)?,
    })
}

const COLS: &str = "id, account_id, header_message_id, state_json, created_at, updated_at";

impl AppDb {
    /// Insert or replace a draft's cached state (one IMMEDIATE transaction, synchronous=FULL).
    pub fn draft_put(
        &self,
        id: &str,
        account_id: &str,
        header_message_id: &str,
        state: &serde_json::Value,
        now: i64,
    ) -> Result<()> {
        let js = super::to_json(state)?;
        self.write(|tx| {
            tx.execute(
                "INSERT INTO drafts (id, account_id, header_message_id, state_json, created_at, updated_at) \
                 VALUES (?1,?2,?3,?4,?5,?5) ON CONFLICT(id) DO UPDATE SET account_id=excluded.account_id, \
                 header_message_id=excluded.header_message_id, state_json=excluded.state_json, \
                 updated_at=excluded.updated_at",
                params![id, account_id, header_message_id, js, now],
            )?;
            Ok(())
        })
    }

    pub fn draft_get(&self, id: &str) -> Result<Option<DraftRow>> {
        self.read(|c| {
            Ok(c.query_row(&format!("SELECT {COLS} FROM drafts WHERE id=?1"), [id], from_row)
                .optional()?)
        })
    }

    pub fn draft_list(&self) -> Result<Vec<DraftRow>> {
        self.read(|c| {
            let mut s = c.prepare_cached(&format!("SELECT {COLS} FROM drafts ORDER BY updated_at DESC"))?;
            Ok(s.query_map([], from_row)?.collect::<rusqlite::Result<Vec<_>>>()?)
        })
    }

    pub fn draft_delete(&self, id: &str) -> Result<bool> {
        self.write(|tx| Ok(tx.execute("DELETE FROM drafts WHERE id=?1", [id])? > 0))
    }
}

#[cfg(test)]
mod tests {
    use crate::appdb::testutil;
    use serde_json::json;

    #[test]
    fn put_get_list_delete() {
        let t = testutil::open();
        let db = &t.db;
        assert!(db.draft_get("d").unwrap().is_none());
        db.draft_put("d", "a", "h@x", &json!({"v": 1}), 10).unwrap();
        db.draft_put("d", "b", "h@x", &json!({"v": 2}), 20).unwrap();
        let r = db.draft_get("d").unwrap().unwrap();
        assert_eq!((r.account_id.as_str(), r.created_at, r.updated_at), ("b", 10, 20));
        assert_eq!(r.state, json!({"v": 2}));
        assert!(db.draft_put("e", "a", "h@x", &json!({}), 30).is_err(), "hMsgId is unique");
        assert_eq!(db.draft_list().unwrap().len(), 1);
        assert!(db.draft_delete("d").unwrap());
        assert!(!db.draft_delete("d").unwrap());
    }
}
