//! Remind me (docs/remind-me.md §6): one write transaction over both kinds of reminder, the
//! snooze ("away": the thread left the inbox) and the follow-up ("watch": nothing moved). One
//! active reminder per thread: setting one replaces the other kind too.

use rusqlite::params;

use super::followups::{follow_up_cancel_thread_tx, follow_up_reactivate_tx, follow_up_start_tx, follow_up_update_tx};
use super::snoozes::{snooze_finish_in, snooze_upsert_in};
use super::{followups, snoozes, AppDb, AppDbError, FollowUp, NewFollowUp, NewSnooze, Result, Snooze, SnoozeState};

/// What to write for one thread.
pub enum RemindOp<'a> {
    /// Insert a snooze, or update the thread's active one in place (time and mode).
    Away(NewSnooze),
    /// Start a follow-up (replacing the thread's active one).
    Watch(NewFollowUp<'a>),
}

#[derive(Debug, Clone, PartialEq)]
pub enum RemindRow {
    Away(Snooze),
    Watch(FollowUp),
}

impl RemindRow {
    pub fn thread_id(&self) -> &str {
        match self {
            Self::Away(s) => &s.thread_id,
            Self::Watch(f) => &f.thread_id,
        }
    }
}

#[derive(Debug, Clone)]
pub struct RemindWritten {
    pub row: RemindRow,
    /// The thread's reminders this one replaced, as they were (for Z).
    pub replaced: Vec<RemindRow>,
    /// A new snooze: the thread must now move out of the inbox on the server.
    pub moved: bool,
}

/// A reminder as it was before a `remind_set` replaced it (from its view, for Z).
#[derive(Debug, Clone)]
pub struct RemindPrev {
    pub thread_id: String,
    pub away: bool,
    pub id: String,
    pub due: i64,
    pub if_no_reply: bool,
}

impl AppDb {
    /// Every op in one transaction (2,000 threads after ⌘A + H is one fsync, not 2,000).
    pub fn remind_write(&self, ops: &[RemindOp], now: i64) -> Result<Vec<RemindWritten>> {
        self.write(|tx| {
            let mut out = Vec::with_capacity(ops.len());
            for op in ops {
                out.push(match op {
                    RemindOp::Away(n) => {
                        let prev =
                            snoozes::query(tx, "account_id=?1 AND thread_id=?2 AND state='active'", params![n.account_id, n.thread_id])?
                                .pop();
                        let mut replaced: Vec<RemindRow> =
                            follow_up_cancel_thread_tx(tx, &n.account_id, &n.thread_id, now)?.into_iter().map(RemindRow::Watch).collect();
                        let s = snooze_upsert_in(tx, n, now)?;
                        let moved = prev.is_none();
                        replaced.extend(prev.map(RemindRow::Away));
                        RemindWritten { row: RemindRow::Away(s), replaced, moved }
                    }
                    RemindOp::Watch(n) => {
                        let (f, prev) = follow_up_start_tx(tx, n, now)?;
                        RemindWritten { row: RemindRow::Watch(f), replaced: prev.into_iter().map(RemindRow::Watch).collect(), moved: false }
                    }
                });
            }
            Ok(out)
        })
    }

    /// A reply on a "regardless" snooze: the snooze ends (woken) and a "regardless" follow-up
    /// starts at its time, baseline now, in one transaction.
    pub fn snooze_wake_then_watch(&self, s: &Snooze, now: i64) -> Result<(Snooze, FollowUp)> {
        self.write(|tx| {
            let woke = snooze_finish_in(tx, &s.id, SnoozeState::Woken, now)?;
            let n = NewFollowUp {
                account_id: &s.account_id,
                thread_id: &s.thread_id,
                due: s.until,
                cancel_on_reply: false,
                sent_message_id: None,
                sent_hmid: None,
                sent_at: Some(now),
            };
            let (f, _) = follow_up_start_tx(tx, &n, now)?;
            Ok((woke, f))
        })
    }

