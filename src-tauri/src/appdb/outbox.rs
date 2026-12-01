//! Outbox: the app-side send state machine (engine-protocol §3.5, m0-findings Decision 6).
//!
//! ```text
//!   create ──► held ───────────┐            (undo window; send_at = window end)
//!          ├─► scheduled ──────┤            (send later; send_at = when)
//!          └─► queued ◄────────┘ release    (ready; not yet given to the engine)
//!                │ mark_sending(task id)    committed BEFORE the queue-task packet
//!                ▼
//!             sending ──► failed            (task complete + error)
//!                │  └───► sent              (found in Sent before the task delta)
//!                ▼ task complete, no error / engine or app died while remote
//!         confirm-pending ──► sent          (Message with hMsgId found in Sent)
//!                │      └───► failed        (late task error)
//!                ▼ not found in Sent within the window
//!             unknown ──► sent              (found later)
//!   failed / unknown ──► queued             (user-initiated retry only; never automatic)
//! ```
//!
//! `cancel` deletes a row that never reached the engine (held / scheduled / queued)
//! or that the user discards (failed / unknown). Every transition is one transaction
//! that re-reads the current state; an illegal one returns `IllegalTransition`.

use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::{Deserialize, Serialize};

use super::{json_col, new_id, to_json, AppDb, AppDbError, Result};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum OutboxState {
    Queued,
    Held,
    Scheduled,
    Sending,
    ConfirmPending,
    Sent,
    Failed,
    Unknown,
}

impl OutboxState {
    pub const ALL: [OutboxState; 8] = [
        Self::Queued,
        Self::Held,
        Self::Scheduled,
        Self::Sending,
        Self::ConfirmPending,
        Self::Sent,
        Self::Failed,
        Self::Unknown,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::Held => "held",
            Self::Scheduled => "scheduled",
            Self::Sending => "sending",
            Self::ConfirmPending => "confirm-pending",
            Self::Sent => "sent",
            Self::Failed => "failed",
            Self::Unknown => "unknown",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|st| st.as_str() == s)
    }

    /// The single source of truth for legal transitions.
    pub fn can_transition(self, to: OutboxState) -> bool {
        use OutboxState::*;
        matches!(
            (self, to),
            (Held, Queued)
                | (Scheduled, Queued)
                | (Queued, Sending)
                | (Sending, ConfirmPending)
                | (Sending, Failed)
                | (Sending, Sent)
                | (ConfirmPending, Sent)
                | (ConfirmPending, Unknown)
                | (ConfirmPending, Failed)
                | (Unknown, Sent)
                | (Unknown, Queued)
                | (Failed, Queued)
        )
    }

    /// States the user may delete the row from (never once the engine may hold it).
    pub fn can_cancel(self) -> bool {
        use OutboxState::*;
        matches!(self, Held | Scheduled | Queued | Failed | Unknown)
    }
}

/// How a new outbox row starts.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SendMode {
    /// No undo window: ready to queue to the engine.
    Now,
    /// Undo-send: held until `until` (unix s), then released.
    UndoWindow { until: i64 },
    /// Send later at `at` (unix s).
    At { at: i64 },
}

