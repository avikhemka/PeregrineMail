//! Types that cross the Rust → webview bridge. Mirrored in `src/lib/api.ts`.
//! camelCase on the wire; timestamps are unix seconds.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "lowercase")]
pub enum Provider {
    Google,
    Microsoft,
    /// ACC-9: a generic IMAP/SMTP server with a password (engine provider `imap`).
    Imap,
}

/// ACC-9: transport security of one IMAP or SMTP connection. Engine strings: `SSL / TLS`,
/// `STARTTLS`, anything else = cleartext (engine-protocol §2.1).
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ServerSecurity {
    Ssl,
    Starttls,
    None,
}

impl ServerSecurity {
    pub fn engine_value(self) -> &'static str {
        match self {
            ServerSecurity::Ssl => "SSL / TLS",
            ServerSecurity::Starttls => "STARTTLS",
            ServerSecurity::None => "none",
        }
    }
}

/// ACC-9: the servers of a password account. Not secret: kept in accounts.json, and the
/// `server` part of `ImapAccountInput`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ServerConfig {
    pub imap_host: String,
    pub imap_port: u16,
    pub imap_security: ServerSecurity,
    pub imap_username: String,
    pub smtp_host: String,
    pub smtp_port: u16,
    pub smtp_security: ServerSecurity,
    pub smtp_username: String,
}

/// ACC-9 `imap_account_add` input. `password` goes to the Keychain only; never logged
/// (Debug leaves it out).
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImapAccountInput {
    pub email: String,
    #[serde(default)]
    pub display_name: String,
    pub server: ServerConfig,
    pub password: String,
}

impl std::fmt::Debug for ImapAccountInput {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ImapAccountInput")
            .field("email", &self.email)
            .field("server", &self.server)
            .finish_non_exhaustive()
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum SyncState {
    Starting,
    Syncing,
    Idle,
    Offline,
    NeedsAuth,
    Error,
    Stopped,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountSummary {
    pub id: String,
    pub provider: Provider,
    pub email: String,
    pub display_name: String,
    /// Accent colour token name, e.g. "account-1".
    pub color: String,
    pub state: SyncState,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SyncProgress {
    pub folder: Option<String>,
    /// 0.0..=1.0
    pub fraction: f32,
}

/// The offline body download (engine-protocol §4.4): messages in the body window whose body
/// is stored (or failed for good) out of all of them, from the mail DB. Separate from header
/// sync: an account whose headers are current is `idle` while this is still running.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BodyProgress {
    pub have: u64,
    pub want: u64,
    /// have / want, floored to whole percent (0.0..=1.0).
    pub fraction: f32,
}

impl BodyProgress {
    pub fn new(have: u64, want: u64) -> Self {
        let have = have.min(want);
        // Floored: 99.6% still reads 99%, and 100% means every body is here.
        let fraction = if want == 0 { 1.0 } else { ((have * 100 / want) as f32) / 100.0 };
        Self { have, want, fraction }
    }

    pub fn complete(&self) -> bool {
        self.have >= self.want
    }
}

/// Payload of the `account:state` event.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountStateEvent {
    pub account_id: String,
    pub state: SyncState,
    pub detail: Option<String>,
    /// Header sync progress while `state` is syncing.
    pub progress: Option<SyncProgress>,
    /// The offline body download while the engine still has a backlog; None otherwise.
    #[serde(default)]
    pub bodies: Option<BodyProgress>,
}

/// Payload of the `mail:changed` event (coalesced engine deltas).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailChangedEvent {
    pub account_id: String,
    pub classes: Vec<String>,
    pub thread_ids: Vec<String>,
    pub message_ids: Vec<String>,
}

/// Engine task status (docs/engine-protocol.md §3.4).
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum TaskStatus {
    Local,
    Remote,
    Complete,
    Cancelled,
}

/// `error` as the engine writes it on a Task (SyncException.cpp:73-81). Text fields are
/// scrubbed of known secrets before they cross the bridge.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TaskError {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub what: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub debuginfo: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retryable: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub offline: Option<bool>,
}

/// Payload of the `task:update` event: one per Task model in every engine Task delta
/// (persist and unpersist), never coalesced away. Superset of the overlay's `TaskUpdate`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct TaskUpdateEvent {
    pub id: String,
    /// Account id (same as `accountId`; the overlay's `TaskUpdate` reads `aid`).
    pub aid: String,
    #[serde(rename = "accountId")]
    pub account_id: String,
    #[serde(rename = "__cls")]
    pub cls: String,
    pub status: TaskStatus,
    /// Null when the task has no error. `complete` + error = failure.
    pub error: Option<TaskError>,
    /// ChangeFolderTask: messageId → [{folderId, bits}], written by the local phase.
    #[serde(rename = "undoPlacements", skip_serializing_if = "Option::is_none")]
    pub undo_placements: Option<serde_json::Value>,
    /// True for an `unpersist` delta (task row deleted: pruned history, or a task the engine
    /// dropped). If the delta carried no status, `status` is `cancelled`.
    #[serde(skip_serializing_if = "std::ops::Not::not", default)]
    pub deleted: bool,
}

