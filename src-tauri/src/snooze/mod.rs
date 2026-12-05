//! Workflow (M4): snooze (PRD SNZ-1..4, SNZ-6), follow-up reminders (SNZ-5) and the shared
//! scheduler pass. Contract: docs/m1-design.md "Workflow (M4)".
//!
//! - State lives in the App DB (`snoozes`, `follow_ups`, settings); the engine only does the
//!   server-side move (engine-protocol §6, §7 item 9), so a snoozed thread also leaves the
//!   inbox on the phone.
//! - One loop, one timer: compose's runner already sleeps until `AppDb::next_due_at` (sends,
//!   snoozes and follow-ups) and is re-armed by `Compose::kick` (snooze changes, system wake).
//!   This module runs as its post-pass hook (`Compose::set_tick_hook`), so there is no
//!   second, competing scheduler.
//! - SNZ-4 / SNZ-5 replies are detected from `mail:changed` Message deltas, and once at
//!   launch for anything that arrived while the app was closed.
//! - Returned threads are kept in a small persisted list: the UI shows a badge, and the inbox
//!   order snapshot lifts them to the return time (`db::PinSource`), because the engine's
//!   `lastMessageReceivedTimestamp` does not change when a thread is moved back.

pub mod commands;
mod moves;
pub mod remind;
#[cfg(test)]
mod tests;
pub mod thinklater;

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter, Listener};

use crate::appdb::{AppDb, AppDbError, FollowUp, NewFollowUp, NewSnooze, Snooze, SnoozeState};
use crate::compose::{AccountsView, EngineQueue};
use crate::db::{Db, InboxPin, PinSource};
use crate::engine::protocol::Task;
use crate::types::{
    AccountStateEvent, CmdError, FollowUpView, MailChangedEvent, ReturnedView, SnoozeReturnedEvent,
    SnoozeTarget, SnoozeView, SyncState,
};

pub use moves::SnoozeCats;

pub const EVENT_SNOOZE_RETURNED: &str = "snooze:returned";
/// Snoozes or follow-ups were added, edited, cancelled or returned (refresh the lists).
pub const EVENT_SNOOZE_CHANGED: &str = "snooze:changed";
/// The Think later pile changed (parked, back, removed): refresh it (docs/focus-mode.md §5).
pub const EVENT_THINK_LATER_CHANGED: &str = "thinklater:changed";

/// Setting: tasks that could not be written yet (engine not ready), in order.
const PENDING_TASKS_KEY: &str = "workflow.pendingTasks";
/// Setting: threads that came back (badge + inbox pin).
const RETURNED_KEY: &str = "workflow.returned";
/// Setting: snoozeId → the categories it moved between.
pub(crate) const SNOOZE_CATS_KEY: &str = "workflow.snoozeCats";
/// Returned entries older than this are dropped (their inbox lift too).
pub const RETURNED_RETENTION_SECS: i64 = 14 * 86_400;
pub const MAX_FOLLOW_UP_DAYS: u32 = 365;
/// R16: a due "if no reply" reminder waits this long (app time) for its account to finish a
/// sync pass, then fires anyway, marked "couldn't check for replies".
pub const SYNC_WAIT_MAX_SECS: i64 = 30 * 60;
/// …rechecking this often meanwhile (an Idle state event re-arms it at once).
pub const SYNC_RECHECK_SECS: i64 = 60;

pub const REASON_SNOOZE: &str = "snooze";
pub const REASON_REPLY: &str = "reply";
pub const REASON_FOLLOW_UP: &str = "followUp";

// ---- seams ----------------------------------------------------------------------------------

pub trait WorkflowEvents: Send + Sync {
    fn returned(&self, ev: SnoozeReturnedEvent);
    fn changed(&self);
    /// The Think later pile changed.
    fn think_later_changed(&self) {}
}

pub struct TauriWorkflowEvents(pub AppHandle);

impl WorkflowEvents for TauriWorkflowEvents {
    fn returned(&self, ev: SnoozeReturnedEvent) {
        if let Err(e) = self.0.emit(EVENT_SNOOZE_RETURNED, ev) {
            log::warn!("emit {EVENT_SNOOZE_RETURNED}: {e}");
        }
    }
    fn changed(&self) {
        if let Err(e) = self.0.emit(EVENT_SNOOZE_CHANGED, serde_json::json!({})) {
            log::warn!("emit {EVENT_SNOOZE_CHANGED}: {e}");
        }
    }
    fn think_later_changed(&self) {
        if let Err(e) = self.0.emit(EVENT_THINK_LATER_CHANGED, serde_json::json!({})) {
            log::warn!("emit {EVENT_THINK_LATER_CHANGED}: {e}");
        }
    }
}

// ---- errors ---------------------------------------------------------------------------------

