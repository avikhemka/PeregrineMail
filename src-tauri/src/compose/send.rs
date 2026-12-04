//! Sending: outbox rows, the release scheduler, task correlation and Sent confirmation
//! (engine-protocol §3.5 crash table; m1-design "Outbox state machine").

use std::sync::Arc;
use std::time::{Duration, Instant};

use crate::appdb::{AppDbError, NewOutboxItem, OutboxItem, OutboxState, SendMode};
use crate::engine::protocol::{Task, TaskKind};
use crate::engine::tasks::draft_from_json;
use crate::types::{
    DraftKind, DraftState, OutboxItemView, Participant, SendOptions, SendResult, SyncState,
    TaskStatus,
};

use super::{
    Compose, ComposeError, body_format, DraftRecord, Inbound, LATE_THRESHOLD_DEFAULT_MIN, LATE_THRESHOLD_KEY, Result,
    UNDO_DEFAULT, UNDO_KEY, load, now_unix,
};

/// Setting: hMsgId → follow-up to start once that send is confirmed (SNZ-5).
const PENDING_FOLLOW_UPS_KEY: &str = "compose.pendingFollowUps";
/// Setting: outboxId → original send time of a late-held send (SND-5).
const LATE_HELD_KEY: &str = "compose.lateHeld";

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct PendingFollowUp {
    account_id: String,
    days: u32,
    /// The reply's thread (fallback when the sent copy cannot be found).
    thread_id: Option<String>,
}

type PendingFollowUps = std::collections::BTreeMap<String, PendingFollowUp>;
type LateHeld = std::collections::BTreeMap<String, i64>;

/// How long a completed send may take to show up in Sent before it is "unknown".
pub const CONFIRM_WINDOW_SECS: i64 = 120;
/// Sent lookups for confirm-pending rows between `mail:changed` events.
pub const CONFIRM_POLL_SECS: i64 = 10;
/// `sent` rows are kept this long for the outbox view.
const SENT_RETENTION_SECS: i64 = 7 * 86_400;

