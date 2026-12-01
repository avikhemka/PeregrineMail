//! Split inboxes (M4): ordered rule sets stored as opaque JSON.

use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::{Deserialize, Serialize};

use super::{json_col, new_id, to_json, AppDb, AppDbError, Result};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Split {
    pub id: String,
    pub name: String,
    pub position: i64,
    pub rules: serde_json::Value,
    pub created_at: i64,
    pub updated_at: i64,
}

const COLS: &str = "id, name, position, rules_json, created_at, updated_at";

fn from_row(r: &Row) -> rusqlite::Result<Split> {
    Ok(Split {
        id: r.get("id")?,
        name: r.get("name")?,
        position: r.get("position")?,
        rules: json_col(r, "rules_json")?,
        created_at: r.get("created_at")?,
        updated_at: r.get("updated_at")?,
    })
}

fn get_in(c: &Connection, id: &str) -> Result<Split> {
    c.query_row(&format!("SELECT {COLS} FROM splits WHERE id=?1"), [id], from_row)
        .optional()?
        .ok_or_else(|| AppDbError::NotFound { kind: "split", id: id.into() })
}

impl AppDb {
    /// Append a split at the end.
    pub fn split_create(&self, name: &str, rules: &serde_json::Value, now: i64) -> Result<Split> {
        let rules = to_json(rules)?;
        self.write(|tx| {
            let id = new_id();
            tx.execute(
                "INSERT INTO splits (id, name, position, rules_json, created_at, updated_at) \
                 VALUES (?1, ?2, (SELECT COALESCE(MAX(position), -1) + 1 FROM splits), ?3, ?4, ?4)",
                params![id, name, rules, now],
            )?;
            get_in(tx, &id)
        })
    }

    pub fn split_update(&self, id: &str, name: &str, rules: &serde_json::Value, now: i64) -> Result<Split> {
        let rules = to_json(rules)?;
        self.write(|tx| {
            if tx.execute(
                "UPDATE splits SET name=?2, rules_json=?3, updated_at=?4 WHERE id=?1",
                params![id, name, rules, now],
            )? == 0
            {
                return Err(AppDbError::NotFound { kind: "split", id: id.into() });
            }
            get_in(tx, id)
        })
    }

    pub fn split_delete(&self, id: &str) -> Result<()> {
        self.write(|tx| {
            tx.execute("DELETE FROM splits WHERE id=?1", [id])?;
            Ok(())
        })
    }

    pub fn split_list(&self) -> Result<Vec<Split>> {
        self.read(|c| {
            let mut s = c.prepare_cached(&format!("SELECT {COLS} FROM splits ORDER BY position"))?;
            Ok(s.query_map([], from_row)?.collect::<rusqlite::Result<Vec<_>>>()?)
        })
    }

    /// Set the order. `ids` must be exactly the current set of split ids.
    pub fn split_reorder(&self, ids: &[String], now: i64) -> Result<()> {
        self.write(|tx| {
            let mut existing: Vec<String> = {
                let mut s = tx.prepare("SELECT id FROM splits")?;
                s.query_map([], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?
            };
            let mut given = ids.to_vec();
            existing.sort();
            given.sort();
            if existing != given {
                return Err(AppDbError::Conflict("split reorder ids do not match".into()));
            }
            for (i, id) in ids.iter().enumerate() {
                tx.execute(
                    "UPDATE splits SET position=?2, updated_at=?3 WHERE id=?1",
                    params![id, i as i64, now],
                )?;
            }
            Ok(())
        })
    }
}

#[cfg(test)]
mod tests {
    use crate::appdb::testutil;
    use serde_json::json;

    #[test]
    fn create_reorder_update_delete() {
        let t = testutil::open();
        let a = t.db.split_create("VIP", &json!([{"from": "boss@x.com"}]), 1).unwrap();
        let b = t.db.split_create("News", &json!([]), 1).unwrap();
        assert_eq!((a.position, b.position), (0, 1));
        t.db.split_reorder(&[b.id.clone(), a.id.clone()], 2).unwrap();
        let l = t.db.split_list().unwrap();
        assert_eq!(l.iter().map(|s| s.id.as_str()).collect::<Vec<_>>(), [b.id.as_str(), a.id.as_str()]);
        assert!(t.db.split_reorder(&[a.id.clone()], 3).is_err());
        let a2 = t.db.split_update(&a.id, "VIPs", &json!({"x": 1}), 4).unwrap();
        assert_eq!((a2.name.as_str(), a2.rules.clone()), ("VIPs", json!({"x": 1})));
        t.db.split_delete(&b.id).unwrap();
        assert_eq!(t.db.split_list().unwrap().len(), 1);
    }
}
