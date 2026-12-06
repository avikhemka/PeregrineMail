//! Reading-side features (PRD READ-3/4/6, NAV-7, ACT-6, CMP-11). Contract and settings keys:
//! docs/m1-design.md "Reading".
//!
//! - READ-3: `RemotePolicy` for `thread_get` (+ `images` proxy, `sanitize::RenderOpts`);
//!   `trust` decides "people you know" (organisation, frequent correspondents) for the default
//!   policy `trusted`, from a set built in the background (`start_trust`, `trust_changed`).
//! - READ-4: `files` (ensure / open / save / Quick Look / inline data URLs).
//! - READ-6: `unsub` (method choice + RFC 8058 POST).
//! - READ-7: `invite` (calendar invitations, read-only; `Reading::attach_invites`).
//! - NAV-7 / ACT-6: `notify` (decisions) + `Reading::on_mail_changed` (side effects).
//! - CMP-11: snippets in `compose.snippets`.

pub mod commands;
pub mod export;
pub mod files;
pub mod images;
pub mod invite;
pub mod net;
pub mod notify;
pub mod quicklook;
pub mod trust;
pub mod unsub;
#[cfg(test)]
mod invite_tests;
#[cfg(test)]
mod net_tests;
#[cfg(test)]
mod tests;

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use parking_lot::{Mutex, RwLock};
use tauri::{AppHandle, Emitter, Listener};

use crate::accounts::AccountStore;
use crate::appdb::AppDb;
use crate::db::Db;
use crate::db::sanitize::RemotePolicy;
use crate::engine::Supervisor;
use crate::engine::protocol::OutPacket;
use crate::types::{AccountStateEvent, FileProgressEvent, MailChangedEvent, MutedThread, Snippet, SyncState};

pub const KEY_REMOTE_IMAGES: &str = "reading.remoteImages";
pub const KEY_IMAGE_ALLOW_SENDERS: &str = "reading.imageAllowSenders";
pub const KEY_IMAGE_BLOCK_SENDERS: &str = "reading.imageBlockSenders";
pub const KEY_TRUST_ORG: &str = "reading.trustOrganization";
pub const KEY_TRUST_FREQUENT: &str = "reading.trustFrequent";
pub const KEY_TRUST_FREQUENT_MIN: &str = "reading.trustFrequentMin";
/// Emitted when the "people you know" set changes enough to re-render open conversations.
pub const EVENT_IMAGE_TRUST: &str = "reading:image-trust";
/// READ-3 default policy (also for installs that never chose: no row = this).
pub const DEFAULT_REMOTE_IMAGES: &str = "trusted";
pub const DEFAULT_TRUST_FREQUENT_MIN: u32 = 2;
pub const KEY_MUTED_THREADS: &str = "reading.mutedThreads";
pub const KEY_NOTIFY_ENABLED: &str = "notify.enabled";
pub const KEY_NOTIFY_SPLITS: &str = "notify.splits";
pub const KEY_SNIPPETS: &str = "compose.snippets";
pub const EVENT_FILE_PROGRESS: &str = "file:progress";
/// Settings → General → "Save attachments to" (null: Downloads).
pub const KEY_SAVE_FOLDER: &str = "attachments.saveFolder";

/// The save folder setting as a path: `~`, `~/…` or absolute. Anything else (a relative path
/// from a hand-edited settings.json) is ignored, so saves go to Downloads.
pub fn folder_path(s: &str) -> Option<PathBuf> {
    let s = s.trim();
    let home = || dirs::home_dir().unwrap_or_default();
    match s {
        "" => None,
        "~" => Some(home()),
        _ => match s.strip_prefix("~/") {
            Some(rest) => Some(home().join(rest)),
            None => Path::new(s).is_absolute().then(|| PathBuf::from(s)),
        },
    }
}

/// Where the read-only, quarantined copies for preview and open live (§3.4).
pub fn attachment_cache_root(app: &AppHandle) -> PathBuf {
    use tauri::Manager;
    // A dev / fixture home (PEREGRINE_HOME) keeps its copies with it, off the real app's cache.
    if let Some(home) = std::env::var_os("PEREGRINE_HOME") {
        return PathBuf::from(home).join("cache").join("Attachments");
    }
    app.path().app_cache_dir().unwrap_or_else(|_| std::env::temp_dir().join("Peregrine")).join("Attachments")
}

/// `file_open`: a program waits for the owner's yes (§3.4).
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenResult {
    pub needs_confirm: bool,
    pub filename: String,
}

/// `file_save_to`: where the files went.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedFiles {
    pub folder: String,
    /// "Downloads", or the folder's own name.
    pub folder_name: String,
    pub paths: Vec<String>,
    pub failed: Vec<FailedFile>,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FailedFile {
    pub file_id: String,
    pub error: String,
}

/// One file of a Quick Look set, resolved by the command layer: a stored attachment by id, or
/// a draft's own staged copy (always under `files/`).
#[derive(Debug, Clone)]
pub enum PreviewSource {
    File { id: String },
    Path { key: String, path: String },
}

impl PreviewSource {
    fn key(&self) -> String {
        match self {
            PreviewSource::File { id } => id.clone(),
            PreviewSource::Path { key, .. } => key.clone(),
        }
    }
}

fn folder_label(dir: &std::path::Path) -> String {
    if dirs::download_dir().as_deref() == Some(dir) {
        return "Downloads".into();
    }
    dir.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| dir.display().to_string())
}

/// How long `file_ensure` waits for the engine to write a file.
const ENSURE_TIMEOUT: Duration = Duration::from_secs(90);
/// Message ids remembered for de-duplicating notifications / mute archives.
const SEEN_CAP: usize = 20_000;
/// A `mail:changed` backlog larger than this (initial sync) schedules a full trust build
/// instead of per-message lookups.
const TRUST_INCREMENTAL_MAX: usize = 400;
/// Full builds after the first run at most this often (large batches are coalesced).
const TRUST_REBUILD_EVERY: Duration = Duration::from_secs(120);

/// `Reading::trust_changed`'s queueing: `pending` = (ids for an incremental pass, full build
/// wanted). Before the first successful build, a change schedules one (unless one is reading
/// the DB right now: then the ids wait for an incremental pass after it, since its read may
/// predate them). A backlog over `TRUST_INCREMENTAL_MAX` becomes a full build.
fn queue_trust_change(pending: &mut (Vec<String>, bool), ids: &[String], built: bool, building: bool) {
    if pending.1 {
        // a full build is queued (not started): it reads these too
    } else if (!built && !building) || pending.0.len() + ids.len() > TRUST_INCREMENTAL_MAX {
        pending.0.clear();
        pending.1 = true;
    } else {
        pending.0.extend(ids.iter().cloned());
    }
}