/// Per-task result of `tasks_queue`, in input order.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskQueueResult {
    /// The task's `id`, when it had a string one.
    pub id: Option<String>,
    /// The task's `aid`, when it had a string one.
    pub account_id: Option<String>,
    pub accepted: bool,
    /// Why it was rejected (`invalid-task`, `engine-not-running`, `engines-disabled`).
    pub error: Option<CmdError>,
    /// B8: accepted but held until the account's engine is up (starting, restarting, backoff,
    /// migrating). No Task delta comes until then, however long that takes; the UI must not
    /// time the change out meanwhile.
    #[serde(default)]
    pub held: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OAuthConfig {
    pub google_client_id: Option<String>,
    pub google_secret_set: bool,
    pub microsoft_client_id: Option<String>,
    pub microsoft_tenant: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OAuthConfigInput {
    pub google_client_id: Option<String>,
    /// Only written when Some; stored in the Keychain.
    pub google_client_secret: Option<String>,
    pub microsoft_client_id: Option<String>,
    pub microsoft_tenant: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Mailbox {
    pub id: String,
    pub account_id: String,
    pub name: String,
    pub path: String,
    pub role: Option<String>,
    /// "folder" | "label"
    pub kind: String,
    pub unread: u32,
    pub total: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum View {
    /// Unified across accounts: inbox, starred, sent, drafts, all, trash, spam, snoozed.
    Role { role: String },
    Mailbox { id: String },
    /// One inbox split (PRD SPL-1..5); `id` is a split id or `"other"`. See `splits/`.
    Split { id: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Participant {
    pub name: Option<String>,
    pub email: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadRow {
    pub id: String,
    pub account_id: String,
    pub subject: String,
    pub snippet: String,
    /// Up to 3 participants, most relevant first (latest senders, excluding the user where possible).
    pub participants: Vec<Participant>,
    pub message_count: u32,
    pub unread: bool,
    pub starred: bool,
    pub has_attachments: bool,
    pub last_message_at: i64,
    /// Folder and label ids the thread is in (`ThreadCategory`). The overlay snapshots them so
    /// undo restores exactly the labels the thread had (ACT-3).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub category_ids: Vec<String>,
    /// Search only (SRC-4): found by the server search, not (yet) by the local index.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub server: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadPage {
    pub total: u32,
    pub offset: u32,
    pub rows: Vec<ThreadRow>,
    /// Search only (SRC-4): how many of `total` are server results (they come last).
    #[serde(default, skip_serializing_if = "is_zero")]
    pub server_total: u32,
}

fn is_zero(n: &u32) -> bool {
    *n == 0
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileRef {
    pub id: String,
    pub filename: String,
    pub size: u64,
    pub content_type: String,
    pub content_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageView {
    pub id: String,
    pub account_id: String,
    pub from: Vec<Participant>,
    pub to: Vec<Participant>,
    pub cc: Vec<Participant>,
    pub date: i64,
    pub unread: bool,
    pub starred: bool,
    pub draft: bool,
    pub snippet: String,
    /// Sanitised HTML, or None when the body has not been downloaded yet.
    pub body_html: Option<String>,
    /// True when the sanitiser removed remote image/style references.
    pub has_remote_content: bool,
    pub files: Vec<FileRef>,
    /// READ-3 / READ-6 extras (flattened on the wire; owner: reading).
    #[serde(flatten, default)]
    pub reading: MessageReading,
}

// ---- Reading (READ-3/4/6, NAV-7, ACT-6, CMP-11; owner: reading; docs/m1-design.md "Reading") ----

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MessageReading {
    /// Remote images are kept as `img[data-pg-remote]` for the image proxy (READ-3).
    #[serde(default)]
    pub remote_loaded: bool,
    /// Why remote images load: "message" (load once) | "sender" | "global" | "org" (same
    /// organisation) | "frequent" (you often email them); None when blocked.
    #[serde(default)]
    pub remote_reason: Option<String>,
    /// The sender is on `reading.imageBlockSenders` ("Never load images from …").
    #[serde(default)]
    pub remote_sender_blocked: bool,
    /// Tracking pixels dropped in load-remote mode.
    #[serde(default)]
    pub trackers_blocked: u32,
    /// READ-6: how to unsubscribe, from List-Unsubscribe / List-Unsubscribe-Post.
    #[serde(default)]
    pub unsubscribe: Option<Unsubscribe>,
    /// READ-7: the calendar invitation carried by this message (its text/calendar part or
    /// .ics file), when the body is downloaded and it parses. Display only.
    #[serde(default)]
    pub invite: Option<InviteView>,
    /// B5: the body is downloaded but was not rendered (a collapsed message; `thread_get`
    /// with `expandedOnly`). Ask again with its id in `expand` to get it.
    #[serde(default)]
    pub body_deferred: bool,
}

/// READ-7 invitation summary (`reading::invite`). `kind`: "request" | "updated" (REQUEST with
/// SEQUENCE > 0) | "cancelled" | "reply" | "counter" | "event" (PUBLISH or no METHOD).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct InviteView {
    /// METHOD of the VCALENDAR, upper case ("PUBLISH" when absent).
    pub method: String,
    pub kind: String,
    pub cancelled: bool,
    pub sequence: u32,
    pub summary: Option<String>,
    pub start: Option<InviteTime>,
    /// Timed: the end instant. All-day: the last day (inclusive); None for a single day.
    pub end: Option<InviteTime>,
    pub all_day: bool,
    pub location: Option<String>,
    pub organizer: Option<InvitePerson>,
    /// First 200 attendees; `attendee_total` counts all of them.
    pub attendees: Vec<InvitePerson>,
    pub attendee_total: u32,
    /// RRULE in words ("Weekly on Mon, Wed"); None for a single event.
    pub recurrence: Option<String>,
    /// First https link to a known video-meeting host (Meet, Teams, Zoom, Webex, …).
    pub video_url: Option<String>,
}

/// A point in time as the invitation wrote it.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct InviteTime {
    /// Wall-clock date in the source zone, `YYYY-MM-DD`.
    pub date: String,
    /// Wall-clock `HH:MM`; None for all-day.
    pub time: Option<String>,
    /// Source zone (IANA where known; "UTC"); None for all-day and floating times.
    pub tzid: Option<String>,
    /// Unix seconds when the file pins it down (UTC, or a TZID it defines); otherwise the UI
    /// resolves `date`+`time` in `tzid` (or local time when there is no zone).
    pub epoch: Option<i64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct InvitePerson {
    pub name: Option<String>,
    pub email: Option<String>,
    /// PARTSTAT, lower case: "needs-action" | "accepted" | "declined" | "tentative" | "delegated".
    pub status: Option<String>,
    /// ROLE, lower case: "req-participant" | "opt-participant" | "chair" | "non-participant".
    pub role: Option<String>,
}

/// READ-6. `method`: "one-click" (RFC 8058 POST, done by `unsubscribe_one_click`),
/// "mailto" (compose to `target`, with `subject`/`body` from the URI) or "url" (open `target`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Unsubscribe {
    pub method: String,
    /// The https URL (one-click / url) or the address (mailto).
    pub target: String,
    #[serde(default)]
    pub subject: Option<String>,
    #[serde(default)]
    pub body: Option<String>,
}

/// READ-3 `image_trust_info`: what "people you know" covers right now (Settings → Reading).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ImageTrustInfo {
    /// Your organisation's domains (accounts, aliases, `internalDomains`; public providers removed).
    pub domains: Vec<String>,
    /// Addresses you have sent mail to at least `reading.trustFrequentMin` times.
    pub frequent_count: u32,
    /// The background count of your sent mail has finished (until then `frequentCount` is 0).
    pub ready: bool,
}

/// `thread_get` options (all optional on the wire).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ThreadGetOptions {
    /// READ-3 "Load images" for these message ids (this render only; not persisted).
    pub load_remote: Vec<String>,
    /// B5: render only the bodies the view opens expanded (unread ones and the last one) plus
    /// `expand`; the rest come back with `bodyDeferred`.
    pub expanded_only: bool,
    /// B5: message ids whose bodies are wanted too (the user expanded them).
    pub expand: Vec<String>,
}

/// `file:progress` (READ-4): `phase` = "downloading" | "ready" | "error".
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FileProgressEvent {
    pub file_id: String,
    pub phase: String,
    /// Local path once ready.
    pub path: Option<String>,
    pub error: Option<String>,
}

/// CMP-11 snippet (app DB `compose.snippets`).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Snippet {
    pub id: String,
    pub name: String,
    /// `;trigger` in the composer body (without the `;`).
    pub trigger: String,
    pub body: String,
}

/// ACT-6 entry of `reading.mutedThreads`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct MutedThread {
    pub account_id: String,
    pub thread_id: String,
    pub muted_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadDetail {
    pub id: String,
    pub account_id: String,
    pub subject: String,
    pub messages: Vec<MessageView>,
}

// ---- Compose / send (M2; owner: compose; docs/m1-design.md "Compose") ----------------------

pub(crate) fn yes() -> bool {
    true
}

/// A sending identity as the composer sees it (one per account address and alias).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SendIdentity {
    /// App DB identity id.
    pub id: String,
    pub account_id: String,
    pub email: String,
    pub name: String,
    /// Default signature for new emails (resolved from the signature library; "" = none).
    pub signature_html: String,
    /// Default signature for replies and forwards ("" = none).
    #[serde(default)]
    pub reply_signature_html: String,
    /// Library entry ids behind those (None = none; the reply one is None when it is the
    /// same as new emails or none, see `reply_same_as_new`).
    #[serde(default)]
    pub signature_id: Option<String>,
    #[serde(default)]
    pub reply_signature_id: Option<String>,
    #[serde(default = "crate::types::yes")]
    pub reply_same_as_new: bool,
    /// The global default identity (CMP-4 fallback; first in the switcher).
    pub is_default: bool,
    /// The default identity of its account.
    pub account_default: bool,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum DraftKind {
    New,
    Reply,
    ReplyAll,
    Forward,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftCreateArgs {
    pub kind: DraftKind,
    /// Reply/forward: the thread (its latest non-draft message is used unless `messageId`).
    #[serde(default)]
    pub thread_id: Option<String>,
    /// Reply/forward to this message.
    #[serde(default)]
    pub message_id: Option<String>,
    /// New mail only (e.g. mailto:): initial recipients, subject and body.
    #[serde(default)]
    pub to: Vec<Participant>,
    #[serde(default)]
    pub subject: Option<String>,
    #[serde(default)]
    pub body_html: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DraftAttachment {
    pub id: String,
    pub filename: String,
    pub size: u64,
    pub content_type: String,
    /// Absolute path of the staged copy (None when a forwarded original is not on disk).
    pub path: Option<String>,
    /// Inline image: use `cid:<contentId>` in the body.
    pub content_id: Option<String>,
    /// "ready", or "fetching": a forwarded original the engine hasn't downloaded yet
    /// (`draft_refresh_files` copies it in once it is on disk; a send waits).
    #[serde(default = "ready_state")]
    pub state: String,
}

fn ready_state() -> String {
    "ready".into()
}

/// A forward whose message has no attachment while earlier messages of the conversation do
/// (docs/attachments.md §3.5 step 4): offered as one chip, never added silently.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EarlierFiles {
    pub count: u32,
    pub names: Vec<String>,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftState {
    pub draft_id: String,
    pub account_id: String,
    /// Fixed for the draft's life.
    pub header_message_id: String,
    pub kind: DraftKind,
    pub from: SendIdentity,
    pub to: Vec<Participant>,
    pub cc: Vec<Participant>,
    pub bcc: Vec<Participant>,
    pub subject: String,
    pub body_html: String,
    pub attachments: Vec<DraftAttachment>,
    pub reply_to_message_id: Option<String>,
    pub thread_id: Option<String>,
    /// Why this From (`identity::Reason`: `{kind: "addressedTo" | "domainRule" | ..., ...}`).
    pub from_reason: serde_json::Value,
    /// CMP-10: `{chosenEmail, threadEmail, threadReason}` when From differs from the thread's.
    pub from_warning: Option<serde_json::Value>,
    /// The user picked From by hand (recipient changes no longer re-pick it).
    pub from_pinned: bool,
    /// Last server save failed ("not synced"); cleared by the next successful save.
    pub save_error: Option<String>,
    /// Set while the draft is in the outbox (held, scheduled or sending).
    pub outbox_id: Option<String>,
    pub updated_at: i64,
    /// SND-3: only on the answer to `send_undo` of a scheduled send (or a late hold): the
    /// time it was scheduled for, so the reopened composer can re-queue it for that time.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scheduled_for: Option<i64>,
    /// SND-3: the follow-up reminder (days) the cancelled send carried, if any. Superseded
    /// by `remind` (set alongside it when the reminder was a whole number of days after send).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub follow_up_days: Option<u32>,
    /// R14: the reminder the cancelled send carried, carried back into the composer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remind: Option<RemindOptions>,
    /// A forward: files on earlier messages of the conversation, not attached (§3.5).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub earlier_files: Option<EarlierFiles>,
    /// A forward of a message whose body (and so its file list) hasn't downloaded yet.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub source_pending: bool,
    /// A forward whose original arrived after its preview quote was edited: the quote is only
    /// a preview, so send asks twice.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub quote_preview: bool,
    /// Bumped each time the backend swapped the forward's quote for the full original.
    #[serde(default)]
    pub quote_rev: u32,
}

/// A reminder on a send (SNZ-5, "remind me"): exactly one of `at` (absolute) or
/// `afterSendSecs` (counted from the confirmed send).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemindOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after_send_secs: Option<i64>,
    /// "if no reply" (default) or "regardless".
    #[serde(default = "yes")]
    pub if_no_reply: bool,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftPatch {
    pub to: Option<Vec<Participant>>,
    pub cc: Option<Vec<Participant>>,
    pub bcc: Option<Vec<Participant>>,
    pub subject: Option<String>,
    pub body_html: Option<String>,
    /// Switch From (pins it). May move the draft to another account.
    pub from_identity_id: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendOptions {
    /// Send later at this unix time.
    pub send_at: Option<i64>,
    /// Undo window override (0..=30 s); default is the `undoSendSeconds` setting (10).
    pub undo_window_sec: Option<u32>,
    /// "Send and mark done" (CMP-8): return the thread id so the UI archives it.
    #[serde(default)]
    pub archive_thread: bool,
    /// SNZ-5: "remind me if no reply in N days" (1..=365). The follow-up starts when the
    /// message is confirmed in Sent, on the thread the sent message landed in.
    #[serde(default)]
    pub follow_up_days: Option<u32>,
    /// SNZ-5 "remind me" (replaces `followUpDays`): stored on the outbox row with the send.
    #[serde(default)]
    pub remind: Option<RemindOptions>,
    /// The composer's final edits, applied atomically before the send is recorded, so a
    /// failed last autosave can never send stale content or the wrong From.
    #[serde(default)]
    pub patch: Option<DraftPatch>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendResult {
    pub outbox_id: String,
    /// When the send leaves the app (end of the undo window, or `sendAt`).
    pub release_at: i64,
    pub archive_thread_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutboxItemView {
    pub id: String,
    pub account_id: String,
    pub header_message_id: String,
    pub draft_id: Option<String>,
    pub subject: String,
    pub to: Vec<Participant>,
    /// held | scheduled | queued | sending | confirm-pending | sent | failed | unknown
    pub state: String,
    pub send_at: Option<i64>,
    /// The time an explicit Send later picked (kept after release, cleared by "Send now" and
    /// by a retry). Null for an ordinary send in its undo window: Scheduled lists only rows
    /// that have one, or that need the user.
    #[serde(default)]
    pub scheduled_for: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
    pub error: Option<String>,
    /// The engine or app exited while this send was in flight.
    pub interrupted: bool,
    pub attempts: i64,
    /// SND-5: a scheduled send found more than the late threshold overdue (the Mac was off).
    /// It waits for the user (`outbox_send_now` / `outbox_reschedule` / `send_undo`);
    /// `sendAt` is null while held, `lateSendAt` keeps the original time.
    #[serde(default)]
    pub needs_confirmation: bool,
    #[serde(default)]
    pub late_send_at: Option<i64>,
    /// R6: queued for 30 s or more while its account's engine is down ("Waiting to send").
    #[serde(default)]
    pub waiting_engine: bool,
    /// R9: an automatic retry is scheduled for this failed send.
    #[serde(default)]
    pub auto_retry_at: Option<i64>,
    /// The reminder this send carries (SNZ-5).
    #[serde(default)]
    pub remind: Option<RemindOptions>,
}

/// Payload of the `outbox:update` event. `state` is an outbox state, or `cancelled` after
/// undo / discard.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OutboxUpdateEvent {
    pub outbox_id: String,
    pub account_id: String,
    pub header_message_id: String,
    pub state: String,
    pub error: Option<String>,
    /// R9: a `failed` row with this set is retried automatically then (unix s): not final yet.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_retry_at: Option<i64>,
}

/// Error type returned by every command. Serialises to `{ code, message }`.
#[derive(Debug, thiserror::Error, Serialize)]
#[serde(rename_all = "camelCase")]
#[error("{code}: {message}")]
pub struct CmdError {
    pub code: String,
    pub message: String,
    /// The form field the error is about (ACC-9 IMAP form), when there is one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub field: Option<String>,
}

impl CmdError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self { code: code.into(), message: message.into(), field: None }
    }
    pub fn with_field(mut self, field: impl Into<String>) -> Self {
        self.field = Some(field.into());
        self
    }
    pub fn not_implemented(what: &str) -> Self {
        Self::new("not-implemented", what)
    }
}

impl From<anyhow::Error> for CmdError {
    fn from(e: anyhow::Error) -> Self {
        Self::new("internal", format!("{e:#}"))
    }
}

pub type CmdResult<T> = Result<T, CmdError>;

// ------------------------------------------------------------------ AI (M5, src-tauri/src/ai)

pub use crate::ai::provider::Provider as AiProvider;

/// `ai_status` result.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AiStatus {
    /// The active provider has a key stored (AI-1: hide AI features when false).
    pub configured: bool,
    /// The active provider's default model.
    pub default_model: Option<String>,
    /// Every known account; AI is on unless switched off (AI-5).
    pub per_account_enabled: std::collections::BTreeMap<String, bool>,
    /// The active provider (`ai.provider`).
    #[serde(default)]
    pub provider: AiProvider,
    /// Each provider's own key state and default model, by provider id.
    #[serde(default)]
    pub providers: std::collections::BTreeMap<String, AiProviderStatus>,
    /// AI-6: accounts with a saved writing-style profile (`ai.styleProfiles`), by account id.
    #[serde(default)]
    pub style_profiles: std::collections::BTreeMap<String, bool>,
    /// Answer chips settings (`ai.chips.*`).
    #[serde(default)]
    pub chips: AiChipsSettings,
    /// `ai.modelPreset`: `"recommended"` or `"custom"` (docs/ai-speed-and-cost.md §6).
    #[serde(default)]
    pub model_preset: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AiProviderStatus {
    pub configured: bool,
    pub default_model: Option<String>,
    /// Per-job model choices, `{job id: model id}` (`ai::jobs`); a job left out uses the default.
    #[serde(default)]
    pub job_models: std::collections::BTreeMap<String, String>,
    /// Jobs whose chosen model the provider no longer offers: they use the default model.
    #[serde(default)]
    pub stale_jobs: Vec<String>,
    /// The recommended model of each job on this provider (docs/ai-speed-and-cost.md §6),
    /// `{job id: model id}`; empty when the provider offers none of them.
    #[serde(default)]
    pub recommended: std::collections::BTreeMap<String, String>,
}

/// USD per token, as decimal strings. Empty = unknown (Claude API models not in the
/// built-in price list).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AiPricing {
    pub prompt: String,
    pub completion: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AiModel {
    pub id: String,
    pub name: String,
    /// Input context (OpenRouter `context_length`, Claude API `max_input_tokens`).
    pub context_length: u64,
    pub pricing: AiPricing,
    /// Output cap (Claude API `max_tokens`), when known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_output_tokens: Option<u64>,
    /// Claude API `capabilities.effort.supported`, when the model list says. `Some(false)`:
    /// `output_config.effort` is left out of requests (older models reject it).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supports_effort: Option<bool>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiSettingsInput {
    /// Default model of `model_provider` (else the active provider); "" clears it.
    pub default_model: Option<String>,
    pub account_enabled: Option<std::collections::BTreeMap<String, bool>>,
    /// Switch the active provider.
    #[serde(default)]
    pub provider: Option<AiProvider>,
    /// Which provider `default_model` and `job_models` are for.
    #[serde(default)]
    pub model_provider: Option<AiProvider>,
    /// Per-job models to change, `{job id: model id}`; "" puts the job back on the default.
    #[serde(default)]
    pub job_models: Option<std::collections::BTreeMap<String, String>>,
    /// Answer chips settings to change.
    #[serde(default)]
    pub chips: Option<AiChipsSettingsInput>,
    /// `"recommended"` or `"custom"` (ai-speed §6.1).
    #[serde(default)]
    pub model_preset: Option<String>,
}

/// `ai_key_set` result: saved, and whether the provider accepted it (the Claude API key is
/// checked with `GET /v1/models`; a rejected key is not saved and the command fails instead).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AiKeySaved {
    pub verified: bool,
    /// Why it could not be checked (offline, rate-limited, …).
    pub message: Option<String>,
}

/// "Action for you" (owner request, 4 Dec 2026): what a summary says the owner has to do.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum AiActionKind {
    /// An explicit, still-open question or request addressed to the owner.
    Yes,
    /// Nobody asked directly, but the thread is stalled on the owner.
    Waiting,
    /// FYI, someone else owns it, or already handled.
    None,
}

/// The final "Action for you" line of a summary, parsed out of the model's text and stored with
/// it (`ai_cache.action`). Summaries stored before it have none and show no line.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AiSummaryAction {
    pub action: AiActionKind,
    /// Who asked and what (Yes), what is stalled (Waiting), or why not (None). Empty for the
    /// automatic one-line summaries.
    #[serde(default)]
    pub detail: String,
}

/// `ai_cached_summary` result (PRD §7.4 AI cache).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AiCachedSummary {
    pub text: String,
    pub provider: AiProvider,
    pub model: String,
    /// Non-draft messages in the thread when it was written.
    pub message_count: u32,
    pub created_at: i64,
    /// Written for the thread as it is now (its newest message and count). False: messages
    /// arrived since; it is still shown, marked, and only redone on the user's action.
    #[serde(default = "yes")]
    pub current: bool,
    /// Messages that arrived since it was written (0 while current).
    #[serde(default)]
    pub newer_messages: u32,
    /// The automatic one-line summary (AI-8), shown when there is no summary made by hand.
    #[serde(default)]
    pub auto: bool,
    /// Written in another language than the Summary language setting (before the
    /// "English always" rule, or before the setting changed): not current.
    #[serde(default)]
    pub other_language: bool,
    /// The "Action for you" line (None: a summary stored before it, or the model left it out).
    #[serde(default)]
    pub action: Option<AiSummaryAction>,
}

/// One user-defined AI category (SPL-6), stored in the `ai.categories` setting.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AiCategory {
    /// Stable id the split rules reference (`{"aiCategory": ["receipts"]}`).
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
}

