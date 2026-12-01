//! Reading-side features (PRD READ-3/4/6, NAV-7, ACT-6, CMP-11). Contract and settings keys:
//! docs/m1-design.md "Reading".
//!
//! - READ-3: `RemotePolicy` for `thread_get` (+ `images` proxy, `sanitize::RenderOpts`).
//! - READ-4: `files` (ensure / open / save / Quick Look / inline data URLs).
//! - READ-6: `unsub` (method choice + RFC 8058 POST).
//! - READ-7: `invite` (calendar invitations, read-only; `Reading::attach_invites`).
//! - NAV-7 / ACT-6: `notify` (decisions) + `Reading::on_mail_changed` (side effects).
//! - CMP-11: snippets in `compose.snippets`.

pub mod commands;
pub mod files;
pub mod images;
pub mod invite;
pub mod net;
pub mod notify;
pub mod unsub;
#[cfg(test)]
mod invite_tests;
#[cfg(test)]
mod net_tests;
#[cfg(test)]
mod tests;

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use parking_lot::Mutex;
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
pub const KEY_MUTED_THREADS: &str = "reading.mutedThreads";
pub const KEY_NOTIFY_ENABLED: &str = "notify.enabled";
pub const KEY_NOTIFY_SPLITS: &str = "notify.splits";
pub const KEY_SNIPPETS: &str = "compose.snippets";
pub const EVENT_FILE_PROGRESS: &str = "file:progress";

