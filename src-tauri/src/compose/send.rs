//! Sending: outbox rows, the release scheduler, task correlation and Sent confirmation
//! (engine-protocol §3.5 crash table; m1-design "Outbox state machine").

use std::sync::Arc;
use std::time::{Duration, Instant};

use crate::appdb::{AppDbError, NewFollowUp, NewOutboxItem, OutboxItem, OutboxState, Remind, SendMode};
use crate::engine::protocol::{Task, TaskKind};
use crate::engine::tasks::draft_from_json;
use crate::types::{
    DraftKind, DraftState, OutboxItemView, OutboxNoticeEvent, Participant, RemindOptions, SendOptions, SendResult,
    SyncState, TaskStatus,
};

use super::{
    Compose, ComposeError, body_format, DraftRecord, Inbound, LATE_THRESHOLD_DEFAULT_MIN, LATE_THRESHOLD_KEY, Result,
    UNDO_DEFAULT, UNDO_KEY, load, now_unix,
};

/// Setting (before 0.2.11): hMsgId → follow-up to start once that send is confirmed (SNZ-5).
/// The reminder now rides on the outbox row (R12); `startup` moves any left here onto it.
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
/// R6: a queued send waiting this long for a down engine is shown as waiting.
pub const WAITING_NOTICE_SECS: i64 = 30;
/// R7: no task delta this long after `mark_sending`: "Still sending…".
pub const STILL_SENDING_SECS: i64 = 30;
/// R7: no task delta this long: look in Sent; if absent the send is `unknown`.
pub const STUCK_SENDING_SECS: i64 = 300;
/// R7: passes run at most a few seconds apart while a send is in flight; a longer gap is
/// sleep or a clock change and does not count towards the stuck timeout.
pub const AWAKE_GAP_SECS: i64 = 60;
/// The longest a reminder may wait after a send (one year).
pub const MAX_REMIND_SECS: i64 = 365 * 86_400;

/// The reminder a send asks for, validated: exactly one of `at` / `afterSendSecs`, in the
/// future, after the send time, within a year of it.
pub(crate) fn remind_from_options(
    o: &SendOptions,
    now: i64,
    thread_id: Option<String>,
) -> std::result::Result<Option<Remind>, String> {
    let r = match (&o.remind, o.follow_up_days) {
        (Some(r), _) => r.clone(),
        (None, Some(d)) => {
            if !(1..=365).contains(&d) {
                return Err("follow-up days must be 1 to 365".into());
            }
            RemindOptions { at: None, after_send_secs: Some(d as i64 * 86_400), if_no_reply: true }
        }
        (None, None) => return Ok(None),
    };
    let send_at = o.send_at.filter(|t| *t > now).unwrap_or(now);
    match (r.at, r.after_send_secs) {
        (Some(_), Some(_)) | (None, None) => return Err("a reminder needs a time or a delay, not both".into()),
        (Some(at), None) => {
            if at <= send_at {
                return Err("the reminder must be after the send time".into());
            }
            if at - send_at > MAX_REMIND_SECS {
                return Err("the reminder must be within a year of the send".into());
            }
        }
        (None, Some(secs)) => {
            if !(60..=MAX_REMIND_SECS).contains(&secs) {
                return Err("a reminder is 1 minute to 1 year after the send".into());
            }
        }
    }
    Ok(Some(Remind { at: r.at, after_send_secs: r.after_send_secs, if_no_reply: r.if_no_reply, thread_id }))
}

fn remind_view(r: &Remind) -> RemindOptions {
    RemindOptions { at: r.at, after_send_secs: r.after_send_secs, if_no_reply: r.if_no_reply }
}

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