/// `ai_auto_summaries` entry (AI-8): the one-line summary of a long thread.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AiAutoSummary {
    pub text: String,
    /// The list row's message count (drafts included) the line stands for; the UI shows it
    /// only while the row agrees.
    pub message_count: u32,
    pub created_at: i64,
    /// "Action for you" of the line (no detail); None for lines stored before it.
    #[serde(default)]
    pub action: Option<AiSummaryAction>,
}

/// Today's automatic AI usage against the caps.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct AiAutoUsage {
    /// Local calendar day `YYYY-MM-DD` the counters belong to.
    pub day: String,
    pub requests: u32,
    pub tokens: u64,
}

/// `ai_auto_status`: what the background queue is doing (AI-5, AI-8, SPL-6).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AiAutoStatus {
    pub summaries: bool,
    pub categorize: bool,
    /// `off` | `no-key` | `no-model` | `idle` | `working` | `paused-battery` | `backoff` | `cap-reached`
    pub state: String,
    pub detail: Option<String>,
    pub usage: AiAutoUsage,
    pub max_requests: u32,
    pub max_tokens: u64,
    /// Unix seconds; set while backing off.
    pub resume_at: Option<i64>,
    pub provider: AiProvider,
    pub model: Option<String>,
}

/// `ai:auto` event: new automatic results for these threads.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AiAutoEvent {
    /// `summary` or `category`.
    pub kind: String,
    pub thread_ids: Vec<String>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum AiEditOp {
    Shorten,
    Lengthen,
    FixGrammar,
    Tone,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiDraftArgs {
    pub account_id: String,
    pub instruction: String,
    pub thread_id: Option<String>,
    /// Composer draft the result is for (echoed back; not sent to the model).
    pub draft_id: Option<String>,
    /// Display name of the chosen From identity; defaults to the account's name.
    pub from_name: Option<String>,
    /// AI-6 "Use my writing style": include the account's style profile and examples of the
    /// user's own sent mail.
    #[serde(default)]
    pub use_voice_samples: bool,
    /// AI-6: the draft's To/Cc addresses; examples sent to them are preferred (a reply also
    /// adds the thread's participants on the core side).
    #[serde(default)]
    pub recipients: Vec<String>,
    /// Overrides the default model for this request.
    pub model: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiEditArgs {
    pub text: String,
    pub op: AiEditOp,
    /// For `op: "tone"`, e.g. "formal", "friendly", "direct".
    pub tone: Option<String>,
    /// When given, the request is refused if AI is off for this account.
    pub account_id: Option<String>,
    pub model: Option<String>,
}

/// What an `ai_rewrite` round rewrites: a draft the AI wrote (refined with the draft prompt and
/// writing style), a selection, or the whole of the user's own text (signature and quoted
/// history are never part of it).
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum AiRewriteOrigin {
    Draft,
    Selection,
    Email,
}

/// AI bar v3: one round of the refine loop (every edit and every refine after a draft's first
/// round). `text` is the region's current plain text, read from the body when the round starts.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiRewriteArgs {
    pub account_id: String,
    pub origin: AiRewriteOrigin,
    pub text: String,
    /// Free-form; required unless `op` is set (then it is sent as an extra instruction).
    #[serde(default)]
    pub instruction: Option<String>,
    #[serde(default)]
    pub op: Option<AiEditOp>,
    #[serde(default)]
    pub tone: Option<String>,
    /// Earlier instructions of this session, oldest first.
    #[serde(default)]
    pub history: Option<Vec<String>>,
    /// Own text just before / after a selection (context only; selection origin).
    #[serde(default)]
    pub context_before: Option<String>,
    #[serde(default)]
    pub context_after: Option<String>,
    #[serde(default)]
    pub thread_id: Option<String>,
    /// Composer draft the result is for (echoed back; not sent to the model).
    #[serde(default)]
    pub draft_id: Option<String>,
    #[serde(default)]
    pub from_name: Option<String>,
    /// AI-6 writing style: honoured only for `origin: "draft"`.
    #[serde(default)]
    pub use_voice_samples: bool,
    #[serde(default)]
    pub recipients: Vec<String>,
    #[serde(default)]
    pub model: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiSummarizeArgs {
    pub thread_id: String,
    pub model: Option<String>,
}

/// AI-6: write a writing-style profile for an account from its recent sent mail.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiStyleArgs {
    pub account_id: String,
    #[serde(default)]
    pub model: Option<String>,
}

/// AI-7 "ask your inbox": a question answered from mail found by local search.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiAskArgs {
    pub question: String,
    /// Use exactly these threads (in this order) instead of searching: the sources a preview
    /// showed, minus any the user removed, so what is sent is what was shown.
    #[serde(default)]
    pub thread_ids: Option<Vec<String>>,
    pub model: Option<String>,
}

