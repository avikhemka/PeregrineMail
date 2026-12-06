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
    /// Message-ID of the sent message: a reply on any account names it (D3 clause 5).
    pub sent_hmid: Option<String>,
    /// When the message we wait on was sent (replies are dated after it).
    pub sent_at: Option<i64>,
    /// A due reminder waiting for its account's sync pass (R16) is not due before this.
    pub hold_until: Option<i64>,
    /// Fired without that sync pass ("couldn't check for replies").
    pub unchecked: bool,
}

/// A reminder to start.
#[derive(Debug, Clone, Default)]
pub struct NewFollowUp<'a> {
    pub account_id: &'a str,
    pub thread_id: &'a str,
    pub due: i64,
    pub cancel_on_reply: bool,
    pub sent_message_id: Option<&'a str>,
    pub sent_hmid: Option<&'a str>,
    pub sent_at: Option<i64>,
}

const COLS: &str = "id, account_id, thread_id, due, cancel_on_reply, sent_message_id, state, created_at, \
     updated_at, sent_hmid, sent_at, hold_until, unchecked";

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
        sent_hmid: r.get("sent_hmid")?,
        sent_at: r.get("sent_at")?,
        hold_until: r.get("hold_until")?,
        unchecked: r.get("unchecked")?,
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

/// Cancel the thread's active follow-up (returned) and insert `n`, in `tx`.
pub(crate) fn follow_up_start_tx(tx: &Connection, n: &NewFollowUp, now: i64) -> Result<(FollowUp, Option<FollowUp>)> {
    let prev = query(tx, "account_id=?1 AND thread_id=?2 AND state='active'", [n.account_id, n.thread_id])?.pop();
    tx.execute(
        "UPDATE follow_ups SET state='cancelled', updated_at=?3 \
         WHERE account_id=?1 AND thread_id=?2 AND state='active'",
        params![n.account_id, n.thread_id, now],
    )?;
    let id = new_id();
    tx.execute(
        "INSERT INTO follow_ups (id, account_id, thread_id, due, cancel_on_reply, \
         sent_message_id, state, created_at, updated_at, sent_hmid, sent_at) \
         VALUES (?1,?2,?3,?4,?5,?6,'active',?7,?7,?8,?9)",
        params![id, n.account_id, n.thread_id, n.due, n.cancel_on_reply, n.sent_message_id, now, n.sent_hmid, n.sent_at],
    )?;
    Ok((get_in(tx, &id)?, prev))
}

/// Cancel every active follow-up of the thread in `tx`; returns them as they were.
pub(crate) fn follow_up_cancel_thread_tx(tx: &Connection, account_id: &str, thread_id: &str, now: i64) -> Result<Vec<FollowUp>> {
    let prev = query(tx, "account_id=?1 AND thread_id=?2 AND state='active'", [account_id, thread_id])?;
    if !prev.is_empty() {
        tx.execute(
            "UPDATE follow_ups SET state='cancelled', updated_at=?3 WHERE account_id=?1 AND thread_id=?2 AND state='active'",
            params![account_id, thread_id, now],
        )?;
    }
    Ok(prev)
}

/// New due time and mode for an active follow-up, in `tx` (a held one is due again).
pub(crate) fn follow_up_update_tx(tx: &Connection, id: &str, due: i64, cancel_on_reply: bool, now: i64) -> Result<FollowUp> {
    let n = tx.execute(
        "UPDATE follow_ups SET due=?2, cancel_on_reply=?3, hold_until=NULL, updated_at=?4 WHERE id=?1 AND state='active'",
        params![id, due, cancel_on_reply, now],
    )?;
    if n == 0 {
        return Err(AppDbError::NotFound { kind: "follow-up", id: id.into() });
    }
    get_in(tx, id)
}