#[derive(Debug, Clone)]
pub struct NewOutboxItem {
    pub account_id: String,
    pub header_message_id: String,
    /// Full draft Message JSON as it will go into `SendDraftTask.draft`.
    pub draft: serde_json::Value,
    /// Local attachment file paths; kept until delivery is confirmed.
    pub attachments: Vec<String>,
    pub mode: SendMode,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutboxItem {
    pub id: String,
    pub account_id: String,
    pub header_message_id: String,
    pub draft: serde_json::Value,
    pub state: OutboxState,
    pub send_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
    pub engine_task_id: Option<String>,
    pub error: Option<String>,
    pub attempts: i64,
    /// The engine or app exited while this send's task was `remote`.
    pub interrupted: bool,
    pub attachments: Vec<String>,
}

const COLS: &str = "id, account_id, header_message_id, draft_json, state, send_at, created_at, \
     updated_at, engine_task_id, error, attempts, interrupted, attachments_json";

pub(crate) fn from_row(r: &Row) -> rusqlite::Result<OutboxItem> {
    let state: String = r.get("state")?;
    Ok(OutboxItem {
        id: r.get("id")?,
        account_id: r.get("account_id")?,
        header_message_id: r.get("header_message_id")?,
        draft: json_col(r, "draft_json")?,
        state: OutboxState::parse(&state).ok_or_else(|| {
            rusqlite::Error::FromSqlConversionFailure(
                0,
                rusqlite::types::Type::Text,
                format!("bad outbox state {state}").into(),
            )
        })?,
        send_at: r.get("send_at")?,
        created_at: r.get("created_at")?,
        updated_at: r.get("updated_at")?,
        engine_task_id: r.get("engine_task_id")?,
        error: r.get("error")?,
        attempts: r.get("attempts")?,
        interrupted: r.get("interrupted")?,
        attachments: json_col(r, "attachments_json")?,
    })
}

fn get_in(c: &Connection, id: &str) -> Result<OutboxItem> {
    c.query_row(&format!("SELECT {COLS} FROM outbox WHERE id = ?1"), [id], from_row)
        .optional()?
        .ok_or_else(|| AppDbError::NotFound {
            kind: "outbox item",
            id: id.to_string(),
        })
}

pub(crate) fn query(c: &Connection, where_sql: &str, p: impl rusqlite::Params) -> Result<Vec<OutboxItem>> {
    let mut s = c.prepare_cached(&format!("SELECT {COLS} FROM outbox WHERE {where_sql}"))?;
    let rows = s.query_map(p, from_row)?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

/// Column changes applied together with a transition.
#[derive(Default)]
struct Patch<'a> {
    engine_task_id: Option<&'a str>,
    clear_task: bool,
    error: Option<&'a str>,
    clear_error: bool,
    interrupted: Option<bool>,
    bump_attempts: bool,
    send_at: Option<Option<i64>>,
}

impl AppDb {
    // ---- creation -------------------------------------------------------

    /// Record a send before anything is queued to the engine.
    pub fn outbox_create(&self, item: NewOutboxItem, now: i64) -> Result<OutboxItem> {
        let (state, send_at) = match item.mode {
            SendMode::Now => (OutboxState::Queued, None),
            SendMode::UndoWindow { until } => (OutboxState::Held, Some(until)),
            SendMode::At { at } => (OutboxState::Scheduled, Some(at)),
        };
        let id = new_id();
        let draft = to_json(&item.draft)?;
        let atts = to_json(&item.attachments)?;
        self.write(|tx| {
            let n = tx.execute(
                "INSERT INTO outbox (id, account_id, header_message_id, draft_json, state, send_at, \
                 created_at, updated_at, attachments_json) VALUES (?1,?2,?3,?4,?5,?6,?7,?7,?8) \
                 ON CONFLICT(header_message_id) DO NOTHING",
                params![id, item.account_id, item.header_message_id, draft, state.as_str(), send_at, now, atts],
            )?;
            if n == 0 {
                return Err(AppDbError::Conflict(format!(
                    "outbox already has headerMessageId {}",
                    item.header_message_id
                )));
            }
            get_in(tx, &id)
        })
    }

    // ---- reads ----------------------------------------------------------

    pub fn outbox_get(&self, id: &str) -> Result<OutboxItem> {
        self.read(|c| get_in(c, id))
    }

    pub fn outbox_by_header_message_id(&self, hmid: &str) -> Result<Option<OutboxItem>> {
        self.read(|c| Ok(query(c, "header_message_id = ?1", [hmid])?.pop()))
    }

    pub fn outbox_by_task_id(&self, task_id: &str) -> Result<Option<OutboxItem>> {
        self.read(|c| Ok(query(c, "engine_task_id = ?1", [task_id])?.pop()))
    }

    /// Rows in any of `states` (all rows if empty), oldest first.
    pub fn outbox_list(&self, states: &[OutboxState]) -> Result<Vec<OutboxItem>> {
        self.read(|c| {
            let mut all = query(c, "1 ORDER BY created_at, id", [])?;
            if !states.is_empty() {
                all.retain(|i| states.contains(&i.state));
            }
            Ok(all)
        })
    }

    // ---- transitions ----------------------------------------------------

    fn outbox_transition(&self, id: &str, to: OutboxState, now: i64, p: Patch) -> Result<OutboxItem> {
        self.write(|tx| {
            let cur = get_in(tx, id)?;
            if !cur.state.can_transition(to) {
                return Err(AppDbError::IllegalTransition {
                    kind: "outbox",
                    id: id.to_string(),
                    from: cur.state.as_str().into(),
                    to: to.as_str().into(),
                });
            }
            let task = if p.clear_task {
                None
            } else {
                p.engine_task_id.map(str::to_string).or(cur.engine_task_id)
            };
            let error = if p.clear_error {
                None
            } else {
                p.error.map(str::to_string).or(cur.error)
            };
            let send_at = p.send_at.unwrap_or(cur.send_at);
            tx.execute(
                "UPDATE outbox SET state=?2, updated_at=?3, engine_task_id=?4, error=?5, \
                 interrupted=?6, attempts=attempts+?7, send_at=?8 WHERE id=?1",
                params![
                    id,
                    to.as_str(),
                    now,
                    task,
                    error,
                    p.interrupted.unwrap_or(cur.interrupted),
                    p.bump_attempts as i64,
                    send_at
                ],
            )?;
            get_in(tx, id)
        })
    }