fn r_if_no_reply(i: &OutboxItem) -> bool {
    i.remind.as_ref().is_some_and(|r| r.if_no_reply)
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
        preflight_files(&self.files_root, &rec.files)?;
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

        let remind = remind_from_options(
            &opts,
            now,
            rec.thread_id.clone().filter(|_| rec.thread_account_id.as_deref() == Some(&rec.account_id)),
        )
        .map_err(ComposeError::Invalid)?;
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
        // R12: the reminder is written in the same transaction as the send.
        let item = self.appdb.outbox_create_with(
            NewOutboxItem {
                account_id: rec.account_id.clone(),
                header_message_id: rec.header_message_id.clone(),
                draft: serde_json::to_value(&draft).map_err(|e| ComposeError::Other(e.into()))?,
                attachments: rec.files.iter().filter_map(|f| f.path.clone()).collect(),
                mode,
            },
            remind.as_ref(),
            now,
        )?;
        self.saves.lock().remove(draft_id);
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
        // R14: the reminder goes back into the composer with the draft.
        let remind = item.remind.as_ref().map(remind_view);
        let follow_up_days = item
            .remind
            .as_ref()
            .and_then(|r| r.after_send_secs)
            .filter(|s| s % 86_400 == 0 && r_if_no_reply(&item))
            .map(|s| (s / 86_400) as u32);
        let item = self.appdb.outbox_cancel(outbox_id)?;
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
        st.remind = remind;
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
            earlier_files: None,
            source_pending: false,
            pending_quote_text: None,
            quote_preview: false,
            quote_rev: 0,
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
        // Answered: the late rule must not hold it again while it waits for its engine.
        let item = self.appdb.outbox_clear_scheduled_for(&item.id)?;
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

    fn notice(&self, i: &OutboxItem, kind: &str, detail: Option<String>, at: Option<i64>) {
        self.events.outbox_notice(OutboxNoticeEvent {
            outbox_id: i.id.clone(),
            account_id: i.account_id.clone(),
            kind: kind.into(),
            subject: i.draft.get("subject").and_then(|s| s.as_str()).unwrap_or("").into(),
            detail,
            at,
        });
    }

    /// Tell the user once per (row, kind).
    fn notice_once(&self, i: &OutboxItem, kind: &'static str, detail: Option<String>) {
        if self.noticed.lock().insert((i.id.clone(), kind)) {
            self.notice(i, kind, detail, None);
        }
    }

    /// R10: sends that would wait if the app quit now: held / scheduled ones due within
    /// `within` seconds (late holds excluded: they already wait for the user) and every
    /// queued one. (count, earliest time).
    pub fn sends_due_within(&self, now: i64, within: i64) -> Result<(usize, Option<i64>)> {
        let rows = self.appdb.outbox_list(&[OutboxState::Held, OutboxState::Scheduled, OutboxState::Queued])?;
        let times: Vec<i64> = rows
            .iter()
            .filter_map(|i| match i.state {
                OutboxState::Queued => Some(now),
                _ => i.send_at.filter(|t| *t <= now + within),
            })
            .collect();
        Ok((times.len(), times.iter().min().copied()))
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
            scheduled_for: i.scheduled_for,
            created_at: i.created_at,
            updated_at: i.updated_at,
            error: i.error.clone(),
            interrupted: i.interrupted,
            attempts: i.attempts,
            waiting_engine: i.state == OutboxState::Queued
                && !self.engine.ready(&i.account_id)
                && now_unix() - i.updated_at >= WAITING_NOTICE_SECS,
            auto_retry_at: i.auto_retry_at,
            remind: i.remind.as_ref().map(remind_view),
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
    /// Timer length the runner would sleep at `now` (tests: R3 / R4).
    #[cfg(test)]
    pub fn next_sleep_for_test(&self, now: i64) -> Duration {
        self.next_sleep(now)
    }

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
        // R9: automatic retries of sends whose task line was never written.
        for item in self.appdb.outbox_auto_retries_due(now)? {
            let q = self.appdb.outbox_auto_retry(&item.id, now)?;
            log::info!("compose: retrying send {} automatically (try {})", q.id, q.auto_retries);
            self.emit(&q);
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
                // R6: say so once it has waited a while; it goes when the engine returns.
                if now - item.updated_at >= WAITING_NOTICE_SECS {
                    self.notice_once(&item, "waiting-engine", Some("Waiting to send — mail engine is restarting".into()));
                }
                continue;
            }
            // R6: a send-later row that waited for a down engine past the late threshold is
            // held and asked about, measured against its original time.
            if let Some(at) = item.scheduled_for
                && now - at > threshold
            {
                let held = self.appdb.outbox_hold_late(&item.id, now)?;
                let mut l: LateHeld = self.appdb.setting_get(LATE_HELD_KEY)?.unwrap_or_default();
                l.insert(item.id.clone(), at);
                self.appdb.setting_set(LATE_HELD_KEY, &l)?;
                log::warn!("compose: send {} waited for its engine until {}s late; holding", item.id, now - at);
                self.emit(&held);
                self.events.outbox_late(crate::types::OutboxLateEvent {
                    outbox_id: held.id.clone(),
                    account_id: held.account_id.clone(),
                    send_at: at,
                    late_by_sec: now - at,
                });
                continue;
            }
            self.noticed.lock().remove(&(item.id.clone(), "waiting-engine"));
            self.hand_to_engine(&item, now)?;
        }
        // R7: a send with no task delta: "Still sending…" at 30 s; at 5 min look in Sent and,
        // if it is not there, mark it unknown (a retry then warns about a duplicate).
        // The clock counts awake time only, and restarts while the account's engine is down.
        let sending = self.appdb.outbox_list(&[OutboxState::Sending])?;
        {
            let live: std::collections::HashSet<&str> = sending.iter().filter_map(|i| i.engine_task_id.as_deref()).collect();
            self.task_seen.lock().retain(|t, _| live.contains(t.as_str()));
            self.sending_clock.lock().retain(|t, _| live.contains(t.as_str()));
        }
        for item in sending {
            let Some(tid) = item.engine_task_id.clone() else { continue };
            if self.task_seen.lock().contains_key(&tid) {
                continue;
            }
            if !self.engine.ready(&item.account_id) {
                self.sending_clock.lock().remove(&tid);
                continue;
            }
            let age = {
                let mut m = self.sending_clock.lock();
                let e = m.entry(tid).or_insert((item.updated_at.min(now), 0));
                let d = now - e.0;
                if (0..=AWAKE_GAP_SECS).contains(&d) {
                    e.1 += d;
                }
                e.0 = now;
                e.1
            };
            if age >= STUCK_SENDING_SECS {
                self.confirm_one(&item, now, false)?;
                let cur = self.appdb.outbox_get(&item.id)?;
                if cur.state == OutboxState::Sending {
                    let u = self.appdb.outbox_stuck_unknown(&item.id, now)?;
                    log::warn!("compose: send {} had no engine response for {age}s; unknown", item.id);
                    self.emit(&u);
                    self.notice(&u, "stuck-unknown", Some("No answer from the mail engine. It may or may not have gone out.".into()), None);
                }
            } else if age >= STILL_SENDING_SECS {
                self.notice_once(&item, "still-sending", Some("Still sending…".into()));
            }
        }
        for item in self.appdb.outbox_list(&[OutboxState::ConfirmPending])? {
            let last = self.confirm_checked.lock().get(&item.id).copied();
            if last.is_some_and(|t| now - t < CONFIRM_POLL_SECS) && now - item.updated_at < CONFIRM_WINDOW_SECS {
                continue;
            }
            self.confirm_one(&item, now, true)?;
        }
        self.resume_reminders(now)?;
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
            // Certain non-delivery: retried automatically (R9) before the user is told.
            let f = self.appdb.outbox_write_failed(&item.id, &format!("not sent: {e:#}"), now)?;
            self.emit(&f);
            if f.auto_retry_at.is_none() {
                self.notice(&f, "failed", f.error.clone(), None);
            }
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
            // Not lost: the row keeps `remind_started = 0` and the next pass tries again.
            log::warn!("compose: follow-up for {} not started (will retry): {e}", item.id);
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

    /// SNZ-5: the send carried a reminder; start it on the thread the sent copy landed in.
    /// R13: a relative one counts from now (the confirmed send); an absolute one keeps its
    /// time, and is dropped (with a notice) when that time passed before confirmation.
    ///
    /// Idempotent and recoverable (R12): the follow-up and the row's `remind_started` are
    /// written in one transaction, and `resume_reminders` retries any sent row whose reminder
    /// was not started (a crash or a failed mail-DB read in between).
    fn start_follow_up(&self, item: &OutboxItem) -> Result<()> {
        let Some(r) = item.remind.clone() else { return Ok(()) };
        let now = now_unix();
        // A relative reminder counts from the confirmation (the row's `updated_at` when it
        // became `sent`), so a retry after a crash keeps the same due time.
        let confirmed = if item.state == OutboxState::Sent { item.updated_at.min(now) } else { now };
        let due = match (r.at, r.after_send_secs) {
            (_, Some(secs)) => confirmed + secs,
            (Some(at), None) => at,
            (None, None) => {
                self.appdb.outbox_mark_remind_started(&item.id)?;
                return Ok(());
            }
        };
        if due <= now {
            log::info!("compose: reminder for {} skipped: its time passed before the send was confirmed", item.id);
            self.appdb.outbox_mark_remind_started(&item.id)?;
            self.notice(item, "remind-skipped", None, Some(due));
            return Ok(());
        }
        let sent = self
            .mail
            .with_conn(|c| load::sent_copy(c, &item.account_id, &item.header_message_id))?
            .flatten();
        let (msg_id, thread_id) = match sent {
            Some((m, t)) => (Some(m), Some(t)),
            None => (None, r.thread_id.clone()),
        };
        let Some(thread_id) = thread_id else {
            log::warn!("compose: sent copy of {} has no thread; follow-up dropped", item.id);
            self.appdb.outbox_mark_remind_started(&item.id)?;
            self.notice(item, "remind-failed", Some("The sent message could not be found to attach the reminder to.".into()), Some(due));
            return Ok(());
        };
        self.appdb.follow_up_start_for_send(
            NewFollowUp {
                account_id: &item.account_id,
                thread_id: &thread_id,
                due,
                cancel_on_reply: r.if_no_reply,
                sent_message_id: msg_id.as_deref(),
                sent_hmid: Some(&item.header_message_id),
                sent_at: Some(confirmed),
            },
            &item.id,
            now,
        )?;
        // The Reminders view, the thread chip and H read the list: tell them it changed.
        self.events.follow_ups_changed();
        Ok(())
    }

    /// R12 recovery: start the reminder of every sent row that has none yet. A row that keeps
    /// failing for 10 minutes is announced once (it is still retried).
    fn resume_reminders(&self, now: i64) -> Result<()> {
        for item in self.appdb.outbox_reminders_unstarted()? {
            if let Err(e) = self.start_follow_up(&item) {
                log::warn!("compose: follow-up for {} still not started: {e}", item.id);
                if now - item.updated_at >= 600 {
                    self.notice_once(&item, "remind-failed", Some(format!("The reminder could not be set: {e}")));
                }
            }
        }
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
        // Reminders still in the pre-0.2.11 blob (not yet migrated onto outbox rows).
        if let Some(mut p) = self.appdb.setting_get::<PendingFollowUps>(PENDING_FOLLOW_UPS_KEY)? {
            let before = p.len();
            p.retain(|_, f| f.account_id != account_id);
            if p.len() != before {
                if p.is_empty() {
                    self.appdb.setting_delete(PENDING_FOLLOW_UPS_KEY)?;
                } else {
                    self.appdb.setting_set(PENDING_FOLLOW_UPS_KEY, &p)?;
                }
            }
        }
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
                self.task_seen.lock().insert(u.id.clone(), now);
                self.noticed.lock().remove(&(item.id.clone(), "still-sending"));
                let err_text = u.error.as_ref().map(|e| {
                    let key = e.key.clone().unwrap_or_else(|| "error".into());
                    match &e.what {
                        Some(w) if !w.is_empty() => format!("{key}: {w}"),
                        _ => key,
                    }
                });
                match (u.status, err_text, u.deleted) {
                    // `unknown` too: R7 gave up on a send whose engine answered later. The task id
                    // is the row's current one, so the answer is about this attempt.
                    (TaskStatus::Complete, Some(err), _)
                        if matches!(item.state, OutboxState::Sending | OutboxState::ConfirmPending | OutboxState::Unknown) =>
                    {
                        let f = self.appdb.outbox_task_failed(&item.id, &err, now)?;
                        self.emit(&f);
                        self.notice(&f, "failed", Some(err), None);
                    }
                    (TaskStatus::Complete, None, false) if matches!(item.state, OutboxState::Sending | OutboxState::Unknown) => {
                        let c = self.appdb.outbox_task_completed(&item.id, now)?;
                        self.emit(&c);
                        self.confirm_one(&c, now, false)?;
                    }
                    (TaskStatus::Cancelled, _, false) if item.state == OutboxState::Sending => {
                        let f = self
                            .appdb
                            .outbox_task_failed(&item.id, "cancelled by the engine; not sent", now)?;
                        self.emit(&f);
                        self.notice(&f, "failed", f.error.clone(), None);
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
        self.migrate_pending_follow_ups()?;
        if let Err(e) = self.resume_reminders(now) {
            log::warn!("compose: resuming reminders failed: {e}");
        }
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

    /// R12 migration: reminders written to the old `compose.pendingFollowUps` blob before
    /// 0.2.11 move onto their outbox rows (a row already sent starts its reminder now).
    fn migrate_pending_follow_ups(&self) -> Result<()> {
        let Some(p) = self.appdb.setting_get::<PendingFollowUps>(PENDING_FOLLOW_UPS_KEY)? else { return Ok(()) };
        for (hmid, f) in p {
            let Some(item) = self.appdb.outbox_by_header_message_id(&hmid)? else { continue };
            if f.days == 0 {
                continue;
            }
            let r = Remind {
                at: None,
                after_send_secs: Some(f.days as i64 * 86_400),
                if_no_reply: true,
                thread_id: f.thread_id.clone(),
            };
            let item = self.appdb.outbox_set_remind(&item.id, Some(&r))?;
            if item.state == OutboxState::Sent
                && let Err(e) = self.start_follow_up(&item)
            {
                log::warn!("compose: migrated follow-up for {} not started: {e}", item.id);
            }
        }
        self.appdb.setting_delete(PENDING_FOLLOW_UPS_KEY)?;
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
        if let Ok(rows) = self.appdb.outbox_list(&[OutboxState::Queued, OutboxState::ConfirmPending, OutboxState::Sending])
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

/// Before anything goes to the engine (docs/attachments.md §3.5 steps 5 and 7): every file is
/// on disk and the total is within the limit, with errors in plain words. Without this, a
/// forwarded original that never downloaded failed only after the undo window, in the engine's
/// words.
pub(crate) fn preflight_files(files_root: &std::path::Path, files: &[super::StoredFile]) -> Result<()> {
    if let Some(f) = files.iter().find(|f| !super::attach::on_disk(files_root, f)) {
        let from = if f.owned { "" } else { " from the original message" };
        return Err(ComposeError::Invalid(format!(
            "\u{201c}{}\u{201d}{from} hasn\u{2019}t downloaded yet. Check your connection and try again, or remove it.",
            f.filename
        )));
    }
    let total: u64 = files.iter().map(|f| f.size).sum();
    if total > super::MAX_ATTACHMENT_BYTES {
        return Err(ComposeError::Invalid(format!(
            "These attachments total {} MB. The limit is 25 MB, so remove some to send.",
            total.div_ceil(1_000_000)
        )));
    }
    Ok(())
}