/// Z: a follow-up cancelled by a replacement is active again (if no other one is).
pub(crate) fn follow_up_reactivate_tx(tx: &Connection, id: &str, now: i64) -> Result<Option<FollowUp>> {
    let Some(f) = get_in(tx, id).ok() else { return Ok(None) };
    if f.state != FollowUpState::Cancelled
        || !query(tx, "account_id=?1 AND thread_id=?2 AND state='active'", [f.account_id.as_str(), f.thread_id.as_str()])?.is_empty()
    {
        return Ok(None);
    }
    tx.execute("UPDATE follow_ups SET state='active', updated_at=?2 WHERE id=?1", params![id, now])?;
    Ok(Some(get_in(tx, id)?))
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
        self.follow_up_start(
            NewFollowUp { account_id, thread_id, due, cancel_on_reply, sent_message_id, ..Default::default() },
            now,
        )
    }

    /// Set (or replace: one active per thread) a reminder, in one transaction.
    pub fn follow_up_start(&self, n: NewFollowUp, now: i64) -> Result<FollowUp> {
        self.follow_up_start_in(n, None, now)
    }

    /// The reminder a confirmed send asked for: inserted and its outbox row marked
    /// `remind_started` in one transaction (a crash before it leaves the row to be retried).
    pub fn follow_up_start_for_send(&self, n: NewFollowUp, outbox_id: &str, now: i64) -> Result<FollowUp> {
        self.follow_up_start_in(n, Some(outbox_id), now)
    }

    fn follow_up_start_in(&self, n: NewFollowUp, outbox_id: Option<&str>, now: i64) -> Result<FollowUp> {
        self.write(|tx| {
            if let Some(oid) = outbox_id {
                tx.execute("UPDATE outbox SET remind_started=1 WHERE id=?1", [oid])?;
            }
            follow_up_start_tx(tx, &n, now).map(|(f, _)| f)
        })
    }

    /// R16: a due reminder waits for its account's sync pass until `until`.
    pub fn follow_up_hold(&self, id: &str, until: i64) -> Result<()> {
        self.write(|tx| {
            tx.execute("UPDATE follow_ups SET hold_until=?2 WHERE id=?1 AND state='active'", params![id, until])?;
            Ok(())
        })
    }

    /// The account finished a sync pass: its waiting reminders are due again. Returns how many.
    pub fn follow_up_release_holds(&self, account_id: &str) -> Result<usize> {
        self.write(|tx| {
            Ok(tx.execute(
                "UPDATE follow_ups SET hold_until=NULL \
                 WHERE account_id=?1 AND state='active' AND hold_until IS NOT NULL",
                [account_id],
            )?)
        })
    }

    /// Active cancel-on-reply reminders waiting on a sent message with this Message-ID.
    pub fn follow_up_by_sent_hmid(&self, hmid: &str) -> Result<Vec<FollowUp>> {
        self.read(|c| query(c, "state='active' AND cancel_on_reply=1 AND sent_hmid=?1", [hmid]))
    }

    /// A reply was found for this reminder (possibly on another account): active → replied.
    pub fn follow_up_mark_replied(&self, id: &str, now: i64) -> Result<FollowUp> {
        self.follow_up_finish(id, FollowUpState::Replied, now)
    }

    /// Fired without the sync check (R16 after 30 minutes).
    pub fn follow_up_fire_unchecked(&self, id: &str, now: i64) -> Result<FollowUp> {
        let f = self.follow_up_finish(id, FollowUpState::Fired, now)?;
        self.write(|tx| {
            tx.execute("UPDATE follow_ups SET unchecked=1 WHERE id=?1", [id])?;
            get_in(tx, &f.id)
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
    fn start_hold_release_and_cross_account_lookup() {
        let t = testutil::open();
        let f = t
            .db
            .follow_up_start(
                NewFollowUp {
                    account_id: "acc",
                    thread_id: "t1",
                    due: 100,
                    cancel_on_reply: true,
                    sent_message_id: Some("m1"),
                    sent_hmid: Some("abc@peregrine"),
                    sent_at: Some(50),
                },
                60,
            )
            .unwrap();
        assert_eq!((f.sent_hmid.as_deref(), f.sent_at, f.hold_until, f.unchecked), (Some("abc@peregrine"), Some(50), None, false));
        assert_eq!(t.db.follow_up_by_sent_hmid("abc@peregrine").unwrap().len(), 1);
        assert_eq!(t.db.due_items(100).unwrap().follow_ups.len(), 1);
        t.db.follow_up_hold(&f.id, 160).unwrap();
        assert!(t.db.due_items(150).unwrap().follow_ups.is_empty(), "held: not due, so the timer does not spin");
        assert_eq!(t.db.next_due_at().unwrap(), Some(160));
        assert_eq!(t.db.follow_up_release_holds("acc").unwrap(), 1);
        assert_eq!(t.db.due_items(150).unwrap().follow_ups.len(), 1);
        let u = t.db.follow_up_fire_unchecked(&f.id, 170).unwrap();
        assert_eq!((u.state, u.unchecked), (FollowUpState::Fired, true));
        assert!(t.db.follow_up_by_sent_hmid("abc@peregrine").unwrap().is_empty());
    }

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