/// An AI action to prepare and send (internal; the commands each take their own args).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "lowercase")]
pub enum AiRequest {
    Draft(AiDraftArgs),
    Edit(AiEditArgs),
    /// AI bar v3: an edit or a refine round (`ai_rewrite`).
    Rewrite(AiRewriteArgs),
    Summarize(AiSummarizeArgs),
    Ask(AiAskArgs),
    /// AI-6: generate a writing-style profile (`ai_style_generate`).
    Style(AiStyleArgs),
    /// Translate one message (`ai_translate`).
    Translate(AiTranslateArgs),
}

/// Translate one message of a thread into the "Translate to" language (`ai.translateTo`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiTranslateArgs {
    pub thread_id: String,
    pub message_id: String,
    #[serde(default)]
    pub model: Option<String>,
}

/// A message's main language, detected on this Mac (`ai::lang`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AiMessageLanguage {
    pub message_id: String,
    /// ISO 639-3 (`eng`, `nep`, `hin`; `nep+hin` when it can't tell the two apart).
    pub code: String,
    /// English name: "Nepali", "Nepali or Hindi".
    pub name: String,
    pub english: bool,
}

/// A stored translation of one message (app DB, any provider or model).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AiStoredTranslation {
    pub message_id: String,
    /// The language it was translated into.
    pub lang: String,
    pub text: String,
    pub provider: String,
    pub model: String,
    pub created_at: i64,
}