pub fn default_notify_splits() -> Vec<String> {
    vec!["important".into()]
}

pub struct Reading {
    appdb: Arc<AppDb>,
    db: Arc<Db>,
    engine: Arc<Supervisor>,
    accounts: Arc<AccountStore>,
    splits: Arc<crate::splits::SplitEngine>,
    files_root: PathBuf,
    app: AppHandle,
    started_at: i64,
    /// Accounts that reached `idle` since launch (first sync done).
    ready: Mutex<HashSet<String>>,
    seen: Mutex<HashSet<String>>,
    /// The item key the Quick Look panel shows (§3.1), kept by the panel's own events.
    quicklook: Arc<Mutex<Option<String>>>,
    /// The token of the preview being prepared (§3.1); None once closed.
    preview_token: Mutex<Option<String>>,
    /// Files being fetched (one waiter per file).
    inflight: Mutex<HashSet<String>>,
    /// READ-7: parsed invitation per calendar file id.
    invites: invite::Cache,
    /// ACT-6: one writer at a time for the muted list (read, change, write).
    mute_lock: Mutex<()>,
    /// READ-3: one writer at a time for the image allow / block lists.
    images_lock: Mutex<()>,
    /// READ-3 "people you know": the frequent-correspondent counts (swapped whole).
    trust: RwLock<Arc<trust::TrustSet>>,
    /// Sent message ids already counted into `trust` (incremental updates).
    trust_counted: Mutex<HashSet<String>>,
    /// Changed message ids waiting for the trust worker, and whether a full build is wanted.
    trust_pending: Mutex<(Vec<String>, bool)>,
    trust_busy: AtomicBool,
    /// A full build is reading the mail DB right now (ids that arrive meanwhile are queued for
    /// an incremental pass after it).
    trust_building: AtomicBool,
    trust_last_full: Mutex<Option<Instant>>,
    /// READ-3 policy inputs derived from settings, identities and accounts (lists parsed and
    /// hashed once, organisation domains): rebuilt when `AppDb::config_gen` or the account list
    /// changes, so `remote_policy` is `Arc` clones on the thread-open path.
    inputs: Mutex<Option<Arc<PolicyInputs>>>,
}

/// See `Reading::inputs`.
struct PolicyInputs {
    generation: u64,
    accounts: Vec<String>,
    mode: String,
    trust_org: bool,
    trust_frequent: bool,
    frequent_min: u32,
    allow: Arc<HashSet<String>>,
    block: Arc<HashSet<String>>,
    /// Organisation domains, display order and as a set.
    org_list: Arc<Vec<String>>,
    org: Arc<HashSet<String>>,
    me: Arc<HashSet<String>>,
}

impl Reading {
    pub fn new(
        app: AppHandle,
        appdb: Arc<AppDb>,
        db: Arc<Db>,
        engine: Arc<Supervisor>,
        accounts: Arc<AccountStore>,
        splits: Arc<crate::splits::SplitEngine>,
        files_root: PathBuf,
    ) -> Arc<Self> {
        Arc::new(Self {
            appdb,
            db,
            engine,
            accounts,
            splits,
            files_root,
            app,
            started_at: crate::appdb::now_unix(),
            ready: Mutex::new(HashSet::new()),
            seen: Mutex::new(HashSet::new()),
            quicklook: Arc::new(Mutex::new(None)),
            preview_token: Mutex::new(None),
            inflight: Mutex::new(HashSet::new()),
            invites: invite::Cache::default(),
            mute_lock: Mutex::new(()),
            images_lock: Mutex::new(()),
            trust: RwLock::new(Arc::new(trust::TrustSet::default())),
            trust_counted: Mutex::new(HashSet::new()),
            trust_pending: Mutex::new((Vec::new(), false)),
            trust_busy: AtomicBool::new(false),
            trust_building: AtomicBool::new(false),
            trust_last_full: Mutex::new(None),
            inputs: Mutex::new(None),
        })
    }

    // ---- settings ---------------------------------------------------------------------------

    fn get<T: serde::de::DeserializeOwned>(&self, key: &str) -> Option<T> {
        self.appdb.setting_get(key).unwrap_or_else(|e| {
            log::warn!("reading: setting {key}: {e}");
            None
        })
    }

    fn address_set(&self, key: &str) -> HashSet<String> {
        let v: Vec<String> = self.get(key).unwrap_or_default();
        v.into_iter().map(|s| s.trim().to_ascii_lowercase()).filter(|s| !s.is_empty()).collect()
    }

    /// The cached policy inputs; rebuilt (a few app-DB reads, the lists parsed and hashed once)
    /// only after a setting / identity write or an account change. When the organisation
    /// domains change, `reading:image-trust` tells the UI to re-render cached conversations.
    fn inputs(&self) -> Arc<PolicyInputs> {
        let accounts: Vec<String> = {
            let mut v: Vec<String> = self.accounts.list().into_iter().map(|a| a.email.trim().to_lowercase()).collect();
            v.sort();
            v
        };
        let generation = self.appdb.config_gen();
        let prev = self.inputs.lock().clone();
        if let Some(p) = &prev
            && p.generation == generation
            && p.accounts == accounts
        {
            return p.clone();
        }
        // `reading.remoteImages`: "trusted" (default, also when unset) | "block" | "allow".
        let mode = self.get::<String>(KEY_REMOTE_IMAGES).map(|v| v.to_ascii_lowercase()).unwrap_or_else(|| DEFAULT_REMOTE_IMAGES.into());
        let me = self.me_set();
        // Same effective value as Settings and the Team split: the registry default when unset.
        let internal: Vec<String> = self.get("internalDomains").unwrap_or_else(|| {
            crate::settings::registry::get("internalDomains")
                .and_then(|d| serde_json::from_value((d.default)()).ok())
                .unwrap_or_default()
        });
        let org_list = trust::org_domains(me.iter().map(String::as_str), internal.iter().map(String::as_str));
        let next = Arc::new(PolicyInputs {
            generation,
            accounts,
            mode,
            trust_org: self.get::<bool>(KEY_TRUST_ORG).unwrap_or(true),
            trust_frequent: self.get::<bool>(KEY_TRUST_FREQUENT).unwrap_or(true),
            frequent_min: self.get::<u32>(KEY_TRUST_FREQUENT_MIN).unwrap_or(DEFAULT_TRUST_FREQUENT_MIN).clamp(1, 10),
            allow: Arc::new(self.address_set(KEY_IMAGE_ALLOW_SENDERS)),
            block: Arc::new(self.address_set(KEY_IMAGE_BLOCK_SENDERS)),
            org: Arc::new(org_list.iter().cloned().collect()),
            org_list: Arc::new(org_list),
            me: Arc::new(me),
        });
        *self.inputs.lock() = Some(next.clone());
        if let Some(p) = prev
            && p.org != next.org
        {
            // Accounts, aliases or internalDomains changed what "your organisation" is.
            self.emit_trust(p.org.iter().any(|d| !next.org.contains(d)));
        }
        next
    }

