//! Engine supervisor: one `mailsync` per account, stdin packets, stdout delta parsing,
//! `mail:changed` / `account:state` events. Owner: W1. Rules: docs/m1-design.md,
//! docs/engine-protocol.md §1, §3, §4, §7, §8.
//!
//! Shape:
//! - `start_all` starts every account; each account task first awaits `ensure_migrated`, a
//!   once-per-launch `--mode migrate` (never re-run on a per-account restart).
//! - Per account: spawn `mailsync --mode sync` by absolute path with a cleared env, write
//!   account JSON + `null` on stdin right away (the pipe buffers them, so there's no need to
//!   wait for the "Waiting for Account JSON" prompt; the prompt lines are skipped as text),
//!   then keep stdin open as the packet channel. stdout is parsed line by line; stderr is
//!   scrubbed, logged at debug; its raw tail is kept in memory for exit classification.
//! - Exit → `exit::classify_exit`; restart with backoff 1,2,5,10,30,60 s unless stopped,
//!   needs-auth or a config error. A run of ≥ 5 min resets the backoff.
//! - Body requests keep a per-account pending set until a Message delta with `body` arrives.
//!   The engine drops `need-bodies` until its foreground worker exists, which it announces
//!   with a foreground `worker-state` event (patch 0009, `WORKER_STATE_EVENTS=1`): requests
//!   wait for that event, are sent once when it comes, and a 60 s safety net re-sends what is
//!   still missing. The engine dedupes repeats (patch 0009).
//! - Tasks: `queue_tasks` parses each UI task strictly (`tasks::task_from_json`) and writes
//!   it to its account's stdin; every Task delta becomes a `task:update` event at once (not
//!   coalesced) and updates the run's set of `remote` tasks.
//! - B8: while an account's engine is starting, migrating, in restart backoff or being
//!   restarted, its tasks are held in memory, in order, and written right after the next
//!   handshake (before anything queued later, so an undo stays behind what it undoes). A task
//!   written to a process that exits before its first Task delta is held again (unless the
//!   mail DB shows the engine saved it). Tasks still held when the run ends for good get a
//!   failed `task:update` (`engine-not-running`).
//! - `engine:sync-state` (`sync_state.rs`) folds worker-state lines, `ProcessState` and the
//!   process lifecycle into idle / syncing / offline / error per account.
//! - `--mode migrate` is skipped when the mail DB is already at the engine's schema version
//!   and its 30-day VACUUM is not due (`migrate_needed`); any doubt runs it.
//! - `restart_account` holds the SIGTERM while the account has `remote` tasks: up to
//!   `RESTART_HOLD_SEND` when one is a SendDraftTask (its remote phase runs at most once; a kill
//!   mid-send reports false success, §3.5), else up to `RESTART_HOLD_OTHER` (other remote
//!   tasks re-run after a restart). Account removal and app quit don't wait; an exit with a
//!   remote SendDraftTask is logged as possibly interrupted.
//! - Re-sign-in: `credentials_replaced` bumps the account's credentials generation; a
//!   `ProcessAccountSecretsUpdated` from a process spawned under an older generation is
//!   ignored (it would overwrite the token the user just signed in with). `oauth_sign_in`
//!   then calls `restart_account` when the account is running.
//! - `--mode migrate` runs once per launch when it succeeds; a failure is not cached (the
//!   next `start_account`/`start_all` retries; callers that queued behind a failed attempt
//!   share its error). One-shot children (migrate/reset) are tracked so `shutdown` kills them.
//! - `run.pid` is cleared on every `run_once` exit path (`PidGuard`).
//! - System wake / network change → `wake_all` (debounced) comes from `crate::wake`.
//! - Not in M1: crash-loop give-up limits (the 60 s backoff cap bounds the cost).

pub mod bodies;
pub mod coalesce;
pub mod commands;
pub mod delta;
pub mod exit;
pub mod process;
pub mod protocol;
pub mod scrub;
pub mod sync_state;
pub mod tasks;
pub mod test_mode;

#[cfg(test)]
mod it_tests;
#[cfg(test)]
mod sup_tests;

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use parking_lot::{Mutex, RwLock};
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, watch};

use self::coalesce::{Coalescer, FolderTracker};
use self::delta::{EngineLine, SearchResult, parse_line};
use self::exit::{ExitClass, backoff, classify_exit};
use self::process::{EngineConfig, LaunchSpec, OneShotPids, run_oneshot};
use self::protocol::OutPacket;
use self::scrub::Scrubber;
use self::sync_state::{EVENT_SYNC_STATE, SyncStateEvent, WireSyncState, WorkerTracker, now_ms};
use self::tasks::{RemoteTasks, task_from_json, task_updates};
use crate::accounts::AccountStore;
use crate::types::{
    AccountStateEvent, BodyProgress, CmdError, MailChangedEvent, SyncProgress, SyncState, TaskError,
    TaskQueueResult, TaskStatus, TaskUpdateEvent,
};

pub const EVENT_ACCOUNT_STATE: &str = "account:state";
pub const EVENT_MAIL_CHANGED: &str = "mail:changed";
pub const EVENT_TASK_UPDATE: &str = "task:update";

/// How long `restart_account` waits for a remote SendDraftTask / other remote tasks.
const RESTART_HOLD_SEND: Duration = Duration::from_secs(10 * 60);
const RESTART_HOLD_OTHER: Duration = Duration::from_secs(30);
/// Account removal (ACC-6) waits this long for a send in flight (a kill mid-send leaves it
/// unknown whether the mail went out), and this long for other remote tasks.
const REMOVAL_HOLD_SEND: Duration = Duration::from_secs(60);
const REMOVAL_HOLD_OTHER: Duration = Duration::from_secs(5);

/// Q6: safety net only. Requests are sent at once when the foreground is up, and once when it
/// comes up; this re-sends what is still missing (a fetch that failed, a dropped packet).
const BODY_RESEND_EVERY: Duration = Duration::from_secs(60);
/// B8: most tasks held for one account while its engine is down.
const HELD_TASKS_MAX: usize = 10_000;
/// Q7: the schema version (`PRAGMA user_version`) `--mode migrate` of the pinned engine
/// leaves (`MailStore.cpp` CURRENT_VERSION, engine-protocol §5.5). Update with the pin.
pub const ENGINE_SCHEMA_VERSION: i64 = 17;
/// Q7: `migrate()` VACUUMs when its `_State.VACUUM_TIME` is older than 30 days; migrate is
/// run (not skipped) from a day before that.
const VACUUM_DUE_AFTER_SECS: i64 = 29 * 24 * 3600;
const TERM_GRACE: Duration = Duration::from_secs(5);
/// `engine:sync-state`: how long worker activity must last before it shows as syncing.
const SYNCING_SHOWN_AFTER: Duration = Duration::from_millis(1000);
/// While an account's offline body download runs (patch 0016 `peregrineBodiesBusy`), its
/// percentage (`bodies::progress`, a read-only count on the mail DB, ~0.3 s on 30k messages)
/// is recounted at most this often, off the async runtime and never awaited by the stdout
/// loop. The UI shows it as a quiet secondary line, so a coarse cadence is enough.
const BODY_PROGRESS_EVERY: Duration = Duration::from_secs(30);
const STDERR_TAIL_LINES: usize = 200;
const MIGRATE_TIMEOUT: Duration = Duration::from_secs(30 * 60);
const RESET_TIMEOUT: Duration = Duration::from_secs(10 * 60);
/// `--mode test` (ACC-9): connect, list folders, SMTP login. Slow servers take seconds.
const TEST_TIMEOUT: Duration = Duration::from_secs(90);

/// Where supervisor events go (Tauri in the app, a recorder in tests).
pub trait EventSink: Send + Sync {
    fn account_state(&self, ev: AccountStateEvent);
    fn mail_changed(&self, ev: MailChangedEvent);
    fn task_update(&self, ev: TaskUpdateEvent);
    /// `engine:sync-state` (sync_state.rs).
    fn sync_state(&self, _ev: SyncStateEvent) {}
}

struct TauriSink(AppHandle);

impl EventSink for TauriSink {
    fn account_state(&self, ev: AccountStateEvent) {
        if let Err(e) = self.0.emit(EVENT_ACCOUNT_STATE, ev) {
            log::warn!("emit {EVENT_ACCOUNT_STATE}: {e}");
        }
    }
    fn mail_changed(&self, ev: MailChangedEvent) {
        if let Err(e) = self.0.emit(EVENT_MAIL_CHANGED, ev) {
            log::warn!("emit {EVENT_MAIL_CHANGED}: {e}");
        }
    }
    fn task_update(&self, ev: TaskUpdateEvent) {
        if let Err(e) = self.0.emit(EVENT_TASK_UPDATE, ev) {
            log::warn!("emit {EVENT_TASK_UPDATE}: {e}");
        }
    }
    fn sync_state(&self, ev: SyncStateEvent) {
        if let Err(e) = self.0.emit(EVENT_SYNC_STATE, ev) {
            log::warn!("emit {EVENT_SYNC_STATE}: {e}");
        }
    }
}