/// `ai_thread_languages`: each message's language and the stored translations into
/// `target` (`ai.translateTo`). Local only, no request.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AiThreadLanguages {
    pub target: String,
    /// Messages with text to tell from (others are left out).
    pub messages: Vec<AiMessageLanguage>,
    pub translations: Vec<AiStoredTranslation>,
}

/// `ai_thread_extras`: a conversation's stored summary and languages / stored translations,
/// read together when it opens (local only).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AiThreadExtras {
    pub summary: Option<AiCachedSummary>,
    pub languages: AiThreadLanguages,
    /// Answer chips (docs/answer-chips.md §12): the stored set, first frame, local read only.
    #[serde(default)]
    pub chips: Option<AiChipSet>,
}

/// One thread an `ask` request carries, numbered as the model cites it (`[n]`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AiSource {
    /// 1-based citation number.
    pub n: u32,
    pub thread_id: String,
    pub account_id: String,
    pub subject: String,
    /// Sender of the newest message (name, else address).
    pub from: String,
    /// Date of the newest message (unix seconds).
    pub date: i64,
    /// Messages of the thread included (newest win).
    pub messages: u32,
    /// Older messages left out, or a message cut, to fit the budget.
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct AiMessage {
    /// "system" | "user"
    pub role: String,
    pub content: String,
}