    /// READ-3 policy for one `thread_get` call: `Arc` clones of the cached inputs and the trust
    /// set. Nothing here reads the mail DB; the app DB only when a setting changed.
    pub fn remote_policy(&self, load_remote: Vec<String>) -> RemotePolicy {
        let i = self.inputs();
        let trusted = i.mode == "trusted";
        let trust = if trusted {
            trust::Trust {
                org: if i.trust_org { i.org.clone() } else { Arc::default() },
                me: i.me.clone(),
                frequent: i.trust_frequent.then(|| (self.trust.read().clone(), i.frequent_min)),
            }
        } else {
            trust::Trust::default()
        };
        RemotePolicy {
            all: i.mode == "allow",
            trusted,
            senders: i.allow.clone(),
            block: i.block.clone(),
            trust,
            messages: load_remote.into_iter().collect(),
        }
    }

    fn frequent_min(&self) -> u32 {
        self.inputs().frequent_min
    }

    /// `reading:image-trust` with `{narrowed}`: someone stopped being trusted (the UI then drops
    /// cached renders that loaded images instead of painting them while it refetches).
    fn emit_trust(&self, narrowed: bool) {
        if let Err(e) = self.app.emit(EVENT_IMAGE_TRUST, serde_json::json!({ "narrowed": narrowed })) {
            log::debug!("reading: emit image-trust: {e}");
        }
    }

    /// Settings → Reading: the detected organisation domains and how many people count as
    /// frequent correspondents at the current threshold.
    pub fn image_trust_info(&self) -> crate::types::ImageTrustInfo {
        let i = self.inputs();
        let set = self.trust.read().clone();
        crate::types::ImageTrustInfo {
            domains: i.org_list.as_ref().clone(),
            frequent_count: set.frequent_count(i.frequent_min) as u32,
            ready: set.built,
        }
    }

    /// Add `email` to (or remove it from) one image list; adding also removes it from the
    /// other list (a sender is either always or never). Returns the changed list.
    fn image_list_set(&self, key: &str, other: &str, email: &str, on: bool) -> Result<Vec<String>> {
        let email = crate::settings::registry::normalize_address(email).with_context(|| format!("not an address: {}", email.trim()))?;
        let _one = self.images_lock.lock();
        let mut list: Vec<String> = self.get(key).unwrap_or_default();
        list.retain(|s| !s.eq_ignore_ascii_case(&email));
        if on {
            list.push(email.clone());
            let mut o: Vec<String> = self.get(other).unwrap_or_default();
            let before = o.len();
            o.retain(|s| !s.eq_ignore_ascii_case(&email));
            if o.len() != before {
                self.appdb.setting_set(other, &o)?;
            }
        }
        list.sort();
        self.appdb.setting_set(key, &list)?;
        Ok(list)
    }

    /// READ-3 "Always load from <sender>" (or stop). Returns the allow list.
    pub fn image_allow_sender(&self, email: &str, allow: bool) -> Result<Vec<String>> {
        self.image_list_set(KEY_IMAGE_ALLOW_SENDERS, KEY_IMAGE_BLOCK_SENDERS, email, allow)
    }

    /// READ-3 "Never load images from <sender>" (or undo). Returns the block list.
    pub fn image_block_sender(&self, email: &str, block: bool) -> Result<Vec<String>> {
        self.image_list_set(KEY_IMAGE_BLOCK_SENDERS, KEY_IMAGE_ALLOW_SENDERS, email, block)
    }

    // ---- READ-3 trust set (background) --------------------------------------------------------

    /// Full build of the frequent-correspondent counts on a background thread (launch, after
    /// the warm-up). Emits `reading:image-trust` when the set changed.
    pub fn start_trust(self: &Arc<Self>) {
        self.trust_pending.lock().1 = true;
        self.kick_trust();
    }

    /// The sent-to counts (focus order's "you've written to them", docs/focus-mode.md §6).
    pub fn trust_set(&self) -> Arc<trust::TrustSet> {
        self.trust.read().clone()
    }

    /// Changed message ids (`mail:changed`): counted incrementally on one coalescing worker;
    /// a large backlog becomes a full build. Before the first successful build (the mail DB did
    /// not exist yet at launch, or the build failed) a change schedules one; ids that arrive
    /// while a full build runs are queued for an incremental pass after it (its read may
    /// predate them).
    pub fn trust_changed(self: &Arc<Self>, ids: &[String]) {
        if ids.is_empty() {
            return;
        }
        let built = self.trust.read().built;
        let building = self.trust_building.load(Ordering::Acquire);
        queue_trust_change(&mut self.trust_pending.lock(), ids, built, building);
        self.kick_trust();
    }

    fn kick_trust(self: &Arc<Self>) {
        if self.trust_busy.swap(true, Ordering::AcqRel) {
            return; // the running worker drains the queue
        }
        let me = self.clone();
        let spawned = std::thread::Builder::new().name("image-trust".into()).spawn(move || {
            loop {
                let (ids, full) = std::mem::take(&mut *me.trust_pending.lock());
                if ids.is_empty() && !full {
                    me.trust_busy.store(false, Ordering::Release);
                    // Work queued between the take and the store found the worker busy: go on.
                    let more = {
                        let p = me.trust_pending.lock();
                        !p.0.is_empty() || p.1
                    };
                    if !more || me.trust_busy.swap(true, Ordering::AcqRel) {
                        return;
                    }
                    continue;
                }
                if full {
                    me.trust_full();
                } else if let Err(e) = me.trust_incremental(&ids) {
                    log::debug!("reading: image trust update: {e:#}");
                }
            }
        });
        if let Err(e) = spawned {
            log::warn!("reading: image trust worker: {e}");
            self.trust_busy.store(false, Ordering::Release);
        }
    }