#[derive(Debug, thiserror::Error)]
pub enum WorkflowError {
    #[error("{0} not found")]
    NotFound(String),
    #[error("{0}")]
    Invalid(String),
    /// Snooze needs the account's `snoozed` folder/label (engine helper folders).
    #[error("{0}")]
    Unavailable(String),
    #[error("app db: {0}")]
    AppDb(#[from] AppDbError),
    #[error("{0:#}")]
    Other(#[from] anyhow::Error),
}

impl From<WorkflowError> for CmdError {
    fn from(e: WorkflowError) -> Self {
        let code = match &e {
            WorkflowError::NotFound(_) => "not-found",
            WorkflowError::Invalid(_) => "invalid",
            WorkflowError::Unavailable(_) => "unavailable",
            WorkflowError::AppDb(AppDbError::IllegalTransition { .. }) => "conflict",
            WorkflowError::AppDb(_) => "app-db",
            WorkflowError::Other(_) => "internal",
        };
        CmdError::new(code, e.to_string())
    }
}

pub type Result<T> = std::result::Result<T, WorkflowError>;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReturnedEntry {
    account_id: String,
    thread_id: String,
    returned_at: i64,
    reason: String,
    /// Lift it into the unified inbox even when it is not in an inbox category.
    #[serde(default)]
    inject: bool,
    /// followUp: when the unanswered message was sent.
    #[serde(default)]
    sent_at: Option<i64>,
    /// followUp fired without a sync pass (R16).
    #[serde(default)]
    unchecked: bool,
    /// followUp in "regardless" mode: shown as "Reminder", not "No reply" (someone may have
    /// written; docs/remind-me.md §5).
    #[serde(default)]
    regardless: bool,
    /// followUp: it waited on a message the user sent (else the marker says "Reminder").
    /// Entries from before 0.2.18 had one.
    #[serde(default = "yes")]
    sent_by_me: bool,
}

fn yes() -> bool {
    true
}

impl ReturnedEntry {
    fn view(&self) -> ReturnedView {
        ReturnedView {
            account_id: self.account_id.clone(),
            thread_id: self.thread_id.clone(),
            returned_at: self.returned_at,
            reason: self.reason.clone(),
            sent_at: self.sent_at,
            unchecked: self.unchecked,
            regardless: self.regardless,
            sent_by_me: self.sent_by_me,
            inject: self.inject,
        }
    }

    fn from_view(v: &ReturnedView) -> Self {
        Self {
            account_id: v.account_id.clone(),
            thread_id: v.thread_id.clone(),
            returned_at: v.returned_at,
            reason: v.reason.clone(),
            inject: v.inject,
            sent_at: v.sent_at,
            unchecked: v.unchecked,
            regardless: v.regardless,
            sent_by_me: v.sent_by_me,
        }
    }
}

// ---- the service ----------------------------------------------------------------------------

pub struct Workflow {
    appdb: Arc<AppDb>,
    mail: Arc<Db>,
    accounts: Arc<dyn AccountsView>,
    engine: Arc<dyn EngineQueue>,
    events: Arc<dyn WorkflowEvents>,
    /// Re-arms the shared scheduler (`Compose::kick`).
    kick: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
    /// Serialises every snooze / follow-up mutation.
    op: Mutex<()>,
    /// R16: accounts that finished a sync pass since launch, wake or an engine restart.
    synced: Mutex<HashMap<String, bool>>,
    /// Engines disabled (fixture dev): nothing will ever sync, so do not wait.
    assume_synced: std::sync::atomic::AtomicBool,
    /// R16: follow-up id → when it started waiting for a sync pass (restarted on wake, so
    /// time asleep does not count towards the 30-minute cap).
    waiting_since: Mutex<HashMap<String, i64>>,
    /// Wall and monotonic (sleep-excluding) clocks at the last pass: a pass that finds the
    /// wall clock ahead of the monotonic one by more than a minute saw a sleep (or a clock
    /// change) and treats it as a wake itself, before firing anything.
    last_pass: Mutex<Option<(std::time::SystemTime, std::time::Instant)>>,
    /// When a wake was last handled (by a pass or the debounced wake hook).
    wake_seen: Mutex<Option<std::time::Instant>>,
    /// Think later entries as last read or written (every inbox snapshot build asks for them).
    tl_cache: Mutex<Option<Arc<Vec<thinklater::Entry>>>>,
}

fn mail_err<T>(r: anyhow::Result<Option<T>>) -> Result<T> {
    r?.ok_or_else(|| WorkflowError::Unavailable("the mail database is not ready yet".into()))
}

impl Workflow {
    pub fn new(
        appdb: Arc<AppDb>,
        mail: Arc<Db>,
        accounts: Arc<dyn AccountsView>,
        engine: Arc<dyn EngineQueue>,
        events: Arc<dyn WorkflowEvents>,
    ) -> Arc<Self> {
        Arc::new(Self {
            appdb,
            mail,
            accounts,
            engine,
            events,
            kick: Mutex::new(None),
            op: Mutex::new(()),
            synced: Mutex::new(HashMap::new()),
            assume_synced: std::sync::atomic::AtomicBool::new(false),
            waiting_since: Mutex::new(HashMap::new()),
            last_pass: Mutex::new(None),
            wake_seen: Mutex::new(None),
            tl_cache: Mutex::new(None),
        })
    }

    /// Engines disabled: treat every account as synced (nothing else will ever say so).
    pub fn set_assume_synced(&self, v: bool) {
        self.assume_synced.store(v, std::sync::atomic::Ordering::SeqCst);
    }

    fn is_synced(&self, account_id: &str) -> bool {
        self.assume_synced.load(std::sync::atomic::Ordering::SeqCst)
            || self.synced.lock().get(account_id).copied().unwrap_or(false)
    }

    /// R16: an account's sync state. Idle = a sync pass finished: waiting reminders are due
    /// again. Starting / offline / error / stopped: its mail may be stale until the next pass.
    pub fn note_sync_state(&self, account_id: &str, state: SyncState) {
        match state {
            SyncState::Idle => {
                let was = self.synced.lock().insert(account_id.to_string(), true);
                if was != Some(true) {
                    match self.appdb.follow_up_release_holds(account_id) {
                        Ok(n) if n > 0 => self.kick(),
                        Ok(_) => {}
                        Err(e) => log::warn!("workflow: releasing held reminders: {e}"),
                    }
                }
            }
            SyncState::Syncing => {}
            _ => {
                self.synced.lock().insert(account_id.to_string(), false);
            }
        }
    }

    /// System wake (the debounced hook): the mail DB may miss what arrived while asleep until
    /// each account syncs. Ignored when a pass already handled this wake (the hook runs
    /// seconds later, possibly after an account's post-wake sync pass).
    pub fn on_wake(&self) {
        if self.wake_seen.lock().is_some_and(|t| t.elapsed() < std::time::Duration::from_secs(120)) {
            return;
        }
        self.mark_wake();
    }

    fn mark_wake(&self) {
        for v in self.synced.lock().values_mut() {
            *v = false;
        }
        self.waiting_since.lock().clear();
        *self.wake_seen.lock() = Some(std::time::Instant::now());
    }

    /// R16: called at the start of every pass with the real clocks. A gap between the wall
    /// clock and the sleep-excluding monotonic clock (macOS `Instant`) over a minute means
    /// the Mac slept since the last pass: handle the wake now, before any reminder fires.
    pub(crate) fn detect_sleep(&self, wall: std::time::SystemTime, mono: std::time::Instant) {
        let prev = self.last_pass.lock().replace((wall, mono));
        let Some((pw, pm)) = prev else { return };
        let wall_d = wall.duration_since(pw).map(|d| d.as_secs_f64()).unwrap_or(0.0);
        let mono_d = mono.saturating_duration_since(pm).as_secs_f64();
        if wall_d - mono_d > 60.0 {
            log::info!("workflow: {:.0}s passed while asleep; waiting for fresh sync passes", wall_d - mono_d);
            self.mark_wake();
        }
    }

    pub fn set_kick(&self, f: Arc<dyn Fn() + Send + Sync>) {
        *self.kick.lock() = Some(f);
    }

    fn kick(&self) {
        let k = self.kick.lock().clone();
        if let Some(k) = k {
            k();
        }
    }

    /// Subscribe to engine events: Message deltas (SNZ-4 / SNZ-5 replies) and engines
    /// becoming ready (write tasks that waited).
    pub fn listen(self: &Arc<Self>, app: &AppHandle) {
        let me = self.clone();
        app.listen_any(crate::engine::EVENT_MAIL_CHANGED, move |e| {
            let Ok(ev) = serde_json::from_str::<MailChangedEvent>(e.payload()) else { return };
            if ev.message_ids.is_empty() {
                return;
            }
            let me = me.clone();
            tauri::async_runtime::spawn_blocking(move || me.on_mail_changed(&ev, crate::appdb::now_unix()));
        });
        let me = self.clone();
        app.listen_any(crate::engine::EVENT_ACCOUNT_STATE, move |e| {
            let Ok(ev) = serde_json::from_str::<AccountStateEvent>(e.payload()) else { return };
            me.note_sync_state(&ev.account_id, ev.state);
            if matches!(ev.state, SyncState::Syncing | SyncState::Idle) {
                let me = me.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    let _g = me.op.lock();
                    me.flush_pending();
                });
            }
        });
    }