/// Why an account can't be launched.
#[derive(Debug)]
pub enum LaunchError {
    /// No usable refresh token: the user must sign in again.
    NeedsAuth(String),
    /// Missing client config or similar.
    Config(String),
}

/// Accounts and their secrets, as the supervisor needs them (AccountStore in the app).
pub trait AccountSource: Send + Sync {
    fn account_ids(&self) -> Vec<String>;
    fn launch_spec(&self, account_id: &str) -> Result<LaunchSpec, LaunchError>;
    /// Persist a rotated refresh token (`ProcessAccountSecretsUpdated`). Never log it.
    fn save_refresh_token(&self, account_id: &str, token: &str) -> Result<()>;
}

/// One account's live run (across restarts until stopped).
struct AccountRun {
    id: String,
    stop_tx: watch::Sender<bool>,
    done_tx: watch::Sender<bool>,
    pid: AtomicU32,
    stdin: Mutex<Option<mpsc::UnboundedSender<String>>>,
    pending_bodies: Mutex<HashSet<String>>,
    /// The current process's foreground worker exists (its first worker-state event), so a
    /// `need-bodies` written now is kept. Cleared on every spawn.
    fg_up: AtomicBool,
    /// Kind + scrubbed text of the last packet written (for bad-packet diagnosis).
    last_sent: Mutex<Option<String>>,
    /// Tasks currently `remote` in this process (from Task deltas).
    remote_tasks: Mutex<RemoteTasks>,
    /// B8: tasks written to the current process's stdin channel whose first Task delta has
    /// not been seen yet, in write order. When the process exits they go back to the front
    /// of `held` (or fail), so one it never read is not lost with its stdin.
    unacked: Mutex<VecDeque<HeldTask>>,
}

impl AccountRun {
    fn stopping(&self) -> bool {
        *self.stop_tx.borrow()
    }