    fn trust_full(&self) {
        // Coalesce: rebuilds after the first wait out TRUST_REBUILD_EVERY.
        let last = *self.trust_last_full.lock();
        if let Some(at) = last {
            let wait = TRUST_REBUILD_EVERY.saturating_sub(at.elapsed());
            if !wait.is_zero() {
                std::thread::sleep(wait);
            }
        }
        let started = Instant::now();
        let me = self.me_set();
        self.trust_building.store(true, Ordering::Release);
        let res = self.db.with_conn(|c| Ok(trust::build(c, &me)?));
        match res {
            Ok(Some(b)) => {
                let min = self.frequent_min();
                let (widened, narrowed) = {
                    let cur = self.trust.read();
                    let (w, n) = trust::diff(&cur, &b.set, min);
                    (w || !cur.built, n)
                };
                log::info!(
                    "reading: image trust set: {} sent messages, {} addresses in {:.0} ms",
                    b.counted.len(),
                    b.set.sent_to.len(),
                    started.elapsed().as_secs_f64() * 1e3
                );
                *self.trust_counted.lock() = b.counted;
                *self.trust.write() = Arc::new(b.set);
                self.trust_building.store(false, Ordering::Release);
                *self.trust_last_full.lock() = Some(Instant::now());
                if widened || narrowed {
                    self.emit_trust(narrowed);
                }
            }
            // No mail DB yet (first launch, before an account syncs): nothing to read. The next
            // mail:changed schedules the build again, without the rebuild wait.
            Ok(None) => self.trust_building.store(false, Ordering::Release),
            Err(e) => {
                log::warn!("reading: image trust build: {e:#}");
                self.trust_building.store(false, Ordering::Release);
                *self.trust_last_full.lock() = Some(Instant::now());
            }
        }
    }

    fn trust_incremental(&self, ids: &[String]) -> Result<()> {
        let base = self.trust.read().clone();
        if !base.built {
            // The build failed or found no DB: a later change schedules a full one.
            return Ok(());
        }
        let next = self.db.with_conn(|c| {
            let mut counted = self.trust_counted.lock();
            Ok(trust::update(c, &base, &mut counted, ids)?)
        })?;
        if let Some(Some((set, touched))) = next {
            let crossed = trust::crossed(&base, &set, &touched, self.frequent_min());
            *self.trust.write() = Arc::new(set);
            if crossed {
                // Someone just became a frequent correspondent: cached renders of their mail
                // (blocked) should follow.
                self.emit_trust(false);
            }
        }
        Ok(())
    }

    pub fn muted(&self) -> Vec<MutedThread> {
        self.get(KEY_MUTED_THREADS).unwrap_or_default()
    }

    pub fn set_muted(&self, account_id: &str, thread_ids: &[String], muted: bool) -> Result<Vec<MutedThread>> {
        // Two `thread_mute` calls can run at once (one per account, or a mute and its undo).
        let _one = self.mute_lock.lock();
        let mut list = self.muted();
        let ids: HashSet<&str> = thread_ids.iter().map(String::as_str).collect();
        list.retain(|m| !(m.account_id == account_id && ids.contains(m.thread_id.as_str())));
        if muted {
            let now = crate::appdb::now_unix();
            list.extend(thread_ids.iter().map(|t| MutedThread {
                account_id: account_id.to_string(),
                thread_id: t.clone(),
                muted_at: now,
            }));
        }
        self.appdb.setting_set(KEY_MUTED_THREADS, &list)?;
        Ok(list)
    }

    pub fn snippets(&self) -> Vec<Snippet> {
        self.get(KEY_SNIPPETS).unwrap_or_default()
    }

    pub fn snippets_save(&self, list: Vec<Snippet>) -> Result<Vec<Snippet>> {
        let mut seen = HashSet::new();
        let mut out = Vec::new();
        for mut s in list {
            s.trigger = s.trigger.trim().trim_start_matches(';').to_lowercase();
            if s.trigger.contains(char::is_whitespace) {
                bail!("snippet shortcut ;{} cannot contain spaces", s.trigger);
            }
            if !s.trigger.is_empty() && !seen.insert(s.trigger.clone()) {
                bail!("two snippets use ;{}", s.trigger);
            }
            if s.id.is_empty() {
                s.id = uuid::Uuid::new_v4().to_string();
            }
            s.name = s.name.trim().to_string();
            if s.name.is_empty() && s.body.trim().is_empty() {
                continue;
            }
            out.push(s);
        }
        self.appdb.setting_set(KEY_SNIPPETS, &out)?;
        Ok(out)
    }

    // ---- READ-4 files -----------------------------------------------------------------------

    fn emit_progress(&self, file_id: &str, phase: &str, path: Option<String>, error: Option<String>) {
        let ev = FileProgressEvent { file_id: file_id.into(), phase: phase.into(), path, error };
        if let Err(e) = self.app.emit(EVENT_FILE_PROGRESS, ev) {
            log::warn!("reading: emit file:progress: {e}");
        }
    }

    pub fn file_info(&self, file_id: &str) -> Result<files::FileInfo> {
        self.db
            .with_conn(|c| files::lookup(c, file_id))?
            .flatten()
            .with_context(|| format!("attachment {file_id} not found"))
    }

    /// Local path of the attachment, downloading it through the engine when needed.
    pub async fn ensure(&self, file_id: &str) -> Result<(files::FileInfo, PathBuf)> {
        let info = self.file_info(file_id)?;
        let path = files::local_path(&self.files_root, &info).context("bad attachment id")?;
        if files::is_present(&path, &info) {
            return Ok((info, path));
        }
        if info.message_id.is_empty() {
            bail!("attachment has no message");
        }
        self.inflight.lock().insert(file_id.to_string());
        self.emit_progress(file_id, "downloading", None, None);
        let r = self.wait_for(&info, &path).await;
        self.inflight.lock().remove(file_id);
        match r {
            Ok(()) => {
                self.emit_progress(file_id, "ready", Some(path.display().to_string()), None);
                Ok((info, path))
            }
            Err(e) => {
                self.emit_progress(file_id, "error", None, Some(e.to_string()));
                Err(e)
            }
        }
    }