    fn me(&self) -> HashSet<String> {
        let mut s: HashSet<String> = self.accounts.accounts().into_iter().map(|a| a.email.trim().to_lowercase()).collect();
        if let Ok(ids) = self.appdb.identity_list(None) {
            s.extend(ids.into_iter().map(|i| i.email.trim().to_lowercase()));
        }
        s
    }

    // ---- engine tasks (written now, or kept until the engine is ready) ----------------------

    fn dispatch(&self, task: Task) {
        if self.engine.ready(&task.aid) {
            self.flush_pending();
        }
        let mut pending: Vec<Value> = self.appdb.setting_get(PENDING_TASKS_KEY).ok().flatten().unwrap_or_default();
        // Keep per-account order: anything already waiting for this account goes first.
        let blocked = pending.iter().any(|t| t["aid"].as_str() == Some(task.aid.as_str()));
        if !blocked && self.engine.ready(&task.aid) {
            match self.engine.queue(task.clone()) {
                Ok(()) => return,
                Err(e) => log::warn!("workflow: task not written, will retry: {e:#}"),
            }
        }
        match serde_json::to_value(&task) {
            Ok(v) => pending.push(v),
            Err(e) => {
                log::error!("workflow: task not serialisable: {e}");
                return;
            }
        }
        if let Err(e) = self.appdb.setting_set(PENDING_TASKS_KEY, &pending) {
            log::error!("workflow: pending task not saved: {e}");
        }
    }

    /// Write waiting tasks whose engine is ready (in order per account).
    fn flush_pending(&self) {
        let pending: Vec<Value> = match self.appdb.setting_get(PENDING_TASKS_KEY) {
            Ok(Some(p)) => p,
            _ => return,
        };
        if pending.is_empty() {
            return;
        }
        let mut keep = Vec::new();
        let mut stuck: HashSet<String> = HashSet::new();
        for v in pending {
            let aid = v["aid"].as_str().unwrap_or("").to_string();
            if stuck.contains(&aid) || !self.engine.ready(&aid) {
                stuck.insert(aid);
                keep.push(v);
                continue;
            }
            let task = match crate::engine::tasks::task_from_json(&v) {
                Ok(t) => t,
                Err(e) => {
                    log::error!("workflow: dropping invalid pending task: {e:#}");
                    continue;
                }
            };
            if let Err(e) = self.engine.queue(task) {
                log::warn!("workflow: pending task not written: {e:#}");
                stuck.insert(aid);
                keep.push(v);
            }
        }
        if let Err(e) = self.appdb.setting_set(PENDING_TASKS_KEY, &keep) {
            log::error!("workflow: pending tasks not saved: {e}");
        }
    }

    // ---- account removal (ACC-6) ------------------------------------------------------------

    /// After `AppDb::delete_account`: drop the account's waiting engine tasks and returned
    /// entries, and the category bookkeeping of snoozes that no longer exist.
    pub fn forget_account(&self, account_id: &str) {
        let _g = self.op.lock();
        if let Err(e) = self.forget_account_inner(account_id) {
            log::warn!("workflow: bookkeeping of removed account {account_id} not cleared: {e}");
        }
        self.events.changed();
        self.events.think_later_changed();
    }