/// How long `file_ensure` waits for the engine to write a file.
const ENSURE_TIMEOUT: Duration = Duration::from_secs(90);
/// Message ids remembered for de-duplicating notifications / mute archives.
const SEEN_CAP: usize = 20_000;
/// Parsed invitations remembered (READ-7), keyed by file id.
const INVITE_CACHE_CAP: usize = 512;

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
    /// Running `qlmanage -p` (file id, child).
    quicklook: Mutex<Option<(String, std::process::Child)>>,
    /// Files being fetched (one waiter per file).
    inflight: Mutex<HashSet<String>>,
    /// READ-7: parsed invitation per calendar file id (None = present but unparseable).
    invites: Mutex<HashMap<String, Option<crate::types::InviteView>>>,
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
            quicklook: Mutex::new(None),
            inflight: Mutex::new(HashSet::new()),
            invites: Mutex::new(HashMap::new()),
        })
    }

    // ---- settings ---------------------------------------------------------------------------

    fn get<T: serde::de::DeserializeOwned>(&self, key: &str) -> Option<T> {
        self.appdb.setting_get(key).unwrap_or_else(|e| {
            log::warn!("reading: setting {key}: {e}");
            None
        })
    }

    /// READ-3 policy for one `thread_get` call.
    pub fn remote_policy(&self, load_remote: Vec<String>) -> RemotePolicy {
        let all = self.get::<String>(KEY_REMOTE_IMAGES).is_some_and(|v| v.eq_ignore_ascii_case("allow"));
        let senders: Vec<String> = self.get(KEY_IMAGE_ALLOW_SENDERS).unwrap_or_default();
        RemotePolicy {
            all,
            senders: senders.into_iter().map(|s| s.trim().to_ascii_lowercase()).filter(|s| !s.is_empty()).collect(),
            messages: load_remote.into_iter().collect(),
        }
    }

    pub fn image_allow_sender(&self, email: &str, allow: bool) -> Result<Vec<String>> {
        let email = email.trim().to_ascii_lowercase();
        if !email.contains('@') {
            bail!("not an address: {email}");
        }
        let mut list: Vec<String> = self.get(KEY_IMAGE_ALLOW_SENDERS).unwrap_or_default();
        list.retain(|s| !s.eq_ignore_ascii_case(&email));
        if allow {
            list.push(email);
        }
        list.sort();
        self.appdb.setting_set(KEY_IMAGE_ALLOW_SENDERS, &list)?;
        Ok(list)
    }

    pub fn muted(&self) -> Vec<MutedThread> {
        self.get(KEY_MUTED_THREADS).unwrap_or_default()
    }

    pub fn set_muted(&self, account_id: &str, thread_ids: &[String], muted: bool) -> Result<Vec<MutedThread>> {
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

    pub async fn open(&self, file_id: &str) -> Result<()> {
        let (_, path) = self.ensure(file_id).await?;
        tauri_plugin_opener::open_path(&path, None::<&str>).map_err(|e| anyhow::anyhow!("{e}"))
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
                let picked = tokio::task::spawn_blocking(move || {
                    let mut b = app.dialog().file().set_file_name(&name);
                    if let Some(dl) = dirs::download_dir() {
                        b = b.set_directory(dl);
                    }
                    b.blocking_save_file()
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
        tokio::task::spawn_blocking(move || std::fs::copy(&path, &to)).await??;
        Ok(Some(dest.display().to_string()))
    }

    /// Quick Look (macOS `qlmanage -p`). A second call for the same file closes the preview.
    /// Returns whether a preview is now showing.
    pub async fn quicklook(&self, file_id: &str) -> Result<bool> {
        {
            let mut cur = self.quicklook.lock();
            if let Some((id, mut child)) = cur.take() {
                let running = matches!(child.try_wait(), Ok(None));
                let _ = child.kill();
                let _ = child.wait();
                if running && id == file_id {
                    return Ok(false);
                }
            }
        }
        let (_, path) = self.ensure(file_id).await?;
        if !cfg!(target_os = "macos") {
            self.open(file_id).await?;
            return Ok(false);
        }
        let child = std::process::Command::new("/usr/bin/qlmanage")
            .arg("-p")
            .arg(&path)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .context("Quick Look is not available")?;
        *self.quicklook.lock() = Some((file_id.to_string(), child));
        Ok(true)
    }

    // ---- READ-7 invitations -----------------------------------------------------------------

    /// Fill `invite` for every message whose body is downloaded and that carries a calendar
    /// file already on disk. Never asks the engine for anything; a parse is cached per file.
    pub fn attach_invites(&self, d: &mut crate::types::ThreadDetail) {
        for m in &mut d.messages {
            if m.body_html.is_none() {
                continue;
            }
            let cal: Vec<crate::types::FileRef> =
                m.files.iter().filter(|f| invite::is_calendar(&f.content_type, &f.filename)).cloned().collect();
            let Some(first) = cal.first() else { continue };
            if let Some(hit) = self.invites.lock().get(&first.id) {
                m.reading.invite = hit.clone();
                continue;
            }
            let parsed = self.db.with_conn(|c| Ok(invite::for_message(c, &self.files_root, &cal))).ok().flatten().flatten();
            // Cache only once the file is on disk (a later body fetch may still write it).
            let on_disk = parsed.is_some()
                || self
                    .db
                    .with_conn(|c| files::lookup(c, &first.id))
                    .ok()
                    .flatten()
                    .flatten()
                    .and_then(|i| files::local_path(&self.files_root, &i).map(|p| files::is_present(&p, &i)))
                    .unwrap_or(false);
            if on_disk {
                let mut cache = self.invites.lock();
                if cache.len() >= INVITE_CACHE_CAP {
                    cache.clear();
                }
                cache.insert(first.id.clone(), parsed.clone());
            }
            m.reading.invite = parsed;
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
            use tauri_plugin_notification::NotificationExt;
            if let Err(e) = self.app.notification().builder().title(title).body(body).show() {
                log::warn!("reading: notification: {e}");
            }
        }
        Ok(())
    }

    fn archive_muted(&self, aid: &str, thread_id: &str) {
        let task = self.db.with_conn(|c| {
            Ok(notify::archive_task(aid, thread_id, notify::category(c, aid, "inbox")?, notify::category(c, aid, "archive")?))
        });
        match task {
            Ok(Some(Some(task))) => {
                if let Err(e) = self.engine.send(aid, &OutPacket::QueueTask { task }) {
                    log::warn!("reading: muted thread not archived: {e:#}");
                }
            }
            Ok(_) => log::info!("reading: muted thread {thread_id}: no inbox/archive category"),
            Err(e) => log::warn!("reading: muted thread lookup: {e:#}"),
        }
    }
}