    async fn wait_for(&self, info: &files::FileInfo, path: &std::path::Path) -> Result<()> {
        if crate::paths::engines_disabled() || !self.engine.is_running(&info.account_id) {
            bail!("the account is not syncing, so the attachment can't be downloaded now");
        }
        let started = Instant::now();
        let mut last_ask: Option<Instant> = None;
        loop {
            if files::is_present(path, info) {
                // Let the engine finish writing (it writes the whole file in one call).
                tokio::time::sleep(Duration::from_millis(150)).await;
                return Ok(());
            }
            if started.elapsed() > ENSURE_TIMEOUT {
                bail!("the download timed out");
            }
            if last_ask.is_none_or(|t| t.elapsed() > Duration::from_secs(20)) {
                // Re-ask: before the engine's foreground worker exists need-bodies is dropped.
                let _ = self.engine.send(&info.account_id, &OutPacket::NeedBodies { ids: vec![info.message_id.clone()] });
                last_ask = Some(Instant::now());
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
    }

    pub async fn data_url(&self, file_id: &str) -> Result<String> {
        let (info, path) = self.ensure(file_id).await?;
        tokio::task::spawn_blocking(move || files::read_data_url(&path, &info)).await?
    }

    /// Where the read-only, quarantined copies for preview and open live (§3.4).
    pub fn cache_root(&self) -> PathBuf {
        attachment_cache_root(&self.app)
    }

    /// Drop cached copies older than a week: at launch, then once a day, in the background.
    pub fn sweep_cache(&self) {
        let root = self.cache_root();
        std::thread::spawn(move || {
            loop {
                let n = export::sweep(&root, export::CACHE_MAX_AGE);
                if n > 0 {
                    log::info!("reading: removed {n} old attachment copies");
                }
                std::thread::sleep(Duration::from_secs(24 * 3600));
            }
        });
    }

    /// Offline and not on disk: say so at once instead of waiting for the download timeout.
    fn check_reachable(&self, info: &files::FileInfo, path: &std::path::Path) -> Result<()> {
        if files::is_present(path, info) {
            return Ok(());
        }
        if self.engine.state_of(&info.account_id).0 == SyncState::Offline {
            bail!("You're offline. \"{}\" hasn't been downloaded yet.", info.filename);
        }
        Ok(())
    }

    /// The engine's file, downloaded if needed, as a read-only quarantined copy.
    async fn local_copy(&self, file_id: &str) -> Result<(files::FileInfo, PathBuf)> {
        let info = self.file_info(file_id)?;
        let path = files::local_path(&self.files_root, &info).context("bad attachment id")?;
        self.check_reachable(&info, &path)?;
        let (info, src) = self.ensure(file_id).await?;
        let root = self.cache_root();
        let i2 = info.clone();
        let copy = tokio::task::spawn_blocking(move || export::materialize(&root, &i2, &src)).await??;
        Ok((info, copy))
    }

    /// Open in its app (§3.4): the copy, never the engine's file. A program asks first: until
    /// `confirmed`, returns `needs_confirm` and opens nothing.
    pub async fn open(&self, file_id: &str, confirmed: bool) -> Result<OpenResult> {
        let info = self.file_info(file_id)?;
        let engine_path = files::local_path(&self.files_root, &info).context("bad attachment id")?;
        let present = files::is_present(&engine_path, &info);
        if !confirmed && export::is_program(&info.filename, present.then_some(engine_path.as_path())) {
            return Ok(OpenResult { needs_confirm: true, filename: info.filename });
        }
        let (info, copy) = self.local_copy(file_id).await?;
        // A program learnt only now (executable bit after the download): ask.
        if !confirmed && export::is_program(&info.filename, Some(&engine_path)) {
            return Ok(OpenResult { needs_confirm: true, filename: info.filename });
        }
        tauri_plugin_opener::open_path(&copy, None::<&str>).map_err(|e| anyhow::anyhow!("{e}"))?;
        Ok(OpenResult { needs_confirm: false, filename: info.filename })
    }

    /// Save a copy. Without `dest`, asks with the system Save dialog; None when cancelled.
    pub async fn save(&self, file_id: &str, dest: Option<String>) -> Result<Option<String>> {
        let (info, path) = self.ensure(file_id).await?;
        let dest = match dest {
            Some(d) => PathBuf::from(d),
            None => {
                use tauri_plugin_dialog::DialogExt;
                let name = files::save_name(&info);
                let app = self.app.clone();
                let dir = self.save_folder();
                let picked = tokio::task::spawn_blocking(move || {
                    app.dialog().file().set_file_name(&name).set_directory(dir).blocking_save_file()
                })
                .await?;
                match picked.and_then(|p| p.into_path().ok()) {
                    Some(p) => p,
                    None => return Ok(None),
                }
            }
        };
        if dest.is_dir() {
            bail!("choose a file name, not a folder");
        }
        let to = dest.clone();
        tokio::task::spawn_blocking(move || -> Result<()> {
            std::fs::copy(&path, &to)?;
            export::quarantine(&to)
        })
        .await??;
        Ok(Some(dest.display().to_string()))
    }

    /// Settings → General → "Save attachments to" (`attachments.saveFolder`), else Downloads.
    pub fn save_folder(&self) -> PathBuf {
        let set: Option<String> = self.get(KEY_SAVE_FOLDER);
        set.and_then(|s| folder_path(&s)).or_else(dirs::download_dir)
            .unwrap_or_else(|| dirs::home_dir().unwrap_or_default().join("Downloads"))
    }

    /// ⌘S / ⇧⌘S: each file into the save folder, never overwriting (`Invoice (1).pdf`).
    /// Files that can't be saved are reported by name; the others are saved.
    pub async fn save_to_folder(&self, file_ids: &[String]) -> Result<SavedFiles> {
        let dir = self.save_folder();
        let mut out = SavedFiles { folder: dir.display().to_string(), folder_name: folder_label(&dir), paths: vec![], failed: vec![] };
        for id in file_ids {
            let r = async {
                let info = self.file_info(id)?;
                let p = files::local_path(&self.files_root, &info).context("bad attachment id")?;
                self.check_reachable(&info, &p)?;
                let (info, src) = self.ensure(id).await?;
                let d = dir.clone();
                tokio::task::spawn_blocking(move || export::save_into(&d, &info, &src)).await?
            }
            .await;
            match r {
                Ok(p) => out.paths.push(p.display().to_string()),
                Err(e) => out.failed.push(FailedFile { file_id: id.clone(), error: e.to_string() }),
            }
        }
        Ok(out)
    }

    /// "Show in Finder" after a save: only paths inside the save folder.
    pub fn reveal(&self, path: &str) -> Result<()> {
        let p = PathBuf::from(path);
        let dir = self.save_folder();
        if !p.starts_with(&dir) || p.components().any(|c| matches!(c, std::path::Component::ParentDir)) {
            bail!("not a saved attachment");
        }
        tauri_plugin_opener::reveal_item_in_dir(&p).map_err(|e| anyhow::anyhow!("{e}"))
    }

    /// Quick Look over a set of files (§3.1), opened at `index`, in the system panel inside the
    /// app. Calling it again for the file that is showing closes the preview. Waits only for the
    /// current file's download; other files not on disk yet are left out of this preview (and
    /// asked for). `token` ties a waiting preview to the conversation that asked:
    /// `preview_close` (or a newer call) drops it, so nothing pops up after the owner moved on.
    /// Returns whether a preview is now showing. If the panel can't be shown, the file opens in
    /// its own app instead (false).
    pub async fn preview(&self, items: Vec<PreviewSource>, index: usize, token: String) -> Result<bool> {
        let Some(cur) = items.get(index).cloned() else { bail!("nothing to preview") };
        if self.quicklook.lock().as_deref() == Some(cur.key().as_str()) {
            self.preview_close();
            return Ok(false);
        }
        *self.preview_token.lock() = Some(token.clone());
        // The current file (downloading if needed), then every other one already local.
        let first = self.preview_path(&cur, true).await?;
        let mut entries: Vec<(String, Option<PathBuf>)> = Vec::with_capacity(items.len());
        let mut missing: Vec<(String, String)> = Vec::new();
        for (k, it) in items.iter().enumerate() {
            if k == index {
                entries.push((it.key(), Some(first.clone())));
                continue;
            }
            match self.preview_path(it, false).await {
                Ok(p) => entries.push((it.key(), Some(p))),
                // Not downloaded yet: ask for it, so it is in the next preview.
                Err(_) => {
                    entries.push((it.key(), None));
                    if let PreviewSource::File { id } = it
                        && let Ok(info) = self.file_info(id)
                    {
                        missing.push((info.account_id, info.message_id));
                    }
                }
            }
        }
        missing.sort();
        missing.dedup();
        for (acc, mid) in missing {
            let _ = self.engine.send(&acc, &OutPacket::NeedBodies { ids: vec![mid] });
        }
        if self.preview_token.lock().as_deref() != Some(token.as_str()) {
            return Ok(false); // cancelled while downloading
        }
        let set = quicklook::PanelSet::build(entries, index).context("nothing to preview")?;
        match self.show_panel(set).await {
            Ok(()) => Ok(true),
            Err(e) => {
                log::warn!("reading: Quick Look panel not shown ({e}); opening the file instead");
                #[cfg(debug_assertions)]
                if std::env::var_os("PEREGRINE_DEBUG_QL").is_some() {
                    return Ok(false); // the self-test never opens other apps
                }
                tauri_plugin_opener::open_path(&first, None::<&str>).map_err(|e| anyhow::anyhow!("{e}"))?;
                Ok(false)
            }
        }
    }

    /// Put `set` in the Quick Look panel (main thread) and wait until it is up.
    #[cfg(target_os = "macos")]
    async fn show_panel(&self, set: quicklook::PanelSet) -> Result<(), String> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        let showing = self.quicklook.clone();
        let app = self.app.clone();
        let key = set.current_key().to_string();
        let started = Instant::now();
        self.app
            .run_on_main_thread(move || {
                let mirror = showing.clone();
                let r = quicklook::show(set, move |ev| match ev {
                    quicklook::PanelEvent::Current(key) => {
                        log::debug!("reading: Quick Look current {key}");
                        *mirror.lock() = Some(key.clone());
                        let _ = app.emit("preview:current", serde_json::json!({ "key": key }));
                    }
                    quicklook::PanelEvent::Closed(key) => {
                        log::debug!("reading: Quick Look closed {key}");
                        *mirror.lock() = None;
                        let _ = app.emit("preview:closed", serde_json::json!({ "key": key }));
                    }
                });
                if r.is_ok() {
                    *showing.lock() = Some(key);
                }
                let _ = tx.send(r);
            })
            .map_err(|e| e.to_string())?;
        let r = rx.await.map_err(|_| "the main thread dropped the preview".to_string())?;
        log::debug!("reading: Quick Look panel up in {:?}", started.elapsed());
        r
    }

    #[cfg(not(target_os = "macos"))]
    async fn show_panel(&self, _set: quicklook::PanelSet) -> Result<(), String> {
        Err("Quick Look is macOS only".into())
    }

    /// Resolve one preview item to its read-only, quarantined cache copy (§3.4), never the
    /// engine's file. `wait`: download it if needed (the current item); otherwise only a file
    /// already on disk.
    async fn preview_path(&self, it: &PreviewSource, wait: bool) -> Result<PathBuf> {
        match it {
            PreviewSource::Path { key, path } => {
                let p = PathBuf::from(path);
                if !p.starts_with(&self.files_root) || !p.is_file() {
                    bail!("the attachment is not on disk");
                }
                let info = draft_file_info(key, &p)?;
                let root = self.cache_root();
                tokio::task::spawn_blocking(move || export::materialize(&root, &info, &p)).await?
            }
            PreviewSource::File { id } => {
                if wait {
                    return Ok(self.local_copy(id).await?.1);
                }
                let info = self.file_info(id)?;
                let src = files::local_path(&self.files_root, &info).context("bad attachment id")?;
                if !files::is_present(&src, &info) {
                    bail!("not downloaded");
                }
                let root = self.cache_root();
                tokio::task::spawn_blocking(move || export::materialize(&root, &info, &src)).await?
            }
        }
    }

    /// Debug builds: `PEREGRINE_DEBUG_QL=<file id>,<file id>,…` drives the real Quick Look path
    /// a few seconds after launch (open, the panel's own ← / →, Space, the toggle, close) and logs
    /// each step; `PEREGRINE_DEBUG_QL_SHOTS=<dir>` also captures the panel at each step.
    #[cfg(all(target_os = "macos", debug_assertions))]
    pub fn debug_quicklook_selftest(self: &Arc<Self>) {
        let Ok(ids) = std::env::var("PEREGRINE_DEBUG_QL") else { return };
        let shots = std::env::var_os("PEREGRINE_DEBUG_QL_SHOTS").map(PathBuf::from);
        let items: Vec<PreviewSource> = ids.split(',').filter(|s| !s.is_empty()).map(|id| PreviewSource::File { id: id.to_string() }).collect();
        let me = self.clone();
        tauri::async_runtime::spawn(async move {
            let app = me.app.clone();
            let pause = |ms| tokio::time::sleep(Duration::from_millis(ms));
            let main = |f: Box<dyn FnOnce() + Send>| {
                let _ = app.run_on_main_thread(f);
            };
            let showing = me.quicklook.clone();
            let shot = |name: &'static str| {
                let shots = shots.clone();
                let showing = showing.clone();
                let app = app.clone();
                async move {
                    let (tx, rx) = tokio::sync::oneshot::channel();
                    let _ = app.run_on_main_thread(move || {
                        let _ = tx.send(quicklook::debug_panel());
                    });
                    let p = rx.await.ok().flatten();
                    log::info!("qlselftest: {name}: panel {p:?}, showing {:?}", showing.lock().clone());
                    if let (Some(dir), Some((_, true))) = (shots, p) {
                        let _ = std::fs::create_dir_all(&dir);
                        let out = dir.join(format!("{name}.png"));
                        let (tx, rx) = tokio::sync::oneshot::channel();
                        let _ = app.run_on_main_thread(move || {
                            let _ = tx.send(quicklook::debug_capture(&out));
                        });
                        log::info!("qlselftest: {name}: capture {:?}", rx.await);
                    }
                }
            };
            let step: u64 = std::env::var("PEREGRINE_DEBUG_QL_STEP_MS").ok().and_then(|v| v.parse().ok()).unwrap_or(5000);
            pause(4000).await;
            main(Box::new(quicklook::debug_prepare));
            let n = items.len();
            log::info!("qlselftest: preview({n} items, index 1) -> {:?}", me.preview(items.clone(), 1, "q1".into()).await);
            pause(step).await;
            shot("1-open-index1").await;
            for (i, (code, ch, label)) in [(124u16, "\u{f703}", "2-right"), (124, "\u{f703}", "3-right"), (124, "\u{f703}", "4-right"), (124, "\u{f703}", "5-right-wrap"), (123, "\u{f702}", "6-left-wrap")].into_iter().enumerate() {
                let _ = i;
                main(Box::new(move || quicklook::debug_key(code, ch)));
                pause(step).await;
                shot(label).await;
            }
            main(Box::new(|| quicklook::debug_key(49, " ")));
            pause(1500).await;
            shot("7-after-space").await;
            log::info!("qlselftest: preview(index 3) -> {:?}", me.preview(items.clone(), 3, "q2".into()).await);
            pause(step).await;
            shot("8-media").await;
            log::info!("qlselftest: preview(index 3 again: toggle) -> {:?}", me.preview(items.clone(), 3, "q3".into()).await);
            pause(1500).await;
            shot("9-after-toggle").await;
            log::info!("qlselftest: preview(index 0) -> {:?}", me.preview(items.clone(), 0, "q4".into()).await);
            pause(2000).await;
            shot("10-png").await;
            main(Box::new(|| quicklook::debug_key(53, "\u{1b}")));
            pause(1500).await;
            shot("11-after-esc").await;
            log::info!("qlselftest: preview(index 2) -> {:?}", me.preview(items.clone(), 2, "q5".into()).await);
            pause(step).await;
            shot("12-jpeg").await;
            me.preview_close();
            pause(1500).await;
            shot("13-after-close").await;
            log::info!("qlselftest: done");
        });
    }