    /// Each step on its own: one failing does not skip the others.
    fn forget_account_inner(&self, account_id: &str) -> Result<()> {
        let mut first_err = None;
        let mut step = |r: Result<()>| {
            if let Err(e) = r {
                first_err.get_or_insert(e);
            }
        };
        step((|| {
            let pending: Vec<Value> = self.appdb.setting_get(PENDING_TASKS_KEY)?.unwrap_or_default();
            let n = pending.len();
            let pending: Vec<Value> = pending.into_iter().filter(|t| t["aid"].as_str() != Some(account_id)).collect();
            if pending.len() != n {
                self.appdb.setting_set(PENDING_TASKS_KEY, &pending)?;
            }
            Ok(())
        })());
        step((|| {
            let mut returned = self.returned_entries();
            let n = returned.len();
            returned.retain(|e| e.account_id != account_id);
            if returned.len() != n {
                self.returned_save(&returned)?;
            }
            Ok(())
        })());
        step((|| {
            // Only entries whose snooze is certainly gone (a read error keeps the entry).
            let mut cats = self.snooze_cats_map();
            let n = cats.len();
            cats.retain(|id, _| !matches!(self.appdb.snooze_get(id), Err(AppDbError::NotFound { .. })));
            if cats.len() != n {
                self.appdb.setting_set(SNOOZE_CATS_KEY, &cats)?;
            }
            Ok(())
        })());
        step(self.tl_forget_account(account_id));
        first_err.map_or(Ok(()), Err)
    }

    // ---- returned list (badge + inbox lift) -------------------------------------------------

    fn returned_entries(&self) -> Vec<ReturnedEntry> {
        self.appdb.setting_get(RETURNED_KEY).ok().flatten().unwrap_or_default()
    }

    fn returned_save(&self, v: &[ReturnedEntry]) -> Result<()> {
        self.appdb.setting_set(RETURNED_KEY, v)?;
        self.mail.pins_changed();
        Ok(())
    }

    fn returned_add(&self, add: &[ReturnedEntry]) -> Result<()> {
        if add.is_empty() {
            return Ok(());
        }
        let mut v = self.returned_entries();
        v.retain(|e| !add.iter().any(|a| a.thread_id == e.thread_id && a.account_id == e.account_id));
        v.extend(add.iter().cloned());
        self.returned_save(&v)
    }

    fn returned_remove(&self, thread_ids: &[String]) -> Result<()> {
        self.returned_take(thread_ids).map(|_| ())
    }

    /// Drop these threads' entries; returns them (Z puts them back with `returned_add`).
    fn returned_take(&self, thread_ids: &[String]) -> Result<Vec<ReturnedEntry>> {
        let (gone, keep): (Vec<ReturnedEntry>, Vec<ReturnedEntry>) =
            self.returned_entries().into_iter().partition(|e| thread_ids.contains(&e.thread_id));
        if !gone.is_empty() {
            self.returned_save(&keep)?;
        }
        Ok(gone)
    }

    pub fn returned_list(&self) -> Vec<ReturnedView> {
        self.returned_entries().iter().map(ReturnedEntry::view).collect()
    }

    /// The UI dealt with these returned threads (opened / archived / done): drop the badge
    /// and the inbox lift.
    pub fn returned_clear(&self, thread_ids: &[String]) -> Result<()> {
        let _g = self.op.lock();
        self.returned_remove(thread_ids)
    }

    fn snooze_cats_map(&self) -> BTreeMap<String, SnoozeCats> {
        self.appdb.setting_get(SNOOZE_CATS_KEY).ok().flatten().unwrap_or_default()
    }

    // ---- snooze -------------------------------------------------------------------------------

    /// SNZ-1/2: snooze threads until `until`. All targets are resolved first; any unknown
    /// thread or account without a snoozed folder fails the whole call before anything moves.
    /// Re-snoozing an already snoozed thread only changes its time.
    pub fn snooze_set(&self, items: &[SnoozeTarget], until: i64, now: i64) -> Result<Vec<SnoozeView>> {
        if items.is_empty() {
            return Err(WorkflowError::Invalid("nothing to snooze".into()));
        }
        if until <= now {
            return Err(WorkflowError::Invalid("pick a time in the future".into()));
        }
        let _g = self.op.lock();
        let plans = mail_err(self.mail.with_conn(|c| {
            let mut out = Vec::new();
            for it in items {
                let info = moves::thread_info(c, &it.account_id, &it.thread_id)?;
                let snoozed = moves::category(c, &it.account_id, "snoozed")?;
                let inbox = moves::category(c, &it.account_id, "inbox")?;
                out.push((it, info, snoozed, inbox));
            }
            Ok(out)
        }))?;
        let mut resolved = Vec::new();
        for (it, info, snoozed, inbox) in plans {
            let info = info.ok_or_else(|| WorkflowError::NotFound(format!("thread {}", it.thread_id)))?;
            let snoozed = snoozed.ok_or_else(|| {
                WorkflowError::Unavailable(
                    "snooze is unavailable for this account: it has no Snoozed folder (helper folders off or not created yet)"
                        .into(),
                )
            })?;
            resolved.push((it, info, SnoozeCats { snoozed, inbox }));
        }
        let mut cats_map = self.snooze_cats_map();
        let mut out = Vec::new();
        for (it, info, cats) in resolved {
            let existing = self.appdb.snooze_active_for_thread(&it.account_id, &it.thread_id)?;
            let (folders, labels) = moves::original_placement(&info);
            let s = self.appdb.snooze_create(
                NewSnooze {
                    account_id: it.account_id.clone(),
                    thread_id: it.thread_id.clone(),
                    until,
                    original_folder_ids: folders.clone(),
                    original_label_ids: labels,
                    if_no_reply: true,
                },
                now,
            )?;
            if existing.is_none() {
                cats_map.insert(s.id.clone(), cats.clone());
                self.dispatch(moves::snooze_task(&it.account_id, &it.thread_id, &cats, &folders));
            }
            out.push(view(&s, Some(&info)));
        }
        self.appdb.setting_set(SNOOZE_CATS_KEY, &cats_map)?;
        let threads: Vec<String> = items.iter().map(|i| i.thread_id.clone()).collect();
        self.returned_remove(&threads)?;
        // Snoozing a Think later conversation is a decision: it leaves the pile (otherwise its
        // return to the inbox would stay hidden as parked).
        let unpiled = !self.tl_drop(&threads)?.is_empty();
        drop(_g);
        self.events.changed();
        if unpiled {
            self.events.think_later_changed();
        }
        self.kick();
        Ok(out)
    }

