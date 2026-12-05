//! Gmail signature import into the signature library (Settings › Compose, ⋯ › "Import from
//! Gmail"; docs/m1-design.md "Signature library").
//!
//! `GET gmail/v1/users/me/settings/sendAs` (scope https://mail.google.com/, already granted at
//! sign-in) lists the mailbox's send-as addresses with their signature HTML. For each entry
//! with a signature: one library entry "Gmail · <address>" (source `gmail:<address>`,
//! sanitised like any signature, `settings::clean_signature`; hosted image URLs stay links)
//! is added or updated, and assigned to that identity only when the identity never had a
//! signature choice (the user's choice, "none" included, is never reassigned). A verified
//! send-as address with no identity yet becomes an alias identity. A manual entry with the
//! same HTML (e.g. moved into the library by migration 5) is adopted instead of copied.
//!
//! Local edits win over an automatic import: per address the hash of the entry as last
//! imported is stored, and an automatic import only replaces an entry that still equals it.
//! Otherwise the local one is kept and the status records that Gmail's differs. A manual
//! refresh with `overwrite` replaces it (the UI confirms first). An imported entry deleted
//! here stays deleted (the import record is a tombstone), as does a removed alias.
//!
//! When: in the background right after a Google sign-in adds an account, once at launch for
//! Google accounts never imported (a few seconds after launch, off the main thread), and on
//! demand (`signatures_import`). Nothing here blocks compose, open or any UI interaction:
//! everything is async, results are stored in the app DB, and progress reaches an open
//! Settings panel as `signatures:import` events. Failures of automatic imports are logged
//! (warn) and shown as status, never as a modal.
//!
//! Per-account state (not a user setting, not in settings.json): app DB `settings` row
//! `gmailSignatureImport:<accountId>`.

pub mod commands;
#[cfg(test)]
mod tests;
pub mod token;

use std::collections::{BTreeMap, HashSet};
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::accounts::AccountStore;
use crate::appdb::{AppDb, NewIdentity, Signature, SOURCE_GMAIL_PREFIX, SOURCE_MANUAL, now_unix};
use crate::settings::{Settings, clean_signature};
use crate::types::Provider;
use token::{GoogleCreds, TokenCache};

pub const EVENT_SIGNATURES_IMPORT: &str = "signatures:import";
pub const SEND_AS_URL: &str = "https://gmail.googleapis.com/gmail/v1/users/me/settings/sendAs";
/// How long after launch the "never imported" accounts are imported.
pub const LAUNCH_DELAY: Duration = Duration::from_secs(6);
/// How long after a sign-in the new account is imported (its first inbox paint goes first).
pub const SIGN_IN_DELAY: Duration = Duration::from_secs(3);
const STATE_PREFIX: &str = "gmailSignatureImport:";
use crate::settings::MAX_SIGNATURE;

pub const GMAIL_API_DISABLED: &str =
    "Enable the Gmail API in your Google Cloud project (APIs & Services → Library → Gmail API), then import again.";

pub fn state_key(account_id: &str) -> String {
    format!("{STATE_PREFIX}{account_id}")
}

// ------------------------------------------------------------------ errors

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ImportError {
    pub code: String,
    pub message: String,
}

impl ImportError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self { code: code.into(), message: message.into() }
    }
    pub fn offline() -> Self {
        Self::new("offline", "Offline: couldn't reach Gmail. Import again when you're back online.")
    }
    pub fn token_refused() -> Self {
        Self::new(
            "token-refused",
            "Google refused this account's sign-in. Re-authenticate it in Settings → Accounts, then import again.",
        )
    }
}

impl From<ImportError> for crate::types::CmdError {
    fn from(e: ImportError) -> Self {
        crate::types::CmdError::new(e.code, e.message)
    }
}

// ------------------------------------------------------------------ seams

pub struct HttpResponse {
    pub status: u16,
    pub body: String,
}

#[derive(Debug)]
pub enum NetError {
    /// Could not connect, or timed out.
    Offline,
    Other(String),
}

pub type HttpFuture = Pin<Box<dyn Future<Output = Result<HttpResponse, NetError>> + Send>>;

/// The two requests this module makes (tests: a fake).
pub trait Http: Send + Sync {
    fn post_form(&self, url: &str, form: Vec<(String, String)>) -> HttpFuture;
    fn get_bearer(&self, url: &str, bearer: &str) -> HttpFuture;
}