    /// Close Quick Look, and drop a preview still waiting on a download.
    pub fn preview_close(&self) {
        *self.preview_token.lock() = None;
        if self.quicklook.lock().is_none() {
            return;
        }
        #[cfg(target_os = "macos")]
        if let Err(e) = self.app.run_on_main_thread(quicklook::close) {
            log::warn!("reading: Quick Look not closed: {e}");
        }
    }

    // ---- READ-7 invitations -----------------------------------------------------------------

    /// Fill `invite` for every message whose body is downloaded and that carries a calendar
    /// file already on disk. Never asks the engine for anything; a parse is cached per file
    /// (`invite::Cache`). Conversations without a calendar file cost one scan of their file list.
    pub fn attach_invites(&self, d: &mut crate::types::ThreadDetail) {
        if !invite::Cache::wanted(d) {
            return;
        }
        if let Err(e) = self.db.with_conn(|c| {
            self.invites.attach(c, &self.files_root, d);
            Ok(())
        }) {
            log::debug!("reading: invitations: {e}");
        }
    }

    // ---- READ-6 -----------------------------------------------------------------------------

    /// The message's unsubscribe method, read from the mail DB (never from the UI).
    pub fn unsubscribe_of(&self, message_id: &str) -> Result<Option<crate::types::Unsubscribe>> {
        #[derive(serde::Deserialize, Default)]
        #[serde(default)]
        struct H {
            #[serde(rename = "hListUnsub")]
            u: Option<String>,
            #[serde(rename = "hListUnsubPost")]
            p: Option<String>,
        }
        let data: Option<String> = self
            .db
            .with_conn(|c| {
                use rusqlite::OptionalExtension;
                Ok(c.prepare_cached("SELECT data FROM Message WHERE id = ?1")?
                    .query_row([message_id], |r| r.get::<_, Option<String>>(0))
                    .optional()?
                    .flatten())
            })?
            .flatten();
        let h: H = data.as_deref().and_then(|d| serde_json::from_str(d).ok()).unwrap_or_default();
        Ok(h.u.as_deref().and_then(|u| unsub::pick(u, h.p.as_deref())))
    }

