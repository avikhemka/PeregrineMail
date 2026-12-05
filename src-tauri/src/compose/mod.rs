//! Compose and send backend (M2; PRD §5.4 CMP-1..10, §5.8 SND-1/SND-6).
//!
//! - Drafts live in the App DB draft cache (`appdb::drafts`) from the moment they are created,
//!   and every edit is written there before returning (CMP-7 crash safety). Edits also arm a
//!   debounced (2 s idle) `SyncbackDraftTask`, which uploads the draft to the server Drafts
//!   folder (engine patch 0004). The Message-ID is fixed for the draft's life.
//! - From follows `crate::identity` (CMP-2/3/4/9/10). Switching to an identity on another
//!   account moves the draft (old engine draft destroyed, saved anew on the new account).
//! - Sending goes through the App DB outbox state machine. The row is written first; a
//!   scheduler releases held / scheduled rows, commits `sending` with a fresh task id and only
//!   then writes the `SendDraftTask`. A `complete` task is only "confirm-pending" until the
//!   message is seen in Sent (`load::is_in_sent`); nothing is ever re-queued automatically.
//!
//! Contract and decisions: docs/m1-design.md, "Compose".

mod attach;
pub mod body_format;
pub mod commands;
mod ids;
mod inline;
mod load;
mod quote;
pub mod recency;
mod reply;
mod send;
#[cfg(test)]
mod tests;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter, Listener};
use tokio::sync::{Notify, mpsc};

use crate::accounts::AccountStore;
use crate::appdb::{AppDb, AppDbError, NewIdentity};
use crate::db::Db;
use crate::engine::Supervisor;
use crate::engine::protocol::{Contact, DraftFile, DraftMessage, OutPacket, Task, TaskKind};
use crate::identity::{self, AddressOptions, DomainRule, DomainRules, ThreadMessage};
use crate::types::{
    AccountStateEvent, CmdError, DraftAttachment, DraftCreateArgs, DraftKind, DraftPatch,
    DraftState, MailChangedEvent, OutboxUpdateEvent, Participant, Provider, SendIdentity,
    SyncState, TaskUpdateEvent,
};

pub use ids::engine_draft_id;

pub const EVENT_OUTBOX_UPDATE: &str = "outbox:update";
/// SND-5 late-send hold (`OutboxLateEvent`).
pub const EVENT_OUTBOX_LATE: &str = "outbox:late";
/// R6–R9, R13 (`OutboxNoticeEvent`).
pub const EVENT_OUTBOX_NOTICE: &str = "outbox:notice";
/// Setting: scheduled sends more than this many minutes overdue (the Mac was off or asleep)
/// are held for confirmation instead of sent (SND-5; default 60).
pub const LATE_THRESHOLD_KEY: &str = "sendLateThresholdMinutes";
pub const LATE_THRESHOLD_DEFAULT_MIN: i64 = 60;
/// Setting: undo-send window in seconds (SND-1; default 10, clamped to 0..=30).
pub const UNDO_KEY: &str = "undoSendSeconds";
pub const UNDO_DEFAULT: u32 = 10;
/// Setting: id of the global default identity (else the first Google account's).
pub const DEFAULT_IDENTITY_KEY: &str = "compose.defaultIdentityId";
const RULES_SEEDED_KEY: &str = "compose.fromRulesSeeded";
const PENDING_DESTROYS_KEY: &str = "compose.pendingDestroys";
/// Owner configuration (m1-design "Identity"): internal domains → the Microsoft 365 identity.
const OWNER_INTERNAL_DOMAINS: [&str; 2] = ["msinp.com", "msi.com.np"];
/// Attachments per draft (Gmail's limit; Mailspring uses the same).
pub const MAX_ATTACHMENT_BYTES: u64 = 25_000_000;

// ---- seams (real: Supervisor / AccountStore / Tauri; tests: fakes) -------------------------

/// Where draft and send tasks go.
pub trait EngineQueue: Send + Sync {
    /// The account's engine is running and has finished starting, so a task written now is
    /// taken (sends wait while it is starting, offline or stopped).
    fn ready(&self, account_id: &str) -> bool;
    /// Validate and write one task to its account's engine (`task.aid`).
    fn queue(&self, task: Task) -> anyhow::Result<()>;
    /// Ask the engine to download these messages' bodies (and so their attachments). Best
    /// effort: a forward of a message not downloaded yet (docs/attachments.md §3.5).
    fn need_bodies(&self, _account_id: &str, _message_ids: &[String]) {}
}

impl EngineQueue for Supervisor {
    fn ready(&self, account_id: &str) -> bool {
        matches!(self.state_of(account_id).0, SyncState::Syncing | SyncState::Idle)
    }
    fn queue(&self, task: Task) -> anyhow::Result<()> {
        let aid = task.aid.clone();
        self.send(&aid, &OutPacket::QueueTask { task })
    }
    fn need_bodies(&self, account_id: &str, message_ids: &[String]) {
        if message_ids.is_empty() {
            return;
        }
        if let Err(e) = self.send(account_id, &OutPacket::NeedBodies { ids: message_ids.to_vec() }) {
            log::debug!("compose: need-bodies: {e}");
        }
    }
}

pub trait ComposeEvents: Send + Sync {
    fn outbox_update(&self, ev: OutboxUpdateEvent);
    /// SND-5: a scheduled send was found too late and is held for the user.
    fn outbox_late(&self, _ev: crate::types::OutboxLateEvent) {}
    /// R6–R9, R13: waiting for the engine, still sending, failed, reminder skipped.
    fn outbox_notice(&self, _ev: crate::types::OutboxNoticeEvent) {}
    /// A confirmed send started its reminder: the follow-up list changed (`snooze:changed`).
    fn follow_ups_changed(&self) {}
}

pub struct TauriEvents(pub AppHandle);

impl ComposeEvents for TauriEvents {
    fn follow_ups_changed(&self) {
        let ev = crate::snooze::EVENT_SNOOZE_CHANGED;
        if let Err(e) = self.0.emit(ev, serde_json::json!({})) {
            log::warn!("emit {ev}: {e}");
        }
    }
    fn outbox_update(&self, ev: OutboxUpdateEvent) {
        if let Err(e) = self.0.emit(EVENT_OUTBOX_UPDATE, ev) {
            log::warn!("emit {EVENT_OUTBOX_UPDATE}: {e}");
        }
    }
    fn outbox_notice(&self, ev: crate::types::OutboxNoticeEvent) {
        let failed = ev.kind == "failed";
        let subject = ev.subject.clone();
        let detail = ev.detail.clone();
        if let Err(e) = self.0.emit(EVENT_OUTBOX_NOTICE, ev) {
            log::warn!("emit {EVENT_OUTBOX_NOTICE}: {e}");
        }
        // R8: a failure also reaches the OS when no Peregrine window has focus.
        use tauri::Manager;
        let focused = self.0.webview_windows().values().any(|w| w.is_focused().unwrap_or(false));
        if failed && !focused {
            use tauri_plugin_notification::NotificationExt;
            let title = if subject.trim().is_empty() { "Message not sent".to_string() } else { format!("Not sent: {subject}") };
            let body = detail.unwrap_or_else(|| "Open Peregrine to retry or edit it.".into());
            if let Err(e) = self.0.notification().builder().title(title).body(body).show() {
                log::warn!("compose: failure notification: {e}");
            }
        }
    }
    fn outbox_late(&self, ev: crate::types::OutboxLateEvent) {
        if let Err(e) = self.0.emit(EVENT_OUTBOX_LATE, ev) {
            log::warn!("emit {EVENT_OUTBOX_LATE}: {e}");
        }
        // At a cold launch the webview is not listening yet (it re-reads outbox_list on
        // mount), and the app may only be in the menu bar: tell the user at the OS level.
        use tauri_plugin_notification::NotificationExt;
        if let Err(e) = self
            .0
            .notification()
            .builder()
            .title("Scheduled message held")
            .body("It was due while your Mac was off. Open Peregrine to send it now or keep it waiting.")
            .show()
        {
            log::warn!("compose: late-send notification: {e}");
        }
    }
}