    /// SNZ-6 edit: new return time for an active snooze.
    pub fn snooze_edit(&self, id: &str, until: i64, now: i64) -> Result<SnoozeView> {
        if until <= now {
            return Err(WorkflowError::Invalid("pick a time in the future".into()));
        }
        let _g = self.op.lock();
        let s = self.appdb.snooze_get(id).map_err(|e| match e {
            AppDbError::NotFound { .. } => WorkflowError::NotFound(format!("snooze {id}")),
            e => e.into(),
        })?;
        if s.state != SnoozeState::Active {
            return Err(WorkflowError::NotFound(format!("active snooze {id}")));
        }
        let s = self.appdb.snooze_create(
            NewSnooze {
                account_id: s.account_id,
                thread_id: s.thread_id,
                until,
                original_folder_ids: s.original_folder_ids,
                original_label_ids: s.original_label_ids,
                if_no_reply: s.if_no_reply,
            },
            now,
        )?;
        let info = self.mail.with_conn(|c| moves::thread_info(c, &s.account_id, &s.thread_id)).ok().flatten().flatten();
        drop(_g);
        self.events.changed();
        self.kick();
        Ok(view(&s, info.as_ref()))
    }

    /// Unsnooze now (back to the inbox, no "returned" badge).
    pub fn snooze_cancel(&self, thread_ids: &[String], now: i64) -> Result<()> {
        let _g = self.op.lock();
        let active = self.appdb.snooze_list_active()?;
        let mut cats_map = self.snooze_cats_map();
        for s in active.iter().filter(|s| thread_ids.contains(&s.thread_id)) {
            self.move_back(&s, &mut cats_map);
            self.appdb.snooze_cancel(&s.id, now)?;
        }
        self.appdb.setting_set(SNOOZE_CATS_KEY, &cats_map)?;
        drop(_g);
        self.events.changed();
        self.kick();
        Ok(())
    }

    pub fn snoozes_list(&self) -> Result<Vec<SnoozeView>> {
        let active = self.appdb.snooze_list_active()?;
        let infos: HashMap<String, moves::ThreadInfo> = self
            .mail
            .with_conn(|c| {
                let mut m = HashMap::new();
                for s in &active {
                    if let Some(i) = moves::thread_info(c, &s.account_id, &s.thread_id)? {
                        m.insert(s.id.clone(), i);
                    }
                }
                Ok(m)
            })
            .ok()
            .flatten()
            .unwrap_or_default();
        Ok(active.iter().map(|s| view(s, infos.get(&s.id))).collect())
    }

    /// Queue the move back to the inbox (stored categories, else looked up now).
    fn move_back(&self, s: &Snooze, cats_map: &mut BTreeMap<String, SnoozeCats>) {
        let cats = cats_map.remove(&s.id).or_else(|| {
            self.mail
                .with_conn(|c| {
                    Ok(moves::category(c, &s.account_id, "snoozed")?
                        .map(|snoozed| (snoozed, moves::category(c, &s.account_id, "inbox").ok().flatten())))
                })
                .ok()
                .flatten()
                .flatten()
                .map(|(snoozed, inbox)| SnoozeCats { snoozed, inbox })
        });
        match cats.and_then(|c| moves::unsnooze_task(&s.account_id, &s.thread_id, &c)) {
            Some(t) => self.dispatch(t),
            None => log::warn!("workflow: no inbox/snoozed category to return thread {} to", s.thread_id),
        }
    }

    /// Due or replied-to: move back, mark woken, remember as returned.
    /// A reply on a "regardless" snooze (docs/remind-me.md §6.2) brings it back now and, in the
    /// same transaction, starts a "regardless" follow-up at the snooze's time: the follow-up
    /// fire path brings it back again then, wherever the user has put it.
    fn return_snooze(&self, s: &Snooze, reason: &str, now: i64, cats_map: &mut BTreeMap<String, SnoozeCats>) -> Result<ReturnedEntry> {
        self.move_back(s, cats_map);
        if reason == REASON_REPLY && !s.if_no_reply && s.until > now {
            self.appdb.snooze_wake_then_watch(s, now)?;
        } else {
            self.appdb.snooze_wake(&s.id, now)?;
        }
        Ok(ReturnedEntry {
            account_id: s.account_id.clone(),
            thread_id: s.thread_id.clone(),
            returned_at: now,
            reason: reason.into(),
            inject: false,
            sent_at: None,
            unchecked: false,
            regardless: false,
            sent_by_me: false,
        })
    }

    // ---- follow-ups ---------------------------------------------------------------------------