    // ---- NAV-7 / ACT-6 ----------------------------------------------------------------------

    pub fn listen(self: &Arc<Self>, app: &AppHandle) {
        let me = self.clone();
        app.listen_any(crate::engine::EVENT_MAIL_CHANGED, move |e| {
            let Ok(ev) = serde_json::from_str::<MailChangedEvent>(e.payload()) else { return };
            if ev.message_ids.is_empty() {
                return;
            }
            // READ-3: your newly sent mail counts towards "frequent correspondents".
            me.trust_changed(&ev.message_ids);
            let me = me.clone();
            tauri::async_runtime::spawn_blocking(move || {
                if let Err(e) = me.on_mail_changed(&ev) {
                    log::warn!("reading: new-mail handling: {e:#}");
                }
            });
        });
        let me = self.clone();
        app.listen_any(crate::engine::EVENT_ACCOUNT_STATE, move |e| {
            let Ok(ev) = serde_json::from_str::<AccountStateEvent>(e.payload()) else { return };
            if ev.state == SyncState::Idle {
                me.ready.lock().insert(ev.account_id);
            }
        });
    }

    fn me_set(&self) -> HashSet<String> {
        let mut s: HashSet<String> = self.accounts.list().into_iter().map(|a| a.email.trim().to_lowercase()).collect();
        if let Ok(ids) = self.appdb.identity_list(None) {
            s.extend(ids.into_iter().map(|i| i.email.trim().to_lowercase()));
        }
        s
    }