    /// held/scheduled → queued: undo window elapsed, scheduled time reached, or "send now".
    pub fn outbox_release(&self, id: &str, now: i64) -> Result<OutboxItem> {
        self.outbox_transition(id, OutboxState::Queued, now, Patch::default())
    }

    /// queued → sending. Commit this (with the new task id) BEFORE writing the
    /// `queue-task` packet, so a crash in between is recovered as confirm-pending.
    pub fn outbox_mark_sending(&self, id: &str, engine_task_id: &str, now: i64) -> Result<OutboxItem> {
        self.outbox_transition(
            id,
            OutboxState::Sending,
            now,
            Patch {
                engine_task_id: Some(engine_task_id),
                bump_attempts: true,
                clear_error: true,
                interrupted: Some(false),
                ..Default::default()
            },
        )
    }

    /// sending → confirm-pending: the engine reported the task `complete` with no error.
    /// That is not proof of delivery; confirm via Sent.
    pub fn outbox_task_completed(&self, id: &str, now: i64) -> Result<OutboxItem> {
        self.outbox_transition(id, OutboxState::ConfirmPending, now, Patch::default())
    }

    /// sending / confirm-pending → failed: the task completed with an error
    /// (`send-failed`, `smtp-auth-disabled`, `send-partially-failed`, ...).
    pub fn outbox_task_failed(&self, id: &str, error: &str, now: i64) -> Result<OutboxItem> {
        self.outbox_transition(
            id,
            OutboxState::Failed,
            now,
            Patch {
                error: Some(error),
                ..Default::default()
            },
        )
    }

    /// sending / confirm-pending / unknown → sent: a Message with this hMsgId is in Sent.
    pub fn outbox_confirm_sent(&self, id: &str, now: i64) -> Result<OutboxItem> {
        self.outbox_transition(id, OutboxState::Sent, now, Patch::default())
    }

    /// confirm-pending → unknown: not found in Sent within the confirmation window.
    pub fn outbox_mark_unknown(&self, id: &str, now: i64) -> Result<OutboxItem> {
        self.outbox_transition(id, OutboxState::Unknown, now, Patch::default())
    }

    /// failed / unknown → queued. User-initiated only (the UI shows a duplicate
    /// warning for `unknown`). Clears the old task id; the next `mark_sending`
    /// must use a fresh task id.
    pub fn outbox_retry(&self, id: &str, now: i64) -> Result<OutboxItem> {
        self.outbox_transition(
            id,
            OutboxState::Queued,
            now,
            Patch {
                clear_task: true,
                clear_error: true,
                send_at: Some(None),
                ..Default::default()
            },
        )
    }

    /// Change the time of a held or scheduled send (state unchanged).
    pub fn outbox_reschedule(&self, id: &str, send_at: i64, now: i64) -> Result<OutboxItem> {
        self.write(|tx| {
            let cur = get_in(tx, id)?;
            if !matches!(cur.state, OutboxState::Scheduled | OutboxState::Held) {
                return Err(AppDbError::IllegalTransition {
                    kind: "outbox",
                    id: id.into(),
                    from: cur.state.as_str().into(),
                    to: "reschedule".into(),
                });
            }
            tx.execute(
                "UPDATE outbox SET send_at=?2, updated_at=?3 WHERE id=?1",
                params![id, send_at, now],
            )?;
            get_in(tx, id)
        })
    }

    /// SND-5 late hold: a scheduled send found too late (the Mac was off) waits for the
    /// user. Encoded as `scheduled` with `send_at = NULL`, so `due_items` / `next_due_at`
    /// skip it; `outbox_release` (send now), `outbox_reschedule` or `outbox_cancel` resolve it.
    pub fn outbox_hold_late(&self, id: &str, now: i64) -> Result<OutboxItem> {
        self.write(|tx| {
            let cur = get_in(tx, id)?;
            if cur.state != OutboxState::Scheduled {
                return Err(AppDbError::IllegalTransition {
                    kind: "outbox",
                    id: id.into(),
                    from: cur.state.as_str().into(),
                    to: "late-hold".into(),
                });
            }
            tx.execute(
                "UPDATE outbox SET send_at=NULL, updated_at=?2 WHERE id=?1",
                params![id, now],
            )?;
            get_in(tx, id)
        })
    }