    /// SNZ-5 on an existing thread: remind at `due`, unless someone else replies first
    /// (`cancel_on_reply`, "if no reply") or regardless. The baseline is the user's latest
    /// message in the thread (else now). Replaces the thread's active reminder.
    pub fn follow_up_set(
        &self,
        account_id: &str,
        thread_id: &str,
        due: i64,
        cancel_on_reply: bool,
        now: i64,
    ) -> Result<FollowUpView> {
        if due <= now {
            return Err(WorkflowError::Invalid("the reminder time has passed".into()));
        }
        if due - now > MAX_FOLLOW_UP_DAYS as i64 * 86_400 {
            return Err(WorkflowError::Invalid(format!("a reminder must be within {MAX_FOLLOW_UP_DAYS} days")));
        }
        let me = self.me();
        let _g = self.op.lock();
        let (info, msgs) = mail_err(self.mail.with_conn(|c| {
            Ok((moves::thread_info(c, account_id, thread_id)?, moves::thread_messages(c, account_id, thread_id)?))
        }))?;
        let info = info.ok_or_else(|| WorkflowError::NotFound(format!("thread {thread_id}")))?;
        let mine = msgs.iter().rev().find(|m| !m.draft && m.from.iter().any(|e| me.contains(e)));
        // Someone already answered my last message: only a reply after now cancels this
        // reminder (otherwise it would be resolved as replied at once and never fire).
        let answered = mine.is_some_and(|m| msgs.iter().any(|x| x.is_human_reply_from_other(&me, m.date)));
        let f = self.appdb.follow_up_start(
            NewFollowUp {
                account_id,
                thread_id,
                due,
                cancel_on_reply,
                sent_message_id: mine.filter(|_| !answered).map(|m| m.id.as_str()),
                // Answered already: no message of mine is waiting (baseline now, marker "Reminder").
                sent_hmid: mine.filter(|_| !answered).map(|m| m.hmid.as_str()).filter(|h| !h.is_empty()),
                sent_at: if answered { Some(now) } else { mine.map(|m| m.date) },
            },
            now,
        )?;
        drop(_g);
        self.events.changed();
        self.kick();
        Ok(fu_view(&f, Some(&info)))
    }

    pub fn follow_up_cancel(&self, thread_ids: &[String], now: i64) -> Result<()> {
        let _g = self.op.lock();
        for f in self.appdb.follow_up_list_active()?.iter().filter(|f| thread_ids.contains(&f.thread_id)) {
            self.appdb.follow_up_cancel(&f.id, now)?;
        }
        drop(_g);
        self.events.changed();
        self.kick();
        Ok(())
    }

    pub fn follow_ups_list(&self) -> Result<Vec<FollowUpView>> {
        let active = self.appdb.follow_up_list_active()?;
        let infos: HashMap<String, moves::ThreadInfo> = self
            .mail
            .with_conn(|c| {
                let mut m = HashMap::new();
                for f in &active {
                    if let Some(i) = moves::thread_info(c, &f.account_id, &f.thread_id)? {
                        m.insert(f.id.clone(), i);
                    }
                }
                Ok(m)
            })
            .ok()
            .flatten()
            .unwrap_or_default();
        Ok(active.iter().map(|f| fu_view(f, infos.get(&f.id))).collect())
    }

    /// Baseline for "a reply arrived": the date of the message we sent, else when it was
    /// sent (confirmed), else the creation time.
    fn follow_up_since(f: &FollowUp, msgs: &[moves::Msg]) -> i64 {
        f.sent_message_id
            .as_deref()
            .and_then(|id| msgs.iter().find(|m| m.id == id))
            .map(|m| m.date)
            .or(f.sent_at)
            .unwrap_or(f.created_at)
    }

    /// D3: someone answered — in the reminder's thread, or on any account in a thread that
    /// names the sent message in In-Reply-To / References. None: the mail DB is not ready.
    fn follow_up_replied(&self, f: &FollowUp, me: &HashSet<String>) -> Result<Option<bool>> {
        let r = self.mail.with_conn(|c| {
            let msgs = moves::thread_messages(c, &f.account_id, &f.thread_id)?;
            let since = Self::follow_up_since(f, &msgs);
            if msgs.iter().any(|m| m.is_human_reply_from_other(me, since)) {
                return Ok(true);
            }
            if let Some(h) = f.sent_hmid.as_deref() {
                for (acct, thread) in moves::threads_referencing(c, h)? {
                    if acct == f.account_id && thread == f.thread_id {
                        continue;
                    }
                    let other = moves::thread_messages(c, &acct, &thread)?;
                    if other.iter().any(|m| m.is_human_reply_from_other(me, since)) {
                        return Ok(true);
                    }
                }
            }
            Ok(false)
        })?;
        Ok(r)
    }

    /// Due: resolve as replied if someone answered meanwhile (e.g. while the app was closed),
    /// else resurface the thread.
    fn fire_follow_up(&self, f: &FollowUp, me: &HashSet<String>, now: i64) -> Result<Option<ReturnedEntry>> {
        // R16: an "if no reply" reminder first waits for its account to finish a sync pass,
        // so a reply still on the server is not missed after a relaunch or a wake.
        let mut unchecked = false;
        if f.cancel_on_reply && !self.is_synced(&f.account_id) {
            let since = *self.waiting_since.lock().entry(f.id.clone()).or_insert(now);
            if now - since < SYNC_WAIT_MAX_SECS {
                self.appdb.follow_up_hold(&f.id, (now + SYNC_RECHECK_SECS).min(since + SYNC_WAIT_MAX_SECS))?;
                return Ok(None);
            }
            log::warn!("workflow: follow-up {} fires without a sync pass of {}", f.id, f.account_id);
            unchecked = true;
        }
        self.waiting_since.lock().remove(&f.id);
        if f.cancel_on_reply && self.follow_up_replied(f, me)? == Some(true) {
            self.appdb.follow_up_mark_replied(&f.id, now)?;
            return Ok(None);
        }
        let looked = self
            .mail
            .with_conn(|c| {
                Ok((
                    moves::thread_info(c, &f.account_id, &f.thread_id)?,
                    moves::thread_messages(c, &f.account_id, &f.thread_id)?,
                    moves::category(c, &f.account_id, "inbox")?,
                ))
            })
            .unwrap_or_else(|e| {
                log::warn!("workflow: follow-up lookup failed: {e:#}");
                None
            });
        let mut inject = true;
        if let Some((info, _msgs, inbox)) = looked {
            if let (Some(info), Some(inbox)) = (info, inbox) {
                match moves::resurface_task(&f.account_id, &f.thread_id, &info, &inbox) {
                    Some(t) => {
                        self.dispatch(t);
                        inject = false;
                    }
                    None => inject = !info.in_inbox(),
                }
            }
        }
        let mine = follow_up_mine(f);
        if unchecked {
            self.appdb.follow_up_fire_unchecked(&f.id, now)?;
        } else {
            self.appdb.follow_up_fire(&f.id, now)?;
        }
        Ok(Some(ReturnedEntry {
            account_id: f.account_id.clone(),
            thread_id: f.thread_id.clone(),
            returned_at: now,
            reason: REASON_FOLLOW_UP.into(),
            inject,
            sent_at: mine.then(|| f.sent_at.unwrap_or(f.created_at)),
            unchecked,
            regardless: !f.cancel_on_reply,
            sent_by_me: mine,
        }))
    }