    fn send_line(&self, line: String) -> bool {
        match self.stdin.lock().as_ref() {
            Some(tx) => tx.send(line).is_ok(),
            None => false,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
struct StateEntry {
    state: SyncState,
    detail: Option<String>,
    progress: Option<SyncProgress>,
    /// The offline body download, independent of `state` (see `StateStore::set_bodies`).
    bodies: Option<BodyProgress>,
}

/// `--mode migrate` bookkeeping: done once it succeeds; a failure is kept only so callers
/// that queued behind that attempt share it (no second migrate in the same wave).
#[derive(Default)]
struct MigrateState {
    done: bool,
    /// Attempts finished so far.
    attempts: u64,
    last_err: Option<String>,
}

pub struct Supervisor {
    source: Arc<dyn AccountSource>,
    cfg: EngineConfig,
    /// ACC-7: `BODY_SYNC_MAX_AGE_DAYS` for sync processes spawned from now on
    /// (`set_body_window`); overrides `cfg.body_window`.
    body_window: RwLock<String>,
    db_path: PathBuf,
    migrate: tokio::sync::Mutex<MigrateState>,
    migrate_attempts: AtomicU64,
    /// Pids of running one-shot children (migrate/reset), killed by `shutdown`.
    oneshots: OneShotPids,
    shutting_down: AtomicBool,
    /// Per-account credentials generation, bumped by `credentials_replaced` (re-sign-in).
    cred_gen: Mutex<HashMap<String, u64>>,
    /// Accounts being removed (ACC-6): `start_account` refuses them, so a pending restart
    /// cannot spawn a sync process while `--mode reset` runs. Cleared by `forget`.
    removing: Mutex<HashSet<String>>,
    runs: Mutex<HashMap<String, Arc<AccountRun>>>,
    /// B8: validated task lines (with what a failure event needs) waiting for the account's
    /// next handshake, in queue order. It also serialises the decisions about where a task
    /// goes: `queue_task`, the handshake flush, a run's end (`runs.remove` + failing what is
    /// held) and `restart_account`'s start/end all happen under it, so a task is written to
    /// a live run's stdin, held for the next handshake, or failed, never lost between them.
    /// Failing is one step under it too: the tasks come out of `held` and their failed
    /// `task:update`s go out before it is released, so once a later task sees no run (and is
    /// rejected), every task accepted before it has failed.
    /// A task written to a process that exits without taking it (no Task delta) comes back
    /// here from the run's `unacked` (`requeue_unacked`), ahead of anything held since.
    /// Lock order: `held`, then `runs`, then `restarting`, then a run's `stdin`, then its
    /// `unacked`; the event sink is called under `held` and must never call back into the
    /// supervisor.
    held: Mutex<HashMap<String, VecDeque<HeldTask>>>,
    /// `restart_account` calls in progress per account (they can overlap: body window change
    /// plus a re-sign-in): their tasks are held, not rejected, between the old run's end and
    /// the new run's start, and no run's end fails them until the last restart is done.
    restarting: Mutex<HashMap<String, usize>>,
    states: Arc<StateStore>,
    /// Receives `ProcessSearchResult`s (SRC-4, `search::remote`). When an engine exits, it also
    /// gets a result with an empty `id`, `done` and `error: "engine-exited"` for that account.
    search_listener: RwLock<Option<SearchListener>>,
}

pub type SearchListener = Arc<dyn Fn(SearchResult) + Send + Sync>;

impl Supervisor {
    pub fn new(app: AppHandle, accounts: Arc<AccountStore>) -> Self {
        Self::with_parts(
            Arc::new(TauriSink(app)),
            accounts,
            EngineConfig::from_paths(),
            crate::paths::mail_db_path(),
        )
    }

    pub fn with_parts(
        sink: Arc<dyn EventSink>,
        source: Arc<dyn AccountSource>,
        cfg: EngineConfig,
        db_path: PathBuf,
    ) -> Self {
        Self {
            source,
            body_window: RwLock::new(cfg.body_window.clone()),
            cfg,
            db_path,
            migrate: tokio::sync::Mutex::new(MigrateState::default()),
            migrate_attempts: AtomicU64::new(0),
            oneshots: OneShotPids::default(),
            shutting_down: AtomicBool::new(false),
            cred_gen: Mutex::new(HashMap::new()),
            removing: Mutex::new(HashSet::new()),
            runs: Mutex::new(HashMap::new()),
            held: Mutex::new(HashMap::new()),
            restarting: Mutex::new(HashMap::new()),
            search_listener: RwLock::new(None),
            states: Arc::new(StateStore {
                sink,
                map: Mutex::new(HashMap::new()),
                sync: Mutex::new(HashMap::new()),
                sync_gen: Mutex::new(HashMap::new()),
            }),
        }
    }

    /// Run `--mode migrate` once, then start a sync process per account.
    pub fn start_all(self: &Arc<Self>) {
        let ids = self.source.account_ids();
        if ids.is_empty() {
            // Still migrate now so the DB exists for the UI and for the first sign-in.
            let me = self.clone();
            tauri::async_runtime::spawn(async move {
                // Not cached: the first sign-in's start_account retries it.
                if let Err(e) = me.ensure_migrated().await {
                    log::error!("engine: migrate failed (no accounts yet; retried on sign-in): {e}");
                }
            });
        }
        for id in ids {
            self.start_account(&id);
        }
    }

    /// Starts the account's engine (no-op if it is already running). Waits for the
    /// once-per-launch migration first.
    pub fn start_account(self: &Arc<Self>, account_id: &str) {
        if crate::paths::engines_disabled() || self.shutting_down.load(Ordering::SeqCst) {
            return;
        }
        if self.removing.lock().contains(account_id) {
            log::info!("engine {account_id}: not starting (the account is being removed)");
            return;
        }
        let run = {
            let mut runs = self.runs.lock();
            if runs.contains_key(account_id) {
                return;
            }
            let run = Arc::new(AccountRun {
                id: account_id.to_string(),
                stop_tx: watch::channel(false).0,
                done_tx: watch::channel(false).0,
                pid: AtomicU32::new(0),
                stdin: Mutex::new(None),
                pending_bodies: Mutex::new(HashSet::new()),
                fg_up: AtomicBool::new(false),
                last_sent: Mutex::new(None),
                remote_tasks: Mutex::new(RemoteTasks::default()),
                unacked: Mutex::new(VecDeque::new()),
            });
            runs.insert(account_id.to_string(), run.clone());
            run
        };
        self.set_state(account_id, SyncState::Starting, None, None);
        let me = self.clone();
        tauri::async_runtime::spawn(async move {
            me.clone().account_task(run.clone()).await;
            // Under `held`: a task queued from now on sees no run (rejected) or a restart
            // (held for the next run); one queued before is in `held` and fails here, before
            // the lock is released.
            {
                let mut held = me.held.lock();
                let still_registered = {
                    let mut runs = me.runs.lock();
                    if runs.get(&run.id).is_some_and(|r| Arc::ptr_eq(r, &run)) {
                        runs.remove(&run.id);
                    }
                    runs.contains_key(&run.id)
                };
                // A restart picks the held tasks up in its new run; any other end is final.
                if !still_registered && !me.restarting.lock().contains_key(&run.id) {
                    me.fail_tasks(&run.id, held.remove(&run.id));
                }
            }
            // Signal after removal so `restart_account` can start a fresh run at once.
            let _ = run.done_tx.send(true);
        });
    }

    /// Asks the account's engine to stop (SIGTERM); returns immediately.
    pub fn stop_account(&self, account_id: &str) {
        let run = self.runs.lock().get(account_id).cloned();
        if let Some(run) = run {
            let _ = run.stop_tx.send(true);
            term(&run);
        }
    }

    /// Stops the account's engine and waits (up to ~10 s) for the process to exit.
    pub async fn stop_account_wait(&self, account_id: &str) {
        let run = self.runs.lock().get(account_id).cloned();
        let Some(run) = run else { return };
        let mut done = run.done_tx.subscribe();
        self.stop_account(account_id);
        let _ = tokio::time::timeout(Duration::from_secs(10), async {
            let _ = done.wait_for(|d| *d).await;
        })
        .await;
    }

    /// ACC-6: stop the account's engine for its removal, first letting a send that is already
    /// on the wire finish (bounded: `REMOVAL_HOLD_SEND` / `REMOVAL_HOLD_OTHER`).
    pub async fn stop_account_for_removal(&self, account_id: &str) {
        self.hold_for_remote_tasks(account_id, REMOVAL_HOLD_SEND, REMOVAL_HOLD_OTHER)
            .await;
        self.stop_account_wait(account_id).await;
    }

    /// Stop (if running) and start again, e.g. after a re-sign-in replaced the refresh token
    /// or the OAuth client settings changed.
    pub async fn restart_account(self: &Arc<Self>, account_id: &str) {
        self.hold_for_remote_tasks(account_id, RESTART_HOLD_SEND, RESTART_HOLD_OTHER)
            .await;
        {
            // Under `held`: from here a task is held for the new run, never written to the
            // process being stopped (what it was sent and did not take comes back to `held`
            // when it exits).
            let _held = self.held.lock();
            let old = self.runs.lock().get(account_id).cloned();
            *self.restarting.lock().entry(account_id.to_string()).or_insert(0) += 1;
            if let Some(old) = old {
                let _ = old.stop_tx.send(true);
            }
        }
        self.stop_account_wait(account_id).await;
        // The hold can last minutes: the account may have been removed meanwhile.
        let gone = !self.source.account_ids().iter().any(|i| i == account_id);
        if gone {
            log::info!("engine {account_id}: not restarting (the account is gone)");
        } else {
            self.start_account(account_id);
        }
        {
            let mut held = self.held.lock();
            let running = self.runs.lock().contains_key(account_id);
            let last = {
                let mut restarting = self.restarting.lock();
                let n = restarting.get_mut(account_id).map(|n| {
                    *n = n.saturating_sub(1);
                    *n
                });
                if n == Some(0) {
                    restarting.remove(account_id);
                }
                n.unwrap_or(0) == 0
            };
            // Another restart still in progress delivers or fails them when it is done.
            if last && (gone || !running) {
                self.fail_tasks(account_id, held.remove(account_id));
            }
        }
    }

    /// ACC-7: the offline body window (`BODY_SYNC_MAX_AGE_DAYS`) for sync processes started
    /// from now on. Returns whether it changed. Running processes keep theirs until restarted
    /// (the engine reads it once, at launch): see `apply_body_window`.
    pub fn set_body_window(&self, value: &str) -> bool {
        let mut cur = self.body_window.write();
        if *cur == value {
            return false;
        }
        *cur = value.to_string();
        true
    }

    pub fn body_window(&self) -> String {
        self.body_window.read().clone()
    }

    /// `sync.bodyWindowDays` changed: store the new window and restart every running account
    /// so it takes effect (each restart holds for remote tasks, like a re-sign-in). Returns
    /// the accounts restarted.
    pub fn apply_body_window(self: &Arc<Self>, value: &str) -> Vec<String> {
        if !self.set_body_window(value) {
            return vec![];
        }
        let ids: Vec<String> = self.runs.lock().keys().cloned().collect();
        log::info!("engine: body window now {value}; restarting {} account(s)", ids.len());
        for id in &ids {
            let me = self.clone();
            let id = id.clone();
            tauri::async_runtime::spawn(async move { me.restart_account(&id).await });
        }
        ids
    }

    /// Waits (bounded) until the account's engine has no `remote` tasks, so a restart doesn't
    /// SIGTERM it mid-send. Returns true if it went quiet (or isn't running).
    async fn hold_for_remote_tasks(&self, account_id: &str, send: Duration, other: Duration) -> bool {
        let started = Instant::now();
        let mut logged = false;
        loop {
            let Some(run) = self.runs.lock().get(account_id).cloned() else {
                return true;
            };
            let (empty, has_send, n) = {
                let rt = run.remote_tasks.lock();
                (rt.is_empty(), rt.has_send(), rt.len())
            };
            if empty || run.pid.load(Ordering::SeqCst) == 0 {
                return true;
            }
            let limit = if has_send { send } else { other };
            if started.elapsed() >= limit {
                log::warn!(
                    "engine {account_id}: stopping with {n} remote task(s) after waiting {:?}{}",
                    started.elapsed(),
                    if has_send { " (a send may be reported as interrupted)" } else { "" }
                );
                return false;
            }
            if !logged {
                log::info!("engine {account_id}: holding the stop for {n} remote task(s)");
                logged = true;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }

    /// `tasks_queue`: validates each task and writes it to its account's engine. Invalid
    /// tasks are never written (a bad packet aborts the engine). Results are in input order.
    pub fn queue_tasks(&self, tasks: Vec<serde_json::Value>) -> Vec<TaskQueueResult> {
        tasks
            .into_iter()
            .map(|v| {
                let id = v.get("id").and_then(|x| x.as_str()).map(str::to_string);
                let account_id = v.get("aid").and_then(|x| x.as_str()).map(str::to_string);
                let reject = |code: &str, msg: String| TaskQueueResult {
                    id: id.clone(),
                    account_id: account_id.clone(),
                    accepted: false,
                    error: Some(CmdError::new(code, msg)),
                    held: false,
                };
                if crate::paths::engines_disabled() {
                    return reject("engines-disabled", "engines are disabled".into());
                }
                let task = match task_from_json(&v) {
                    Ok(t) => t,
                    Err(e) => {
                        log::warn!("tasks_queue: rejected task: {e}");
                        return reject("invalid-task", e);
                    }
                };
                let aid = task.aid.clone();
                match self.queue_task(task) {
                    Ok(held) => TaskQueueResult {
                        id: id.clone(),
                        account_id: account_id.clone(),
                        accepted: true,
                        error: None,
                        held,
                    },
                    Err(QueueError::Invalid(e)) => {
                        log::warn!("tasks_queue: rejected task: {e}");
                        reject("invalid-task", e)
                    }
                    Err(QueueError::NotRunning(e)) => {
                        reject("engine-not-running", format!("account {aid}: {e}"))
                    }
                }
            })
            .collect()
    }

    /// B8: writes the task to the account's engine, or holds it (in order) while the engine is
    /// starting, restarting or in backoff. Held tasks are written right after the handshake,
    /// before any task queued later. `Ok(true)`: held (not written yet).
    fn queue_task(&self, task: protocol::Task) -> Result<bool, QueueError> {
        let aid = task.aid.clone();
        let packet = OutPacket::QueueTask { task };
        let line = packet
            .to_line(&aid)
            .map_err(|e| QueueError::Invalid(format!("{e:#}")))?;
        let held_task = HeldTask::new(&packet, line);
        // The run is looked up under `held`, so it cannot end (and fail or flush what is held)
        // between the lookup and the decision below.
        let mut held = self.held.lock();
        let run = self.runs.lock().get(&aid).cloned();
        if let Some(run) = &run {
            // A stopping run's process is being killed: what it has not read is lost.
            if !run.stopping() {
                let stdin = run.stdin.lock();
                if let Some(tx) = stdin.as_ref() {
                    // Normally empty here (the handshake flushed it); written first if not,
                    // so the order holds. A closed channel (the process just exited) takes
                    // nothing: what it refused stays held, in order, with this task behind it.
                    // `unacked` is locked across each send, so the task's Task delta cannot
                    // be looked for there before it is in it.
                    let mut sent = true;
                    let mut unacked = run.unacked.lock();
                    if let Some(mut queue) = held.remove(&aid) {
                        while let Some(t) = queue.pop_front() {
                            if tx.send(t.line.clone()).is_err() {
                                queue.push_front(t);
                                held.insert(aid.clone(), queue);
                                sent = false;
                                break;
                            }
                            *run.last_sent.lock() = Some(t.last_sent());
                            unacked.push_back(t);
                        }
                    }
                    if sent && tx.send(held_task.line.clone()).is_ok() {
                        *run.last_sent.lock() = Some(held_task.last_sent());
                        unacked.push_back(held_task);
                        return Ok(false);
                    }
                }
            }
        }
        if run.is_none() && !self.restarting.lock().contains_key(&aid) {
            return Err(QueueError::NotRunning("engine not running".into()));
        }
        let queue = held.entry(aid.clone()).or_default();
        if queue.len() >= HELD_TASKS_MAX {
            return Err(QueueError::NotRunning(format!(
                "{} tasks already wait for the engine",
                queue.len()
            )));
        }
        if queue.is_empty() {
            log::info!("engine {aid}: not running yet; holding tasks until it starts");
        }
        queue.push_back(held_task);
        Ok(true)
    }

    /// B8: called once the new process's stdin is the packet channel. Sets it and writes the
    /// held tasks to it, under the `held` lock, so a task queued meanwhile waits behind them.
    /// A run already told to stop keeps them held: its process is about to be killed, and a
    /// restart's new run (or the final end's failure) takes them.
    fn open_stdin_and_flush(&self, run: &AccountRun, tx: mpsc::UnboundedSender<String>) {
        let mut held = self.held.lock();
        let queue = if run.stopping() {
            VecDeque::new()
        } else {
            held.remove(&run.id).unwrap_or_default()
        };
        let n = queue.len();
        // `run_once` holds the receiver, so these sends succeed; what the process then never
        // takes is in `unacked` (locked across the sends, like `queue_task`) and goes back to
        // `held` when it exits.
        let mut unacked = run.unacked.lock();
        for t in queue {
            *run.last_sent.lock() = Some(t.last_sent());
            let _ = tx.send(t.line.clone());
            unacked.push_back(t);
        }
        drop(unacked);
        *run.stdin.lock() = Some(tx);
        if n > 0 {
            log::info!("engine {}: wrote {n} held task(s) after the handshake", run.id);
        }
    }

    /// B8: the process is gone. The tasks written to its stdin that it never acknowledged (no
    /// Task delta) go back to the front of `held`, in order, ahead of anything held since, so
    /// the next process gets them first (or the run's final end fails them). One already in the
    /// mail DB's `Task` table is the engine's (it re-runs it on its next start) and is not
    /// re-sent: a second `queue-task` with that id would fail the engine's INSERT. After a
    /// bad-packet abort nothing is re-sent (the packet that aborted it may be among them): the
    /// ones not in the DB fail instead.
    async fn requeue_unacked(&self, run: &AccountRun, bad_packet: bool) {
        // `run_once` clears it on a normal exit; an error return after the handshake may not
        // have. Under `held`, so from here no task is written to the dead channel.
        {
            let _held = self.held.lock();
            *run.stdin.lock() = None;
        }
        let ids: Vec<String> = run.unacked.lock().iter().map(|t| t.id.clone()).collect();
        if ids.is_empty() {
            return;
        }
        let db = self.db_path.clone();
        let in_db = tokio::task::spawn_blocking(move || tasks_in_mail_db(&db, &ids))
            .await
            .unwrap_or_default();
        let mut held = self.held.lock();
        let unacked = std::mem::take(&mut *run.unacked.lock());
        let (taken, again): (VecDeque<HeldTask>, VecDeque<HeldTask>) =
            unacked.into_iter().partition(|t| in_db.contains(&t.id));
        if !taken.is_empty() {
            log::info!(
                "engine {}: {} unacknowledged task(s) are in the mail DB; the engine re-runs them",
                run.id,
                taken.len()
            );
        }
        if again.is_empty() {
            return;
        }
        if bad_packet {
            self.fail_tasks_with(
                &run.id,
                Some(again),
                "the engine stopped on a stdin packet before taking this task; it was not re-sent",
            );
            return;
        }
        log::info!(
            "engine {}: {} task(s) written but not taken; holding them for the next process",
            run.id,
            again.len()
        );
        let queue = held.entry(run.id.clone()).or_default();
        for t in again.into_iter().rev() {
            queue.push_front(t);
        }
    }

    /// B8: the account's engine stopped for good (needs sign-in, config error, stopped,
    /// removed): its held tasks fail, so the UI rolls their optimistic changes back.
    /// Emits a failed `task:update` for each task in `queue`. The caller took `queue` out of
    /// `held` and still holds that lock, so taking a task out and failing it is one step.
    fn fail_tasks(&self, account_id: &str, queue: Option<VecDeque<HeldTask>>) {
        self.fail_tasks_with(account_id, queue, "the engine stopped before this task reached it");
    }

    fn fail_tasks_with(&self, account_id: &str, queue: Option<VecDeque<HeldTask>>, what: &str) {
        let Some(queue) = queue else { return };
        if queue.is_empty() {
            return;
        }
        log::warn!("engine {account_id}: {} task(s) failed: {what}", queue.len());
        for t in queue {
            self.states.sink.task_update(TaskUpdateEvent {
                id: t.id,
                aid: account_id.to_string(),
                account_id: account_id.to_string(),
                cls: t.cls,
                status: TaskStatus::Complete,
                error: Some(TaskError {
                    what: Some(what.into()),
                    key: Some("engine-not-running".into()),
                    debuginfo: None,
                    retryable: Some(false),
                    offline: None,
                }),
                undo_placements: None,
                deleted: false,
            });
        }
    }

    /// Number of tasks held for the account.
    #[cfg(test)]
    pub fn held_tasks(&self, account_id: &str) -> usize {
        self.held.lock().get(account_id).map_or(0, VecDeque::len)
    }

    /// Drops all state for a removed account.
    pub fn forget(&self, account_id: &str) {
        self.states.map.lock().remove(account_id);
        self.states.forget_sync(account_id);
        {
            // Normally empty (the run's end failed them); never dropped without a failure.
            let mut held = self.held.lock();
            self.fail_tasks(account_id, held.remove(account_id));
        }
        self.cred_gen.lock().remove(account_id);
        self.removing.lock().remove(account_id);
    }

    /// ACC-6: the account is being removed; `start_account` refuses it until `end_removal`
    /// (removal failed) or `forget` (removal done).
    /// Returns false when a removal of that account is already running.
    pub fn begin_removal(&self, account_id: &str) -> bool {
        self.removing.lock().insert(account_id.to_string())
    }

    pub fn is_removing(&self, account_id: &str) -> bool {
        self.removing.lock().contains(account_id)
    }

    pub fn end_removal(&self, account_id: &str) {
        self.removing.lock().remove(account_id);
    }

    /// After a successful removal: tell the UI the account's rows are gone (`mail:changed`
    /// for every class the reset deleted) and that it is stopped. Forgets its state.
    pub fn announce_removed(&self, account_id: &str) {
        self.forget(account_id);
        self.states.sink.mail_changed(MailChangedEvent {
            account_id: account_id.to_string(),
            classes: ["Thread", "Message", "Folder", "Label"]
                .map(String::from)
                .to_vec(),
            thread_ids: vec![],
            message_ids: vec![],
        });
        self.states.sink.account_state(AccountStateEvent {
            account_id: account_id.to_string(),
            state: SyncState::Stopped,
            detail: None,
            progress: None,
            bodies: None,
        });
    }

    /// Whether the account has a live run (running, starting or in restart backoff).
    pub fn is_running(&self, account_id: &str) -> bool {
        self.runs.lock().contains_key(account_id)
    }

    /// The account's refresh token was replaced (re-sign-in): rotations reported from now on
    /// by processes spawned before this call are ignored.
    pub fn credentials_replaced(&self, account_id: &str) {
        *self.cred_gen.lock().entry(account_id.to_string()).or_insert(0) += 1;
    }

    fn cred_generation(&self, account_id: &str) -> u64 {
        self.cred_gen.lock().get(account_id).copied().unwrap_or(0)
    }

    /// The last `engine:sync-state` of every account that has one: the UI reads this once,
    /// then listens, since events from before its listener (app launch, a reload) are gone.
    pub fn sync_states(&self) -> Vec<SyncStateEvent> {
        let mut v: Vec<SyncStateEvent> = self.states.sync.lock().values().cloned().collect();
        v.sort_by(|a, b| a.account_id.cmp(&b.account_id));
        v
    }

    pub fn state_of(&self, account_id: &str) -> (SyncState, Option<String>) {
        self.states
            .map
            .lock()
            .get(account_id)
            .map(|e| (e.state, e.detail.clone()))
            .unwrap_or((SyncState::Stopped, None))
    }

    /// Where `ProcessSearchResult`s go (set once at startup).
    pub fn set_search_listener(&self, f: SearchListener) {
        *self.search_listener.write() = Some(f);
    }

    fn search_result(&self, account_id: &str, mut r: SearchResult) {
        if r.account_id.is_empty() {
            r.account_id = account_id.to_string();
        }
        // One process per account: a result naming another account is not believed.
        if r.account_id != account_id {
            log::warn!("engine {account_id}: search result for another account dropped");
            return;
        }
        let listener = self.search_listener.read().clone();
        if let Some(l) = listener {
            l(r);
        }
    }

    /// Sends a packet to a running engine. Errors if it isn't running or the packet is invalid.
    pub fn send(&self, account_id: &str, packet: &OutPacket) -> Result<()> {
        let line = packet.to_line(account_id)?;
        let run = self
            .runs
            .lock()
            .get(account_id)
            .cloned()
            .context("engine not running")?;
        *run.last_sent.lock() = Some(format!(
            "{} {}",
            packet.kind(),
            Scrubber::default().scrub(&line)
        ));
        if !run.send_line(line) {
            anyhow::bail!("engine not running");
        }
        Ok(())
    }

    /// Adds messages of one account to its pending-bodies set and sends `need-bodies` for
    /// them now (also ids already pending: a repeat request means the user is looking at it,
    /// and the engine moves it to the front without fetching it twice, patch 0009). Before
    /// the engine's foreground worker is up they only wait in the set: it would drop them,
    /// and they are sent when it comes up.
    pub fn request_bodies(&self, account_id: &str, message_ids: Vec<String>) {
        let run = self.runs.lock().get(account_id).cloned();
        let Some(run) = run else {
            log::debug!("bodies requested for {account_id}, which is not running");
            return;
        };
        let mut seen = HashSet::new();
        let ids: Vec<String> = message_ids
            .into_iter()
            .filter(|id| !id.is_empty() && seen.insert(id.clone()))
            .collect();
        run.pending_bodies.lock().extend(ids.iter().cloned());
        if !ids.is_empty() && run.fg_up.load(Ordering::SeqCst) {
            let _ = self.send(account_id, &OutPacket::NeedBodies { ids });
        }
    }

    /// `bodies_request`: groups ids by account via a read-only DB lookup (ids that already
    /// have a body or don't exist are dropped).
    pub async fn request_bodies_any(&self, message_ids: Vec<String>) -> Result<()> {
        let db = self.db_path.clone();
        let grouped =
            tokio::task::spawn_blocking(move || bodies::group_needing_bodies(&db, &message_ids))
                .await??;
        for (acct, ids) in grouped {
            self.request_bodies(&acct, ids);
        }
        Ok(())
    }

    pub fn wake_all(&self) {
        let ids: Vec<String> = self.runs.lock().keys().cloned().collect();
        for id in ids {
            let _ = self.send(&id, &OutPacket::WakeWorkers);
        }
    }

    /// `--mode reset` for an account whose engine is stopped (account removal).
    pub async fn reset_account(&self, account_json: &serde_json::Value) -> Result<()> {
        if crate::paths::engines_disabled() {
            log::info!("engines disabled: skipping --mode reset");
            return Ok(());
        }
        self.ensure_migrated()
            .await
            .map_err(|e| anyhow::anyhow!("migration failed: {e}"))?;
        let scrub = Scrubber::for_account(account_json, secret_strings(account_json));
        let r = run_oneshot(
            &self.cfg,
            "reset",
            &[],
            Some(format!("{account_json}\nnull\n")),
            &scrub,
            RESET_TIMEOUT,
            &self.oneshots,
        )
        .await?;
        if !r.ok() {
            anyhow::bail!("--mode reset failed: {}", r.error_text());
        }
        Ok(())
    }

    /// ACC-9: `--mode test` on an account JSON (the engine's own IMAP + SMTP login check,
    /// engine-protocol §1.4). Nothing is written to the mail DB. The output is reduced to a
    /// scrubbed `TestReport`; the raw line (which echoes the password) is dropped. Skipped
    /// (reported ok) when engines are disabled.
    pub async fn test_account(&self, account_json: &serde_json::Value) -> Result<test_mode::TestReport> {
        if crate::paths::engines_disabled() {
            log::info!("engines disabled: skipping --mode test");
            return Ok(test_mode::TestReport { ok: true, skipped: true, ..Default::default() });
        }
        self.ensure_migrated()
            .await
            .map_err(|e| anyhow::anyhow!("migration failed: {e}"))?;
        let scrub = Scrubber::for_account(account_json, secret_strings(account_json));
        let r = run_oneshot(
            &self.cfg,
            "test",
            &[],
            Some(format!("{account_json}\nnull\n")),
            &scrub,
            TEST_TIMEOUT,
            &self.oneshots,
        )
        .await?;
        Ok(test_mode::parse_test_output(r.code, r.last_json.as_ref(), &scrub))
    }

    /// Stop every engine (app quit): SIGTERM all sync and one-shot (migrate/reset)
    /// processes, wait up to 3 s, then SIGKILL stragglers. No new engines start afterwards.
    pub fn shutdown(&self) {
        self.shutting_down.store(true, Ordering::SeqCst);
        let oneshots = self.oneshots.snapshot();
        for pid in &oneshots {
            log::info!("engine: terminating one-shot pid {pid}");
            unsafe { libc::kill(*pid as i32, libc::SIGTERM) };
        }
        let runs: Vec<Arc<AccountRun>> = self.runs.lock().values().cloned().collect();
        for run in &runs {
            let sends = run.remote_tasks.lock().sends();
            if !sends.is_empty() {
                log::warn!("engine {}: quitting with remote SendDraftTask(s) {sends:?}", run.id);
            }
            let _ = run.stop_tx.send(true);
            term(run);
        }
        let deadline = Instant::now() + Duration::from_secs(3);
        let oneshot_alive = || {
            let live = self.oneshots.snapshot();
            oneshots.iter().any(|p| live.contains(p))
        };
        while Instant::now() < deadline
            && (runs.iter().any(|r| r.pid.load(Ordering::SeqCst) != 0) || oneshot_alive())
        {
            std::thread::sleep(Duration::from_millis(25));
        }
        let live = self.oneshots.snapshot();
        for pid in oneshots.iter().filter(|p| live.contains(p)) {
            log::warn!("engine: one-shot pid {pid} did not exit after SIGTERM; killing");
            unsafe { libc::kill(*pid as i32, libc::SIGKILL) };
        }
        for run in &runs {
            let pid = run.pid.load(Ordering::SeqCst);
            if pid != 0 {
                log::warn!("engine {} did not exit after SIGTERM; killing", run.id);
                unsafe { libc::kill(pid as i32, libc::SIGKILL) };
            }
        }
    }

    // ---------------------------------------------------------------------------------

    /// `--mode migrate` until it succeeds once per launch. Concurrent callers queue; those
    /// that queued behind a failed attempt get its error, later callers retry.
    async fn ensure_migrated(&self) -> Result<(), String> {
        let seen = self.migrate_attempts.load(Ordering::SeqCst);
        let mut st = self.migrate.lock().await;
        if st.done {
            return Ok(());
        }
        if st.attempts > seen {
            if let Some(e) = &st.last_err {
                return Err(e.clone());
            }
        }
        // Q7: nothing for migrate to do (schema current, VACUUM not due): skip its ~360 ms.
        let db = self.db_path.clone();
        if !tokio::task::spawn_blocking(move || migrate_needed(&db))
            .await
            .unwrap_or(true)
        {
            log::info!("engine: mail DB is at schema {ENGINE_SCHEMA_VERSION}; skipping --mode migrate");
            st.done = true;
            st.last_err = None;
            return Ok(());
        }
        log::info!("engine: running --mode migrate");
        let started = Instant::now();
        let res = run_oneshot(
            &self.cfg,
            "migrate",
            &[],
            None,
            &Scrubber::default(),
            MIGRATE_TIMEOUT,
            &self.oneshots,
        )
        .await;
        let res = match res {
            Ok(r) if r.ok() => {
                log::info!("engine: migrate ok in {:?}", started.elapsed());
                Ok(())
            }
            Ok(r) => Err(r.error_text()),
            Err(e) => Err(format!("{e:#}")),
        };
        st.attempts += 1;
        self.migrate_attempts.store(st.attempts, Ordering::SeqCst);
        st.done = res.is_ok();
        st.last_err = res.as_ref().err().cloned();
        res
    }

    fn set_state(
        &self,
        id: &str,
        state: SyncState,
        detail: Option<String>,
        progress: Option<SyncProgress>,
    ) {
        self.states.set(id, state, detail, progress);
    }

    async fn account_task(self: Arc<Self>, run: Arc<AccountRun>) {
        let id = run.id.clone();
        if let Err(e) = self.ensure_migrated().await {
            log::error!("engine: migrate failed: {e}");
            let detail = format!("database migration failed: {e}");
            self.states.set_sync(&id, WireSyncState::Error, Some(detail.clone()));
            self.set_state(&id, SyncState::Error, Some(detail), None);
            return;
        }
        let mut attempt = 0usize;
        let mut stop_rx = run.stop_tx.subscribe();
        loop {
            if run.stopping() {
                break;
            }
            // Taken before the token is read: a re-sign-in after this point makes this
            // spawn's rotations stale (it is restarted anyway).
            let generation = self.cred_generation(&id);
            let source = self.source.clone();
            let sid = id.clone();
            let spec = match tokio::task::spawn_blocking(move || source.launch_spec(&sid)).await {
                Ok(Ok(spec)) => spec,
                Ok(Err(LaunchError::NeedsAuth(d))) => {
                    self.states.set_sync(&id, WireSyncState::Error, Some(d.clone()));
                    self.set_state(&id, SyncState::NeedsAuth, Some(d), None);
                    break;
                }
                Ok(Err(LaunchError::Config(d))) => {
                    self.states.set_sync(&id, WireSyncState::Error, Some(d.clone()));
                    self.set_state(&id, SyncState::Error, Some(d), None);
                    break;
                }
                Err(e) => {
                    let d = format!("launch failed: {e}");
                    self.states.set_sync(&id, WireSyncState::Error, Some(d.clone()));
                    self.set_state(&id, SyncState::Error, Some(d), None);
                    break;
                }
            };
            let started = Instant::now();
            self.set_state(&id, SyncState::Starting, None, None);
            let class = match self.run_once(&run, spec, generation).await {
                Ok(c) => c,
                Err(e) => {
                    log::error!("engine {id}: {e:#}");
                    ExitClass::Fatal(format!("could not start the engine: {e:#}"))
                }
            };
            self.requeue_unacked(&run, class == ExitClass::BadPacket).await;
            if class == ExitClass::Stopped || run.stopping() {
                self.states.set_sync(&id, WireSyncState::Idle, Some("stopped".into()));
                self.set_state(&id, SyncState::Stopped, None, None);
                break;
            }
            self.states.set_sync(
                &id,
                if class.state() == SyncState::Offline { WireSyncState::Offline } else { WireSyncState::Error },
                class.detail(),
            );
            if class == ExitClass::BadPacket {
                log::error!(
                    "engine {id} aborted on a stdin packet; last sent: {:?}",
                    run.last_sent.lock()
                );
            }
            log::warn!("engine {id} exited: {class:?}");
            self.set_state(&id, class.state(), class.detail(), None);
            if !class.restart() {
                break;
            }
            if started.elapsed() >= exit::HEALTHY_RUN {
                attempt = 0;
            }
            let delay = backoff(attempt);
            attempt += 1;
            tokio::select! {
                _ = tokio::time::sleep(delay) => {}
                _ = async { let _ = stop_rx.wait_for(|s| *s).await; } => {
                    self.states.set_sync(&id, WireSyncState::Idle, Some("stopped".into()));
                    self.set_state(&id, SyncState::Stopped, None, None);
                    break;
                }
            }
        }
    }

    /// One engine process, from spawn to exit.
    async fn run_once(
        &self,
        run: &Arc<AccountRun>,
        spec: LaunchSpec,
        generation: u64,
    ) -> Result<ExitClass> {
        use std::os::unix::process::ExitStatusExt;
        let id = run.id.clone();
        let scrubber = Arc::new(RwLock::new(Scrubber::for_account(&spec.account_json, spec.secrets.iter().cloned())));

        let cfg = EngineConfig { body_window: self.body_window(), ..self.cfg.clone() };
        let mut cmd = cfg.command("sync", &spec.env);
        // `--info <email>` is ignored by the engine; it only labels the process in `ps`.
        cmd.arg("--info").arg(&spec.email);
        let mut child = cmd
            .spawn()
            .with_context(|| format!("spawning {}", self.cfg.binary.display()))?;
        run.pid.store(child.id().unwrap_or(0), Ordering::SeqCst);
        run.fg_up.store(false, Ordering::SeqCst);
        self.states.set_sync(&id, WireSyncState::Syncing, None);
        // Declared after `child`, so on an early `?` return it clears the pid before the
        // child is dropped (killed and reaped; its pid may then be reused).
        let _pid_guard = PidGuard(&run.pid);
        if run.stopping() {
            term(run);
        }
        log::info!("engine {id}: started pid {}", child.id().unwrap_or(0));

        // stdin: handshake first, then the packet channel.
        let mut stdin = child.stdin.take().context("no stdin")?;
        let handshake = spec.handshake();
        drop(spec);
        stdin.write_all(handshake.as_bytes()).await?;
        stdin.flush().await?;
        drop(handshake);
        let (tx, mut rx) = mpsc::unbounded_channel::<String>();
        self.open_stdin_and_flush(run, tx);
        let writer_id = id.clone();
        let writer = tauri::async_runtime::spawn(async move {
            while let Some(line) = rx.recv().await {
                let res = async {
                    stdin.write_all(line.as_bytes()).await?;
                    stdin.write_all(b"\n").await?;
                    stdin.flush().await
                }
                .await;
                if let Err(e) = res {
                    log::debug!("engine {writer_id}: stdin closed: {e}");
                    break;
                }
            }
            // Dropping stdin here; the engine exits 141 if it stays closed for > 30 s, but
            // we only get here when the process is going away anyway.
        });

        // stderr: scrub, log at debug, keep a tail; flag token-refusal loops.
        let stderr = child.stderr.take().context("no stderr")?;
        let tail = Arc::new(Mutex::new(VecDeque::<String>::new()));
        let stderr_task = {
            let tail = tail.clone();
            let scrubber = scrubber.clone();
            let id = id.clone();
            let states = self.states.clone();
            tauri::async_runtime::spawn(async move {
                let mut lines = BufReader::new(stderr).lines();
                let mut loops = 0u32;
                while let Ok(Some(line)) = lines.next_line().await {
                    let clean = scrubber.read().scrub(&line);
                    // Parsed from the raw line: scrubbing a literal secret (a password can be
                    // any text, `key` or `Error` included) must not hide the exception. Only
                    // the scrubbed text is logged.
                    if let Some(exc) = exit::parse_exception_line(&line) {
                        // Retryable ones (offline, parse/fetch hiccups) are routine.
                        if exc.get("retryable").and_then(|v| v.as_bool()) == Some(true) {
                            log::debug!("engine {id} exception: {}", truncate(&clean, 400));
                        } else {
                            log::warn!("engine {id} exception: {}", truncate(&clean, 400));
                        }
                        if let Some(t) = exit::token_refusal(&exc).filter(|t| t.retryable) {
                            // Retryable token refusals never exit and emit no ProcessState
                            // (§1.5): surface them as an error the user can see.
                            loops += 1;
                            if loops == 1 || loops.is_multiple_of(5) {
                                log::error!(
                                    "engine {id}: token endpoint refused the refresh (HTTP {})",
                                    t.code
                                );
                            }
                            states.set(
                                &id,
                                SyncState::Error,
                                Some(format!(
                                    "the token endpoint refused the refresh (HTTP {}); check the OAuth client settings",
                                    t.code
                                )),
                                None,
                            );
                        }
                    } else {
                        log::debug!("engine {id} stderr: {}", truncate(&clean, 400));
                    }
                    // The tail stays raw (memory only) for the same reason; `run_once`
                    // scrubs what the classification says before it is shown or logged.
                    let mut t = tail.lock();
                    t.push_back(line);
                    if t.len() > STDERR_TAIL_LINES {
                        t.pop_front();
                    }
                }
            })
        };

        // stdout: parse, coalesce, track state.
        let stdout = child.stdout.take().context("no stdout")?;
        let mut lines = BufReader::new(stdout).lines();
        let mut coalescer = Coalescer::new(&id);
        let mut tracker = FolderTracker::default();
        let mut workers = WorkerTracker::default();
        let mut connection_error = false;
        let mut seen_delta = false;
        // The offline body download (patch 0016): a previous process's figure is stale.
        let mut body_watch = BodyWatch::new(id.clone(), cfg.body_window.clone(), self.db_path.clone());
        self.states.set_bodies(&id, None);
        let mut body_tick = tokio::time::interval(BODY_PROGRESS_EVERY);
        body_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut stop_rx = run.stop_tx.subscribe();
        let mut term_deadline: Option<tokio::time::Instant> = if run.stopping() {
            Some(tokio::time::Instant::now() + TERM_GRACE)
        } else {
            None
        };
        let mut resend = tokio::time::interval_at(
            tokio::time::Instant::now() + BODY_RESEND_EVERY,
            BODY_RESEND_EVERY,
        );
        resend.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        // Body requests from before this process are sent when its foreground comes up.

        loop {
            let flush_at = coalescer.deadline().map(tokio::time::Instant::from_std);
            tokio::select! {
                line = lines.next_line() => {
                    let line = match line {
                        Ok(Some(l)) => l,
                        Ok(None) => break,
                        Err(e) => { log::warn!("engine {id}: stdout read error: {e}"); break; }
                    };
                    match parse_line(&line) {
                        EngineLine::Blank | EngineLine::Ignored | EngineLine::Process(_) => {}
                        EngineLine::SearchResults(results) => {
                            for r in results { self.search_result(&id, r); }
                        }
                        EngineLine::Text(t) => {
                            if !t.starts_with("Waiting for") {
                                log::debug!("engine {id}: {}", truncate(&scrubber.read().scrub(&t), 300));
                            }
                        }
                        EngineLine::SecretsUpdated { refresh_token } => {
                            if let Some(tok) = refresh_token {
                                scrubber.write().add(tok.clone());
                                if self.cred_generation(&id) != generation {
                                    log::warn!("engine {id}: ignoring a rotated refresh token from a process started before the latest sign-in");
                                } else {
                                    match self.source.save_refresh_token(&id, &tok) {
                                        Ok(()) => log::info!("engine {id}: refresh token rotated; saved to Keychain"),
                                        Err(e) => log::error!("engine {id}: could not save rotated refresh token: {e:#}"),
                                    }
                                }
                            }
                        }
                        EngineLine::ProcessState { connection_error: ce } => {
                            connection_error = ce;
                            self.update_sync_state(&id, connection_error, seen_delta, &tracker);
                            workers.connection_error(ce);
                            let (st, detail) = workers.state();
                            StateStore::set_sync_from_workers(&self.states, &id, st, detail);
                        }
                        EngineLine::WorkerState { worker, state, error, reason } => {
                            let first_fg = workers.worker(&worker, state.as_deref(), error, reason.as_deref());
                            let (st, detail) = workers.state();
                            StateStore::set_sync_from_workers(&self.states, &id, st, detail);
                            if first_fg {
                                // need-bodies is kept from now on (patch 0009): send what waits.
                                run.fg_up.store(true, Ordering::SeqCst);
                                self.resend_bodies(run, false).await;
                            }
                        }
                        EngineLine::Delta(d) => {
                            seen_delta = true;
                            tracker.update(&d);
                            let arrived = d.bodies_arrived();
                            if !arrived.is_empty() {
                                let mut p = run.pending_bodies.lock();
                                for m in &arrived { p.remove(m); }
                            }
                            if d.class == "Task" {
                                for u in task_updates(&d, &id, &scrubber.read()) {
                                    {
                                        let mut unacked = run.unacked.lock();
                                        if let Some(i) = unacked.iter().position(|t| t.id == u.id) {
                                            unacked.remove(i);
                                        }
                                    }
                                    run.remote_tasks.lock().apply(&u);
                                    self.states.sink.task_update(u);
                                }
                            }
                            coalescer.add(&d, Instant::now());
                            if d.class == "Folder" || !matches!(self.state_of(&id).0, SyncState::Syncing | SyncState::Idle) {
                                self.update_sync_state(&id, connection_error, seen_delta, &tracker);
                            }
                            if d.class == "Folder" {
                                if let Some(s) = tracker.summary() {
                                    // Headers current: a background pass that only fetches
                                    // bodies is not "syncing" for the indicator either.
                                    if workers.headers_current(s.done) {
                                        let (st, detail) = workers.state();
                                        StateStore::set_sync_from_workers(&self.states, &id, st, detail);
                                    }
                                    body_watch.set_busy(s.bodies_busy, &self.states);
                                }
                            }
                        }
                    }
                }
                _ = async { tokio::time::sleep_until(flush_at.unwrap()).await }, if flush_at.is_some() => {
                    if let Some(ev) = coalescer.take() { self.states.sink.mail_changed(ev); }
                }
                _ = resend.tick() => {
                    self.resend_bodies(run, true).await;
                }
                _ = body_tick.tick(), if body_watch.busy => {
                    body_watch.refresh(&self.states);
                }
                _ = async { let _ = stop_rx.wait_for(|s| *s).await; }, if term_deadline.is_none() => {
                    term(run);
                    term_deadline = Some(tokio::time::Instant::now() + TERM_GRACE);
                }
                _ = async { tokio::time::sleep_until(term_deadline.unwrap()).await }, if term_deadline.is_some() => {
                    log::warn!("engine {id}: no exit {TERM_GRACE:?} after SIGTERM; killing");
                    let _ = child.start_kill();
                    term_deadline = Some(tokio::time::Instant::now() + Duration::from_secs(3600));
                }
            }
        }
        if let Some(ev) = coalescer.take() {
            self.states.sink.mail_changed(ev);
        }
        // The download stops with the process.
        body_watch.set_busy(false, &self.states);
        *run.stdin.lock() = None;
        run.fg_up.store(false, Ordering::SeqCst);
        // A search in flight died with the process.
        self.search_result(
            &id,
            SearchResult { done: true, error: Some("engine-exited".into()), ..Default::default() },
        );
        writer.abort();
        {
            let mut rt = run.remote_tasks.lock();
            if !rt.is_empty() {
                let sends = rt.sends();
                if sends.is_empty() {
                    log::info!("engine {id}: exiting with {} remote task(s); they re-run on restart", rt.len());
                } else {
                    // §3.5: the re-run reports success without sending; the outbox must treat
                    // these as possibly interrupted.
                    log::warn!("engine {id}: exited while SendDraftTask(s) {sends:?} were remote: possibly interrupted");
                }
                rt.clear();
            }
        }

        let status = match tokio::time::timeout(TERM_GRACE, child.wait()).await {
            Ok(s) => s?,
            Err(_) => {
                let _ = child.start_kill();
                child.wait().await?
            }
        };
        run.pid.store(0, Ordering::SeqCst);
        let _ = tokio::time::timeout(Duration::from_secs(2), stderr_task).await;
        let stderr_text = tail.lock().iter().cloned().collect::<Vec<_>>().join("\n");
        let log_text = process::tail_file(&self.cfg.log_file(&id), 256 * 1024);
        // Classified on the raw texts, then scrubbed (see the stderr task).
        let class = classify_exit(
            status.code(),
            status.signal(),
            &stderr_text,
            &log_text,
            run.stopping(),
        )
        .scrubbed(&scrubber.read());
        log::info!(
            "engine {id}: exited ({:?}/{:?}) → {class:?}",
            status.code(),
            status.signal()
        );
        Ok(class)
    }

    fn update_sync_state(
        &self,
        id: &str,
        connection_error: bool,
        seen_delta: bool,
        tracker: &FolderTracker,
    ) {
        if connection_error {
            self.set_state(id, SyncState::Offline, None, None);
            return;
        }
        match tracker.summary() {
            Some(s) if s.done => self.set_state(id, SyncState::Idle, None, None),
            Some(s) => {
                let mut p = s.progress;
                p.fraction = (p.fraction * 100.0).floor() / 100.0;
                self.set_state(id, SyncState::Syncing, None, Some(p))
            }
            None if seen_delta => self.set_state(id, SyncState::Syncing, None, None),
            None => {}
        }
    }

    async fn resend_bodies(&self, run: &Arc<AccountRun>, prune: bool) {
        let pending: Vec<String> = run.pending_bodies.lock().iter().cloned().collect();
        if pending.is_empty() {
            return;
        }
        let ids = if prune {
            let db = self.db_path.clone();
            let p = pending.clone();
            match tokio::task::spawn_blocking(move || bodies::still_needed(&db, &p)).await {
                Ok(Ok(still)) => {
                    let keep: HashSet<String> = still.iter().cloned().collect();
                    run.pending_bodies
                        .lock()
                        .retain(|id| keep.contains(id) || !pending.contains(id));
                    still
                }
                _ => pending,
            }
        } else {
            pending
        };
        if !ids.is_empty() {
            log::debug!(
                "engine {}: (re)sending need-bodies for {} messages",
                run.id,
                ids.len()
            );
            let _ = self.send(&run.id, &OutPacket::NeedBodies { ids });
        }
    }
}

/// Account states plus the sink they are announced on; shared with stderr tasks.
struct StateStore {
    sink: Arc<dyn EventSink>,
    map: Mutex<HashMap<String, StateEntry>>,
    /// Last `engine:sync-state` per account (emitted only on change), for `sync_states`.
    sync: Mutex<HashMap<String, SyncStateEvent>>,
    /// Per account, bumped by every `set_sync`: a delayed "syncing" (`set_sync_from_workers`)
    /// is emitted only if nothing was set since it was scheduled.
    sync_gen: Mutex<HashMap<String, u64>>,
}

impl StateStore {
    fn set_sync(&self, id: &str, state: WireSyncState, detail: Option<String>) {
        *self.sync_gen.lock().entry(id.to_string()).or_insert(0) += 1;
        let ev = {
            let mut map = self.sync.lock();
            if map.get(id).is_some_and(|e| e.state == state && e.detail == detail) {
                return;
            }
            let ev = SyncStateEvent { account_id: id.to_string(), state, detail, at: now_ms() };
            map.insert(id.to_string(), ev.clone());
            ev
        };
        self.sink.sync_state(ev);
    }

    /// A state folded from worker-state lines. Going from idle (or error/offline) to syncing
    /// waits `SYNCING_SHOWN_AFTER` and is dropped if anything else is set meanwhile: the
    /// foreground leaves IDLE for every task, need-bodies and pushed message, and the
    /// background's 120 s pass is often quick, so an indicator would otherwise flash on every
    /// keypress. Everything else (and the process lifecycle, `set_sync`) is immediate.
    fn set_sync_from_workers(me: &Arc<Self>, id: &str, state: WireSyncState, detail: Option<String>) {
        let shown = me.sync.lock().get(id).map(|e| e.state);
        if state != WireSyncState::Syncing || shown == Some(WireSyncState::Syncing) {
            me.set_sync(id, state, detail);
            return;
        }
        let generation = {
            let mut g = me.sync_gen.lock();
            let n = g.entry(id.to_string()).or_insert(0);
            *n += 1;
            *n
        };
        let me = me.clone();
        let id = id.to_string();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(SYNCING_SHOWN_AFTER).await;
            if me.sync_gen.lock().get(&id) == Some(&generation) {
                me.set_sync(&id, state, detail);
            }
        });
    }

    /// Cancels a delayed "syncing" and forgets the account.
    fn forget_sync(&self, id: &str) {
        self.sync.lock().remove(id);
        *self.sync_gen.lock().entry(id.to_string()).or_insert(0) += 1;
    }

    fn set(
        &self,
        id: &str,
        state: SyncState,
        detail: Option<String>,
        progress: Option<SyncProgress>,
    ) {
        // Emitted under the map lock: `set` and `set_bodies` run on the stdout loop and on the
        // body-count thread, and events must reach the UI in the order the map took them.
        let mut map = self.map.lock();
        // The body download is kept across state changes; a stopped account has none.
        let bodies = match state {
            SyncState::Stopped => None,
            _ => map.get(id).and_then(|e| e.bodies.clone()),
        };
        let entry = StateEntry { state, detail, progress, bodies };
        if map.get(id) == Some(&entry) {
            return;
        }
        map.insert(id.to_string(), entry.clone());
        self.emit_entry(id, entry);
    }

    /// The offline body download changed (`None`: none running). Emitted as an
    /// `account:state` carrying the account's current state; nothing before it has one.
    fn set_bodies(&self, id: &str, bodies: Option<BodyProgress>) {
        self.set_bodies_if(id, bodies, || true);
    }

    /// `set_bodies` when `current()` still holds, checked under the map lock. A body count
    /// passes its generation check here, so a backlog that ends (generation bumped, then
    /// `set_bodies(None)`, which takes the same lock) can never be overwritten by a count
    /// that started before it.
    fn set_bodies_if(&self, id: &str, bodies: Option<BodyProgress>, current: impl FnOnce() -> bool) {
        let mut map = self.map.lock();
        if !current() {
            return;
        }
        let Some(e) = map.get_mut(id) else { return };
        if e.bodies == bodies {
            return;
        }
        e.bodies = bodies;
        let entry = e.clone();
        self.emit_entry(id, entry);
    }

    fn emit_entry(&self, id: &str, entry: StateEntry) {
        self.sink.account_state(AccountStateEvent {
            account_id: id.to_string(),
            state: entry.state,
            detail: entry.detail,
            progress: entry.progress,
            bodies: entry.bodies,
        });
    }
}

/// One process's offline body download: whether the engine reports a backlog
/// (`peregrineBodiesBusy` on any folder) and the percentage counted from the mail DB
/// (`bodies::progress`), recounted on a blocking thread at most every `BODY_PROGRESS_EVERY`
/// while the backlog lasts, one count at a time. A count that finishes after the backlog
/// ended (or a new one started) is dropped.
struct BodyWatch {
    id: String,
    window: String,
    db: PathBuf,
    busy: bool,
    /// Bumped when the backlog starts or ends: a count from an earlier one is stale.
    generation: Arc<AtomicU64>,
    inflight: Arc<AtomicBool>,
    last: Option<Instant>,
}

impl BodyWatch {
    fn new(id: String, window: String, db: PathBuf) -> Self {
        Self {
            id,
            window,
            db,
            busy: false,
            generation: Arc::new(AtomicU64::new(0)),
            inflight: Arc::new(AtomicBool::new(false)),
            last: None,
        }
    }

    fn set_busy(&mut self, busy: bool, states: &Arc<StateStore>) {
        if busy == self.busy {
            return;
        }
        self.busy = busy;
        self.generation.fetch_add(1, Ordering::SeqCst);
        self.last = None;
        if busy {
            self.refresh(states);
        } else {
            states.set_bodies(&self.id, None);
        }
    }

    fn refresh(&mut self, states: &Arc<StateStore>) {
        if !self.busy
            || self.last.is_some_and(|t| t.elapsed() < BODY_PROGRESS_EVERY / 2)
            || self.inflight.swap(true, Ordering::SeqCst)
        {
            return;
        }
        self.last = Some(Instant::now());
        let generation = self.generation.load(Ordering::SeqCst);
        let (gen_now, inflight, states) = (self.generation.clone(), self.inflight.clone(), states.clone());
        let (id, window, db) = (self.id.clone(), self.window.clone(), self.db.clone());
        tokio::task::spawn_blocking(move || {
            let started = Instant::now();
            let res = bodies::progress(&db, &id, &window, now_ms() / 1000);
            inflight.store(false, Ordering::SeqCst);
            match res {
                Ok(p) => {
                    log::debug!("engine {id}: offline bodies {}/{} (counted in {:?})", p.have, p.want, started.elapsed());
                    // Dropped if the backlog ended (or restarted) since: checked and written
                    // under the state lock, which `set_busy(false)` clears through after its bump.
                    states.set_bodies_if(&id, Some(p), || gen_now.load(Ordering::SeqCst) == generation);
                }
                Err(e) => log::debug!("engine {id}: could not count offline bodies: {e:#}"),
            }
        });
    }
}

/// Clears an `AccountRun::pid` when `run_once` returns, on every path.
struct PidGuard<'a>(&'a AtomicU32);

impl Drop for PidGuard<'_> {
    fn drop(&mut self) {
        self.0.store(0, Ordering::SeqCst);
    }
}

fn term(run: &AccountRun) {
    let pid = run.pid.load(Ordering::SeqCst);
    if pid != 0 {
        unsafe { libc::kill(pid as i32, libc::SIGTERM) };
    }
}

fn truncate(s: &str, max: usize) -> &str {
    match s.char_indices().nth(max) {
        Some((i, _)) => &s[..i],
        None => s,
    }
}

/// Secret string values in an account JSON (for the scrubber).
fn secret_strings(account_json: &serde_json::Value) -> Vec<String> {
    let s = &account_json["settings"];
    ["refresh_token", "imap_password", "smtp_password"]
        .iter()
        .filter_map(|k| s.get(*k)?.as_str().map(str::to_string))
        .collect()
}

/// Why `queue_task` did not take a task.
enum QueueError {
    Invalid(String),
    NotRunning(String),
}

/// B8: a validated `queue-task` line waiting for the engine, with what a failure event needs.
struct HeldTask {
    line: String,
    id: String,
    cls: String,
    kind: &'static str,
}

impl HeldTask {
    fn new(packet: &OutPacket, line: String) -> Self {
        let (id, cls) = match packet {
            OutPacket::QueueTask { task } => (
                task.id.clone(),
                serde_json::to_value(task)
                    .ok()
                    .and_then(|v| v.get("__cls")?.as_str().map(str::to_string))
                    .unwrap_or_default(),
            ),
            _ => (String::new(), String::new()),
        };
        Self { line, id, cls, kind: packet.kind() }
    }