/// reqwest with short timeouts and no redirects (a redirect must never carry the bearer token).
pub struct ReqwestHttp(reqwest::Client);

impl ReqwestHttp {
    pub fn new() -> Self {
        Self(
            reqwest::Client::builder()
                .connect_timeout(Duration::from_secs(5))
                .timeout(Duration::from_secs(15))
                .redirect(reqwest::redirect::Policy::none())
                .user_agent("Peregrine")
                .build()
                .expect("reqwest client"),
        )
    }
}

fn net_error(e: reqwest::Error) -> NetError {
    let e = e.without_url();
    if e.is_connect() || e.is_timeout() { NetError::Offline } else { NetError::Other(e.to_string()) }
}

async fn read(r: Result<reqwest::Response, reqwest::Error>) -> Result<HttpResponse, NetError> {
    let r = r.map_err(net_error)?;
    let status = r.status().as_u16();
    let body = r.text().await.map_err(net_error)?;
    Ok(HttpResponse { status, body })
}

impl Http for ReqwestHttp {
    fn post_form(&self, url: &str, form: Vec<(String, String)>) -> HttpFuture {
        let req = self.0.post(url).form(&form);
        Box::pin(async move { read(req.send().await).await })
    }
    fn get_bearer(&self, url: &str, bearer: &str) -> HttpFuture {
        let req = self.0.get(url).bearer_auth(bearer);
        Box::pin(async move { read(req.send().await).await })
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct GoogleAccount {
    pub id: String,
    pub email: String,
    pub display_name: String,
}

/// Google accounts and their credentials (Keychain + oauth-clients.json; tests: a fake).
/// Both may block (Keychain): called off the async workers.
pub trait AccountSource: Send + Sync {
    fn google_accounts(&self) -> Vec<GoogleAccount>;
    fn credentials(&self, account_id: &str) -> Result<GoogleCreds, ImportError>;
}

pub struct StoreSource(pub Arc<AccountStore>);

impl AccountSource for StoreSource {
    fn google_accounts(&self) -> Vec<GoogleAccount> {
        self.0
            .active()
            .into_iter()
            .filter(|a| a.provider == Provider::Google)
            .map(|a| GoogleAccount { id: a.id, email: a.email, display_name: a.display_name })
            .collect()
    }

    fn credentials(&self, account_id: &str) -> Result<GoogleCreds, ImportError> {
        let rec = self
            .0
            .get(account_id)
            .filter(|r| r.provider == Provider::Google)
            .ok_or_else(|| ImportError::new("not-found", format!("No Google account {account_id}")))?;
        let cfg = crate::oauth::config::load();
        let client_id = rec
            .client_id
            .clone()
            .or_else(|| cfg.google_client_id.clone())
            .ok_or_else(|| ImportError::new("oauth-config-missing", "Set the Google OAuth client ID in Settings → Accounts."))?;
        let client_secret = crate::keychain::google_client_secret(&client_id, cfg.google_client_id.as_deref())
            .map_err(|_| ImportError::new("keychain", "Could not read the Google client secret from the Keychain."))?
            .ok_or_else(|| {
                ImportError::new("oauth-config-missing", "Set the Google OAuth client secret in Settings → Accounts.")
            })?;
        let refresh_token = self
            .0
            .refresh_token(account_id)
            .map_err(|_| ImportError::new("keychain", "Could not read this account's sign-in from the Keychain."))?
            .filter(|t| !t.is_empty())
            .ok_or_else(ImportError::token_refused)?;
        Ok(GoogleCreds { client_id, client_secret, refresh_token })
    }
}

/// Where status updates go (Tauri: `signatures:import`).
pub trait ImportEvents: Send + Sync {
    fn status(&self, s: &ImportStatus);
}

pub struct TauriImportEvents(pub tauri::AppHandle);

impl ImportEvents for TauriImportEvents {
    fn status(&self, s: &ImportStatus) {
        use tauri::Emitter;
        if let Err(e) = self.0.emit(EVENT_SIGNATURES_IMPORT, s) {
            log::warn!("emit {EVENT_SIGNATURES_IMPORT}: {e}");
        }
    }
}

// ------------------------------------------------------------------ Gmail

#[derive(Debug, Clone, PartialEq, Default)]
pub struct SendAs {
    pub email: String,
    pub display_name: String,
    pub signature: String,
    pub is_primary: bool,
    pub is_default: bool,
    pub verified: bool,
}

/// `{"sendAs": [...]}` → entries (missing fields are empty / false).
pub fn parse_send_as(body: &str) -> Result<Vec<SendAs>, ImportError> {
    let v: Value = serde_json::from_str(body)
        .map_err(|_| ImportError::new("bad-response", "Gmail returned an unreadable answer. Try importing again later."))?;
    let s = |e: &Value, k: &str| e.get(k).and_then(Value::as_str).unwrap_or("").trim().to_string();
    let b = |e: &Value, k: &str| e.get(k).and_then(Value::as_bool).unwrap_or(false);
    Ok(v.get("sendAs")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|e| {
                    let email = s(e, "sendAsEmail");
                    if !email.contains('@') {
                        return None;
                    }
                    let is_primary = b(e, "isPrimary");
                    Some(SendAs {
                        email,
                        display_name: s(e, "displayName"),
                        signature: e.get("signature").and_then(Value::as_str).unwrap_or("").to_string(),
                        is_primary,
                        is_default: b(e, "isDefault"),
                        verified: is_primary || s(e, "verificationStatus") == "accepted",
                    })
                })
                .collect()
        })
        .unwrap_or_default())
}