    /// Undo-send / cancel a scheduled send / discard a failed one: deletes the row and
    /// returns it (the caller restores the draft). Refused once the engine may hold it.
    pub fn outbox_cancel(&self, id: &str) -> Result<OutboxItem> {
        self.write(|tx| {
            let cur = get_in(tx, id)?;
            if !cur.state.can_cancel() {
                return Err(AppDbError::IllegalTransition {
                    kind: "outbox",
                    id: id.into(),
                    from: cur.state.as_str().into(),
                    to: "cancelled".into(),
                });
            }
            tx.execute("DELETE FROM outbox WHERE id=?1", [id])?;
            Ok(cur)
        })
    }

    /// An account's engine exited (crash, kill) while sends were `remote`: every
    /// `sending` row of that account → confirm-pending, interrupted. Returns their ids.
    pub fn outbox_engine_exited(&self, account_id: &str, now: i64) -> Result<Vec<String>> {
        self.mark_interrupted(Some(account_id), now)
    }

    /// App start: any `sending` row is an interrupted send → confirm-pending.
    /// Never requeues. Runs inside [`AppDb::open`].
    pub fn outbox_recover_after_restart(&self, now: i64) -> Result<Vec<String>> {
        self.mark_interrupted(None, now)
    }

    fn mark_interrupted(&self, account_id: Option<&str>, now: i64) -> Result<Vec<String>> {
        self.write(|tx| {
            let ids: Vec<String> = query(
                tx,
                "state = 'sending' AND (?1 IS NULL OR account_id = ?1)",
                [account_id],
            )?
            .into_iter()
            .map(|i| i.id)
            .collect();
            tx.execute(
                "UPDATE outbox SET state='confirm-pending', interrupted=1, updated_at=?2 \
                 WHERE state='sending' AND (?1 IS NULL OR account_id = ?1)",
                params![account_id, now],
            )?;
            Ok(ids)
        })
    }