impl AiMessage {
    pub fn system(c: impl Into<String>) -> Self {
        Self { role: "system".into(), content: c.into() }
    }
    pub fn user(c: impl Into<String>) -> Self {
        Self { role: "user".into(), content: c.into() }
    }
}

/// Exactly what would be sent for a request: system messages become the Claude API's
/// `system`, user messages its `messages`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AiPreview {
    /// Where it is sent.
    #[serde(default)]
    pub provider: AiProvider,
    pub model: String,
    pub messages: Vec<AiMessage>,
    pub max_tokens: u32,
    pub estimated_prompt_tokens: u32,
    /// Thread context was cut to fit the token budget.
    pub truncated: bool,
    /// Older thread messages left out.
    pub omitted_messages: u32,
    /// Thread messages included in the request (0 = no conversation is sent). The composer's
    /// "Context sent" line is built from this, not from the client's cache (PRD §7.5).
    #[serde(default)]
    pub thread_messages: u32,
    /// Number of voice samples included (AI-6).
    pub voice_samples: u32,
    /// `ask` only: the threads included, numbered as cited.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub sources: Vec<AiSource>,
    /// `ask` only: the local search queries that found them (empty when `threadIds` was given).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub search_queries: Vec<String>,
    /// `ask` only: matching threads not sent (beyond the source cap or budget, or on an
    /// account with AI turned off).
    #[serde(default, skip_serializing_if = "is_zero")]
    pub sources_left_out: u32,
    /// AI-6: the account's writing-style profile is included ("How <name> writes").
    #[serde(default)]
    pub style_profile: bool,
    /// AI-6: voice samples that went to one of the draft's recipients (labelled "to <name>").
    #[serde(default)]
    pub voice_matched: u32,
}


#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AiStarted {
    pub request_id: String,
    /// The model the request went to (the summary cache is keyed by it).
    pub model: String,
    pub provider: AiProvider,
    /// `ask` only: the threads sent, numbered as the answer cites them.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub sources: Vec<AiSource>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AiUsage {
    /// Whole prompt, cache reads and writes included.
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
    pub total_tokens: u64,
    /// USD, when OpenRouter reports it.
    pub cost: Option<f64>,
    /// Prompt tokens read from the provider's prompt cache.
    #[serde(default)]
    pub cache_read_tokens: u64,
    /// Prompt tokens written to the prompt cache (Claude API).
    #[serde(default)]
    pub cache_write_tokens: u64,
}

/// `ai_spend`: money spent on AI, from the local `ai_usage` log. Claude API costs are
/// computed from token usage at list price; OpenRouter's are what it reported.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AiSpend {
    pub today: AiSpendTotal,
    pub month: AiSpendTotal,
    pub all_time: AiSpendTotal,
    /// Last 30 days, by feature (`draft`, `edit`, `summarize`, `ask`, `auto-summary`,
    /// `auto-category`), most expensive first.
    pub by_feature: Vec<AiSpendRow>,
    /// Last 30 days, by provider and model, most expensive first.
    pub by_model: Vec<AiSpendRow>,
    /// Oldest entry (unix seconds); None when the log is empty.
    pub since: Option<i64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AiSpendTotal {
    pub cost_usd: f64,
    /// The part of `cost_usd` estimated from token usage at list price.
    pub estimated_usd: f64,
    pub requests: u64,
    pub tokens: u64,
    /// Requests whose price is not known (counted, not costed).
    pub unpriced: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AiSpendRow {
    /// Feature kind, or model id.
    pub key: String,
    /// `by_model` only: the provider id.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub provider: String,
    pub cost_usd: f64,
    pub estimated_usd: f64,
    pub requests: u64,
    pub tokens: u64,
    /// Requests with no known price (counted as $0 in `cost_usd`).
    #[serde(default)]
    pub unpriced: u64,
}

/// `ai_openrouter_usage`: what OpenRouter reports as this key's total spend.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AiOpenRouterUsage {
    pub usage_usd: f64,
    /// Unix seconds when it was fetched.
    pub fetched_at: i64,
}

/// `ai:chunk`
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AiChunkEvent {
    pub request_id: String,
    pub delta: String,
    /// The text so far is void: the request starts over (Shorten / Lengthen's second attempt).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub reset: bool,
}

/// `ai:done`
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AiDoneEvent {
    pub request_id: String,
    pub text: String,
    pub usage: Option<AiUsage>,
    /// A translation that is not the whole message: its source was cut to fit the model, or
    /// the reply stopped at its length limit. Shown with a note and not stored.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub incomplete: bool,
}

/// `ai:error` (also sent with code `cancelled` after `ai_cancel`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AiErrorEvent {
    pub request_id: String,
    pub code: String,
    pub message: String,
    /// `rate-limited`: seconds the provider asked us to wait (`retry-after`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_after: Option<u64>,
}

// ---- Workflow (M4): snooze, follow-up, late sends (src-tauri/src/snooze) -------------------

/// One thread to snooze (thread ids are per account).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SnoozeTarget {
    pub account_id: String,
    pub thread_id: String,
}

/// A row of the Snoozed view (SNZ-6).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnoozeView {
    /// Snooze id (for `snooze_edit`).
    pub id: String,
    pub account_id: String,
    pub thread_id: String,
    /// Unix seconds when it returns.
    pub until: i64,
    pub created_at: i64,
    pub subject: String,
    pub participants: Vec<Participant>,
    /// Last message time of the thread (0 when the thread is not in the mail DB).
    pub last_message_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FollowUpView {
    pub id: String,
    pub account_id: String,
    pub thread_id: String,
    pub due: i64,
    pub created_at: i64,
    pub subject: String,
    /// "if no reply" (true) or "regardless".
    pub cancel_on_reply: bool,
    /// When the message it waits on was sent (else when the reminder was set).
    pub sent_at: Option<i64>,
    /// The thread's participants (for the Reminders list).
    pub recipients: Vec<Participant>,
}

