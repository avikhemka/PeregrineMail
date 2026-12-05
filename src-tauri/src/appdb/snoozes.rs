//! Snoozes: one active snooze per (account, thread). active → woken | cancelled.

use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::{Deserialize, Serialize};

use super::{json_col, new_id, to_json, AppDb, AppDbError, Result};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SnoozeState {
    Active,
    Woken,
    Cancelled,
}

impl SnoozeState {
    fn as_str(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Woken => "woken",
            Self::Cancelled => "cancelled",
        }
    }
    fn parse(s: &str) -> Self {
        match s {
            "woken" => Self::Woken,
            "cancelled" => Self::Cancelled,
            _ => Self::Active,
        }
    }
}

#[derive(Debug, Clone)]
pub struct NewSnooze {
    pub account_id: String,
    pub thread_id: String,
    pub until: i64,
    /// Where the thread lived before it moved to `Peregrine/Snoozed` (restored on wake).
    pub original_folder_ids: Vec<String>,
    pub original_label_ids: Vec<String>,
    /// "If no reply" (docs/remind-me.md §6.2): a reply brings it back and ends it. Otherwise
    /// ("regardless") a reply brings it back and a follow-up brings it back again at `until`.
    pub if_no_reply: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Snooze {
    pub id: String,
    pub account_id: String,
    pub thread_id: String,
    pub until: i64,
    pub original_folder_ids: Vec<String>,
    pub original_label_ids: Vec<String>,
    pub state: SnoozeState,
    pub created_at: i64,
    pub updated_at: i64,
    pub if_no_reply: bool,
}

const COLS: &str = "id, account_id, thread_id, until, original_folder_ids_json, \
    original_label_ids_json, state, created_at, updated_at, if_no_reply";

fn from_row(r: &Row) -> rusqlite::Result<Snooze> {
    Ok(Snooze {
        id: r.get("id")?,
        account_id: r.get("account_id")?,
        thread_id: r.get("thread_id")?,
        until: r.get("until")?,
        original_folder_ids: json_col(r, "original_folder_ids_json")?,
        original_label_ids: json_col(r, "original_label_ids_json")?,
        state: SnoozeState::parse(&r.get::<_, String>("state")?),
        created_at: r.get("created_at")?,
        updated_at: r.get("updated_at")?,
        if_no_reply: r.get("if_no_reply")?,
    })
}

pub(crate) fn query(c: &Connection, where_sql: &str, p: impl rusqlite::Params) -> Result<Vec<Snooze>> {
    let mut s = c.prepare_cached(&format!("SELECT {COLS} FROM snoozes WHERE {where_sql}"))?;
    Ok(s.query_map(p, from_row)?.collect::<rusqlite::Result<Vec<_>>>()?)
}

fn get_in(c: &Connection, id: &str) -> Result<Snooze> {
    c.query_row(&format!("SELECT {COLS} FROM snoozes WHERE id=?1"), [id], from_row)
        .optional()?
        .ok_or_else(|| AppDbError::NotFound { kind: "snooze", id: id.into() })
}

/// Insert, or update the thread's active snooze in place (`until` and mode), in `tx`.
pub(crate) fn snooze_upsert_in(tx: &Connection, s: &NewSnooze, now: i64) -> Result<Snooze> {
    if let Some(existing) =
        query(tx, "account_id=?1 AND thread_id=?2 AND state='active'", params![s.account_id, s.thread_id])?.pop()
    {
        tx.execute(
            "UPDATE snoozes SET until=?2, if_no_reply=?3, updated_at=?4 WHERE id=?1",
            params![existing.id, s.until, s.if_no_reply, now],
        )?;
        return get_in(tx, &existing.id);
    }
    let folders = to_json(&s.original_folder_ids)?;
    let labels = to_json(&s.original_label_ids)?;
    let id = new_id();
    tx.execute(
        "INSERT INTO snoozes (id, account_id, thread_id, until, original_folder_ids_json, \
         original_label_ids_json, state, created_at, updated_at, if_no_reply) \
         VALUES (?1,?2,?3,?4,?5,?6,'active',?7,?7,?8)",
        params![id, s.account_id, s.thread_id, s.until, folders, labels, now, s.if_no_reply],
    )?;
    get_in(tx, &id)
}

/// Active → `to` inside `tx` (the transition rule of [`AppDb::snooze_cancel`]).
pub(crate) fn snooze_finish_in(tx: &Connection, id: &str, to: SnoozeState, now: i64) -> Result<Snooze> {
    let cur = get_in(tx, id)?;
    if cur.state != SnoozeState::Active {
        return Err(AppDbError::IllegalTransition {
            kind: "snooze",
            id: id.into(),
            from: cur.state.as_str().into(),
            to: to.as_str().into(),
        });
    }
    tx.execute("UPDATE snoozes SET state=?2, updated_at=?3 WHERE id=?1", params![id, to.as_str(), now])?;
    get_in(tx, id)
}

impl AppDb {
    /// Snooze a thread. If it is already snoozed, only `until` and the mode change (the
    /// original placement is kept, since the thread is already in Snoozed).
    pub fn snooze_create(&self, s: NewSnooze, now: i64) -> Result<Snooze> {
        self.write(|tx| snooze_upsert_in(tx, &s, now))
    }