    fn last_sent(&self) -> String {
        format!("{} {}", self.kind, Scrubber::default().scrub(&self.line))
    }
}

/// B8: which of `ids` have a row in the mail DB's `Task` table (opened read-only). Empty when
/// the DB or the table is missing or unreadable: those tasks are re-sent, and a duplicate the
/// engine refuses aborts it as a bad packet, after which nothing is re-sent.
fn tasks_in_mail_db(db: &std::path::Path, ids: &[String]) -> HashSet<String> {
    fn check(db: &std::path::Path, ids: &[String]) -> rusqlite::Result<HashSet<String>> {
        use rusqlite::{Connection, OpenFlags, OptionalExtension};
        let c = Connection::open_with_flags(
            db,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        let mut q = c.prepare("SELECT 1 FROM Task WHERE id = ?1")?;
        let mut found = HashSet::new();
        for id in ids {
            if q.query_row([id], |_| Ok(())).optional()?.is_some() {
                found.insert(id.clone());
            }
        }
        Ok(found)
    }
    if !db.exists() {
        return HashSet::new();
    }
    check(db, ids).unwrap_or_else(|e| {
        log::warn!("engine: could not read the Task table: {e}");
        HashSet::new()
    })
}

/// Q7: whether `--mode migrate` has work to do on this mail DB. False only when the DB opens
/// read-only, is at `ENGINE_SCHEMA_VERSION` and its last VACUUM is recent; a missing DB, an
/// older or newer schema, a due VACUUM or any error means it runs.
pub fn migrate_needed(db: &std::path::Path) -> bool {
    fn check(db: &std::path::Path) -> rusqlite::Result<bool> {
        use rusqlite::{Connection, OpenFlags, OptionalExtension};
        let c = Connection::open_with_flags(
            db,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        let version: i64 = c.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        if version != ENGINE_SCHEMA_VERSION {
            return Ok(true);
        }
        let vacuum: Option<String> = c
            .query_row("SELECT value FROM _State WHERE id = 'VACUUM_TIME'", [], |r| r.get(0))
            .optional()?;
        let Some(at) = vacuum.and_then(|v| v.trim().parse::<i64>().ok()) else {
            return Ok(true);
        };
        let now = now_ms() / 1000;
        Ok(now - at > VACUUM_DUE_AFTER_SECS)
    }
    if !db.exists() {
        return true;
    }
    check(db).unwrap_or(true)
}