    // ---- scheduler pass, events, startup ------------------------------------------------------

    fn announce(&self, returned: Vec<ReturnedEntry>) -> Result<()> {
        if returned.is_empty() {
            return Ok(());
        }
        self.returned_add(&returned)?;
        let mut thread_ids: Vec<String> = returned.iter().map(|r| r.thread_id.clone()).collect();
        thread_ids.dedup();
        self.events.returned(SnoozeReturnedEvent { thread_ids, items: returned.iter().map(ReturnedEntry::view).collect() });
        self.events.changed();
        Ok(())
    }

    /// One pass (compose's scheduler hook; also on launch): write waiting tasks, return due
    /// snoozes (SNZ-3, also everything overdue after sleep or a restart), fire due follow-ups.
    /// Every due item leaves the due set even when its task must wait for the engine, so the
    /// shared timer never spins on it.
    pub fn tick(&self, now: i64) {
        if let Err(e) = self.tick_inner(now) {
            log::error!("workflow: scheduler pass failed: {e}");
        }
    }

    fn tick_inner(&self, now: i64) -> Result<()> {
        self.detect_sleep(std::time::SystemTime::now(), std::time::Instant::now());
        let _g = self.op.lock();
        // Think later first and on its own: a failing step below must not leave a due
        // resurfacing time unhandled (`next_due_at` would keep reporting it).
        match self.tl_tick(now) {
            Ok(true) => self.events.think_later_changed(),
            Ok(false) => {}
            Err(e) => log::error!("workflow: think later pass failed: {e}"),
        }
        self.flush_pending();
        let due = self.appdb.due_items(now)?;
        let mut returned = Vec::new();
        if !due.snoozes.is_empty() {
            let mut cats_map = self.snooze_cats_map();
            for s in &due.snoozes {
                match self.return_snooze(s, REASON_SNOOZE, now, &mut cats_map) {
                    Ok(r) => returned.push(r),
                    Err(e) => log::error!("workflow: snooze {} not returned: {e}", s.id),
                }
            }
            self.appdb.setting_set(SNOOZE_CATS_KEY, &cats_map)?;
        }
        if !due.follow_ups.is_empty() {
            let me = self.me();
            for f in &due.follow_ups {
                match self.fire_follow_up(f, &me, now) {
                    Ok(Some(r)) => returned.push(r),
                    Ok(None) => {}
                    Err(e) => log::error!("workflow: follow-up {} not fired: {e}", f.id),
                }
            }
        }
        // Prune old returned entries.
        let entries = self.returned_entries();
        if entries.iter().any(|e| now - e.returned_at > RETURNED_RETENTION_SECS) {
            let keep: Vec<_> = entries.into_iter().filter(|e| now - e.returned_at <= RETURNED_RETENTION_SECS).collect();
            self.returned_save(&keep)?;
        }
        self.announce(returned)
    }

    /// SNZ-4 / SNZ-5: new messages from someone else on snoozed or followed-up threads; a
    /// reply in a Think later conversation brings it back.
    pub fn on_mail_changed(&self, ev: &MailChangedEvent, now: i64) {
        if let Err(e) = self.think_later_mail_changed(ev, now) {
            log::error!("workflow: think later reply check failed: {e}");
        }
        if let Err(e) = self.on_mail_changed_inner(ev, now) {
            log::error!("workflow: mail change handling failed: {e}");
        }
    }

    fn think_later_mail_changed(&self, ev: &MailChangedEvent, now: i64) -> Result<()> {
        if ev.message_ids.is_empty() || !self.tl_parked_on(&ev.account_id) {
            return Ok(());
        }
        let _g = self.op.lock();
        let Some(msgs) = self.mail.with_conn(|c| moves::messages(c, &ev.account_id, &ev.message_ids))? else {
            return Ok(());
        };
        if msgs.is_empty() {
            return Ok(());
        }
        let me = self.me();
        if self.tl_on_messages(ev, &me, &msgs, now)? {
            drop(_g);
            self.events.think_later_changed();
        }
        Ok(())
    }