/// A non-success answer from the Gmail API → a user-facing error.
pub fn gmail_error(status: u16, body: &str) -> ImportError {
    let v: Value = serde_json::from_str(body).unwrap_or(Value::Null);
    let err = v.get("error").cloned().unwrap_or(Value::Null);
    let reasons: Vec<String> = err
        .get("errors")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|e| e.get("reason").and_then(Value::as_str).map(String::from))
        .chain(
            err.get("details")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(|d| d.get("reason").and_then(Value::as_str).map(String::from)),
        )
        .chain(err.get("status").and_then(Value::as_str).map(String::from))
        .collect();
    let has = |r: &str| reasons.iter().any(|x| x == r) || body.contains(r);
    match status {
        403 if has("accessNotConfigured") || has("SERVICE_DISABLED") => ImportError::new("gmail-api-disabled", GMAIL_API_DISABLED),
        403 if has("insufficientPermissions") || has("ACCESS_TOKEN_SCOPE_INSUFFICIENT") => ImportError::new(
            "scope-missing",
            "This account's sign-in doesn't include full Gmail access. Re-authenticate it in Settings → Accounts, then import again.",
        ),
        401 => ImportError::token_refused(),
        429 | 500..=599 => ImportError::new("busy", format!("Gmail is busy (HTTP {status}). Import again in a minute.")),
        _ => {
            let msg = err.get("message").and_then(Value::as_str).unwrap_or("").trim();
            let msg: String = msg.chars().take(200).collect();
            ImportError::new(
                "gmail",
                if msg.is_empty() { format!("Gmail refused the request (HTTP {status}).") } else { format!("Gmail refused the request (HTTP {status}): {msg}") },
            )
        }
    }
}

// ------------------------------------------------------------------ state

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IdentityImport {
    /// Hash of the signature as last imported (sanitised).
    pub hash: String,
    /// The last import kept a locally edited signature that differs from Gmail's.
    #[serde(default)]
    pub gmail_differs: bool,
    /// Imported into the signature library (records from before it describe the identity's
    /// own signature). With no `gmail:<address>` entry left, the entry was deleted here.
    #[serde(default)]
    pub library: bool,
}

/// Library source of an address's Gmail entry.
pub fn source_of(email: &str) -> String {
    format!("{SOURCE_GMAIL_PREFIX}{}", email.to_ascii_lowercase())
}