/// One reminder (docs/remind-me.md §6.1): a snooze ("away": the conversation left the inbox)
/// or a follow-up ("watch": nothing moved). The user sees one thing, "Remind me"; `kind` is
/// internal (what Remove does, and Z restoring a replaced reminder exactly).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReminderView {
    /// "away" | "watch"
    pub kind: String,
    /// The snooze or follow-up id.
    pub id: String,
    pub account_id: String,
    pub thread_id: String,
    /// Unix seconds when it comes back.
    pub due: i64,
    /// "If no reply" (true): a reply first brings it back and ends it. "Regardless" (false).
    pub if_no_reply: bool,
    pub created_at: i64,
    #[serde(default)]
    pub subject: String,
    #[serde(default)]
    pub participants: Vec<Participant>,
    #[serde(default)]
    pub last_message_at: i64,
    /// Watch: when the message it waits on was sent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sent_at: Option<i64>,
}

/// `remind_set`: what was set, and what it replaced (as it was, for Z).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemindSetResult {
    pub reminders: Vec<ReminderView>,
    pub replaced: Vec<ReminderView>,
    /// Think later entries the reminder took off the pile (Z puts them back).
    #[serde(default)]
    pub unpiled: Vec<ThinkLaterView>,
    /// "Reminder" / "New reply" markers the reminder cleared (Z puts them back).
    #[serde(default)]
    pub returned: Vec<ReturnedView>,
}

/// A thread that came back to the inbox (snooze due, reply on a snoozed thread, or a
/// follow-up with no reply). The UI shows a "returned" badge until it calls
/// `snooze_returned_clear`; the inbox sorts it as if a message arrived at `returnedAt`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ReturnedView {
    pub account_id: String,
    pub thread_id: String,
    pub returned_at: i64,
    /// "snooze" (due) | "reply" (SNZ-4) | "followUp" (SNZ-5)
    pub reason: String,
    /// followUp: when the unanswered message was sent ("No reply · sent 3 days ago").
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sent_at: Option<i64>,
    /// followUp fired without a sync pass (R16): "couldn't check for replies".
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub unchecked: bool,
    /// followUp in "regardless" mode: the marker says "Reminder", not "No reply".
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub regardless: bool,
    /// followUp: it waited on a message the user sent ("No reply · sent …"); false when the
    /// user has no message in the thread (the marker says "Reminder").
    #[serde(default)]
    pub sent_by_me: bool,
    /// Lifted into the unified inbox though not in an inbox category (kept for Z).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub inject: bool,
}

/// One conversation of the Think later pile (`think_later_list`, docs/focus-mode.md §5).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ThinkLaterView {
    pub account_id: String,
    pub thread_id: String,
    /// When it was (last) parked, unix seconds.
    pub added_at: i64,
    /// The gentle resurfacing time chosen, if any.
    pub resurface_at: Option<i64>,
    /// When it came back to the inbox (None while parked).
    pub back_at: Option<i64>,
    /// "time" | "reply"
    pub back_reason: Option<String>,
    pub unread: bool,
}

/// `snooze:returned`
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SnoozeReturnedEvent {
    pub thread_ids: Vec<String>,
    pub items: Vec<ReturnedView>,
}

/// `outbox:notice`: something about a send the user should hear about now.
/// kind: "waiting-engine" (R6: queued 30 s with the engine down), "still-sending" (R7: no task
/// delta 30 s after it was handed over), "stuck-unknown" (R7: 5 min, not in Sent), "failed"
/// (R8, with the provider's reason), "remind-skipped" (R13: the reminder's time had passed by
/// the confirmed send), "retrying" (R9: an automatic retry is scheduled).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OutboxNoticeEvent {
    pub outbox_id: String,
    pub account_id: String,
    pub kind: String,
    pub subject: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at: Option<i64>,
}

/// `app:quit-warning` (R10): quitting would leave sends due within 24 h waiting.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct QuitWarningEvent {
    pub count: usize,
    pub next_at: Option<i64>,
}

/// `outbox:late` (SND-5): a scheduled send was held because it was found too late.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OutboxLateEvent {
    pub outbox_id: String,
    pub account_id: String,
    /// The original scheduled time.
    pub send_at: i64,
    pub late_by_sec: i64,
}

// ---------------------------------------------------------------------------------------------
// Answer chips (docs/answer-chips.md §12.1). Mirrored in `src/lib/api.ts`; the two sides change
// together or not at all.

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash, PartialOrd, Ord)]
#[serde(rename_all = "camelCase")]
pub enum AiChipIntent {
    Approve,
    ApproveIf,
    Decline,
    Confirm,
    Provide,
    Schedule,
    ProposeTime,
    Ack,
    Delegate,
    Ask,
    Defer,
    Negotiate,
    VerifyFirst,
    AnswerAll,
    Other,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub enum AiChipMode {
    Reply,
    ReplyAll,
    Forward,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash, PartialOrd, Ord, Default)]