    fn on_mail_changed_inner(&self, ev: &MailChangedEvent, now: i64) -> Result<()> {
        if ev.message_ids.is_empty() {
            return Ok(());
        }
        let _g = self.op.lock();
        let snoozes: Vec<Snooze> =
            self.appdb.snooze_list_active()?.into_iter().filter(|s| s.account_id == ev.account_id).collect();
        // D3: every "if no reply" reminder, on any account (a reply may arrive on another one).
        let follow: Vec<FollowUp> =
            self.appdb.follow_up_list_active()?.into_iter().filter(|f| f.cancel_on_reply).collect();
        if snoozes.is_empty() && follow.is_empty() {
            return Ok(());
        }
        let Some(msgs) = self.mail.with_conn(|c| moves::messages(c, &ev.account_id, &ev.message_ids))? else {
            return Ok(());
        };
        if msgs.is_empty() {
            return Ok(());
        }
        let me = self.me();
        let mut returned = Vec::new();
        let mut cats_map = self.snooze_cats_map();
        for s in &snoozes {
            if msgs.iter().any(|m| m.thread_id == s.thread_id && m.is_human_reply_from_other(&me, s.created_at)) {
                returned.push(self.return_snooze(s, REASON_REPLY, now, &mut cats_map)?);
            }
        }
        if !snoozes.is_empty() {
            self.appdb.setting_set(SNOOZE_CATS_KEY, &cats_map)?;
        }
        let mut follow_changed = false;
        for f in &follow {
            let same = |m: &moves::Msg| ev.account_id == f.account_id && m.thread_id == f.thread_id;
            let hits: Vec<&moves::Msg> = match f.sent_hmid.as_deref() {
                None => msgs.iter().filter(|m| same(m)).collect(),
                Some(h) => {
                    let mut v = Vec::new();
                    for m in &msgs {
                        let refs = same(m)
                            || m.rth.as_deref() == Some(h)
                            || self
                                .mail
                                .with_conn(|c| moves::thread_references(c, &ev.account_id, &m.thread_id, h))?
                                .unwrap_or(false);
                        if refs {
                            v.push(m);
                        }
                    }
                    v
                }
            };
            if hits.is_empty() {
                continue;
            }
            let since = if ev.account_id == f.account_id && f.sent_message_id.is_some() {
                self.mail
                    .with_conn(|c| moves::thread_messages(c, &f.account_id, &f.thread_id))?
                    .map(|all| Self::follow_up_since(f, &all))
                    .unwrap_or(f.sent_at.unwrap_or(f.created_at))
            } else {
                f.sent_at.unwrap_or(f.created_at)
            };
            if hits.iter().any(|m| m.is_human_reply_from_other(&me, since)) {
                self.appdb.follow_up_mark_replied(&f.id, now)?;
                follow_changed = true;
            }
        }
        let any_returned = !returned.is_empty();
        self.announce(returned)?;
        if follow_changed && !any_returned {
            self.events.changed();
        }
        Ok(())
    }

    /// Launch: replies that arrived while the app was closed (SNZ-4 / SNZ-5); overdue items
    /// are returned by the first scheduler pass right after (SNZ-3).
    pub fn startup(&self, now: i64) {
        if let Err(e) = self.startup_inner(now) {
            log::error!("workflow: startup check failed: {e}");
        }
        let back = {
            let _g = self.op.lock();
            let me = self.me();
            self.tl_startup(&me, now)
        };
        match back {
            Ok(true) => self.events.think_later_changed(),
            Ok(false) => {}
            Err(e) => log::error!("workflow: think later startup check failed: {e}"),
        }
    }

    fn startup_inner(&self, now: i64) -> Result<()> {
        let _g = self.op.lock();
        let snoozes = self.appdb.snooze_list_active()?;
        let follow = self.appdb.follow_up_list_active()?;
        if snoozes.is_empty() && follow.is_empty() {
            return Ok(());
        }
        let me = self.me();
        let mut returned = Vec::new();
        let mut cats_map = self.snooze_cats_map();
        for s in &snoozes {
            let Some(msgs) = self.mail.with_conn(|c| moves::thread_messages(c, &s.account_id, &s.thread_id))? else {
                return Ok(()); // mail DB not ready: the mail:changed path will catch replies
            };
            if msgs.iter().any(|m| m.is_human_reply_from_other(&me, s.created_at)) {
                returned.push(self.return_snooze(s, REASON_REPLY, now, &mut cats_map)?);
            }
        }
        self.appdb.setting_set(SNOOZE_CATS_KEY, &cats_map)?;
        for f in follow.iter().filter(|f| f.cancel_on_reply) {
            match self.follow_up_replied(f, &me)? {
                None => break,
                Some(true) => {
                    self.appdb.follow_up_mark_replied(&f.id, now)?;
                }
                Some(false) => {}
            }
        }
        self.announce(returned)
    }
}

impl PinSource for Workflow {
    fn inbox_pins(&self) -> HashMap<String, InboxPin> {
        let mut pins: HashMap<String, InboxPin> = self
            .returned_entries()
            .into_iter()
            .map(|e| (e.thread_id, InboxPin { sort_ts: e.returned_at, inject: e.inject }))
            .collect();
        // Think later conversations that came back sit at the top as of then.
        for (id, p) in self.tl_pins() {
            pins.entry(id)
                .and_modify(|cur| cur.sort_ts = cur.sort_ts.max(p.sort_ts))
                .or_insert(p);
        }
        pins
    }

    fn inbox_hidden(&self) -> HashSet<String> {
        self.tl_hidden()
    }

    fn pile(&self) -> Vec<String> {
        self.tl_pile()
    }
}

fn view(s: &Snooze, info: Option<&moves::ThreadInfo>) -> SnoozeView {
    SnoozeView {
        id: s.id.clone(),
        account_id: s.account_id.clone(),
        thread_id: s.thread_id.clone(),
        until: s.until,
        created_at: s.created_at,
        subject: info.map(|i| i.subject.clone()).unwrap_or_default(),
        participants: info.map(|i| i.participants.clone()).unwrap_or_default(),
        last_message_at: info.map(|i| i.last_message_at).unwrap_or(0),
    }
}

fn fu_view(f: &FollowUp, info: Option<&moves::ThreadInfo>) -> FollowUpView {
    FollowUpView {
        id: f.id.clone(),
        account_id: f.account_id.clone(),
        thread_id: f.thread_id.clone(),
        due: f.due,
        created_at: f.created_at,
        subject: info.map(|i| i.subject.clone()).unwrap_or_default(),
        cancel_on_reply: f.cancel_on_reply,
        sent_at: Some(f.sent_at.unwrap_or(f.created_at)),
        recipients: info.map(|i| i.participants.clone()).unwrap_or_default(),
    }
}

impl crate::accounts::purge::AccountDataOwner for Workflow {
    fn account_removed(&self, account_id: &str) {
        self.forget_account(account_id);
    }
}

/// The follow-up waits on a message the user sent (the "No reply · sent …" marker). A reminder
/// set on a conversation with no message of mine (a newsletter, mail I only received), or one
/// already answered, has neither id.
pub(crate) fn follow_up_mine(f: &FollowUp) -> bool {
    f.sent_message_id.is_some() || f.sent_hmid.is_some()
}