fn participants(v: &serde_json::Value, key: &str) -> Vec<Participant> {
    v.get(key)
        .and_then(|a| a.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|c| {
                    Some(Participant {
                        name: c.get("name").and_then(|n| n.as_str()).filter(|n| !n.is_empty()).map(Into::into),
                        email: c.get("email")?.as_str()?.to_string(),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// `unknown`, or failed after reaching some recipients: a retry may send a duplicate.
pub(crate) fn may_have_been_delivered(i: &OutboxItem) -> bool {
    i.state == OutboxState::Unknown
        || (i.state == OutboxState::Failed && i.error.as_deref().is_some_and(|e| e.starts_with("send-partially-failed")))
}

impl Compose {
    pub fn undo_window(&self) -> u32 {
        self.appdb
            .setting_get::<u32>(UNDO_KEY)
            .ok()
            .flatten()
            .unwrap_or(UNDO_DEFAULT)
            .min(30)
    }

    /// Record the send in the outbox (before anything reaches the engine) and arm its release.
    pub fn draft_send(&self, draft_id: &str, mut opts: SendOptions) -> Result<SendResult> {
        let now = now_unix();
        let window = opts.undo_window_sec.map(|w| w.min(30)).unwrap_or_else(|| self.undo_window());
        let ids = if opts.patch.is_some() { Some(self.identities()?) } else { None };
        let _g = self.op.lock();
        let mut rec = self.load(draft_id)?;
        self.ensure_editable(&rec)?;
        // The composer's final edits travel with the send: applied here, under the same lock,
        // so the message sent is exactly what was on screen even if the last autosave failed.
        // A patch that cannot be applied fails the send (nothing is recorded).
        if let (Some(patch), Some(ids)) = (opts.patch.take(), ids.as_deref()) {
            self.apply_patch(&mut rec, patch, ids)?;
            rec.dirty = true;
            rec.updated_at = now;
            self.store(&rec)?;
        }
        let bad: Vec<&str> = rec
            .to
            .iter()
            .chain(&rec.cc)
            .chain(&rec.bcc)
            .filter(|p| {
                let e = p.email.trim();
                !e.contains('@') || e.starts_with('@') || e.ends_with('@') || e.contains(char::is_whitespace)
            })
            .map(|p| p.email.as_str())
            .collect();
        if !bad.is_empty() {
            return Err(ComposeError::Invalid(format!("not a valid address: {}", bad.join(", "))));
        }
        if rec.to.is_empty() && rec.cc.is_empty() && rec.bcc.is_empty() {
            return Err(ComposeError::Invalid("add at least one recipient".into()));
        }
        let draft = rec.engine_draft();
        // Same validation the engine packet gets, before the row is written.
        Task::new(
            &rec.account_id,
            TaskKind::SendDraftTask {
                header_message_id: rec.header_message_id.clone(),
                draft: draft.clone(),
                per_recipient_bodies: None,
                silent: false,
            },
        )
        .validate(&rec.account_id)
        .map_err(|e| ComposeError::Invalid(e.to_string()))?;

        if let Some(d) = opts.follow_up_days
            && !(1..=365).contains(&d)
        {
            return Err(ComposeError::Invalid("follow-up days must be 1 to 365".into()));
        }
        let mode = match opts.send_at {
            Some(at) if at > now => SendMode::At { at },
            _ if window == 0 => SendMode::Now,
            _ => SendMode::UndoWindow { until: now + window as i64 },
        };
        let release_at = match mode {
            SendMode::At { at } => at,
            SendMode::UndoWindow { until } => until,
            SendMode::Now => now,
        };
        let item = self.appdb.outbox_create(
            NewOutboxItem {
                account_id: rec.account_id.clone(),
                header_message_id: rec.header_message_id.clone(),
                draft: serde_json::to_value(&draft).map_err(|e| ComposeError::Other(e.into()))?,
                attachments: rec.files.iter().filter_map(|f| f.path.clone()).collect(),
                mode,
            },
            now,
        )?;
        self.saves.lock().remove(draft_id);
        if let Some(days) = opts.follow_up_days {
            let mut p: PendingFollowUps = self.appdb.setting_get(PENDING_FOLLOW_UPS_KEY)?.unwrap_or_default();
            p.insert(
                rec.header_message_id.clone(),
                PendingFollowUp {
                    account_id: rec.account_id.clone(),
                    days,
                    thread_id: rec.thread_id.clone().filter(|_| rec.thread_account_id.as_deref() == Some(&rec.account_id)),
                },
            );
            self.appdb.setting_set(PENDING_FOLLOW_UPS_KEY, &p)?;
        }
        rec.outbox_id = Some(item.id.clone());
        rec.updated_at = now;
        self.store(&rec)?;
        self.emit(&item);
        self.wake.notify_one();
        Ok(SendResult {
            outbox_id: item.id,
            release_at,
            archive_thread_id: (opts.archive_thread && matches!(rec.kind, DraftKind::Reply | DraftKind::ReplyAll))
                .then(|| rec.thread_id.clone())
                .flatten(),
        })
    }

    fn record_for_outbox(&self, item: &OutboxItem) -> Result<Option<DraftRecord>> {
        Ok(self
            .records()?
            .into_iter()
            .find(|r| r.header_message_id == item.header_message_id))
    }

    /// Undo-send / cancel a send that never reached the engine (held, scheduled, queued), or
    /// take back a failed / unknown one; the draft is returned for reopening.
    pub fn send_undo(&self, outbox_id: &str) -> Result<DraftState> {
        let _g = self.op.lock();
        let item = self.appdb.outbox_get(outbox_id).map_err(|e| match e {
            AppDbError::NotFound { .. } => ComposeError::NotFound(format!("outbox item {outbox_id}")),
            e => e.into(),
        })?;
        if !item.state.can_cancel() {
            return Err(ComposeError::Conflict(format!(
                "too late to undo: the send is {}",
                item.state.as_str()
            )));
        }
        let rec = self.record_for_outbox(&item)?;
        let was_attempted = matches!(item.state, OutboxState::Failed | OutboxState::Unknown);
        // SND-3: editing a scheduled send keeps its time. Only a real schedule counts: a
        // `Scheduled` row with a time, or a late hold (SND-5: `send_at` cleared, the original
        // time kept in LATE_HELD). An undo-window hold, a queued or a failed send has none.
        let scheduled_for = match (item.state, item.send_at) {
            (OutboxState::Scheduled, Some(at)) => Some(at),
            (OutboxState::Scheduled, None) => self
                .appdb
                .setting_get::<LateHeld>(LATE_HELD_KEY)?
                .and_then(|l| l.get(&item.id).copied()),
            _ => None,
        };
        let follow_up_days = self
            .appdb
            .setting_get::<PendingFollowUps>(PENDING_FOLLOW_UPS_KEY)?
            .and_then(|p| p.get(&item.header_message_id).map(|f| f.days));
        let item = self.appdb.outbox_cancel(outbox_id)?;
        self.forget_follow_up(&item.header_message_id)?;
        self.forget_late(&item.id)?;
        self.emit_cancelled(&item);
        let mut rec = match rec {
            Some(r) => r,
            None => self.record_from_outbox(&item)?,
        };
        rec.outbox_id = None;
        if was_attempted {
            // The earlier attempt may still turn up in Sent (an `unknown` send that did go
            // out). Sent confirmation is keyed on the Message-ID, so the re-edited draft gets
            // a fresh one: the old copy can never "confirm" (and delete) the new version.
            // The engine draft under the old id is replaced by a save under the new one.
            if let Some(acc) = rec.engine_saved_on.take() {
                let old = rec.engine_id_on(&acc);
                self.destroy_engine_draft(&acc, &old)?;
            }
            rec.header_message_id = super::ids::new_header_message_id(&rec.from.email);
            rec.adopted_engine_id = None;
            rec.adopted_account_id = None;
        }
        rec.dirty = true;
        rec.updated_at = now_unix();
        self.store(&rec)?;
        self.schedule_save(&rec.draft_id);
        let mut st = rec.state();
        st.scheduled_for = scheduled_for;
        st.follow_up_days = follow_up_days;
        Ok(st)
    }

    /// Rebuild a draft from the outbox copy (the cache row was lost).
    fn record_from_outbox(&self, item: &OutboxItem) -> Result<DraftRecord> {
        let d = &item.draft;
        let ids = self.identities()?;
        let from_email = participants(d, "from").first().map(|p| p.email.to_lowercase()).unwrap_or_default();
        let from = ids
            .iter()
            .find(|i| i.account_id == item.account_id && i.email.to_lowercase() == from_email)
            .or_else(|| ids.iter().find(|i| i.account_id == item.account_id))
            .cloned()
            .ok_or_else(|| ComposeError::NotFound("identity for the outbox draft".into()))?;
        let s = |k: &str| d.get(k).and_then(|v| v.as_str()).unwrap_or("").to_string();
        let opt = |k: &str| Some(s(k)).filter(|x| !x.is_empty());
        let now = now_unix();
        Ok(DraftRecord {
            draft_id: super::ids::new_id(),
            account_id: item.account_id.clone(),
            header_message_id: item.header_message_id.clone(),
            kind: if opt("rthMsgId").is_some() {
                DraftKind::Reply
            } else if opt("fwdMsgId").is_some() {
                DraftKind::Forward
            } else {
                DraftKind::New
            },
            from,
            from_pinned: true,
            from_reason: serde_json::json!({"kind": "manual"}),
            from_warning: None,
            to: participants(d, "to"),
            cc: participants(d, "cc"),
            bcc: participants(d, "bcc"),
            subject: s("subject"),
            body_html: s("body"),
            files: draft_from_json(d)
                .map(|m| {
                    m.files
                        .into_iter()
                        .map(|f| super::StoredFile {
                            path: f.local_filename.as_ref().map(|n| {
                                super::ids::file_path(&self.files_root, &f.id, n).to_string_lossy().into_owned()
                            }),
                            owned: f.local_filename.is_some(),
                            id: f.id,
                            filename: f.filename,
                            size: f.size,
                            content_type: f.content_type,
                            content_id: f.content_id,
                            local_filename: f.local_filename,
                            part_id: f.part_id,
                            message_id: f.message_id,
                        })
                        .collect()
                })
                .unwrap_or_default(),
            rth_msg_id: opt("rthMsgId"),
            fwd_msg_id: opt("fwdMsgId"),
            reply_to_message_id: None,
            thread_id: opt("threadId"),
            thread_account_id: opt("threadId").map(|_| item.account_id.clone()),
            engine_saved_on: Some(item.account_id.clone()),
            dirty: true,
            last_save_task: None,
            save_error: None,
            outbox_id: None,
            created_at: now,
            updated_at: now,
            adopted_engine_id: None,
            adopted_account_id: None,
        })
    }

    /// User retry of a failed / unknown send. A send that may already have reached some or
    /// all recipients (`unknown`, or failed with `send-partially-failed`) is refused unless
    /// the user confirmed the duplicate warning (`confirm_duplicate`).
    pub fn outbox_retry(&self, outbox_id: &str, confirm_duplicate: bool) -> Result<OutboxItemView> {
        let _g = self.op.lock();
        let cur = self.appdb.outbox_get(outbox_id).map_err(|e| match e {
            AppDbError::NotFound { .. } => ComposeError::NotFound(format!("outbox item {outbox_id}")),
            e => e.into(),
        })?;
        if may_have_been_delivered(&cur) && !confirm_duplicate {
            return Err(ComposeError::Conflict(
                "this message may already have been delivered: confirm sending it again".into(),
            ));
        }
        let item = self.appdb.outbox_retry(outbox_id, now_unix())?;
        self.emit(&item);
        self.wake.notify_one();
        Ok(self.view(&item, None))
    }

    fn forget_follow_up(&self, hmid: &str) -> Result<()> {
        let mut p: PendingFollowUps = self.appdb.setting_get(PENDING_FOLLOW_UPS_KEY)?.unwrap_or_default();
        if p.remove(hmid).is_some() {
            self.appdb.setting_set(PENDING_FOLLOW_UPS_KEY, &p)?;
        }
        Ok(())
    }

    fn forget_late(&self, outbox_id: &str) -> Result<()> {
        let mut l: LateHeld = self.appdb.setting_get(LATE_HELD_KEY)?.unwrap_or_default();
        if l.remove(outbox_id).is_some() {
            self.appdb.setting_set(LATE_HELD_KEY, &l)?;
        }
        Ok(())
    }

    /// The message font's inline style (settings `compose.font`, `compose.fontSize`).
    pub(crate) fn body_font_style(&self) -> String {
        let font = self.appdb.setting_get::<String>(body_format::FONT_KEY).ok().flatten();
        let size = self.appdb.setting_get::<i64>(body_format::FONT_SIZE_KEY).ok().flatten();
        body_format::font_style(font.as_deref().unwrap_or(body_format::DEFAULT_FONT), size.unwrap_or(body_format::DEFAULT_SIZE))
    }

    /// SND-5 threshold in seconds (setting `sendLateThresholdMinutes`, default 60, min 1).
    pub fn late_threshold_secs(&self) -> i64 {
        self.appdb
            .setting_get::<i64>(LATE_THRESHOLD_KEY)
            .ok()
            .flatten()
            .unwrap_or(LATE_THRESHOLD_DEFAULT_MIN)
            .max(1)
            * 60
    }

    /// SND-3 "send now" for a held / scheduled send, and the "send anyway" answer to a
    /// late hold (SND-5).
    pub fn outbox_send_now(&self, outbox_id: &str) -> Result<OutboxItemView> {
        let _g = self.op.lock();
        let item = self.appdb.outbox_release(outbox_id, now_unix())?;
        self.forget_late(outbox_id)?;
        self.emit(&item);
        self.wake.notify_one();
        Ok(self.view(&item, None))
    }

    /// SND-3 reschedule of a held / scheduled send; also resolves a late hold. `sendAt` in
    /// the past (or now) sends at once.
    pub fn outbox_reschedule(&self, outbox_id: &str, send_at: i64) -> Result<OutboxItemView> {
        let now = now_unix();
        let _g = self.op.lock();
        let item = self.appdb.outbox_reschedule(outbox_id, send_at.max(now), now)?;
        self.forget_late(outbox_id)?;
        self.emit(&item);
        self.wake.notify_one();
        Ok(self.view(&item, None))
    }

    fn view(&self, i: &OutboxItem, draft_id: Option<String>) -> OutboxItemView {
        let needs_confirmation = i.state == OutboxState::Scheduled && i.send_at.is_none();
        let late_send_at = needs_confirmation
            .then(|| {
                self.appdb
                    .setting_get::<LateHeld>(LATE_HELD_KEY)
                    .ok()
                    .flatten()
                    .and_then(|l| l.get(&i.id).copied())
            })
            .flatten();
        OutboxItemView {
            needs_confirmation,
            late_send_at,
            id: i.id.clone(),
            account_id: i.account_id.clone(),
            header_message_id: i.header_message_id.clone(),
            draft_id,
            subject: i.draft.get("subject").and_then(|s| s.as_str()).unwrap_or("").into(),
            to: participants(&i.draft, "to"),
            state: i.state.as_str().into(),
            send_at: i.send_at,
            created_at: i.created_at,
            updated_at: i.updated_at,
            error: i.error.clone(),
            interrupted: i.interrupted,
            attempts: i.attempts,
        }
    }

    pub fn outbox_list(&self) -> Result<Vec<OutboxItemView>> {
        let recs = self.records()?;
        Ok(self
            .appdb
            .outbox_list(&[])?
            .iter()
            .map(|i| {
                let did = recs
                    .iter()
                    .find(|r| r.header_message_id == i.header_message_id)
                    .map(|r| r.draft_id.clone());
                self.view(i, did)
            })
            .collect())
    }

    // ---- scheduler ------------------------------------------------------------------------

    /// One scheduler pass: pending destroys, release due rows, hand ready rows to the engine,
    /// poll Sent for confirm-pending rows.
    pub fn tick(&self, now: i64) {
        if let Err(e) = self.tick_inner(now) {
            log::error!("compose: outbox pass failed: {e}");
        }
        let hook = self.tick_hook.lock().clone();
        if let Some(h) = hook {
            h(now);
        }
    }

    fn tick_inner(&self, now: i64) -> Result<()> {
        let _g = self.op.lock();
        self.flush_destroys()?;
        let due = self.appdb.due_items(now)?;
        let threshold = self.late_threshold_secs();
        for item in &due.sends_to_release {
            // SND-5: a scheduled send found more than the threshold late (the Mac was off or
            // asleep at its time) is held and the user asked. Undo-window holds always go.
            if item.state == OutboxState::Scheduled
                && let Some(at) = item.send_at
                && now - at > threshold
            {
                let held = self.appdb.outbox_hold_late(&item.id, now)?;
                let mut l: LateHeld = self.appdb.setting_get(LATE_HELD_KEY)?.unwrap_or_default();
                l.insert(item.id.clone(), at);
                self.appdb.setting_set(LATE_HELD_KEY, &l)?;
                log::warn!("compose: scheduled send {} is {}s late; holding for confirmation", item.id, now - at);
                self.emit(&held);
                self.events.outbox_late(crate::types::OutboxLateEvent {
                    outbox_id: held.id.clone(),
                    account_id: held.account_id.clone(),
                    send_at: at,
                    late_by_sec: now - at,
                });
                continue;
            }
            let item = self.appdb.outbox_release(&item.id, now)?;
            self.emit(&item);
        }
        let known: Vec<String> = self.accounts.accounts().into_iter().map(|a| a.id).collect();
        for item in self.appdb.outbox_list(&[OutboxState::Queued])? {
            // ACC-6 guard: a send whose account was removed is dropped, never retried.
            if !known.contains(&item.account_id) {
                log::warn!("compose: dropping send {} (its account was removed)", item.id);
                match self.appdb.outbox_cancel(&item.id) {
                    Ok(gone) => self.emit_cancelled(&gone),
                    Err(e) => log::error!("compose: could not drop send {}: {e}", item.id),
                }
                continue;
            }
            if !self.engine.ready(&item.account_id) {
                continue;
            }
            self.hand_to_engine(&item, now)?;
        }
        for item in self.appdb.outbox_list(&[OutboxState::ConfirmPending])? {
            let last = self.confirm_checked.lock().get(&item.id).copied();
            if last.is_some_and(|t| now - t < CONFIRM_POLL_SECS) && now - item.updated_at < CONFIRM_WINDOW_SECS {
                continue;
            }
            self.confirm_one(&item, now, true)?;
        }
        Ok(())
    }

    /// queued → sending (committed) → SendDraftTask written. A write failure is certain
    /// non-delivery (the line never reached the engine) → failed.
    fn hand_to_engine(&self, item: &OutboxItem, now: i64) -> Result<()> {
        let task_id = uuid::Uuid::new_v4().to_string();
        let sending = self.appdb.outbox_mark_sending(&item.id, &task_id, now)?;
        self.emit(&sending);
        let mut draft = match draft_from_json(&item.draft) {
            Ok(d) => d,
            Err(e) => {
                let f = self.appdb.outbox_task_failed(&item.id, &format!("invalid draft: {e}"), now)?;
                self.emit(&f);
                return Ok(());
            }
        };
        // What recipients get: the user's lines in the message font, no bare <p> (body_format.rs).
        // Here rather than at queue time so sends queued or scheduled before it get it too.
        if !draft.plaintext {
            draft.body = body_format::prepare_outgoing(&draft.body, &self.body_font_style());
        }
        let mut task = Task::new(
            &item.account_id,
            TaskKind::SendDraftTask {
                header_message_id: item.header_message_id.clone(),
                draft,
                per_recipient_bodies: None,
                silent: false,
            },
        );
        task.id = task_id;
        if let Err(e) = self.engine.queue(task) {
            log::warn!("compose: SendDraftTask not written: {e:#}");
            let f = self
                .appdb
                .outbox_task_failed(&item.id, &format!("not sent: {e:#}"), now)?;
            self.emit(&f);
        }
        Ok(())
    }

    /// Look for the message in Sent; confirm, or give up after the window (`expire`).
    fn confirm_one(&self, item: &OutboxItem, now: i64, expire: bool) -> Result<()> {
        self.confirm_checked.lock().insert(item.id.clone(), now);
        let found = self
            .mail
            .with_conn(|c| load::is_in_sent(c, &item.account_id, &item.header_message_id))?
            .unwrap_or(false);
        if found {
            let sent = self.appdb.outbox_confirm_sent(&item.id, now)?;
            self.emit(&sent);
            self.after_sent(&sent)?;
        } else if expire && item.state == OutboxState::ConfirmPending && now - item.updated_at >= CONFIRM_WINDOW_SECS {
            let u = self.appdb.outbox_mark_unknown(&item.id, now)?;
            self.confirm_checked.lock().remove(&item.id);
            self.emit(&u);
        }
        Ok(())
    }

    /// Delivered: drop the draft cache and any leftover local draft with this Message-ID
    /// (a recovered send must not be sendable again by accident). Staged attachment copies
    /// are kept (the engine's sent message may still reference them until it re-syncs).
    fn after_sent(&self, item: &OutboxItem) -> Result<()> {
        self.confirm_checked.lock().remove(&item.id);
        if let Err(e) = self.start_follow_up(item) {
            log::warn!("compose: follow-up for {} not started: {e}", item.id);
        }
        for r in self.records()? {
            if r.header_message_id == item.header_message_id {
                self.saves.lock().remove(&r.draft_id);
                self.appdb.draft_delete(&r.draft_id)?;
            }
        }
        let leftovers = self
            .mail
            .with_conn(|c| load::leftover_drafts(c, &item.account_id, &item.header_message_id))?
            .unwrap_or_default();
        for id in leftovers {
            self.destroy_engine_draft(&item.account_id, &id)?;
        }
        Ok(())
    }

    /// SNZ-5: the send carried `followUpDays`; start the reminder on the thread the sent copy
    /// landed in, counting from now (the confirmed send), with the sent message as baseline.
    fn start_follow_up(&self, item: &OutboxItem) -> Result<()> {
        let mut p: PendingFollowUps = self.appdb.setting_get(PENDING_FOLLOW_UPS_KEY)?.unwrap_or_default();
        let Some(f) = p.remove(&item.header_message_id) else { return Ok(()) };
        self.appdb.setting_set(PENDING_FOLLOW_UPS_KEY, &p)?;
        let sent = self
            .mail
            .with_conn(|c| load::sent_copy(c, &item.account_id, &item.header_message_id))?
            .flatten();
        let (msg_id, thread_id) = match sent {
            Some((m, t)) => (Some(m), Some(t)),
            None => (None, f.thread_id.clone()),
        };
        let Some(thread_id) = thread_id else {
            log::warn!("compose: sent copy of {} has no thread; follow-up dropped", item.id);
            return Ok(());
        };
        let now = now_unix();
        self.appdb.follow_up_set(
            &f.account_id,
            &thread_id,
            now + f.days as i64 * 86_400,
            true,
            msg_id.as_deref(),
            now,
        )?;
        Ok(())
    }

    // ---- account removal (ACC-6) -----------------------------------------------------------

    /// The account is being removed (its engine is stopped and its mail rows reset). Under
    /// the compose lock: drop its debounced saves and send bookkeeping, delete the attachment
    /// copies its drafts and outbox rows staged under `files/`, delete every app-DB row of the
    /// account (`AppDb::delete_account`) and tell the UI its outbox rows are gone.
    pub fn forget_account(&self, account_id: &str) -> Result<crate::appdb::AccountPurge> {
        let _g = self.op.lock();
        let drafts: Vec<DraftRecord> = self.records()?.into_iter().filter(|r| r.account_id == account_id).collect();
        let items: Vec<OutboxItem> = self
            .appdb
            .outbox_list(&OutboxState::ALL)?
            .into_iter()
            .filter(|i| i.account_id == account_id)
            .collect();
        // Rows first: if this fails nothing is gone, and no draft points at a deleted file.
        let purge = self.appdb.delete_account(account_id)?;
        for rec in &drafts {
            self.saves.lock().remove(&rec.draft_id);
            self.save_tasks.lock().retain(|_, d| *d != rec.draft_id);
            for f in &rec.files {
                super::attach::remove_owned(&self.files_root, f);
            }
        }
        for item in &items {
            self.confirm_checked.lock().remove(&item.id);
            for p in &item.attachments {
                crate::accounts::purge::remove_under(&self.files_root, std::path::Path::new(p));
            }
        }

        let mut follow: PendingFollowUps = self.appdb.setting_get(PENDING_FOLLOW_UPS_KEY)?.unwrap_or_default();
        let n = follow.len();
        follow.retain(|_, f| f.account_id != account_id);
        if follow.len() != n {
            self.appdb.setting_set(PENDING_FOLLOW_UPS_KEY, &follow)?;
        }
        let mut late: LateHeld = self.appdb.setting_get(LATE_HELD_KEY)?.unwrap_or_default();
        let n = late.len();
        late.retain(|id, _| !items.iter().any(|i| &i.id == id));
        if late.len() != n {
            self.appdb.setting_set(LATE_HELD_KEY, &late)?;
        }
        let pending: Vec<super::PendingDestroy> = self.appdb.setting_get(super::PENDING_DESTROYS_KEY)?.unwrap_or_default();
        let n = pending.len();
        let pending: Vec<_> = pending.into_iter().filter(|p| p.account_id != account_id).collect();
        if pending.len() != n {
            self.appdb.setting_set(super::PENDING_DESTROYS_KEY, &pending)?;
        }
        for item in &items {
            self.emit_cancelled(item);
        }
        drop(_g);
        // Its addresses and conversations leave autocomplete now (the mail rows are gone).
        self.recency.invalidate();
        self.kick();
        Ok(purge)
    }

    // ---- engine events ----------------------------------------------------------------------

    pub fn handle_inbound(&self, ev: Inbound, now: i64) {
        let r = match ev {
            Inbound::Task(u) => self.on_task(&u, now),
            Inbound::MailChanged(m) => {
                if m.classes.iter().any(|c| c == "Message") {
                    self.on_mail_changed(&m.account_id, now)
                } else {
                    Ok(())
                }
            }
            Inbound::AccountState(s) => {
                if matches!(
                    s.state,
                    SyncState::Starting | SyncState::Error | SyncState::NeedsAuth | SyncState::Stopped
                ) {
                    self.on_engine_gone(&s.account_id, now)
                } else {
                    Ok(())
                }
            }
        };
        if let Err(e) = r {
            log::error!("compose: event handling failed: {e}");
        }
    }

    fn on_task(&self, u: &crate::types::TaskUpdateEvent, now: i64) -> Result<()> {
        let _g = self.op.lock();
        match u.cls.as_str() {
            "SendDraftTask" => {
                let Some(item) = self.appdb.outbox_by_task_id(&u.id)? else { return Ok(()) };
                let err_text = u.error.as_ref().map(|e| {
                    let key = e.key.clone().unwrap_or_else(|| "error".into());
                    match &e.what {
                        Some(w) if !w.is_empty() => format!("{key}: {w}"),
                        _ => key,
                    }
                });
                match (u.status, err_text, u.deleted) {
                    (TaskStatus::Complete, Some(err), _)
                        if matches!(item.state, OutboxState::Sending | OutboxState::ConfirmPending) =>
                    {
                        let f = self.appdb.outbox_task_failed(&item.id, &err, now)?;
                        self.emit(&f);
                    }
                    (TaskStatus::Complete, None, false) if item.state == OutboxState::Sending => {
                        let c = self.appdb.outbox_task_completed(&item.id, now)?;
                        self.emit(&c);
                        self.confirm_one(&c, now, false)?;
                    }
                    (TaskStatus::Cancelled, _, false) if item.state == OutboxState::Sending => {
                        let f = self
                            .appdb
                            .outbox_task_failed(&item.id, "cancelled by the engine; not sent", now)?;
                        self.emit(&f);
                    }
                    _ => {}
                }
            }
            "SyncbackDraftTask" if u.status == TaskStatus::Complete => {
                let Some(did) = self.save_tasks.lock().remove(&u.id) else { return Ok(()) };
                let Ok(mut rec) = self.load(&did) else { return Ok(()) };
                if rec.last_save_task.as_deref() != Some(u.id.as_str()) {
                    return Ok(()); // superseded by a later save
                }
                rec.save_error = u.error.as_ref().map(|e| {
                    e.what.clone().or(e.key.clone()).unwrap_or_else(|| "not synced".into())
                });
                self.store(&rec)?;
            }
            _ => {}
        }
        Ok(())
    }

    fn on_mail_changed(&self, account_id: &str, now: i64) -> Result<()> {
        let _g = self.op.lock();
        let rows = self.appdb.outbox_list(&[
            OutboxState::Sending,
            OutboxState::ConfirmPending,
            OutboxState::Unknown,
        ])?;
        for item in rows.iter().filter(|i| i.account_id == account_id) {
            self.confirm_one(item, now, false)?;
        }
        Ok(())
    }

    /// The account's engine (re)started or stopped: a send it held in `sending` may have been
    /// interrupted (a task still `local` is deleted at launch and never completes).
    fn on_engine_gone(&self, account_id: &str, now: i64) -> Result<()> {
        let _g = self.op.lock();
        for id in self.appdb.outbox_engine_exited(account_id, now)? {
            let item = self.appdb.outbox_get(&id)?;
            log::warn!("compose: send {id} possibly interrupted by an engine exit");
            self.emit(&item);
        }
        Ok(())
    }

    // ---- startup and runner ---------------------------------------------------------------

    /// App start (after `AppDb::open` turned `sending` into confirm-pending): purge old sent
    /// rows, reconcile drafts with the outbox, re-arm saves of drafts edited before a crash.
    pub fn startup(&self, now: i64) -> Result<()> {
        let _g = self.op.lock();
        self.appdb.outbox_purge_sent(now - SENT_RETENTION_SECS)?;
        for mut rec in self.records()? {
            if let Some(oid) = rec.outbox_id.clone() {
                match self.appdb.outbox_get(&oid) {
                    Ok(i) if i.state == OutboxState::Sent => {
                        self.appdb.draft_delete(&rec.draft_id)?;
                        continue;
                    }
                    Ok(_) => continue,
                    Err(AppDbError::NotFound { .. }) => {
                        rec.outbox_id = None;
                        self.store(&rec)?;
                    }
                    Err(e) => return Err(e.into()),
                }
            }
            if rec.dirty {
                self.saves.lock().insert(rec.draft_id.clone(), Instant::now() + self.save_delay);
            }
        }
        Ok(())
    }

    fn next_sleep(&self, now: i64) -> Duration {
        let mut d = Duration::from_secs(30);
        if let Some(at) = self.saves.lock().values().min() {
            d = d.min(at.saturating_duration_since(Instant::now()));
        }
        if let Ok(Some(t)) = self.appdb.next_due_at() {
            d = d.min(Duration::from_millis(((t - now).max(0) as u64) * 1000 + 50));
        }
        if let Ok(rows) = self.appdb.outbox_list(&[OutboxState::Queued, OutboxState::ConfirmPending])
            && !rows.is_empty()
        {
            d = d.min(Duration::from_secs(2));
        }
        d.max(Duration::from_millis(20))
    }

    /// Start the runner on Tauri's tokio runtime.
    pub fn start(self: &Arc<Self>) {
        if let Err(e) = self.startup(now_unix()) {
            log::error!("compose: startup failed: {e}");
        }
        self.recency.start();
        let me = self.clone();
        tauri::async_runtime::spawn(async move { me.run().await });
    }

    async fn run(self: Arc<Self>) {
        let Some(mut rx) = self.inbound_rx.lock().take() else { return };
        loop {
            let sleep = self.next_sleep(now_unix());
            tokio::select! {
                Some(ev) = rx.recv() => {
                    let me = self.clone();
                    let _ = tauri::async_runtime::spawn_blocking(move || me.handle_inbound(ev, now_unix())).await;
                }
                _ = self.wake.notified() => {}
                _ = tokio::time::sleep(sleep) => {}
            }
            let me = self.clone();
            let _ = tauri::async_runtime::spawn_blocking(move || {
                me.flush_saves(Instant::now(), false);
                me.tick(now_unix());
            })
            .await;
        }
    }
}