#[derive(Debug, Clone)]
pub struct AccountInfo {
    pub id: String,
    pub provider: Provider,
    pub email: String,
    pub display_name: String,
}

pub trait AccountsView: Send + Sync {
    fn accounts(&self) -> Vec<AccountInfo>;
}

impl AccountsView for AccountStore {
    /// Accounts being removed are left out (ACC-6).
    fn accounts(&self) -> Vec<AccountInfo> {
        self.active()
            .into_iter()
            .map(|a| AccountInfo {
                id: a.id,
                provider: a.provider,
                email: a.email,
                display_name: a.display_name,
            })
            .collect()
    }
}

// ---- errors -------------------------------------------------------------------------------

#[derive(Debug, thiserror::Error)]
pub enum ComposeError {
    #[error("{0} not found")]
    NotFound(String),
    #[error("{0}")]
    Invalid(String),
    #[error("{0}")]
    Conflict(String),
    #[error("app db: {0}")]
    AppDb(#[from] AppDbError),
    #[error("io: {0}")]
    Io(#[from] std::io::Error),
    #[error("{0:#}")]
    Other(#[from] anyhow::Error),
}

impl From<ComposeError> for CmdError {
    fn from(e: ComposeError) -> Self {
        let code = match &e {
            ComposeError::NotFound(_) => "not-found",
            ComposeError::Invalid(_) => "invalid",
            ComposeError::Conflict(_) => "conflict",
            ComposeError::AppDb(AppDbError::IllegalTransition { .. }) => "conflict",
            ComposeError::AppDb(_) => "app-db",
            ComposeError::Io(_) => "io",
            ComposeError::Other(_) => "internal",
        };
        CmdError::new(code, e.to_string())
    }
}

pub type Result<T> = std::result::Result<T, ComposeError>;

// ---- persisted draft record ---------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StoredFile {
    pub id: String,
    pub filename: String,
    pub size: u64,
    pub content_type: String,
    pub content_id: Option<String>,
    /// Name on disk under `files/<id>/` (set for copies this app wrote).
    pub local_filename: Option<String>,
    /// Forwarded original carried without a copy (not on disk when the draft was made).
    pub part_id: Option<String>,
    pub message_id: Option<String>,
    pub path: Option<String>,
    /// This app wrote the copy (delete it when the attachment or draft is discarded).
    pub owned: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DraftRecord {
    pub draft_id: String,
    pub account_id: String,
    pub header_message_id: String,
    pub kind: DraftKind,
    pub from: SendIdentity,
    pub from_pinned: bool,
    pub from_reason: Value,
    pub from_warning: Option<Value>,
    pub to: Vec<Participant>,
    pub cc: Vec<Participant>,
    pub bcc: Vec<Participant>,
    pub subject: String,
    pub body_html: String,
    pub files: Vec<StoredFile>,
    pub rth_msg_id: Option<String>,
    pub fwd_msg_id: Option<String>,
    pub reply_to_message_id: Option<String>,
    pub thread_id: Option<String>,
    pub thread_account_id: Option<String>,
    /// Account on which a SyncbackDraftTask has been queued (an engine draft exists there).
    pub engine_saved_on: Option<String>,
    /// Edited since the last queued save.
    pub dirty: bool,
    pub last_save_task: Option<String>,
    pub save_error: Option<String>,
    pub outbox_id: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    /// A draft adopted from the engine (written by another client, or a crash-lost cache
    /// row) keeps the engine's own id on that account (engine-build "Ids").
    #[serde(default)]
    pub adopted_engine_id: Option<String>,
    #[serde(default)]
    pub adopted_account_id: Option<String>,
    /// A forward: attachments on earlier messages that the owner may add (§3.5 step 4).
    #[serde(default)]
    pub earlier_files: Option<crate::types::EarlierFiles>,
    /// A forward made before the original's body was downloaded: its attachments are not
    /// known yet (`draft_refresh_files` adds them once the engine has the body).
    #[serde(default)]
    pub source_pending: bool,
    /// While `source_pending`: the words of the snippet quote as inserted. When the body
    /// arrives and the quote still says exactly this, it is swapped for the full original.
    #[serde(default)]
    pub pending_quote_text: Option<String>,
    /// The body arrived after the owner edited the snippet quote: it is left as edited and
    /// send asks twice (the forwarded text is only a preview of the original).
    #[serde(default)]
    pub quote_preview: bool,
    /// Bumped when `draft_refresh_files` swaps the quote, so the composer swaps its copy.
    #[serde(default)]
    pub quote_rev: u32,
}

impl DraftRecord {
    /// The engine draft id of this draft on `account_id`.
    pub(crate) fn engine_id_on(&self, account_id: &str) -> String {
        match (&self.adopted_engine_id, &self.adopted_account_id) {
            (Some(id), Some(acc)) if acc == account_id => id.clone(),
            _ => engine_draft_id(account_id, &self.header_message_id),
        }
    }

    fn state(&self) -> DraftState {
        DraftState {
            draft_id: self.draft_id.clone(),
            account_id: self.account_id.clone(),
            header_message_id: self.header_message_id.clone(),
            kind: self.kind,
            from: self.from.clone(),
            to: self.to.clone(),
            cc: self.cc.clone(),
            bcc: self.bcc.clone(),
            subject: self.subject.clone(),
            // Inline parts (cid:) back to data: URIs, so the editor can show them.
            body_html: inline::for_ui(&self.body_html, &self.files),
            attachments: self
                .files
                .iter()
                .map(|f| DraftAttachment {
                    id: f.id.clone(),
                    filename: f.filename.clone(),
                    size: f.size,
                    content_type: f.content_type.clone(),
                    path: f.path.clone(),
                    content_id: f.content_id.clone(),
                    state: if f.owned { "ready" } else { "fetching" }.into(),
                })
                .collect(),
            reply_to_message_id: self.reply_to_message_id.clone(),
            thread_id: self.thread_id.clone(),
            from_reason: self.from_reason.clone(),
            from_warning: self.from_warning.clone(),
            from_pinned: self.from_pinned,
            save_error: self.save_error.clone(),
            outbox_id: self.outbox_id.clone(),
            updated_at: self.updated_at,
            scheduled_for: None,
            follow_up_days: None,
            remind: None,
            earlier_files: self.earlier_files.clone(),
            source_pending: self.source_pending,
            quote_preview: self.quote_preview,
            quote_rev: self.quote_rev,
        }
    }

    /// The engine draft `Message`. Saves drop addresses still being typed (no `@`); a send
    /// refuses them instead (see `Compose::draft_send`).
    pub(crate) fn engine_draft(&self) -> DraftMessage {
        let contacts = |l: &[Participant]| -> Vec<Contact> {
            l.iter()
                .filter(|p| p.email.contains('@'))
                .map(|p| Contact {
                    name: p.name.clone().unwrap_or_default(),
                    email: p.email.trim().to_string(),
                })
                .collect()
        };
        DraftMessage {
            cls: "Message",
            v: 0,
            aid: self.account_id.clone(),
            id: Some(self.engine_id_on(&self.account_id)),
            h_msg_id: self.header_message_id.clone(),
            subject: self.subject.clone(),
            body: self.body_html.clone(),
            plaintext: false,
            draft: true,
            from: vec![Contact {
                name: self.from.name.clone(),
                email: self.from.email.clone(),
            }],
            to: contacts(&self.to),
            cc: contacts(&self.cc),
            bcc: contacts(&self.bcc),
            reply_to: vec![],
            files: self
                .files
                .iter()
                .map(|f| DraftFile {
                    cls: "File",
                    id: f.id.clone(),
                    aid: self.account_id.clone(),
                    filename: f.filename.clone(),
                    size: f.size,
                    content_type: f.content_type.clone(),
                    message_id: if f.owned { None } else { f.message_id.clone() },
                    content_id: f.content_id.clone(),
                    local_filename: f.local_filename.clone(),
                    part_id: if f.owned { None } else { f.part_id.clone() },
                })
                .collect(),
            rth_msg_id: self.rth_msg_id.clone(),
            fwd_msg_id: self.fwd_msg_id.clone(),
            // A thread id belongs to one account; a draft moved elsewhere starts its own.
            thread_id: match (&self.thread_id, &self.thread_account_id) {
                (Some(t), Some(a)) if *a == self.account_id => t.clone(),
                _ => String::new(),
            },
            metadata: vec![],
            h_importance: None,
        }
    }
}

/// Engine / UI events the compose runner reacts to.
#[derive(Debug, Clone)]
pub enum Inbound {
    Task(TaskUpdateEvent),
    MailChanged(MailChangedEvent),
    AccountState(AccountStateEvent),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PendingDestroy {
    account_id: String,
    message_id: String,
}

// ---- the service --------------------------------------------------------------------------

pub struct Compose {
    pub(crate) appdb: Arc<AppDb>,
    pub(crate) mail: Arc<Db>,
    accounts: Arc<dyn AccountsView>,
    pub(crate) engine: Arc<dyn EngineQueue>,
    events: Arc<dyn ComposeEvents>,
    pub(crate) files_root: PathBuf,
    /// Serialises every draft / outbox mutation.
    op: Mutex<()>,
    /// draftId → when its debounced save is due.
    saves: Mutex<HashMap<String, Instant>>,
    /// SyncbackDraftTask id → draftId (for "not synced" reporting).
    save_tasks: Mutex<HashMap<String, String>>,
    /// outboxId → unix time of the last Sent lookup (confirmation polling).
    confirm_checked: Mutex<HashMap<String, i64>>,
    /// R6 / R7: outbox ids already told about ("waiting for the engine", "still sending"),
    /// and the last SendDraftTask delta seen per engine task id (a retry has a new task id).
    noticed: Mutex<std::collections::HashSet<(String, &'static str)>>,
    task_seen: Mutex<HashMap<String, i64>>,
    /// R7 stuck clock per engine task id: (last pass time, awake seconds without a delta).
    /// A gap between passes over `AWAKE_GAP_SECS` (sleep, a clock change) is not counted.
    sending_clock: Mutex<HashMap<String, (i64, i64)>>,
    inbound_tx: mpsc::UnboundedSender<Inbound>,
    inbound_rx: Mutex<Option<mpsc::UnboundedReceiver<Inbound>>>,
    wake: Notify,
    pub(crate) save_delay: Duration,
    /// Runs after every scheduler pass (the workflow module's snooze / follow-up pass), so
    /// one loop and one timer serve sends, snoozes and follow-ups (m1-design "Workflow").
    tick_hook: Mutex<Option<TickHook>>,
    /// Recipient recency for autocomplete (CMP-5), built in the background.
    pub(crate) recency: Arc<recency::RecencyIndex>,
}

pub type TickHook = Arc<dyn Fn(i64) + Send + Sync>;

pub(crate) fn now_unix() -> i64 {
    crate::appdb::now_unix()
}

fn pure_identity(i: &SendIdentity) -> identity::Identity {
    identity::Identity {
        account_id: i.account_id.clone(),
        email: i.email.clone(),
        name: i.name.clone(),
        signature_html: Some(i.signature_html.clone()).filter(|s| !s.trim().is_empty()),
        is_default: i.is_default,
    }
}

/// `i` carrying the signature a draft of `kind` starts with: the identity's default for new
/// emails, or for replies and forwards (signature library, docs/m1-design.md).
fn signed_identity(i: &SendIdentity, kind: DraftKind) -> identity::Identity {
    let mut p = pure_identity(i);
    if kind != DraftKind::New {
        p.signature_html = Some(i.reply_signature_html.clone()).filter(|s| !s.trim().is_empty());
    }
    p
}

fn pure_participants(l: &[Participant]) -> Vec<identity::Participant> {
    l.iter()
        .map(|p| identity::Participant::new(p.name.as_deref().unwrap_or(""), &p.email))
        .collect()
}

fn to_thread_message(m: &load::SourceMessage) -> ThreadMessage {
    ThreadMessage {
        id: m.id.clone(),
        account_id: m.account_id.clone(),
        date: m.date,
        from: pure_participants(&m.from),
        to: pure_participants(&m.to),
        cc: pure_participants(&m.cc),
        bcc: pure_participants(&m.bcc),
        delivered_to: vec![],
        draft: m.draft,
    }
}

fn reason_json<T: Serialize>(r: &T) -> Value {
    serde_json::to_value(r).unwrap_or(Value::Null)
}

fn html_escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

fn emails(l: &[Participant]) -> Vec<String> {
    l.iter().map(|p| p.email.trim().to_lowercase()).collect()
}

impl Compose {
    pub fn new(
        appdb: Arc<AppDb>,
        mail: Arc<Db>,
        accounts: Arc<dyn AccountsView>,
        engine: Arc<dyn EngineQueue>,
        events: Arc<dyn ComposeEvents>,
        files_root: PathBuf,
    ) -> Arc<Self> {
        let (tx, rx) = mpsc::unbounded_channel();
        let me_db = appdb.clone();
        let me_accounts = accounts.clone();
        let recency = recency::RecencyIndex::new(
            mail.clone(),
            Arc::new(move || {
                let mut s: std::collections::HashSet<String> = me_accounts.accounts().into_iter().map(|a| a.email.trim().to_lowercase()).collect();
                if let Ok(ids) = me_db.identity_list(None) {
                    s.extend(ids.into_iter().map(|i| i.email.trim().to_lowercase()));
                }
                s
            }),
        );
        Arc::new(Self {
            recency,
            appdb,
            mail,
            accounts,
            engine,
            events,
            files_root,
            op: Mutex::new(()),
            saves: Mutex::new(HashMap::new()),
            save_tasks: Mutex::new(HashMap::new()),
            confirm_checked: Mutex::new(HashMap::new()),
            noticed: Mutex::new(std::collections::HashSet::new()),
            task_seen: Mutex::new(HashMap::new()),
            sending_clock: Mutex::new(HashMap::new()),
            inbound_tx: tx,
            inbound_rx: Mutex::new(Some(rx)),
            wake: Notify::new(),
            save_delay: Duration::from_secs(2),
            tick_hook: Mutex::new(None),
        })
    }

    /// Install the post-pass hook (see `tick_hook`).
    pub fn set_tick_hook(&self, hook: TickHook) {
        *self.tick_hook.lock() = Some(hook);
    }

    /// Re-arm the scheduler now: something due changed (snooze set/edited, follow-up set),
    /// or the system woke (the timer is monotonic and does not count sleep).
    pub fn kick(&self) {
        self.wake.notify_one();
    }

    /// Feed an engine event to the runner (cheap; called from Tauri listeners).
    pub fn push(&self, ev: Inbound) {
        let _ = self.inbound_tx.send(ev);
    }

    /// Subscribe to the supervisor's events (Rust-side listeners of the same emits the UI sees).
    pub fn listen(self: &Arc<Self>, app: &AppHandle) {
        let me = self.clone();
        app.listen_any(crate::engine::EVENT_TASK_UPDATE, move |e| {
            if let Ok(u) = serde_json::from_str::<TaskUpdateEvent>(e.payload())
                && matches!(u.cls.as_str(), "SendDraftTask" | "SyncbackDraftTask")
            {
                me.push(Inbound::Task(u));
            }
        });
        let me = self.clone();
        app.listen_any(crate::engine::EVENT_MAIL_CHANGED, move |e| {
            if let Ok(u) = serde_json::from_str::<MailChangedEvent>(e.payload()) {
                me.recency.changed(&u.message_ids, &u.classes);
                me.push(Inbound::MailChanged(u));
            }
        });
        let me = self.clone();
        app.listen_any(crate::engine::EVENT_ACCOUNT_STATE, move |e| {
            if let Ok(u) = serde_json::from_str::<AccountStateEvent>(e.payload()) {
                me.push(Inbound::AccountState(u));
            }
        });
    }

    fn emit(&self, item: &crate::appdb::OutboxItem) {
        self.events.outbox_update(OutboxUpdateEvent {
            outbox_id: item.id.clone(),
            account_id: item.account_id.clone(),
            header_message_id: item.header_message_id.clone(),
            state: item.state.as_str().into(),
            error: item.error.clone(),
            auto_retry_at: item.auto_retry_at.filter(|_| item.state == crate::appdb::OutboxState::Failed),
        });
    }

    // ---- draft cache ----------------------------------------------------------------------

    pub(crate) fn load(&self, draft_id: &str) -> Result<DraftRecord> {
        let row = self
            .appdb
            .draft_get(draft_id)?
            .ok_or_else(|| ComposeError::NotFound(format!("draft {draft_id}")))?;
        serde_json::from_value(row.state).map_err(|e| ComposeError::Other(e.into()))
    }

    pub(crate) fn store(&self, rec: &DraftRecord) -> Result<()> {
        let v = serde_json::to_value(rec).map_err(|e| ComposeError::Other(e.into()))?;
        self.appdb
            .draft_put(&rec.draft_id, &rec.account_id, &rec.header_message_id, &v, rec.updated_at)?;
        Ok(())
    }

    pub(crate) fn records(&self) -> Result<Vec<DraftRecord>> {
        Ok(self
            .appdb
            .draft_list()?
            .into_iter()
            .filter_map(|r| serde_json::from_value(r.state).ok())
            .collect())
    }

    fn schedule_save(&self, draft_id: &str) {
        self.saves
            .lock()
            .insert(draft_id.to_string(), Instant::now() + self.save_delay);
        self.wake.notify_one();
    }

    // ---- identities -----------------------------------------------------------------------

    /// Every identity (seeding one per account and the owner's From rules on first use),
    /// default first then account order (CMP-2 switcher order).
    pub fn identities(&self) -> Result<Vec<SendIdentity>> {
        let accounts = self.accounts.accounts();
        let existing = self.appdb.identity_list(None)?;
        for a in &accounts {
            if !existing.iter().any(|i| i.account_id == a.id) {
                // Idempotent under concurrency (first compose races the From list load).
                self.appdb.identity_seed(NewIdentity {
                    account_id: a.id.clone(),
                    email: a.email.clone(),
                    name: a.display_name.clone(),
                    signature_html: String::new(),
                    is_default: true,
                })?;
            }
        }
        if self.appdb.setting_get::<bool>(RULES_SEEDED_KEY)? != Some(true)
            && let Some(ms) = accounts.iter().find(|a| a.provider == Provider::Microsoft)
        {
            if self.appdb.from_rule_list()?.is_empty()
                && let Some(ident) = self.appdb.identity_default(&ms.id)?
            {
                for d in OWNER_INTERNAL_DOMAINS {
                    self.appdb.from_rule_set(d, &ident.id)?;
                }
            }
            self.appdb.setting_set(RULES_SEEDED_KEY, &true)?;
        }

        let order = |acc: &str| accounts.iter().position(|a| a.id == acc).unwrap_or(usize::MAX);
        let mut list: Vec<_> = self
            .appdb
            .identity_list(None)?
            .into_iter()
            .filter(|i| order(&i.account_id) != usize::MAX)
            .collect();
        list.sort_by_key(|i| (order(&i.account_id), !i.is_default));
        let chosen: Option<String> = self.appdb.setting_get::<String>(DEFAULT_IDENTITY_KEY)?;
        let global = chosen
            .filter(|id| list.iter().any(|i| &i.id == id))
            .or_else(|| {
                let google = accounts.iter().find(|a| a.provider == Provider::Google);
                google
                    .and_then(|g| list.iter().find(|i| i.account_id == g.id && i.is_default))
                    .or(list.first())
                    .map(|i| i.id.clone())
            });
        let mut out: Vec<SendIdentity> = list
            .into_iter()
            .map(|i| SendIdentity {
                is_default: Some(&i.id) == global.as_ref(),
                account_default: i.is_default,
                id: i.id,
                account_id: i.account_id,
                email: i.email,
                name: i.name,
                signature_html: i.signature_html,
                reply_signature_html: i.reply_signature_html,
                signature_id: i.signature_id,
                reply_signature_id: i.reply_signature_id,
                reply_same_as_new: i.reply_same_as_new,
            })
            .collect();
        out.sort_by_key(|i| !i.is_default); // stable: default first, then account order
        Ok(out)
    }

    fn domain_rules(&self, ids: &[SendIdentity]) -> Result<DomainRules> {
        let mut by_ident: Vec<DomainRule> = Vec::new();
        for r in self.appdb.from_rule_list()? {
            let Some(ident) = ids.iter().find(|i| i.id == r.identity_id) else { continue };
            match by_ident.iter_mut().find(|d| d.identity_email == ident.email) {
                Some(d) => d.domains.push(r.domain),
                None => by_ident.push(DomainRule {
                    domains: vec![r.domain],
                    identity_email: ident.email.clone(),
                }),
            }
        }
        Ok(DomainRules::new(by_ident))
    }

    fn match_identity(ids: &[SendIdentity], chosen: &identity::Identity) -> Option<SendIdentity> {
        let opts = AddressOptions::default();
        ids.iter()
            .find(|i| {
                i.account_id == chosen.account_id
                    && identity::same_address(&i.email, &chosen.email, opts)
            })
            .cloned()
    }

    fn my_addresses(&self, ids: &[SendIdentity]) -> reply::Me {
        let accounts = self.accounts.accounts();
        let mut all: Vec<String> = ids.iter().map(|i| i.email.clone()).collect();
        all.extend(accounts.into_iter().map(|a| a.email));
        reply::Me::new(all.iter().map(String::as_str), AddressOptions::default())
    }

    /// Thread messages up to and including `target` (the CMP-3/CMP-10 evidence).
    fn thread_evidence(&self, thread_id: &str, target: Option<&str>) -> Result<Vec<ThreadMessage>> {
        let t = self
            .mail
            .with_conn(|c| load::load_thread(c, thread_id))?
            .flatten();
        let Some(t) = t else { return Ok(vec![]) };
        let end = target
            .and_then(|id| t.messages.iter().position(|m| m.id == id))
            .map(|i| i + 1)
            .unwrap_or(t.messages.len());
        Ok(t.messages[..end].iter().map(to_thread_message).collect())
    }

    // ---- create ---------------------------------------------------------------------------

    pub fn draft_create(&self, args: DraftCreateArgs) -> Result<DraftState> {
        let ids = self.identities()?;
        if ids.is_empty() {
            return Err(ComposeError::Invalid("no accounts: add an account before composing".into()));
        }
        let pure: Vec<identity::Identity> = ids.iter().map(pure_identity).collect();
        let opts = AddressOptions::default();
        let now = now_unix();
        let draft_id = ids::new_id();

        let mut rec = match args.kind {
            DraftKind::New => {
                let rules = self.domain_rules(&ids)?;
                let choice = identity::pick_new_from(&pure_participants(&args.to), &rules, &pure, opts)
                    .ok_or_else(|| ComposeError::Invalid("no identity".into()))?;
                let from = Self::match_identity(&ids, &choice.identity).unwrap_or_else(|| ids[0].clone());
                let body = args.body_html.clone().unwrap_or_else(quote::new_body);
                DraftRecord {
                    draft_id: draft_id.clone(),
                    account_id: from.account_id.clone(),
                    header_message_id: ids::new_header_message_id(&from.email),
                    kind: DraftKind::New,
                    body_html: identity::apply_signature(&body, Some(&signed_identity(&from, DraftKind::New))),
                    from,
                    from_pinned: false,
                    from_reason: reason_json(&choice.reason),
                    from_warning: None,
                    to: args.to.clone(),
                    cc: vec![],
                    bcc: vec![],
                    subject: args.subject.clone().unwrap_or_default(),
                    files: vec![],
                    rth_msg_id: None,
                    fwd_msg_id: None,
                    reply_to_message_id: None,
                    thread_id: None,
                    thread_account_id: None,
                    engine_saved_on: None,
                    dirty: false,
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
                }
            }
            kind => {
                let (thread, target) = self
                    .mail
                    .with_conn(|c| {
                        let tid = match (&args.thread_id, &args.message_id) {
                            (Some(t), _) => Some(t.clone()),
                            (None, Some(m)) => load::thread_of_message(c, m)?,
                            (None, None) => None,
                        };
                        let Some(tid) = tid else { return Ok(None) };
                        let Some(mut thread) = load::load_thread(c, &tid)? else { return Ok(None) };
                        if kind == DraftKind::Forward {
                            load::load_cid_bodies(c, &mut thread)?;
                        }
                        let idx = match &args.message_id {
                            Some(m) => thread.messages.iter().position(|x| &x.id == m),
                            None => thread.messages.iter().rposition(|x| !x.draft),
                        };
                        let Some(idx) = idx else { return Ok(None) };
                        let mut target = thread.messages[idx].clone();
                        target.body = load::load_body(c, &target.id)?;
                        Ok(Some((thread, target)))
                    })?
                    .flatten()
                    .ok_or_else(|| ComposeError::NotFound("message to reply to / forward".into()))?;
                let upto = thread
                    .messages
                    .iter()
                    .position(|m| m.id == target.id)
                    .map(|i| i + 1)
                    .unwrap_or(thread.messages.len());
                let evidence: Vec<ThreadMessage> =
                    thread.messages[..upto].iter().map(to_thread_message).collect();
                let choice = identity::pick_reply_from(&evidence, &pure, Some(&thread.account_id), opts)
                    .ok_or_else(|| ComposeError::Invalid("no identity".into()))?;
                let from = Self::match_identity(&ids, &choice.identity).unwrap_or_else(|| ids[0].clone());
                let me = self.my_addresses(&ids);
                let (to, cc) = match kind {
                    DraftKind::Reply => reply::reply_recipients(&target, false, &me),
                    DraftKind::ReplyAll => reply::reply_recipients(&target, true, &me),
                    _ => (vec![], vec![]),
                };
                let forward = kind == DraftKind::Forward;
                let mut body0 = if forward { quote::forward_body(&target) } else { quote::reply_body(&target) };
                // A forward carries the message's files (§3.5): body images stay in the body as
                // inline parts, the rest are chips. Before the body is downloaded the file list
                // isn't known: the engine is asked for it and `draft_refresh_files` adds them.
                let source_pending = forward && target.body.is_none();
                let files = if forward && !source_pending {
                    let mut f = attach::copy_for_forward(&self.files_root, &target.files);
                    body0 = attach::forward_inline(&body0, &mut f);
                    f
                } else {
                    vec![]
                };
                if forward && (source_pending || files.iter().any(|f| !f.owned)) {
                    self.engine.need_bodies(&thread.account_id, std::slice::from_ref(&target.id));
                }
                // Only body images (or nothing) on this message, files on earlier ones: offer them.
                let earlier_files = if forward && !source_pending && files.iter().all(|f| f.content_id.is_some()) {
                    attach::earlier_summary(&thread.messages, &target.id)
                } else {
                    None
                };
                let warning = identity::from_mismatch_warning(&evidence, &choice.identity, &pure, opts);
                DraftRecord {
                    draft_id: draft_id.clone(),
                    account_id: from.account_id.clone(),
                    header_message_id: ids::new_header_message_id(&from.email),
                    kind,
                    body_html: identity::apply_signature(&body0, Some(&signed_identity(&from, kind))),
                    from,
                    from_pinned: false,
                    from_reason: reason_json(&choice.reason),
                    from_warning: warning.as_ref().map(reason_json),
                    to,
                    cc,
                    bcc: vec![],
                    subject: reply::subject_with_prefix(&target.subject, if forward { "Fwd:" } else { "Re:" }),
                    files,
                    rth_msg_id: (!forward).then(|| target.header_message_id.clone()).filter(|s| !s.is_empty()),
                    fwd_msg_id: forward.then(|| target.header_message_id.clone()).filter(|s| !s.is_empty()),
                    reply_to_message_id: Some(target.id.clone()),
                    thread_id: Some(thread.id.clone()),
                    thread_account_id: Some(thread.account_id.clone()),
                    engine_saved_on: None,
                    dirty: false,
                    last_save_task: None,
                    save_error: None,
                    outbox_id: None,
                    created_at: now,
                    updated_at: now,
                    adopted_engine_id: None,
                    adopted_account_id: None,
                    earlier_files,
                    source_pending,
                    pending_quote_text: source_pending
                        .then(|| quote::quote_block_range(&body0, "forward").map(|r| quote::visible_text(&body0[r])))
                        .flatten(),
                    quote_preview: false,
                    quote_rev: 0,
                }
            }
        };
        rec.updated_at = now;
        // A signature with pasted (data:) images goes out as cid: inline parts (CMP-6).
        let (body, files) = inline::extract(&self.files_root, &rec.body_html, &rec.files)?;
        rec.body_html = body;
        rec.files = files;
        let _g = self.op.lock();
        self.store(&rec)?;
        Ok(rec.state())
    }

    pub fn draft_get(&self, draft_id: &str) -> Result<DraftState> {
        Ok(self.load(draft_id)?.state())
    }

    /// Every cached draft, newest first (reopen after a crash).
    pub fn drafts_list(&self) -> Result<Vec<DraftState>> {
        Ok(self.records()?.iter().map(DraftRecord::state).collect())
    }

    // ---- update ---------------------------------------------------------------------------

    fn ensure_editable(&self, rec: &DraftRecord) -> Result<()> {
        if let Some(oid) = &rec.outbox_id {
            match self.appdb.outbox_get(oid) {
                Ok(_) => {
                    return Err(ComposeError::Conflict(
                        "the draft is in the outbox: undo the send first".into(),
                    ));
                }
                Err(AppDbError::NotFound { .. }) => {}
                Err(e) => return Err(e.into()),
            }
        }
        Ok(())
    }

    /// Switch From: signature swap; a different account moves the draft.
    fn switch_from(&self, rec: &mut DraftRecord, new: SendIdentity) -> Result<()> {
        let body = identity::apply_signature(&rec.body_html, Some(&signed_identity(&new, rec.kind)));
        // The new signature's data: images become inline parts; the old one's are dropped.
        let (body, files) = inline::extract(&self.files_root, &body, &rec.files)?;
        rec.body_html = body;
        rec.files = files;
        if new.account_id != rec.account_id {
            if let Some(old) = rec.engine_saved_on.take() {
                let mid = rec.engine_id_on(&old);
                self.destroy_engine_draft(&old, &mid)?;
            }
            rec.account_id = new.account_id.clone();
            rec.dirty = true;
        }
        rec.from = new;
        Ok(())
    }

    pub fn draft_update(&self, draft_id: &str, patch: DraftPatch) -> Result<DraftState> {
        let ids = self.identities()?;
        let _g = self.op.lock();
        let mut rec = self.load(draft_id)?;
        self.ensure_editable(&rec)?;
        self.apply_patch(&mut rec, patch, &ids)?;
        rec.dirty = true;
        rec.updated_at = now_unix();
        self.store(&rec)?;
        self.schedule_save(&rec.draft_id);
        Ok(rec.state())
    }

    /// Apply an edit to `rec` in memory (the caller holds `op` and stores it): recipients,
    /// subject, body (pasted data: images become inline cid: parts), From (manual or CMP-4).
    pub(crate) fn apply_patch(&self, rec: &mut DraftRecord, patch: DraftPatch, ids: &[SendIdentity]) -> Result<()> {
        let before = [emails(&rec.to), emails(&rec.cc), emails(&rec.bcc)].concat();
        if let Some(v) = patch.to {
            rec.to = v;
        }
        if let Some(v) = patch.cc {
            rec.cc = v;
        }
        if let Some(v) = patch.bcc {
            rec.bcc = v;
        }
        if let Some(v) = patch.subject {
            rec.subject = v;
        }
        if let Some(v) = patch.body_html {
            let (body, files) = inline::extract(&self.files_root, &v, &rec.files)?;
            rec.body_html = body;
            rec.files = files;
        }
        let after = [emails(&rec.to), emails(&rec.cc), emails(&rec.bcc)].concat();
        let opts = AddressOptions::default();
        let pure: Vec<identity::Identity> = ids.iter().map(pure_identity).collect();

        let mut from_changed = false;
        if let Some(fid) = patch.from_identity_id {
            let new = ids
                .iter()
                .find(|i| i.id == fid)
                .cloned()
                .ok_or_else(|| ComposeError::NotFound(format!("identity {fid}")))?;
            rec.from_pinned = true;
            rec.from_reason = serde_json::json!({"kind": "manual"});
            if new.id != rec.from.id || new.account_id != rec.account_id {
                self.switch_from(rec, new)?;
                from_changed = true;
            }
        } else if before != after && !rec.from_pinned && rec.kind == DraftKind::New {
            let all = [rec.to.clone(), rec.cc.clone(), rec.bcc.clone()].concat();
            let rules = self.domain_rules(ids)?;
            if let Some(choice) = identity::pick_new_from(&pure_participants(&all), &rules, &pure, opts) {
                rec.from_reason = reason_json(&choice.reason);
                if let Some(new) = Self::match_identity(ids, &choice.identity)
                    && new.id != rec.from.id
                {
                    self.switch_from(rec, new)?;
                    from_changed = true;
                }
            }
        }
        if from_changed && let Some(tid) = rec.thread_id.clone() {
            let ev = self.thread_evidence(&tid, rec.reply_to_message_id.as_deref())?;
            rec.from_warning = identity::from_mismatch_warning(&ev, &pure_identity(&rec.from), &pure, opts)
                .as_ref()
                .map(reason_json);
        }
        Ok(())
    }

    // ---- resume ---------------------------------------------------------------------------

    /// Open an engine draft message (Drafts view, a draft in a thread) for editing (CMP-7).
    /// The cached draft with the same Message-ID is returned when there is one; otherwise the
    /// engine draft (another client's, or one whose cache row was lost) is adopted into the
    /// cache under its own Message-ID and engine id, so editing it never forks a copy.
    pub fn draft_resume(&self, message_id: &str) -> Result<DraftState> {
        let found = self
            .mail
            .with_conn(|c| load::load_message(c, message_id))?
            .flatten()
            .ok_or_else(|| ComposeError::NotFound(format!("message {message_id}")))?;
        let load::LoadedMessage { message: m, thread_id, rth_msg_id, fwd_msg_id, body } = found;
        if !m.draft {
            return Err(ComposeError::Invalid("that message is not a draft".into()));
        }
        if m.header_message_id.is_empty() {
            return Err(ComposeError::Invalid("the draft has no Message-ID".into()));
        }
        if let Some(rec) = self.records()?.into_iter().find(|r| r.header_message_id == m.header_message_id) {
            return Ok(rec.state());
        }
        let ids = self.identities()?;
        let from_email = m.from.first().map(|p| p.email.to_lowercase()).unwrap_or_default();
        let from = ids
            .iter()
            .find(|i| i.account_id == m.account_id && i.email.to_lowercase() == from_email)
            .or_else(|| ids.iter().find(|i| i.account_id == m.account_id && i.account_default))
            .or_else(|| ids.iter().find(|i| i.account_id == m.account_id))
            .cloned()
            .ok_or_else(|| ComposeError::NotFound("an identity for the draft's account".into()))?;
        let now = now_unix();
        let rec = DraftRecord {
            draft_id: ids::new_id(),
            account_id: m.account_id.clone(),
            header_message_id: m.header_message_id.clone(),
            kind: if rth_msg_id.is_some() {
                DraftKind::Reply
            } else if fwd_msg_id.is_some() {
                DraftKind::Forward
            } else {
                DraftKind::New
            },
            from,
            from_pinned: true,
            from_reason: serde_json::json!({"kind": "manual"}),
            from_warning: None,
            to: m.to.clone(),
            cc: m.cc.clone(),
            bcc: m.bcc.clone(),
            subject: m.subject.clone(),
            body_html: body.unwrap_or_else(|| {
                if m.snippet.is_empty() { String::new() } else { format!("<p>{}</p>", html_escape(&m.snippet)) }
            }),
            files: attach::copy_for_forward(&self.files_root, &m.files),
            rth_msg_id,
            fwd_msg_id,
            reply_to_message_id: None,
            thread_id: thread_id.clone(),
            thread_account_id: thread_id.map(|_| m.account_id.clone()),
            engine_saved_on: Some(m.account_id.clone()),
            dirty: false,
            last_save_task: None,
            save_error: None,
            outbox_id: None,
            created_at: now,
            updated_at: now,
            adopted_engine_id: Some(m.id.clone()),
            adopted_account_id: Some(m.account_id.clone()),
            earlier_files: None,
            source_pending: false,
            pending_quote_text: None,
            quote_preview: false,
            quote_rev: 0,
        };
        let _g = self.op.lock();
        // Re-check under the lock: a concurrent resume of the same draft wins once.
        if let Some(r) = self.records()?.into_iter().find(|r| r.header_message_id == m.header_message_id) {
            return Ok(r.state());
        }
        self.store(&rec)?;
        Ok(rec.state())
    }

    // ---- attachments ----------------------------------------------------------------------

    pub fn draft_attach(&self, draft_id: &str, paths: Vec<String>, inline: bool) -> Result<DraftState> {
        // Copy outside the lock (large files), then add under it.
        let staged = paths
            .iter()
            .map(|p| attach::stage(&self.files_root, std::path::Path::new(p), inline))
            .collect::<Result<Vec<_>>>()?;
        self.add_staged(draft_id, staged)
    }

    /// CMP-6: attach a file given as bytes (a pasted file, which has no path). Same limits
    /// and result as `draft_attach`.
    pub fn draft_attach_bytes(&self, draft_id: &str, filename: &str, bytes: &[u8]) -> Result<DraftState> {
        let staged = attach::stage_bytes(&self.files_root, filename, bytes, false)?;
        self.add_staged(draft_id, vec![staged])
    }

    /// Add copies already staged under `files/` to the draft (removed again on refusal).
    fn add_staged(&self, draft_id: &str, staged: Vec<StoredFile>) -> Result<DraftState> {
        let _g = self.op.lock();
        let mut rec = match self.load(draft_id).and_then(|r| self.ensure_editable(&r).map(|_| r)) {
            Ok(r) => r,
            Err(e) => {
                staged.iter().for_each(|f| attach::remove_owned(&self.files_root, f));
                return Err(e);
            }
        };
        let total: u64 = rec.files.iter().chain(&staged).map(|f| f.size).sum();
        if total > MAX_ATTACHMENT_BYTES {
            staged.iter().for_each(|f| attach::remove_owned(&self.files_root, f));
            return Err(ComposeError::Invalid(format!(
                "attachments would total {} MB; the limit is 25 MB",
                total / 1_000_000
            )));
        }
        rec.files.extend(staged);
        rec.dirty = true;
        rec.updated_at = now_unix();
        self.store(&rec)?;
        self.schedule_save(&rec.draft_id);
        Ok(rec.state())
    }

    pub fn draft_detach(&self, draft_id: &str, file_id: &str) -> Result<DraftState> {
        let _g = self.op.lock();
        let mut rec = self.load(draft_id)?;
        self.ensure_editable(&rec)?;
        let Some(pos) = rec.files.iter().position(|f| f.id == file_id) else {
            return Err(ComposeError::NotFound(format!("attachment {file_id}")));
        };
        let f = rec.files.remove(pos);
        rec.dirty = true;
        rec.updated_at = now_unix();
        self.store(&rec)?;
        attach::remove_owned(&self.files_root, &f);
        self.schedule_save(&rec.draft_id);
        Ok(rec.state())
    }

    /// A forward's originals that weren't downloaded at creation (§3.5 step 3): copy in every
    /// carried file now on disk, and the message's files once its body has arrived. `ask`:
    /// ask the engine again for what is still missing (the chip's Retry). Cheap and local: the
    /// composer calls it every couple of seconds while a chip says "Downloading…".
    pub fn draft_refresh_files(&self, draft_id: &str, ask: bool) -> Result<DraftState> {
        let _g = self.op.lock();
        let mut rec = self.load(draft_id)?;
        if rec.outbox_id.is_some() {
            return Ok(rec.state());
        }
        let mut changed = false;
        for i in 0..rec.files.len() {
            if let Some(copy) = attach::adopt_downloaded(&self.files_root, &rec.files[i]) {
                rec.files[i] = copy;
                changed = true;
            }
        }
        let mut want: Vec<String> = rec.files.iter().filter(|f| !f.owned).filter_map(|f| f.message_id.clone()).collect();
        if rec.source_pending
            && let Some(mid) = rec.reply_to_message_id.clone()
        {
            let source = self.mail.with_conn(|c| {
                let Some(tid) = load::thread_of_message(c, &mid)? else { return Ok(None) };
                let Some(t) = load::load_thread(c, &tid)? else { return Ok(None) };
                let Some(mut m) = t.messages.into_iter().find(|m| m.id == mid) else { return Ok(None) };
                m.body = load::load_body(c, &mid)?;
                Ok(Some(m))
            })?;
            match source.flatten() {
                Some(m) if m.body.is_some() => {
                    let mut fs = attach::copy_for_forward(&self.files_root, &m.files);
                    // The quote is still the snippet as inserted: swap in the full original,
                    // body images and all (as a forward made after the download). Edited: it
                    // is left as the owner wrote it, every file (body images too) joins as an
                    // ordinary attachment, and send asks twice.
                    let untouched = quote::quote_block_range(&rec.body_html, "forward").filter(|r| {
                        rec.pending_quote_text.as_deref() == Some(quote::visible_text(&rec.body_html[r.clone()]).as_str())
                    });
                    match untouched {
                        Some(r) => {
                            let full = attach::forward_inline(&quote::forward_block(&m), &mut fs);
                            rec.body_html.replace_range(r, &full);
                            rec.quote_rev += 1;
                        }
                        None => {
                            fs.iter_mut().for_each(|f| f.content_id = None);
                            rec.quote_preview = true;
                        }
                    }
                    rec.files.extend(fs);
                    rec.source_pending = false;
                    rec.pending_quote_text = None;
                    changed = true;
                }
                _ => want.push(mid),
            }
        }
        if ask && !want.is_empty() {
            want.sort();
            want.dedup();
            self.engine.need_bodies(&rec.account_id, &want);
        }
        if changed {
            rec.dirty = true;
            rec.updated_at = now_unix();
            self.store(&rec)?;
            self.schedule_save(&rec.draft_id);
        }
        Ok(rec.state())
    }

    /// "+ N from earlier messages" (§3.5 step 4): attach the conversation's other files (newest
    /// copy of each name, body images left out) as ordinary, removable attachments.
    pub fn draft_add_thread_files(&self, draft_id: &str) -> Result<DraftState> {
        let _g = self.op.lock();
        let mut rec = self.load(draft_id)?;
        self.ensure_editable(&rec)?;
        let (Some(tid), Some(mid)) = (rec.thread_id.clone(), rec.reply_to_message_id.clone()) else {
            return Ok(rec.state());
        };
        let thread = self
            .mail
            .with_conn(|c| {
                let mut t = load::load_thread(c, &tid)?;
                if let Some(t) = t.as_mut() {
                    load::load_cid_bodies(c, t)?;
                }
                Ok(t)
            })?
            .flatten()
            .ok_or_else(|| ComposeError::NotFound("conversation".into()))?;
        let have: std::collections::HashSet<(String, u64)> = rec.files.iter().map(|f| attach::file_key(&f.filename, f.size)).collect();
        let src: Vec<load::SourceFile> = attach::earlier_files(&thread.messages, &mid)
            .into_iter()
            .filter(|f| !have.contains(&attach::file_key(&f.filename, f.size)))
            .cloned()
            .collect();
        let mut fs = attach::copy_for_forward(&self.files_root, &src);
        fs.iter_mut().for_each(|f| f.content_id = None);
        let missing: Vec<String> = fs.iter().filter(|f| !f.owned).filter_map(|f| f.message_id.clone()).collect();
        if !missing.is_empty() {
            self.engine.need_bodies(&rec.account_id, &missing);
        }
        rec.files.extend(fs);
        rec.earlier_files = None;
        rec.dirty = true;
        rec.updated_at = now_unix();
        self.store(&rec)?;
        self.schedule_save(&rec.draft_id);
        Ok(rec.state())
    }

    // ---- discard --------------------------------------------------------------------------

    pub fn draft_discard(&self, draft_id: &str) -> Result<()> {
        let _g = self.op.lock();
        let rec = self.load(draft_id)?;
        if let Some(oid) = &rec.outbox_id {
            match self.appdb.outbox_get(oid) {
                Ok(item) if item.state.can_cancel() => {
                    let item = self.appdb.outbox_cancel(oid)?;
                    self.emit_cancelled(&item);
                }
                Ok(_) => {
                    return Err(ComposeError::Conflict("the draft is being sent".into()));
                }
                Err(AppDbError::NotFound { .. }) => {}
                Err(e) => return Err(e.into()),
            }
        }
        self.saves.lock().remove(draft_id);
        if let Some(acc) = &rec.engine_saved_on {
            self.destroy_engine_draft(acc, &rec.engine_id_on(acc))?;
        }
        for f in &rec.files {
            attach::remove_owned(&self.files_root, f);
        }
        self.appdb.draft_delete(draft_id)?;
        Ok(())
    }

    fn emit_cancelled(&self, item: &crate::appdb::OutboxItem) {
        self.events.outbox_update(OutboxUpdateEvent {
            outbox_id: item.id.clone(),
            account_id: item.account_id.clone(),
            header_message_id: item.header_message_id.clone(),
            state: "cancelled".into(),
            error: None,
            auto_retry_at: None,
        });
    }

    /// Queue a DestroyDraftTask now, or remember it until the engine is ready.
    fn destroy_engine_draft(&self, account_id: &str, message_id: &str) -> Result<()> {
        let mut pending: Vec<PendingDestroy> =
            self.appdb.setting_get(PENDING_DESTROYS_KEY)?.unwrap_or_default();
        pending.push(PendingDestroy {
            account_id: account_id.into(),
            message_id: message_id.into(),
        });
        self.appdb.setting_set(PENDING_DESTROYS_KEY, &pending)?;
        self.flush_destroys()
    }

    /// Forget a pending destroy of `(account_id, message_id)` (the draft is being saved there again).
    fn drop_pending_destroy(&self, account_id: &str, message_id: &str) -> Result<()> {
        let pending: Vec<PendingDestroy> =
            self.appdb.setting_get(PENDING_DESTROYS_KEY)?.unwrap_or_default();
        let before = pending.len();
        let left: Vec<PendingDestroy> = pending
            .into_iter()
            .filter(|p| !(p.account_id == account_id && p.message_id == message_id))
            .collect();
        if left.len() != before {
            log::info!("compose: dropped a stale destroy of draft {message_id} (saved again)");
            self.appdb.setting_set(PENDING_DESTROYS_KEY, &left)?;
        }
        Ok(())
    }

    fn flush_destroys(&self) -> Result<()> {
        let pending: Vec<PendingDestroy> =
            self.appdb.setting_get(PENDING_DESTROYS_KEY)?.unwrap_or_default();
        if pending.is_empty() {
            return Ok(());
        }
        let mut left = Vec::new();
        for p in pending {
            let task = Task::new(
                &p.account_id,
                TaskKind::DestroyDraftTask {
                    message_ids: vec![p.message_id.clone()],
                },
            );
            let ok = self.engine.ready(&p.account_id) && self.engine.queue(task).is_ok();
            if !ok && self.accounts.accounts().iter().any(|a| a.id == p.account_id) {
                left.push(p);
            }
        }
        self.appdb.setting_set(PENDING_DESTROYS_KEY, &left)?;
        Ok(())
    }

    // ---- debounced server saves -----------------------------------------------------------

    /// Queue a SyncbackDraftTask for every draft whose idle delay has passed (all with `force`).
    pub fn flush_saves(&self, now: Instant, force: bool) {
        let due: Vec<String> = {
            let mut s = self.saves.lock();
            let ids: Vec<String> = s
                .iter()
                .filter(|(_, at)| force || **at <= now)
                .map(|(k, _)| k.clone())
                .collect();
            ids.iter().for_each(|k| {
                s.remove(k);
            });
            ids
        };
        for id in due {
            if let Err(e) = self.save_now(&id) {
                log::warn!("compose: draft save failed: {e}");
            }
        }
    }

    fn save_now(&self, draft_id: &str) -> Result<()> {
        let _g = self.op.lock();
        let mut rec = match self.load(draft_id) {
            Ok(r) => r,
            Err(ComposeError::NotFound(_)) => return Ok(()),
            Err(e) => return Err(e),
        };
        if rec.outbox_id.is_some() {
            return Ok(());
        }
        if !self.engine.ready(&rec.account_id) {
            self.saves
                .lock()
                .insert(draft_id.into(), Instant::now() + Duration::from_secs(5));
            return Ok(());
        }
        // A destroy still pending for this very engine draft (an A→B→A From move while A
        // was offline) would run after this save and delete it: drop it.
        self.drop_pending_destroy(&rec.account_id, &rec.engine_id_on(&rec.account_id))?;
        let task = Task::new(
            &rec.account_id,
            TaskKind::SyncbackDraftTask {
                header_message_id: rec.header_message_id.clone(),
                draft: rec.engine_draft(),
            },
        );
        let tid = task.id.clone();
        match self.engine.queue(task) {
            Ok(()) => {
                rec.engine_saved_on = Some(rec.account_id.clone());
                rec.dirty = false;
                rec.last_save_task = Some(tid.clone());
                self.save_tasks.lock().insert(tid, rec.draft_id.clone());
                self.store(&rec)
            }
            Err(e) => {
                log::warn!("compose: could not queue draft save: {e:#}");
                self.saves
                    .lock()
                    .insert(draft_id.into(), Instant::now() + Duration::from_secs(5));
                Ok(())
            }
        }
    }

    /// Contacts autocomplete (CMP-5): contact-list matches plus addresses you write to, ranked by
    /// match and real use, each with its recency (`recency`).
    pub fn contacts_search(&self, query: &str, limit: usize) -> Result<Vec<recency::ContactHit>> {
        let limit = limit.clamp(1, 50);
        let ix = self.recency.snapshot();
        Ok(self.mail.with_conn(|c| load::contacts_ranked(c, query, limit, Some(&ix), now_unix()))?.unwrap_or_default())
    }
}