    /// Delete `sent` rows last updated before `before` (attachments are the caller's to remove).
    pub fn outbox_purge_sent(&self, before: i64) -> Result<usize> {
        self.write(|tx| {
            Ok(tx.execute(
                "DELETE FROM outbox WHERE state='sent' AND updated_at < ?1",
                [before],
            )?)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::appdb::testutil;
    use serde_json::json;
    use OutboxState::*;

    fn new_item(hmid: &str, mode: SendMode) -> NewOutboxItem {
        NewOutboxItem {
            account_id: "acc1".into(),
            header_message_id: hmid.into(),
            draft: json!({"__cls": "Message", "hMsgId": hmid, "body": "<p>x</p>"}),
            attachments: vec!["/tmp/a.pdf".into()],
            mode,
        }
    }

    /// Force a row into `state` (test-only shortcut around the state machine).
    fn force(db: &AppDb, id: &str, state: OutboxState) {
        db.write(|tx| {
            tx.execute(
                "UPDATE outbox SET state=?2 WHERE id=?1",
                params![id, state.as_str()],
            )?;
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn create_modes() {
        let t = testutil::open();
        let a = t.db.outbox_create(new_item("a@p", SendMode::Now), 10).unwrap();
        assert_eq!((a.state, a.send_at), (Queued, None));
        let b = t.db.outbox_create(new_item("b@p", SendMode::UndoWindow { until: 20 }), 10).unwrap();
        assert_eq!((b.state, b.send_at), (Held, Some(20)));
        let c = t.db.outbox_create(new_item("c@p", SendMode::At { at: 99 }), 10).unwrap();
        assert_eq!((c.state, c.send_at), (Scheduled, Some(99)));
        assert_eq!(c.attachments, vec!["/tmp/a.pdf".to_string()]);
        assert_eq!(c.draft["hMsgId"], "c@p");
        assert_eq!(t.db.outbox_by_header_message_id("b@p").unwrap().unwrap().id, b.id);
        assert_eq!(t.db.outbox_list(&[Held, Scheduled]).unwrap().len(), 2);
        assert_eq!(t.db.outbox_list(&[]).unwrap().len(), 3);
    }

    #[test]
    fn duplicate_header_message_id_is_a_conflict() {
        let t = testutil::open();
        t.db.outbox_create(new_item("a@p", SendMode::Now), 1).unwrap();
        assert!(matches!(
            t.db.outbox_create(new_item("a@p", SendMode::Now), 2),
            Err(AppDbError::Conflict(_))
        ));
    }

    #[test]
    fn every_pair_matches_the_transition_table() {
        let t = testutil::open();
        let legal = [
            (Held, Queued),
            (Scheduled, Queued),
            (Queued, Sending),
            (Sending, ConfirmPending),
            (Sending, Failed),
            (Sending, Sent),
            (ConfirmPending, Sent),
            (ConfirmPending, Unknown),
            (ConfirmPending, Failed),
            (Unknown, Sent),
            (Unknown, Queued),
            (Failed, Queued),
        ];
        let mut n = 0;
        for from in OutboxState::ALL {
            for to in OutboxState::ALL {
                n += 1;
                let item = t.db.outbox_create(new_item(&format!("{n}@p"), SendMode::Now), 1).unwrap();
                force(&t.db, &item.id, from);
                let r = t.db.outbox_transition(&item.id, to, 2, Patch::default());
                let expect = legal.contains(&(from, to));
                assert_eq!(from.can_transition(to), expect, "{from:?}->{to:?}");
                match r {
                    Ok(row) => {
                        assert!(expect, "{from:?}->{to:?} should be illegal");
                        assert_eq!(row.state, to);
                        assert_eq!(row.updated_at, 2);
                    }
                    Err(AppDbError::IllegalTransition { from: f, to: tt, .. }) => {
                        assert!(!expect, "{from:?}->{to:?} should be legal");
                        assert_eq!((f.as_str(), tt.as_str()), (from.as_str(), to.as_str()));
                        // state untouched
                        assert_eq!(t.db.outbox_get(&item.id).unwrap().state, from);
                    }
                    Err(e) => panic!("{e}"),
                }
            }
        }
    }

    #[test]
    fn happy_path_with_undo_window() {
        let t = testutil::open();
        let i = t.db.outbox_create(new_item("h@p", SendMode::UndoWindow { until: 15 }), 10).unwrap();
        let i = t.db.outbox_release(&i.id, 15).unwrap();
        assert_eq!(i.state, Queued);
        let i = t.db.outbox_mark_sending(&i.id, "task-1", 16).unwrap();
        assert_eq!((i.state, i.attempts, i.engine_task_id.as_deref()), (Sending, 1, Some("task-1")));
        assert_eq!(t.db.outbox_by_task_id("task-1").unwrap().unwrap().id, i.id);
        let i = t.db.outbox_task_completed(&i.id, 17).unwrap();
        assert_eq!(i.state, ConfirmPending);
        let i = t.db.outbox_confirm_sent(&i.id, 18).unwrap();
        assert_eq!(i.state, Sent);
        assert!(!i.interrupted);
        // terminal
        assert!(t.db.outbox_retry(&i.id, 19).is_err());
        assert!(t.db.outbox_cancel(&i.id).is_err());
        assert_eq!(t.db.outbox_purge_sent(19).unwrap(), 1);
        assert!(matches!(t.db.outbox_get(&i.id), Err(AppDbError::NotFound { .. })));
    }

    #[test]
    fn failure_then_user_retry_uses_new_task() {
        let t = testutil::open();
        let i = t.db.outbox_create(new_item("f@p", SendMode::Now), 1).unwrap();
        t.db.outbox_mark_sending(&i.id, "t1", 2).unwrap();
        let i = t.db.outbox_task_failed(&i.id, "send-failed", 3).unwrap();
        assert_eq!((i.state, i.error.as_deref()), (Failed, Some("send-failed")));
        let i = t.db.outbox_retry(&i.id, 4).unwrap();
        assert_eq!((i.state, i.engine_task_id, i.error), (Queued, None, None));
        let i = t.db.outbox_mark_sending(&i.id, "t2", 5).unwrap();
        assert_eq!((i.attempts, i.engine_task_id.as_deref()), (2, Some("t2")));
        // the old task id no longer maps to the row
        assert!(t.db.outbox_by_task_id("t1").unwrap().is_none());
    }

    #[test]
    fn unknown_then_found_or_resent() {
        let t = testutil::open();
        let i = t.db.outbox_create(new_item("u@p", SendMode::Now), 1).unwrap();
        t.db.outbox_mark_sending(&i.id, "t1", 2).unwrap();
        t.db.outbox_task_completed(&i.id, 3).unwrap();
        let u = t.db.outbox_mark_unknown(&i.id, 4).unwrap();
        assert_eq!(u.state, Unknown);
        assert_eq!(t.db.outbox_confirm_sent(&i.id, 5).unwrap().state, Sent);

        let j = t.db.outbox_create(new_item("u2@p", SendMode::Now), 1).unwrap();
        t.db.outbox_mark_sending(&j.id, "t9", 2).unwrap();
        t.db.outbox_task_completed(&j.id, 3).unwrap();
        t.db.outbox_mark_unknown(&j.id, 4).unwrap();
        assert_eq!(t.db.outbox_retry(&j.id, 5).unwrap().state, Queued);
    }

    #[test]
    fn cancel_only_before_engine() {
        let t = testutil::open();
        for (n, st) in OutboxState::ALL.into_iter().enumerate() {
            let i = t.db.outbox_create(new_item(&format!("c{n}@p"), SendMode::Now), 1).unwrap();
            force(&t.db, &i.id, st);
            let r = t.db.outbox_cancel(&i.id);
            assert_eq!(r.is_ok(), matches!(st, Held | Scheduled | Queued | Failed | Unknown), "{st:?}");
            assert_eq!(t.db.outbox_get(&i.id).is_ok(), r.is_err());
        }
    }

    #[test]
    fn reschedule_only_held_or_scheduled() {
        let t = testutil::open();
        let i = t.db.outbox_create(new_item("r@p", SendMode::At { at: 100 }), 1).unwrap();
        let i = t.db.outbox_reschedule(&i.id, 200, 2).unwrap();
        assert_eq!((i.state, i.send_at), (Scheduled, Some(200)));
        t.db.outbox_release(&i.id, 3).unwrap();
        assert!(matches!(
            t.db.outbox_reschedule(&i.id, 300, 4),
            Err(AppDbError::IllegalTransition { .. })
        ));
    }

    #[test]
    fn restart_recovery_marks_sending_as_interrupted_confirm_pending() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("peregrine.db");
        let (sending, queued, held) = {
            let db = AppDb::open(&p).unwrap();
            let a = db.outbox_create(new_item("s@p", SendMode::Now), 1).unwrap();
            db.outbox_mark_sending(&a.id, "t1", 2).unwrap();
            let b = db.outbox_create(new_item("q@p", SendMode::Now), 1).unwrap();
            let c = db.outbox_create(new_item("h@p", SendMode::UndoWindow { until: 5 }), 1).unwrap();
            (a.id, b.id, c.id)
            // dropped without any shutdown step: simulates a kill
        };
        let db = AppDb::open(&p).unwrap();
        let a = db.outbox_get(&sending).unwrap();
        assert_eq!((a.state, a.interrupted), (ConfirmPending, true));
        assert_eq!(a.engine_task_id.as_deref(), Some("t1"));
        assert_eq!(a.attempts, 1, "recovery never requeues");
        assert_eq!(db.outbox_get(&queued).unwrap().state, Queued);
        assert_eq!(db.outbox_get(&held).unwrap().state, Held);
        // idempotent
        assert!(db.outbox_recover_after_restart(10).unwrap().is_empty());
        // a later mark_sending (after a user retry) clears the flag
        db.outbox_mark_unknown(&sending, 11).unwrap();
        db.outbox_retry(&sending, 12).unwrap();
        assert!(!db.outbox_mark_sending(&sending, "t2", 13).unwrap().interrupted);
    }

    #[test]
    fn engine_exit_only_touches_that_account() {
        let t = testutil::open();
        let a = t.db.outbox_create(new_item("a@p", SendMode::Now), 1).unwrap();
        t.db.outbox_mark_sending(&a.id, "ta", 2).unwrap();
        let mut other = new_item("b@p", SendMode::Now);
        other.account_id = "acc2".into();
        let b = t.db.outbox_create(other, 1).unwrap();
        t.db.outbox_mark_sending(&b.id, "tb", 2).unwrap();
        assert_eq!(t.db.outbox_engine_exited("acc1", 3).unwrap(), vec![a.id.clone()]);
        assert_eq!(t.db.outbox_get(&a.id).unwrap().state, ConfirmPending);
        assert_eq!(t.db.outbox_get(&b.id).unwrap().state, Sending);
    }

    #[test]
    fn unknown_id_is_not_found() {
        let t = testutil::open();
        assert!(matches!(t.db.outbox_release("nope", 1), Err(AppDbError::NotFound { .. })));
    }
}