    fn on_mail_changed(&self, ev: &MailChangedEvent) -> Result<()> {
        let fresh: Vec<String> = {
            let seen = self.seen.lock();
            ev.message_ids.iter().filter(|id| !seen.contains(*id)).cloned().collect()
        };
        if fresh.is_empty() {
            return Ok(());
        }
        let Some(cands) = self.db.with_conn(|c| notify::candidates(c, &ev.account_id, &fresh))? else { return Ok(()) };
        if cands.is_empty() {
            return Ok(());
        }
        let muted: HashMap<String, i64> = self
            .muted()
            .into_iter()
            .filter(|m| m.account_id == ev.account_id)
            .map(|m| (m.thread_id, m.muted_at))
            .collect();
        let enabled = self.get::<bool>(KEY_NOTIFY_ENABLED).unwrap_or(true);
        let wanted: Vec<String> = self.get(KEY_NOTIFY_SPLITS).unwrap_or_else(default_notify_splits);
        let account_ready = self.ready.lock().contains(&ev.account_id);
        let me = self.me_set();
        let threads: HashSet<String> = cands.iter().map(|c| c.thread_id.clone()).collect();
        let in_inbox: HashMap<String, bool> = self
            .db
            .with_conn(|c| {
                threads
                    .iter()
                    .map(|t| Ok((t.clone(), notify::thread_in_inbox(c, &ev.account_id, t)?)))
                    .collect::<Result<HashMap<_, _>>>()
            })?
            .unwrap_or_default();
        let may_notify = enabled && account_ready && !wanted.is_empty();
        let split_of = if may_notify { self.splits.splits_of(&self.db, &threads).unwrap_or_default() } else { HashMap::new() };

        let mut to_notify = Vec::new();
        let mut to_archive: HashSet<String> = HashSet::new();
        for m in &cands {
            let cx = notify::Ctx {
                enabled,
                started_at: self.started_at,
                account_ready,
                me: &me,
                muted_at: muted.get(&m.thread_id).copied(),
                in_inbox: in_inbox.get(&m.thread_id).copied().unwrap_or(false),
                split: split_of.get(&m.thread_id).map(|(a, b)| (a.as_str(), b.as_str())),
                notify_splits: &wanted,
            };
            match notify::decide(m, &cx) {
                notify::Decision::Notify => to_notify.push(m),
                notify::Decision::MuteArchive => {
                    to_archive.insert(m.thread_id.clone());
                }
                notify::Decision::Ignore => {}
            }
        }
        {
            // Remember only messages that exist now (a body delta of the same message later
            // must not notify twice).
            let mut seen = self.seen.lock();
            if seen.len() > SEEN_CAP {
                seen.clear();
            }
            seen.extend(cands.iter().map(|c| c.id.clone()));
        }
        for t in to_archive {
            self.archive_muted(&ev.account_id, &t);
        }
        if let Some((title, body)) = notify::render(&to_notify) {
            // One message: Mark Done / Mark Read / Reply, and a click opens it. A summary of
            // several: a click opens the app.
            let target = match to_notify.as_slice() {
                [m] => Some(crate::native::notify::Target { account_id: ev.account_id.clone(), thread_id: m.thread_id.clone() }),
                _ => None,
            };
            let (app, db, engine) = (self.app.clone(), self.db.clone(), self.engine.clone());
            let shown = crate::native::notify::show(&self.app, &self.app.config().identifier, &title, &body, target, move |t, act| {
                notification_action(&app, &db, &engine, t, act)
            });
            if !shown {
                use tauri_plugin_notification::NotificationExt;
                if let Err(e) = self.app.notification().builder().title(title).body(body).show() {
                    log::warn!("reading: notification: {e}");
                }
            }
        }
        Ok(())
    }

    fn archive_muted(&self, aid: &str, thread_id: &str) {
        archive_thread(&self.db, &self.engine, aid, thread_id);
    }
}

/// NAV-7 notification actions (native::notify): run on the notification's thread.
fn notification_action(app: &AppHandle, db: &Db, engine: &Supervisor, t: Option<crate::native::notify::Target>, act: crate::native::notify::Act) {
    use crate::native::notify::Act;
    use crate::native::{Intent, deliver, show_main};
    match (act, t) {
        (Act::Open, Some(t)) => deliver(app, Intent::OpenThread { thread_id: t.thread_id }),
        (Act::Open, None) => show_main(app),
        (Act::Reply, Some(t)) => deliver(app, Intent::Reply { thread_id: t.thread_id }),
        (Act::MarkDone, Some(t)) => archive_thread(db, engine, &t.account_id, &t.thread_id),
        (Act::MarkRead, Some(t)) => {
            let task = crate::engine::protocol::Task::new(
                &t.account_id,
                crate::engine::protocol::TaskKind::ChangeUnreadTask { target: crate::engine::protocol::TaskTarget::Threads(vec![t.thread_id]), unread: false },
            );
            if let Err(e) = engine.send(&t.account_id, &OutPacket::QueueTask { task }) {
                log::warn!("reading: mark read from a notification: {e:#}");
            }
        }
        (_, None) => {}
    }
}

/// Take a thread out of the inbox (Gmail: remove the inbox label; Microsoft 365: move to
/// Archive): ACT-6 muting and the notification's Mark Done.
fn archive_thread(db: &Db, engine: &Supervisor, aid: &str, thread_id: &str) {
    {
        let task = db.with_conn(|c| {
            Ok(notify::archive_task(aid, thread_id, notify::category(c, aid, "inbox")?, notify::category(c, aid, "archive")?))
        });
        match task {
            Ok(Some(Some(task))) => {
                if let Err(e) = engine.send(aid, &OutPacket::QueueTask { task }) {
                    log::warn!("reading: thread not archived: {e:#}");
                }
            }
            Ok(_) => log::info!("reading: thread {thread_id}: no inbox/archive category"),
            Err(e) => log::warn!("reading: archive lookup: {e:#}"),
        }
    }
}

/// A cache identity for a draft attachment (`draft/attachment` key): a plain id the cache path
/// accepts and the file's own name.
fn draft_file_info(key: &str, path: &Path) -> Result<files::FileInfo> {
    let id: String = key.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' }).collect();
    let filename = path.file_name().context("bad attachment path")?.to_string_lossy().into_owned();
    let size = std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    Ok(files::FileInfo {
        id: format!("draft_{id}"),
        account_id: String::new(),
        message_id: String::new(),
        filename,
        local_filename: None,
        size,
        content_type: String::new(),
    })
}

#[cfg(test)]
mod draft_preview_tests {
    use super::*;

    #[test]
    fn draft_copy_identity_is_a_plain_id_with_the_files_name() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("Q3 report.xlsx");
        std::fs::write(&p, b"12345").unwrap();
        let info = draft_file_info("d1/../a:b", &p).unwrap();
        assert_eq!(info.id, "draft_d1____a_b");
        assert_eq!(info.filename, "Q3 report.xlsx");
        assert_eq!(info.size, 5);
        // The copy lands under the cache, never next to the draft's own file.
        let cache = dir.path().join("cache");
        let copy = export::materialize(&cache, &info, &p).unwrap();
        assert!(copy.starts_with(&cache));
        assert_eq!(copy.file_name().unwrap(), "Q3 report.xlsx");
    }
}
