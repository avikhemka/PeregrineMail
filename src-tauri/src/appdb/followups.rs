//! Follow-up reminders: one active per (account, thread).
//! active → fired (due, nobody replied) | cancelled (user) | replied (reply arrived, cancel_on_reply).

use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::{Deserialize, Serialize};

use super::{new_id, AppDb, AppDbError, Result};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum FollowUpState {
    Active,
    Fired,
    Cancelled,
    Replied,
}

impl FollowUpState {
    fn as_str(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Fired => "fired",
            Self::Cancelled => "cancelled",
            Self::Replied => "replied",
        }
    }
    fn parse(s: &str) -> Self {
        match s {
            "fired" => Self::Fired,
            "cancelled" => Self::Cancelled,
            "replied" => Self::Replied,
            _ => Self::Active,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FollowUp {
    pub id: String,
    pub account_id: String,
    pub thread_id: String,
    pub due: i64,
    pub cancel_on_reply: bool,
    /// The message we sent that awaits a reply (replies are messages after it).
    pub sent_message_id: Option<String>,
    pub state: FollowUpState,
    pub created_at: i64,
    pub updated_at: i64,
}

const COLS: &str =
    "id, account_id, thread_id, due, cancel_on_reply, sent_message_id, state, created_at, updated_at";

fn from_row(r: &Row) -> rusqlite::Result<FollowUp> {
    Ok(FollowUp {
        id: r.get("id")?,
        account_id: r.get("account_id")?,
        thread_id: r.get("thread_id")?,
        due: r.get("due")?,
        cancel_on_reply: r.get("cancel_on_reply")?,
        sent_message_id: r.get("sent_message_id")?,
        state: FollowUpState::parse(&r.get::<_, String>("state")?),
        created_at: r.get("created_at")?,
        updated_at: r.get("updated_at")?,
    })
}

pub(crate) fn query(c: &Connection, where_sql: &str, p: impl rusqlite::Params) -> Result<Vec<FollowUp>> {
    let mut s = c.prepare_cached(&format!("SELECT {COLS} FROM follow_ups WHERE {where_sql}"))?;
    Ok(s.query_map(p, from_row)?.collect::<rusqlite::Result<Vec<_>>>()?)
}

fn get_in(c: &Connection, id: &str) -> Result<FollowUp> {
    c.query_row(&format!("SELECT {COLS} FROM follow_ups WHERE id=?1"), [id], from_row)
        .optional()?
        .ok_or_else(|| AppDbError::NotFound { kind: "follow-up", id: id.into() })
}

impl AppDb {
    /// Set (or replace) the active follow-up for a thread.
    pub fn follow_up_set(
        &self,
        account_id: &str,
        thread_id: &str,
        due: i64,
        cancel_on_reply: bool,
        sent_message_id: Option<&str>,
        now: i64,
    ) -> Result<FollowUp> {
        self.write(|tx| {
            tx.execute(
                "UPDATE follow_ups SET state='cancelled', updated_at=?3 \
                 WHERE account_id=?1 AND thread_id=?2 AND state='active'",
                params![account_id, thread_id, now],
            )?;
            let id = new_id();
            tx.execute(
                "INSERT INTO follow_ups (id, account_id, thread_id, due, cancel_on_reply, \
                 sent_message_id, state, created_at, updated_at) VALUES (?1,?2,?3,?4,?5,?6,'active',?7,?7)",
                params![id, account_id, thread_id, due, cancel_on_reply, sent_message_id, now],
            )?;
            get_in(tx, &id)
        })
    }

    pub fn follow_up_get(&self, id: &str) -> Result<FollowUp> {
        self.read(|c| get_in(c, id))
    }

    pub fn follow_up_active_for_thread(&self, account_id: &str, thread_id: &str) -> Result<Option<FollowUp>> {
        self.read(|c| {
            Ok(query(c, "account_id=?1 AND thread_id=?2 AND state='active'", [account_id, thread_id])?.pop())
        })
    }

    pub fn follow_up_list_active(&self) -> Result<Vec<FollowUp>> {
        self.read(|c| query(c, "state='active' ORDER BY due", []))
    }

    fn follow_up_finish(&self, id: &str, to: FollowUpState, now: i64) -> Result<FollowUp> {
        self.write(|tx| {
            let cur = get_in(tx, id)?;
            if cur.state != FollowUpState::Active {
                return Err(AppDbError::IllegalTransition {
                    kind: "follow-up",
                    id: id.into(),
                    from: cur.state.as_str().into(),
                    to: to.as_str().into(),
                });
            }
            tx.execute(
                "UPDATE follow_ups SET state=?2, updated_at=?3 WHERE id=?1",
                params![id, to.as_str(), now],
            )?;
            get_in(tx, id)
        })
    }

    /// The reminder was shown.
    pub fn follow_up_fire(&self, id: &str, now: i64) -> Result<FollowUp> {
        self.follow_up_finish(id, FollowUpState::Fired, now)
    }

    pub fn follow_up_cancel(&self, id: &str, now: i64) -> Result<FollowUp> {
        self.follow_up_finish(id, FollowUpState::Cancelled, now)
    }

    /// A reply arrived on the thread: resolves an active cancel-on-reply follow-up.
    /// Returns the resolved row, if any.
    pub fn follow_up_reply_received(&self, account_id: &str, thread_id: &str, now: i64) -> Result<Option<FollowUp>> {
        self.write(|tx| {
            let Some(f) = query(
                tx,
                "account_id=?1 AND thread_id=?2 AND state='active' AND cancel_on_reply=1",
                [account_id, thread_id],
            )?
            .pop() else {
                return Ok(None);
            };
            tx.execute(
                "UPDATE follow_ups SET state='replied', updated_at=?2 WHERE id=?1",
                params![f.id, now],
            )?;
            Ok(Some(get_in(tx, &f.id)?))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::appdb::testutil;

    #[test]
    fn set_replace_reply_fire() {
        let t = testutil::open();
        let a = t.db.follow_up_set("acc", "t1", 100, true, Some("m1"), 1).unwrap();
        let b = t.db.follow_up_set("acc", "t1", 200, true, Some("m1"), 2).unwrap();
        assert_eq!(t.db.follow_up_get(&a.id).unwrap().state, FollowUpState::Cancelled);
        assert_eq!(t.db.follow_up_active_for_thread("acc", "t1").unwrap().unwrap().id, b.id);
        let r = t.db.follow_up_reply_received("acc", "t1", 3).unwrap().unwrap();
        assert_eq!(r.state, FollowUpState::Replied);
        assert!(t.db.follow_up_reply_received("acc", "t1", 4).unwrap().is_none());

        let c = t.db.follow_up_set("acc", "t2", 100, false, None, 1).unwrap();
        assert!(t.db.follow_up_reply_received("acc", "t2", 3).unwrap().is_none());
        assert_eq!(t.db.follow_up_fire(&c.id, 100).unwrap().state, FollowUpState::Fired);
        assert!(matches!(t.db.follow_up_cancel(&c.id, 101), Err(AppDbError::IllegalTransition { .. })));
    }
}