    pub fn snooze_get(&self, id: &str) -> Result<Snooze> {
        self.read(|c| get_in(c, id))
    }

    pub fn snooze_active_for_thread(&self, account_id: &str, thread_id: &str) -> Result<Option<Snooze>> {
        self.read(|c| {
            Ok(query(c, "account_id=?1 AND thread_id=?2 AND state='active'", [account_id, thread_id])?.pop())
        })
    }

    pub fn snooze_list_active(&self) -> Result<Vec<Snooze>> {
        self.read(|c| query(c, "state='active' ORDER BY until", []))
    }

    fn snooze_finish(&self, id: &str, to: SnoozeState, now: i64) -> Result<Snooze> {
        self.write(|tx| snooze_finish_in(tx, id, to, now))
    }

    /// Mark woken (call after the thread was moved back).
    pub fn snooze_wake(&self, id: &str, now: i64) -> Result<Snooze> {
        self.snooze_finish(id, SnoozeState::Woken, now)
    }

    /// User unsnoozed it or moved it elsewhere.
    pub fn snooze_cancel(&self, id: &str, now: i64) -> Result<Snooze> {
        self.snooze_finish(id, SnoozeState::Cancelled, now)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::appdb::testutil;

    fn ns(thread: &str, until: i64) -> NewSnooze {
        NewSnooze {
            account_id: "a".into(),
            thread_id: thread.into(),
            until,
            original_folder_ids: vec!["inbox".into()],
            original_label_ids: vec![],
            if_no_reply: true,
        }
    }

    #[test]
    fn create_resnooze_wake_cancel() {
        let t = testutil::open();
        let s = t.db.snooze_create(ns("t1", 100), 1).unwrap();
        assert_eq!(s.state, SnoozeState::Active);
        let s2 = t.db.snooze_create(ns("t1", 200), 2).unwrap();
        assert_eq!((s2.id.as_str(), s2.until), (s.id.as_str(), 200));
        assert_eq!(s2.original_folder_ids, vec!["inbox".to_string()]);
        assert_eq!(t.db.snooze_list_active().unwrap().len(), 1);
        assert_eq!(t.db.snooze_wake(&s.id, 3).unwrap().state, SnoozeState::Woken);
        assert!(matches!(t.db.snooze_wake(&s.id, 4), Err(AppDbError::IllegalTransition { .. })));
        assert!(t.db.snooze_active_for_thread("a", "t1").unwrap().is_none());
        // can snooze again after waking
        let s3 = t.db.snooze_create(ns("t1", 300), 5).unwrap();
        assert_ne!(s3.id, s.id);
        assert_eq!(t.db.snooze_cancel(&s3.id, 6).unwrap().state, SnoozeState::Cancelled);
        assert!(t.db.snooze_cancel(&s3.id, 7).is_err());
    }
}