#[serde(rename_all = "camelCase")]
pub enum AiChipRisk {
    #[default]
    Low,
    Med,
    High,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub enum AiChipSource {
    Full,
    Lite,
    Local,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub enum AiNeedKind {
    Text,
    Amount,
    Date,
    Time,
    Person,
    Choice,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AiChipPerson {
    pub email: String,
    pub name: String,
    /// Outside the owner's organisation.
    pub external: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AiNeedOption {
    pub value: String,
    /// Where it came from, in 3–6 words.
    pub note: String,
    /// A prepared draft assumed this answer.
    pub prepared_for: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AiChipNeed {
    /// ≤ 60 characters.
    pub question: String,
    pub kind: AiNeedKind,
    /// Placeholder name when left blank, e.g. "cap".
    pub slot: String,
    /// ≤ 3.
    pub options: Vec<AiNeedOption>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub enum AiStance {
    Yes,
    No,
    Partial,
    Defer,
    Delegate,
    Value,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub enum AiAskKind {
    Approval,
    Question,
    Request,
    Meeting,
    Payment,
    Info,
    Document,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AiAskOption {
    pub id: String,
    pub label: String,
    pub stance: AiStance,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AiAsk {
    pub id: String,
    pub from: String,
    pub quote: String,
    pub kind: AiAskKind,
    pub message_id: String,
    pub due: Option<String>,
    pub options: Vec<AiAskOption>,
    pub predicted: String,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub enum AiFlagKind {
    Unsupported,
    Contradicted,
    Commitment,
    MissedAsk,
    Placeholder,
    Recipient,
    Language,
    Phrase,
    Tone,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash, PartialOrd, Ord)]
#[serde(rename_all = "camelCase")]
pub enum AiFlagSeverity {
    Info,
    Low,
    High,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AiFlag {
    pub id: String,
    pub kind: AiFlagKind,
    pub severity: AiFlagSeverity,
    /// Exact substring of the clean body ("" for `missedAsk`).
    pub text: String,
    /// UTF-16 offset of `text` in the clean body (a hint: locate by text nearest to it).
    pub start: u32,
    /// Replacement; "" deletes; None needs the reader.
    pub fix: Option<String>,
    /// ≤ 120 characters.
    pub note: String,
    /// An [`AiSourceRef`] id.
    pub source: Option<String>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub enum AiSourceKind {
    Thread,
    PastReply,
    Fact,
    Answer,
    Card,
    Org,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AiSourceRef {
    /// "t3" | "m2" | "ans".
    pub id: String,
    pub kind: AiSourceKind,
    /// "Suresh, 3 Dec" / "your mail to Ravi, 12 Nov".
    pub label: String,
    /// ≤ 200 characters: what was sent.
    pub snippet: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AiEdit {
    pub flag_id: String,
    pub find: String,
    pub replace: String,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub enum AiVerifyState {
    Checked,
    Flags,
    Unchecked,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AiVerify {
    pub state: AiVerifyState,
    pub facts_checked: u32,
    /// Remaining after applied fixes.
    pub flags: Vec<AiFlag>,
    /// Fixes already applied (prepared drafts).
    pub fixed: u32,
    pub sources: Vec<AiSourceRef>,
    /// Whole reply (draft + judge + repair; the chips call's share excluded).
    pub cost_usd: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AiPreparedDraft {
    /// Clean plain text, ready to insert.
    pub body: String,
    pub verify: AiVerify,
    /// The answer it assumed, when the chip has a question.
    pub answer: Option<String>,
    pub model: String,
    pub provider: AiProvider,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AiAskAnswer {
    pub ask: String,
    pub option: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AiChip {
    pub id: String,
    pub label: String,
    pub intent: AiChipIntent,
    /// Calibrated pick probability.
    pub p: f64,
    pub mode: AiChipMode,
    pub to: Vec<AiChipPerson>,
    pub cc: Vec<AiChipPerson>,
    /// One sentence, UI language.
    pub gist: String,
    pub why: Option<String>,
    pub answers: Vec<AiAskAnswer>,
    pub needs: Option<AiChipNeed>,
    /// Opens "answer each".
    pub combine: bool,
    pub risk: AiChipRisk,
    pub prepared: Option<AiPreparedDraft>,
    /// A kept composer draft written from this chip.
    pub draft_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AiChipQuiet {
    pub why: String,
    pub replied_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AiChipSet {
    pub thread_id: String,
    pub account_id: String,
    /// Opaque; echoed back in every call.
    pub version: String,
    pub source: AiChipSource,
    /// False: stale (a new message since).
    pub current: bool,
    pub newer_messages: u32,
    pub quiet: Option<AiChipQuiet>,
    pub language: String,
    pub asks: Vec<AiAsk>,
    /// ≤ 4, final order.
    pub chips: Vec<AiChip>,
    /// The local risk line.
    pub risk_note: Option<String>,
    pub provider: Option<AiProvider>,
    pub model: Option<String>,
    pub created_at: i64,
    pub cost_usd: Option<f64>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum AiChipsReason {
    Summary,
    Manual,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AiChipsArgs {
    pub account_id: String,
    pub thread_id: String,
    pub reason: AiChipsReason,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AiReplyAnswer {
    /// "" = left blank.
    pub value: String,
    pub option: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct AiReplyDraftArgs {
    pub account_id: String,
    pub thread_id: String,
    pub version: String,
    pub chip_id: String,
    /// The composer draft the text is for (echoed, never sent to the model).
    pub draft_id: String,
    #[serde(default)]
    pub from_name: Option<String>,
    #[serde(default)]
    pub answer: Option<AiReplyAnswer>,
    /// Answer-each overrides.
    #[serde(default)]
    pub answers: Option<Vec<AiAskAnswer>>,
    #[serde(default)]
    pub skip_asks: Option<Vec<String>>,
    /// Recipients as they are in the composer.
    #[serde(default)]
    pub to: Vec<String>,
    #[serde(default)]
    pub cc: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AiReplyStarted {
    pub request_id: String,
    pub model: String,
    pub provider: AiProvider,
    /// Joined a running preparation.
    pub attached: bool,
    /// Local guess from the contact card, for the ghost text.
    pub greeting: Option<String>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub enum AiReplyEventKind {
    Shown,
    Picked,
    Answered,
    Other,
    RepliedPlain,
    Discarded,
    Sent,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AiReplyEvent {
    pub kind: AiReplyEventKind,
    pub account_id: String,
    pub thread_id: String,
    pub version: String,
    #[serde(default)]
    pub chip_id: Option<String>,
    #[serde(default)]
    pub rank: Option<u32>,
    #[serde(default)]
    pub prepared_hit: Option<bool>,
    #[serde(default)]
    pub slot: Option<String>,
    #[serde(default)]
    pub answer: Option<String>,
    #[serde(default)]
    pub option: Option<u32>,
    #[serde(default)]
    pub draft_text: Option<String>,
    #[serde(default)]
    pub sent_text: Option<String>,
    #[serde(default)]
    pub ms_pick_to_send: Option<u64>,
}

/// `ai:chips`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AiChipsEvent {
    pub request_id: Option<String>,
    pub thread_id: String,
    pub chips: AiChipSet,
}

/// `ai:chip`: a chip was painted while the chips reply streams (docs/ai-speed-and-cost.md
/// §2.3). `chips` is the set so far (heads only, in their final slots); `index` the newest.
/// The final `ai:chips` replaces it.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AiChipHeadEvent {
    pub request_id: String,
    pub thread_id: String,
    pub index: u32,
    pub chips: AiChipSet,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum AiVerifyStage {
    Local,
    Final,
}

/// `ai:verify`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AiVerifyEvent {
    pub request_id: String,
    pub thread_id: String,
    pub chip_id: String,
    pub draft_id: String,
    pub stage: AiVerifyStage,
    pub verify: AiVerify,
    pub edits: Vec<AiEdit>,
    pub rewrite: Option<String>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum AiMemoryState {
    Building,
    Ready,
    Off,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AiLearnedPhrase {
    pub id: i64,
    pub phrase: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AiLearnedNote {
    pub id: i64,
    pub note: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AiReplyMemoryStatus {
    pub state: AiMemoryState,
    pub pairs: u32,
    pub contacts: u32,
    pub facts: u32,
    pub events: u32,
    pub built_at: Option<i64>,
    pub top1_pick_rate: Option<f64>,
    pub sent_unedited: Option<f64>,
    pub cost_per_sent_usd: Option<f64>,
    pub prepared_used: u32,
    pub prepared_unused: u32,
    pub avoided: Vec<AiLearnedPhrase>,
    pub proposed_notes: Vec<AiLearnedNote>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AiChipsSettings {
    pub enabled: bool,
    pub prepare: bool,
    pub auto: bool,
    pub auto_per_day: u32,
    pub learn: bool,
}

impl Default for AiChipsSettings {
    fn default() -> Self {
        Self { enabled: true, prepare: true, auto: false, auto_per_day: 10, learn: true }
    }
}

/// `Partial<AiChipsSettings>` (`AiSettingsInput.chips`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct AiChipsSettingsInput {
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub prepare: Option<bool>,
    #[serde(default)]
    pub auto: Option<bool>,
    #[serde(default)]
    pub auto_per_day: Option<u32>,
    #[serde(default)]
    pub learn: Option<bool>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum AiLessonState {
    Active,
    Removed,
    Accepted,
}