/// Library name of an address's Gmail entry.
pub fn entry_name(email: &str) -> String {
    format!("Gmail · {}", email.to_ascii_lowercase())
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredState {
    pub last_imported_at: Option<i64>,
    pub last_attempt_at: Option<i64>,
    pub error: Option<ImportErrorView>,
    /// Lowercased identity address → last import.
    #[serde(default)]
    pub identities: BTreeMap<String, IdentityImport>,
    #[serde(default)]
    pub updated: usize,
    #[serde(default)]
    pub created: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ImportErrorView {
    pub code: String,
    pub message: String,
}

/// What Settings › Compose shows per Google account.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportStatus {
    pub account_id: String,
    /// `never` | `running` | `ok` | `error`
    pub state: &'static str,
    pub last_imported_at: Option<i64>,
    pub last_attempt_at: Option<i64>,
    pub error: Option<ImportErrorView>,
    /// Addresses whose Gmail entry was edited here since the last import (a manual refresh
    /// would replace them: the UI confirms first).
    pub edited_locally: Vec<String>,
    /// Addresses where the last import kept the local entry although Gmail's differs.
    pub gmail_differs: Vec<String>,
    /// Library entries added or changed / aliases added by the last successful import.
    pub updated: usize,
    pub created: usize,
}

pub fn sig_hash(html: &str) -> String {
    let h = Sha256::digest(html.trim().as_bytes());
    h[..16].iter().map(|b| format!("{b:02x}")).collect()
}

fn load_state(appdb: &AppDb, account_id: &str) -> StoredState {
    appdb.setting_get::<StoredState>(&state_key(account_id)).ok().flatten().unwrap_or_default()
}

fn save_state(appdb: &AppDb, account_id: &str, st: &StoredState) {
    if let Err(e) = appdb.setting_set(&state_key(account_id), st) {
        log::warn!("gmail signatures: could not store the import state of {account_id}: {e}");
    }
}

/// The manual entry migration 5 made from a pre-library import whose hash is `hash`: the
/// identity's own entry first, else any manual entry with that HTML. An entry edited since
/// the upgrade has another hash and is left alone (the local edit wins; Gmail's is added).
fn migrated_entry(appdb: &AppDb, ident: &crate::appdb::Identity, hash: &str) -> Result<Option<Signature>, crate::appdb::AppDbError> {
    let manual = |s: &Signature| s.source == SOURCE_MANUAL && sig_hash(&s.html) == hash;
    if let Some(id) = &ident.signature_id {
        if let Ok(s) = appdb.signature_get(id) {
            if manual(&s) {
                return Ok(Some(s));
            }
        }
    }
    Ok(appdb.signature_list()?.into_iter().find(|s| manual(s)))
}

/// Local entry differs from what was last imported. Used by `apply` for every Gmail entry.
fn edited_locally(local: &str, last: Option<&IdentityImport>) -> bool {
    match last {
        Some(l) => sig_hash(local) != l.hash,
        None => !local.trim().is_empty(),
    }
}

// ------------------------------------------------------------------ apply

#[derive(Debug, Clone, Default, PartialEq)]
pub struct ApplyReport {
    /// Library entries added or replaced.
    pub updated: Vec<String>,
    /// Alias identities added.
    pub created: Vec<String>,
    /// Kept the local entry (edited here); Gmail's differs.
    pub kept_local: Vec<String>,
    pub skipped: Vec<String>,
    /// Identities given their Gmail entry (they had no signature choice).
    pub assigned: Vec<String>,
}

/// Write Gmail's send-as entries into the signature library and the account's identities
/// (see the module doc for the overwrite rules). Updates `st.identities`. Synchronous: local
/// DB only.
pub fn apply(
    appdb: &AppDb,
    settings: &Settings,
    account: &GoogleAccount,
    entries: &[SendAs],
    overwrite: bool,
    st: &mut StoredState,
) -> Result<ApplyReport, ImportError> {
    let db_err = |e: crate::appdb::AppDbError| ImportError::new("app-db", format!("Could not update signatures: {e}"));
    // The account's own identity may not be seeded yet (import right after sign-in).
    appdb
        .identity_seed(NewIdentity {
            account_id: account.id.clone(),
            email: account.email.clone(),
            name: account.display_name.clone(),
            signature_html: String::new(),
            is_default: true,
        })
        .map_err(db_err)?;
    let mut report = ApplyReport::default();
    for e in entries {
        let key = e.email.to_ascii_lowercase();
        let gmail = clean_signature(&e.signature);
        if gmail.len() > MAX_SIGNATURE {
            log::warn!("gmail signatures: the signature of {} is over 100 KB; not imported", e.email);
            report.skipped.push(e.email.clone());
            continue;
        }
        let gmail_hash = sig_hash(&gmail);
        let last = st.identities.get(&key).cloned();

        // The identity: existing, or a verified send-as address becomes an alias.
        let existing = appdb.identity_list(Some(&account.id)).map_err(db_err)?;
        let ident = match existing.into_iter().find(|i| i.email.eq_ignore_ascii_case(&e.email)) {
            Some(i) => Some(i),
            // Imported before and removed here since: the user doesn't want it in the From
            // switcher. The import record stays as a tombstone; adding it by hand brings it back.
            None if last.is_some() => None,
            None if e.verified => {
                let name = if e.display_name.is_empty() { account.display_name.as_str() } else { e.display_name.as_str() };
                match settings.identity_save(None, &account.id, &e.email, name, None) {
                    Ok(i) => {
                        report.created.push(i.email.clone());
                        Some(i)
                    }
                    Err(err) => {
                        log::warn!("gmail signatures: alias {} not added: {err}", e.email);
                        None
                    }
                }
            }
            None => None, // not verified in Gmail: can't send as it
        };
        // No identity (unverified, or removed here): nothing to import for it.
        let Some(ident) = ident else {
            report.skipped.push(e.email.clone());
            continue;
        };

        // The library entry.
        let source = source_of(&e.email);
        let mut entry = appdb.signature_by_source(&source).map_err(db_err)?;
        if entry.is_none() {
            if last.as_ref().is_some_and(|l| l.library) {
                // Imported into the library before and deleted here: stays deleted.
                report.skipped.push(key.clone());
                continue;
            }
            // Imported before the library existed: migration 5 turned that import into a
            // manual entry (the old record's hash is its HTML). Adopt it, with the old record,
            // so the rules below update it to Gmail's current signature like before.
            if let Some(l) = last.as_ref().filter(|l| !l.library && !l.hash.is_empty()) {
                if let Some(m) = migrated_entry(appdb, &ident, &l.hash).map_err(db_err)? {
                    let rename = (m.name.eq_ignore_ascii_case(&e.email)).then(|| entry_name(&e.email));
                    entry = Some(appdb.signature_set_source(&m.id, &source, rename.as_deref()).map_err(db_err)?);
                    st.identities.insert(key.clone(), IdentityImport { hash: l.hash.clone(), gmail_differs: false, library: true });
                }
            }
        }
        if entry.is_none() {
            if gmail.trim().is_empty() {
                // Nothing to save; remember the address (alias tombstone).
                st.identities.entry(key).or_insert(IdentityImport { hash: String::new(), gmail_differs: false, library: false });
                continue;
            }
            entry = Some(match appdb.signature_manual_with_html(&gmail).map_err(db_err)? {
                // Already saved by hand or by migration 5: adopt it rather than add a copy.
                Some(m) => {
                    let rename = (m.name.eq_ignore_ascii_case(&e.email)).then(|| entry_name(&e.email));
                    appdb.signature_set_source(&m.id, &source, rename.as_deref()).map_err(db_err)?
                }
                None => {
                    let s = appdb.signature_add(&entry_name(&e.email), &gmail, &source).map_err(db_err)?;
                    report.updated.push(key.clone());
                    s
                }
            });
            st.identities.insert(key.clone(), IdentityImport { hash: gmail_hash.clone(), gmail_differs: false, library: true });
        }
        let entry = entry.expect("set above");
        let rec = st.identities.get(&key).cloned().filter(|l| l.library);
        if sig_hash(&entry.html) == gmail_hash {
            st.identities.insert(key.clone(), IdentityImport { hash: gmail_hash, gmail_differs: false, library: true });
        } else if gmail.trim().is_empty() {
            // Gmail's signature was cleared: keep the saved one (it may be in use elsewhere;
            // delete it here if it's no longer wanted).
            let hash = rec.map(|l| l.hash).unwrap_or_else(|| sig_hash(&entry.html));
            st.identities.insert(key.clone(), IdentityImport { hash, gmail_differs: false, library: true });
        } else if overwrite || !edited_locally(&entry.html, rec.as_ref()) {
            appdb.signature_update(&entry.id, None, Some(&gmail)).map_err(db_err)?;
            st.identities.insert(key.clone(), IdentityImport { hash: gmail_hash, gmail_differs: false, library: true });
            report.updated.push(key.clone());
        } else {
            let hash = rec.map(|l| l.hash).unwrap_or_default();
            st.identities.insert(key.clone(), IdentityImport { hash, gmail_differs: true, library: true });
            report.kept_local.push(key.clone());
        }
        // Assign only where nothing was ever chosen.
        if !ident.signature_chosen && appdb.identity_assign_if_unset(&ident.id, &entry.id).map_err(db_err)? {
            report.assigned.push(ident.email.clone());
        }
    }
    if let Err(e) = settings.export() {
        log::warn!("gmail signatures: settings.json not rewritten: {e}");
    }
    Ok(report)
}

// ------------------------------------------------------------------ service

pub struct SigImport {
    appdb: Arc<AppDb>,
    settings: Arc<Settings>,
    accounts: Arc<dyn AccountSource>,
    http: Arc<dyn Http>,
    events: Arc<dyn ImportEvents>,
    tokens: TokenCache,
    running: Mutex<HashSet<String>>,
    /// Held while an import writes identities / state, and by `account_removed`: a removal
    /// either waits for those writes and deletes them, or the import sees the account gone.
    writes: Mutex<()>,
}

impl SigImport {
    pub fn new(
        appdb: Arc<AppDb>,
        settings: Arc<Settings>,
        accounts: Arc<dyn AccountSource>,
        http: Arc<dyn Http>,
        events: Arc<dyn ImportEvents>,
    ) -> Arc<Self> {
        Arc::new(Self { appdb, settings, accounts, http, events, tokens: TokenCache::default(), running: Mutex::new(HashSet::new()), writes: Mutex::new(()) })
    }

    /// Status of one account (local reads only).
    pub fn status(&self, account_id: &str) -> ImportStatus {
        let st = load_state(&self.appdb, account_id);
        // Only addresses Gmail knows with an entry in the library (a manual entry is never
        // touched by a refresh, so it isn't "edited here" in this sense).
        let mut edited = Vec::new();
        let mut differs = Vec::new();
        for (addr, rec) in st.identities.iter().filter(|(_, r)| r.library) {
            if let Ok(Some(entry)) = self.appdb.signature_by_source(&source_of(addr)) {
                if edited_locally(&entry.html, Some(rec)) {
                    edited.push(addr.clone());
                }
                if rec.gmail_differs {
                    differs.push(addr.clone());
                }
            }
        }
        let state = if self.running.lock().contains(account_id) {
            "running"
        } else if st.error.is_some() {
            "error"
        } else if st.last_imported_at.is_some() {
            "ok"
        } else {
            "never"
        };
        ImportStatus {
            account_id: account_id.to_string(),
            state,
            last_imported_at: st.last_imported_at,
            last_attempt_at: st.last_attempt_at,
            error: st.error,
            edited_locally: edited,
            gmail_differs: differs,
            updated: st.updated,
            created: st.created,
        }
    }

    fn is_active(&self, account_id: &str) -> bool {
        self.accounts.google_accounts().iter().any(|a| a.id == account_id)
    }

    /// Every Google account's status.
    pub fn statuses(&self) -> Vec<ImportStatus> {
        self.accounts.google_accounts().iter().map(|a| self.status(&a.id)).collect()
    }

    /// Import one account now. `overwrite`: replace signatures edited here (manual refresh).
    pub async fn import(self: &Arc<Self>, account_id: &str, overwrite: bool) -> Result<ImportStatus, ImportError> {
        if !self.running.lock().insert(account_id.to_string()) {
            return Err(ImportError::new("busy", "Already importing from Gmail."));
        }
        self.events.status(&self.status(account_id));
        let result = self.run(account_id, overwrite).await;
        self.running.lock().remove(account_id);
        let me = self.clone();
        let id = account_id.to_string();
        let res = result.clone();
        let status = blocking(move || {
            let _w = me.writes.lock();
            if !me.is_active(&id) {
                return me.status(&id); // removed meanwhile: write nothing back for it
            }
            let mut st = load_state(&me.appdb, &id);
            st.last_attempt_at = Some(now_unix());
            match &res {
                Ok(_) => st.error = None,
                Err(e) => st.error = Some(ImportErrorView { code: e.code.clone(), message: e.message.clone() }),
            }
            // The success path already stored identities / time; only the outcome changes here.
            save_state(&me.appdb, &id, &st);
            me.status(&id)
        })
        .await;
        self.events.status(&status);
        result.map(|()| status)
    }

    async fn run(self: &Arc<Self>, account_id: &str, overwrite: bool) -> Result<(), ImportError> {
        let src = self.accounts.clone();
        let id = account_id.to_string();
        let (account, creds) = blocking(move || {
            let account = src
                .google_accounts()
                .into_iter()
                .find(|a| a.id == id)
                .ok_or_else(|| ImportError::new("not-found", "Not a Google account (or it was removed)."))?;
            Ok::<_, ImportError>((account, src.credentials(&id)?))
        })
        .await?;
        let entries = self.fetch(account_id, &creds).await?;
        let me = self.clone();
        let id = account_id.to_string();
        let report = blocking(move || {
            let _w = me.writes.lock();
            // The account may have been removed while Gmail answered.
            if !me.is_active(&id) {
                return Err(ImportError::new("not-found", "The account was removed."));
            }
            let mut st = load_state(&me.appdb, &id);
            let r = apply(&me.appdb, &me.settings, &account, &entries, overwrite, &mut st)?;
            st.last_imported_at = Some(now_unix());
            st.updated = r.updated.len();
            st.created = r.created.len();
            save_state(&me.appdb, &id, &st);
            Ok::<_, ImportError>(r)
        })
        .await?;
        log::info!(
            "gmail signatures: {account_id}: {} saved, {} assigned, {} alias(es) added, {} kept local, {} skipped",
            report.updated.len(),
            report.assigned.len(),
            report.created.len(),
            report.kept_local.len(),
            report.skipped.len()
        );
        Ok(())
    }

    /// sendAs with a cached token; a 401 drops the token and retries once with a fresh one.
    async fn fetch(&self, account_id: &str, creds: &GoogleCreds) -> Result<Vec<SendAs>, ImportError> {
        for attempt in 0..2 {
            let token = self.tokens.get(self.http.as_ref(), account_id, creds).await?;
            let resp = self.http.get_bearer(SEND_AS_URL, &token).await.map_err(|e| match e {
                NetError::Offline => ImportError::offline(),
                NetError::Other(m) => ImportError::new("network", format!("Could not reach Gmail: {m}")),
            })?;
            if (200..300).contains(&resp.status) {
                return parse_send_as(&resp.body);
            }
            if resp.status == 401 && attempt == 0 {
                self.tokens.invalidate(account_id);
                continue;
            }
            return Err(gmail_error(resp.status, &resp.body));
        }
        Err(ImportError::token_refused())
    }

    /// Automatic import in the background (after `delay`). Failures are logged and shown as
    /// status only.
    pub fn spawn_auto(self: &Arc<Self>, account_id: String, delay: Duration) {
        let me = self.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(delay).await;
            me.auto(&account_id).await;
        });
    }

    async fn auto(self: &Arc<Self>, account_id: &str) {
        if let Err(e) = self.import(account_id, false).await
            && e.code != "busy"
        {
            log::warn!("gmail signatures: automatic import for {account_id} failed: {} ({})", e.message, e.code);
        }
    }

    /// Accounts never imported (no successful import yet).
    pub fn never_imported(&self) -> Vec<String> {
        self.accounts
            .google_accounts()
            .into_iter()
            .filter(|a| load_state(&self.appdb, &a.id).last_imported_at.is_none())
            .map(|a| a.id)
            .collect()
    }

    /// At launch: after `delay`, import the Google accounts never imported, one at a time.
    pub fn start_at_launch(self: &Arc<Self>, delay: Duration) {
        let me = self.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(delay).await;
            let m = me.clone();
            let ids = blocking(move || m.never_imported()).await;
            for id in ids {
                me.auto(&id).await;
            }
        });
    }
}

/// ACC-6: the account is gone (its identities were deleted, `active()` no longer lists it).
/// Drops its cached access token; waits for an import that is writing for it and deletes
/// whatever that import wrote after the purge (identities, its state row).
impl crate::accounts::purge::AccountDataOwner for SigImport {
    fn account_removed(&self, account_id: &str) {
        self.tokens.invalidate(account_id);
        let _w = self.writes.lock();
        for i in self.appdb.identity_list(Some(account_id)).unwrap_or_default() {
            if let Err(e) = self.appdb.identity_delete(&i.id) {
                log::warn!("gmail signatures: identity of removed account {account_id} not deleted: {e}");
            }
        }
        if let Err(e) = self.appdb.setting_delete(&state_key(account_id)) {
            log::warn!("gmail signatures: import state of removed account {account_id} not deleted: {e}");
        }
    }
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> T {
    tokio::task::spawn_blocking(f).await.expect("blocking task")
}