    /// New time and mode for the thread's active reminder, whichever kind it is.
    pub fn remind_edit_write(&self, thread_id: &str, due: i64, if_no_reply: bool, now: i64) -> Result<RemindRow> {
        self.write(|tx| {
            if let Some(s) = snoozes::query(tx, "thread_id=?1 AND state='active'", [thread_id])?.pop() {
                tx.execute(
                    "UPDATE snoozes SET until=?2, if_no_reply=?3, updated_at=?4 WHERE id=?1",
                    params![s.id, due, if_no_reply, now],
                )?;
                let s = snoozes::query(tx, "id=?1", [&s.id])?.pop().ok_or(AppDbError::NotFound { kind: "snooze", id: s.id })?;
                return Ok(RemindRow::Away(s));
            }
            if let Some(f) = followups::query(tx, "thread_id=?1 AND state='active'", [thread_id])?.pop() {
                return Ok(RemindRow::Watch(follow_up_update_tx(tx, &f.id, due, if_no_reply, now)?));
            }
            Err(AppDbError::NotFound { kind: "reminder", id: thread_id.into() })
        })
    }

    /// Cancel every active reminder of these threads; returns them as they were. The caller
    /// moves the snoozed ones back to the inbox.
    pub fn remind_cancel_write(&self, thread_ids: &[String], now: i64) -> Result<Vec<RemindRow>> {
        self.write(|tx| {
            let mut out = Vec::new();
            for t in thread_ids {
                for s in snoozes::query(tx, "thread_id=?1 AND state='active'", [t])? {
                    out.push(RemindRow::Away(s.clone()));
                    snooze_finish_in(tx, &s.id, SnoozeState::Cancelled, now)?;
                }
                for f in followups::query(tx, "thread_id=?1 AND state='active'", [t])? {
                    out.push(RemindRow::Watch(f.clone()));
                    follow_up_cancel_thread_tx(tx, &f.account_id, &f.thread_id, now)?;
                }
            }
            Ok(out)
        })
    }

    /// Z: these threads' reminders go back to what they were (`prev`). A snooze updated in
    /// place gets its old time and mode; a cancelled one (Remove) is active again; a follow-up
    /// replaced, edited or removed is active again with its old time and mode; anything new is
    /// cancelled. Returns the snoozes cancelled (their threads move back to the inbox) and the
    /// ones active again (their threads leave it again).
    pub fn remind_restore_write(&self, thread_ids: &[String], prev: &[RemindPrev], now: i64) -> Result<(Vec<Snooze>, Vec<Snooze>)> {
        self.write(|tx| {
            let mut back = Vec::new();
            let mut again = Vec::new();
            for t in thread_ids {
                let before: Vec<&RemindPrev> = prev.iter().filter(|p| &p.thread_id == t).collect();
                let cur = snoozes::query(tx, "thread_id=?1 AND state='active'", [t])?;
                let mut kept = false;
                for s in cur {
                    if let Some(p) = before.iter().find(|p| p.away && p.id == s.id) {
                        tx.execute(
                            "UPDATE snoozes SET until=?2, if_no_reply=?3, updated_at=?4 WHERE id=?1",
                            params![s.id, p.due, p.if_no_reply, now],
                        )?;
                        kept = true;
                    } else {
                        back.push(snooze_finish_in(tx, &s.id, SnoozeState::Cancelled, now)?);
                    }
                }
                if !kept {
                    // Removed (⌫ / Remove): the snooze it ended is active again.
                    for p in before.iter().filter(|p| p.away) {
                        if let Some(s) = snoozes::query(tx, "id=?1 AND state='cancelled'", [&p.id])?.pop() {
                            tx.execute(
                                "UPDATE snoozes SET state='active', until=?2, if_no_reply=?3, updated_at=?4 WHERE id=?1",
                                params![s.id, p.due, p.if_no_reply, now],
                            )?;
                            again.extend(snoozes::query(tx, "id=?1", [&s.id])?);
                            break;
                        }
                    }
                }
                for f in followups::query(tx, "thread_id=?1 AND state='active'", [t])? {
                    follow_up_cancel_thread_tx(tx, &f.account_id, &f.thread_id, now)?;
                }
                for p in before.iter().filter(|p| !p.away) {
                    if follow_up_reactivate_tx(tx, &p.id, now)?.is_some() {
                        follow_up_update_tx(tx, &p.id, p.due, p.if_no_reply, now)?;
                    }
                }
            }
            Ok((back, again))
        })
    }
}
