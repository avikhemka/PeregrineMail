//! Account store (non-secret records in accounts.json) and the engine account JSON builder. Owner: W1.
//!
//! - Records live in `paths::accounts_file()` (`{"version":1,"accounts":[...]}`), written
//!   atomically (temp file 0600 + fsync + rename). No secrets in the file.
//! - Refresh tokens live in the Keychain under `<id>:refresh_token`
//!   (`keychain::refresh_token_key`).
//! - Account ids use Mailspring's onboarding derivation (`engine_json::id_for_account`), so they
//!   match tools/m0 and Mailspring for the same mailbox.

pub mod commands;
pub mod engine_json;
pub mod imap;
#[cfg(test)]
mod imap_it;
pub mod launch;
pub mod purge;
#[cfg(test)]
mod remove_tests;

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

use crate::keychain;
use crate::types::{AccountSummary, Provider, ServerConfig, SyncState};


#[cfg(test)]
use engine_json::id_for_account;

/// Non-secret account record persisted in `accounts.json`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AccountRecord {
    /// Engine account id (same derivation as Mailspring onboarding).
    pub id: String,
    pub provider: Provider,
    pub email: String,
    pub display_name: String,
    pub color: String,
    /// Microsoft: whether Graph Mail.Send was granted (`graph_send`).
    #[serde(default)]
    pub graph_send: bool,
    /// OAuth client id the refresh token was issued to (`settings.refresh_client_id`).
    /// Captured from the client the sign-in used: a refresh token only works with the client
    /// that issued it, so a later change of the configured client must not break this
    /// account. `None` (older records) falls back to the current oauth-clients.json value.
    #[serde(default)]
    pub client_id: Option<String>,
    /// Microsoft tenant used for `MS_OAUTH_TOKEN_URL`, captured at sign-in (same reasoning).
    #[serde(default)]
    pub tenant: Option<String>,
    /// Unix seconds of the sign-in (account JSON `authedAt`).
    #[serde(default)]
    pub authed_at: i64,
    /// ACC-9: IMAP/SMTP servers of a password account (`Provider::Imap`); `None` for OAuth
    /// accounts and in files written before ACC-9. The password is in the Keychain
    /// (`keychain::password_key`), never here.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server: Option<ServerConfig>,
}

/// ACC-9: what `imap_account_add` hands to the account store once `--mode test` passed.
#[derive(Clone)]
pub struct NewPasswordAccount {
    pub email: String,
    pub display_name: String,
    pub server: ServerConfig,
    pub password: String,
}

impl std::fmt::Debug for NewPasswordAccount {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("NewPasswordAccount")
            .field("email", &self.email)
            .field("server", &self.server)
            .finish_non_exhaustive()
    }
}

/// What a successful OAuth sign-in hands to the account store (W2 → W1).
#[derive(Debug, Clone)]
pub struct NewAccount {
    pub provider: Provider,
    pub email: String,
    pub display_name: String,
    pub refresh_token: String,
    pub graph_send: bool,
    /// OAuth client id the sign-in actually used (the token only works with it).
    pub client_id: String,
    /// Microsoft tenant the sign-in actually used (`None` for Google).
    pub tenant: Option<String>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct AccountsFile {
    version: u32,
    accounts: Vec<AccountRecord>,
}

pub struct AccountStore {
    path: PathBuf,
    records: Mutex<Vec<AccountRecord>>,
    /// Keychain service of the token items (`paths::keychain_service()`; a throwaway one in tests).
    service: String,
    /// Accounts whose local data is being deleted (ACC-6): hidden from `active()` so compose
    /// and workflow stop using them before the record itself goes.
    purging: Mutex<std::collections::HashSet<String>>,
}

impl AccountStore {
    pub fn load() -> Result<Self> {
        Self::load_from(crate::paths::accounts_file())
    }

    pub fn load_from(path: PathBuf) -> Result<Self> {
        let records = match fs::read(&path) {
            Ok(bytes) => {
                let f: AccountsFile = serde_json::from_slice(&bytes)
                    .with_context(|| format!("parsing {}", path.display()))?;
                f.accounts
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
            Err(e) => return Err(e).with_context(|| format!("reading {}", path.display())),
        };
        Ok(Self {
            path,
            records: Mutex::new(records),
            service: crate::paths::keychain_service().to_string(),
            purging: Mutex::new(Default::default()),
        })
    }

    /// Tests: keep token items under a throwaway Keychain service.
    #[cfg(test)]
    pub fn with_keychain_service(mut self, service: &str) -> Self {
        self.service = service.to_string();
        self
    }

    pub fn list(&self) -> Vec<AccountRecord> {
        self.records.lock().clone()
    }

    /// `list()` without the accounts being removed (what compose and workflow act on).
    pub fn active(&self) -> Vec<AccountRecord> {
        let purging = self.purging.lock();
        self.list().into_iter().filter(|r| !purging.contains(&r.id)).collect()
    }

    pub fn begin_purge(&self, id: &str) {
        self.purging.lock().insert(id.to_string());
    }

    pub fn end_purge(&self, id: &str) {
        self.purging.lock().remove(id);
    }

    pub fn get(&self, id: &str) -> Option<AccountRecord> {
        self.records.lock().iter().find(|r| r.id == id).cloned()
    }

    /// Persist the record and the refresh token (Keychain); returns the record.
    /// Signing in again to an existing mailbox (same derived id) updates its token and
    /// details and keeps its colour.
    pub fn add(&self, acct: NewAccount) -> Result<AccountRecord> {
        let rec = self.prepare_record(acct.clone())?;
        keychain::set_in(&self.service, &keychain::refresh_token_key(&rec.id), &acct.refresh_token)?;
        self.upsert(rec.clone())?;
        Ok(rec)
    }

    /// Builds the record for a new sign-in (no side effects besides reading current records).
    /// The client id and tenant come from the sign-in itself, never from oauth-clients.json.
    fn prepare_record(&self, acct: NewAccount) -> Result<AccountRecord> {
        if acct.provider == Provider::Imap {
            anyhow::bail!("IMAP/SMTP accounts are added with a password, not a sign-in");
        }
        if acct.refresh_token.is_empty() {
            anyhow::bail!("sign-in returned no refresh token");
        }
        let email = acct.email.trim().to_string();
        if email.is_empty() {
            anyhow::bail!("sign-in returned no email address");
        }
        let id = engine_json::id_for_provider(acct.provider, &email);
        if acct.client_id.trim().is_empty() {
            anyhow::bail!("sign-in did not report its OAuth client id");
        }
        let client_id = Some(acct.client_id.trim().to_string());
        let tenant = match acct.provider {
            Provider::Google | Provider::Imap => None,
            Provider::Microsoft => Some(
                acct.tenant
                    .as_deref()
                    .map(str::trim)
                    .filter(|t| !t.is_empty())
                    .unwrap_or(crate::oauth::providers::MS_DEFAULT_TENANT)
                    .to_string(),
            ),
        };
        let records = self.records.lock();
        // One account per mailbox, both ways: an address already added with a password
        // (ACC-9) is not added a second time by a sign-in. It would sync the mailbox twice
        // and double every thread (and every automatic AI request for it).
        if let Some(r) = records
            .iter()
            .find(|r| r.id != id && r.provider == Provider::Imap && r.email.eq_ignore_ascii_case(&email))
        {
            anyhow::bail!(
                "{} is already added as an IMAP/SMTP account. Remove that account first to add it with a sign-in.",
                r.email
            );
        }
        let color = records
            .iter()
            .find(|r| r.id == id)
            .map(|r| r.color.clone())
            .unwrap_or_else(|| next_color(&records));
        Ok(AccountRecord {
            id,
            provider: acct.provider,
            email,
            display_name: acct.display_name,
            color,
            graph_send: acct.provider == Provider::Microsoft && acct.graph_send,
            client_id,
            tenant,
            authed_at: now_secs(),
            server: None,
        })
    }

    /// ACC-9: the record of a password account, before anything is saved (`--mode test`
    /// runs on it first). The id comes from the servers and user names as entered, so
    /// adding the same mailbox again updates it (and keeps its colour).
    pub fn prepare_password_record(&self, acct: &NewPasswordAccount) -> Result<AccountRecord> {
        let email = acct.email.trim().to_string();
        if email.is_empty() {
            anyhow::bail!("no email address");
        }
        let id = engine_json::id_for_server(&email, &acct.server);
        let records = self.records.lock();
        if let Some(r) = records.iter().find(|r| r.id == id)
            && r.provider != Provider::Imap
        {
            anyhow::bail!("{} is already added with a sign-in", r.email);
        }
        // One account per mailbox: the same address under another id (an OAuth sign-in, or
        // other servers / user names) would sync the mailbox twice and double every thread.
        if let Some(r) = records.iter().find(|r| r.id != id && r.email.eq_ignore_ascii_case(&email)) {
            if r.provider == Provider::Imap {
                anyhow::bail!(
                    "{} is already added with other servers or user names. Remove that account first to change them.",
                    r.email
                );
            }
            anyhow::bail!("{} is already added with a sign-in", r.email);
        }
        let color = records
            .iter()
            .find(|r| r.id == id)
            .map(|r| r.color.clone())
            .unwrap_or_else(|| next_color(&records));
        Ok(AccountRecord {
            id,
            provider: Provider::Imap,
            email,
            display_name: acct.display_name.trim().to_string(),
            color,
            graph_send: false,
            client_id: None,
            tenant: None,
            authed_at: now_secs(),
            server: Some(acct.server.clone()),
        })
    }

    /// ACC-9: persist a password account (password in the Keychain, record in
    /// accounts.json). `rec` comes from `prepare_password_record`.
    pub fn add_password_account(&self, rec: AccountRecord, password: &str) -> Result<AccountRecord> {
        if rec.provider != Provider::Imap || rec.server.is_none() {
            anyhow::bail!("not a password account");
        }
        if password.is_empty() {
            anyhow::bail!("password is empty");
        }
        let key = keychain::password_key(&rec.id);
        let known = self.get(&rec.id).is_some();
        keychain::set_in(&self.service, &key, password)?;
        if let Err(e) = self.upsert(rec.clone()) {
            // A new account that could not be saved leaves no password behind. (An existing
            // one keeps the password just checked with its server.)
            if !known {
                let _ = keychain::delete_in(&self.service, &key);
            }
            return Err(e);
        }
        Ok(rec)
    }

    /// ACC-9 re-auth: replace the stored password of an existing password account.
    pub fn set_password(&self, id: &str, password: &str) -> Result<()> {
        match self.get(id) {
            Some(r) if r.provider == Provider::Imap => {}
            Some(_) => anyhow::bail!("not a password account"),
            None => anyhow::bail!("unknown account {id}"),
        }
        if password.is_empty() {
            anyhow::bail!("password is empty");
        }
        keychain::set_in(&self.service, &keychain::password_key(id), password)
    }

    /// ACC-9: the stored password of a password account.
    pub fn password(&self, id: &str) -> Result<Option<String>> {
        keychain::get_in(&self.service, &keychain::password_key(id))
    }

    fn upsert(&self, rec: AccountRecord) -> Result<()> {
        let mut records = self.records.lock();
        let mut next = records.clone();
        match next.iter_mut().find(|r| r.id == rec.id) {
            Some(slot) => *slot = rec,
            None => next.push(rec),
        }
        write_atomic(&self.path, &next)?;
        *records = next;
        Ok(())
    }

    /// Removes the record and the account's Keychain items. Stopping the engine and running
    /// `--mode reset` is the caller's job (`commands::account_remove`).
    pub fn remove(&self, id: &str) -> Result<()> {
        keychain::delete_in(&self.service, &keychain::refresh_token_key(id))?;
        keychain::delete_in(&self.service, &keychain::password_key(id))?;
        let mut records = self.records.lock();
        let next: Vec<_> = records.iter().filter(|r| r.id != id).cloned().collect();
        if next.len() != records.len() {
            write_atomic(&self.path, &next)?;
            *records = next;
        }
        drop(records);
        self.end_purge(id);
        Ok(())
    }

    pub fn refresh_token(&self, id: &str) -> Result<Option<String>> {
        keychain::get_in(&self.service, &keychain::refresh_token_key(id))
    }

    /// `ProcessAccountSecretsUpdated`: store the rotated refresh token. Never logs the value.
    pub fn save_rotated_refresh_token(&self, id: &str, token: &str) -> Result<()> {
        if token.is_empty() {
            return Ok(());
        }
        keychain::set_in(&self.service, &keychain::refresh_token_key(id), token)
    }
}

/// Lowest unused `account-N` (N ≥ 1).
fn next_color(records: &[AccountRecord]) -> String {
    (1..)
        .map(|n| format!("account-{n}"))
        .find(|c| !records.iter().any(|r| &r.color == c))
        .expect("unbounded range")
}

fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// Write `accounts` to `path` atomically with mode 0600.
fn write_atomic(path: &Path, accounts: &[AccountRecord]) -> Result<()> {
    use std::os::unix::fs::OpenOptionsExt;
    let dir = path.parent().context("accounts file has no parent dir")?;
    fs::create_dir_all(dir)?;
    let body = serde_json::to_vec_pretty(&AccountsFile {
        version: 1,
        accounts: accounts.to_vec(),
    })?;
    let tmp = dir.join(format!(
        ".{}.tmp-{}",
        path.file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("accounts.json"),
        std::process::id()
    ));
    {
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&tmp)
            .with_context(|| format!("creating {}", tmp.display()))?;
        f.write_all(&body)?;
        f.write_all(b"\n")?;
        f.sync_all()?;
    }
    fs::rename(&tmp, path).with_context(|| format!("replacing {}", path.display()))?;
    Ok(())
}

impl AccountRecord {
    pub fn summary(&self, state: SyncState, detail: Option<String>) -> AccountSummary {
        AccountSummary {
            id: self.id.clone(),
            provider: self.provider,
            email: self.email.clone(),
            display_name: self.display_name.clone(),
            color: self.color.clone(),
            state,
            detail,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn new_acct(provider: Provider, email: &str) -> NewAccount {
        let (client_id, tenant) = match provider {
            Provider::Google => ("gid.apps.googleusercontent.com", None),
            Provider::Microsoft => ("ms-client", Some("tenant-1".to_string())),
            Provider::Imap => ("", None),
        };
        NewAccount {
            provider,
            email: email.into(),
            display_name: "Owner".into(),
            refresh_token: "rt".into(),
            graph_send: true,
            client_id: client_id.into(),
            tenant,
        }
    }

    /// The record takes the client and tenant the sign-in used, whatever oauth-clients.json
    /// says now (the user may have edited it while the browser step was pending).
    #[test]
    fn record_keeps_the_client_used_for_sign_in() {
        let dir = tempfile::tempdir().unwrap();
        let store = AccountStore::load_from(dir.path().join("accounts.json")).unwrap();
        let mut a = new_acct(Provider::Microsoft, "b@contoso.com");
        a.client_id = "client-used".into();
        a.tenant = Some("tenant-used".into());
        let r = store.prepare_record(a).unwrap();
        assert_eq!(r.client_id.as_deref(), Some("client-used"));
        assert_eq!(r.tenant.as_deref(), Some("tenant-used"));
        let mut a = new_acct(Provider::Microsoft, "b@contoso.com");
        a.tenant = None;
        assert_eq!(
            store.prepare_record(a).unwrap().tenant.as_deref(),
            Some(crate::oauth::providers::MS_DEFAULT_TENANT)
        );
        let mut g = new_acct(Provider::Google, "a@example.com");
        g.tenant = Some("ignored".into());
        let r = store.prepare_record(g).unwrap();
        assert_eq!(r.client_id.as_deref(), Some("gid.apps.googleusercontent.com"));
        assert_eq!(r.tenant, None);
        let mut bad = new_acct(Provider::Google, "a@example.com");
        bad.client_id = " ".into();
        assert!(store.prepare_record(bad).is_err());
    }

    #[test]
    fn store_persists_atomically_with_0600_and_assigns_colours() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("accounts.json");
        let store = AccountStore::load_from(path.clone()).unwrap();
        assert!(store.list().is_empty());
        let g = store
            .prepare_record(new_acct(Provider::Google, "a@example.com"))
            .unwrap();
        store.upsert(g.clone()).unwrap();
        let m = store
            .prepare_record(new_acct(Provider::Microsoft, "b@contoso.com"))
            .unwrap();
        store.upsert(m.clone()).unwrap();
        assert_eq!(g.color, "account-1");
        assert_eq!(m.color, "account-2");
        assert!(!g.graph_send);
        assert!(m.graph_send);
        assert_eq!(
            g.client_id.as_deref(),
            Some("gid.apps.googleusercontent.com")
        );
        assert_eq!(m.tenant.as_deref(), Some("tenant-1"));
        assert_eq!(g.id, id_for_provider_str("gmail", "a@example.com"));

        let mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        let raw = fs::read_to_string(&path).unwrap();
        assert!(!raw.contains("\"rt\""), "no secrets in accounts.json");

        // Reload from disk.
        let again = AccountStore::load_from(path.clone()).unwrap();
        assert_eq!(again.list(), vec![g.clone(), m.clone()]);

        // Re-sign-in keeps the colour; a freed colour is reused.
        let g2 = store
            .prepare_record(new_acct(Provider::Google, "a@example.com"))
            .unwrap();
        assert_eq!(g2.color, "account-1");
        store.records.lock().retain(|r| r.id != g.id);
        let c = store
            .prepare_record(new_acct(Provider::Google, "c@example.com"))
            .unwrap();
        assert_eq!(c.color, "account-1");
        // No temp files left behind.
        let names: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        assert_eq!(names.len(), 1, "{names:?}");
    }

    /// ACC-9: an accounts.json written before ACC-9 (no `server`) still loads, and a file
    /// with a password account round-trips; OAuth records are written without `server`.
    #[test]
    fn accounts_file_before_and_after_acc9() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("accounts.json");
        fs::write(
            &path,
            r#"{"version":1,"accounts":[{"id":"3fa1c2d4","provider":"google","email":"a@example.com","displayName":"A","color":"account-1","graphSend":false,"clientId":"gid","authedAt":5}]}"#,
        )
        .unwrap();
        let store = AccountStore::load_from(path.clone()).unwrap();
        let old = store.get("3fa1c2d4").unwrap();
        assert_eq!(old.server, None);
        assert_eq!(old.provider, Provider::Google);
        let rec = store.prepare_password_record(&imap_new("pw")).unwrap();
        store.upsert(rec.clone()).unwrap();
        store.upsert(old.clone()).unwrap();
        let raw = fs::read_to_string(&path).unwrap();
        assert!(raw.contains(r#""provider": "imap""#), "{raw}");
        assert!(raw.contains(r#""imapSecurity": "ssl""#), "{raw}");
        assert_eq!(raw.matches("\"server\"").count(), 1, "OAuth records carry no server: {raw}");
        let again = AccountStore::load_from(path).unwrap();
        assert_eq!(again.get(&rec.id).unwrap(), rec);
        assert_eq!(again.get("3fa1c2d4").unwrap(), old);
    }

    fn imap_new(password: &str) -> NewPasswordAccount {
        NewPasswordAccount {
            email: " owner@example.org ".into(),
            display_name: "Owner".into(),
            server: engine_json::tests::imap_server(),
            password: password.into(),
        }
    }

    /// ACC-9: the password goes to the Keychain (`<id>:password`) and never to
    /// accounts.json; re-auth replaces it; removal deletes it.
    #[test]
    fn password_account_keychain_lifecycle() {
        let service = format!("com.peregrine.test.{}", uuid::Uuid::new_v4());
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("accounts.json");
        let store = AccountStore::load_from(path.clone()).unwrap().with_keychain_service(&service);
        let new = imap_new("first-PASSWORD-value");
        let rec = store.prepare_password_record(&new).unwrap();
        assert_eq!(rec.email, "owner@example.org");
        assert_eq!(rec.provider, Provider::Imap);
        assert_eq!(rec.id, engine_json::id_for_server("owner@example.org", &new.server));
        assert_eq!(keychain::password_key(&rec.id), format!("{}:password", rec.id));
        // Nothing is saved by prepare.
        assert!(store.list().is_empty());
        assert_eq!(store.password(&rec.id).unwrap(), None);
        store.add_password_account(rec.clone(), &new.password).unwrap();
        assert_eq!(store.password(&rec.id).unwrap().as_deref(), Some("first-PASSWORD-value"));
        assert!(!fs::read_to_string(&path).unwrap().contains("PASSWORD"), "no password in accounts.json");
        // Re-adding the same mailbox keeps the colour.
        assert_eq!(store.prepare_password_record(&new).unwrap().color, rec.color);
        // Re-auth.
        store.set_password(&rec.id, "second-PASSWORD-value").unwrap();
        assert_eq!(store.password(&rec.id).unwrap().as_deref(), Some("second-PASSWORD-value"));
        assert!(store.set_password(&rec.id, "").is_err());
        assert!(store.set_password("nope", "x").is_err());
        assert!(store.add_password_account(rec.clone(), "").is_err());
        // The same address with other servers is refused (one account per mailbox).
        let mut other = new.clone();
        other.email = "OWNER@example.org".into();
        other.server.imap_host = "imap2.example.org".into();
        let e = store.prepare_password_record(&other).unwrap_err().to_string();
        assert!(e.contains("already added"), "{e}");
        // Removal deletes the Keychain item.
        store.remove(&rec.id).unwrap();
        assert_eq!(store.password(&rec.id).unwrap(), None);
        assert!(store.list().is_empty());
    }

    /// ACC-9: a new account whose record cannot be written leaves no Keychain item.
    #[test]
    fn password_is_not_left_behind_when_the_record_cannot_be_saved() {
        let service = format!("com.peregrine.test.{}", uuid::Uuid::new_v4());
        let dir = tempfile::tempdir().unwrap();
        let sub = dir.path().join("gone");
        fs::create_dir(&sub).unwrap();
        let store = AccountStore::load_from(sub.join("accounts.json")).unwrap().with_keychain_service(&service);
        let new = imap_new("left-behind-PASSWORD");
        let rec = store.prepare_password_record(&new).unwrap();
        // accounts.json cannot be written: its directory is now a file.
        fs::remove_dir_all(&sub).unwrap();
        fs::write(&sub, b"x").unwrap();
        assert!(store.add_password_account(rec.clone(), &new.password).is_err());
        assert_eq!(store.password(&rec.id).unwrap(), None);
        assert!(store.list().is_empty());
    }

    #[test]
    fn oauth_path_refuses_imap_and_password_path_refuses_an_oauth_mailbox() {
        let dir = tempfile::tempdir().unwrap();
        let store = AccountStore::load_from(dir.path().join("accounts.json")).unwrap();
        let mut a = new_acct(Provider::Imap, "x@example.org");
        a.client_id = "c".into();
        assert!(store.prepare_record(a).is_err());
        // An OAuth record whose id collides with the password one is not overwritten.
        let mut rec = store.prepare_password_record(&imap_new("pw")).unwrap();
        rec.provider = Provider::Google;
        rec.server = None;
        store.upsert(rec).unwrap();
        assert!(store.prepare_password_record(&imap_new("pw")).is_err());
        // Nor is a mailbox that is already signed in added a second time with a password.
        let dir = tempfile::tempdir().unwrap();
        let store = AccountStore::load_from(dir.path().join("accounts.json")).unwrap();
        let g = store.prepare_record(new_acct(Provider::Google, "Owner@Example.org")).unwrap();
        store.upsert(g).unwrap();
        let e = store.prepare_password_record(&imap_new("pw")).unwrap_err().to_string();
        assert!(e.contains("already added with a sign-in"), "{e}");
        // The reverse: a mailbox added with a password is not added again by a sign-in
        // (whatever the case of the address), while signing in to another mailbox still works.
        let dir = tempfile::tempdir().unwrap();
        let store = AccountStore::load_from(dir.path().join("accounts.json")).unwrap();
        let rec = store.prepare_password_record(&imap_new("pw")).unwrap();
        store.upsert(rec.clone()).unwrap();
        for p in [Provider::Google, Provider::Microsoft] {
            let e = store.prepare_record(new_acct(p, "Owner@Example.org")).unwrap_err().to_string();
            assert!(e.contains("already added as an IMAP/SMTP account"), "{e}");
        }
        assert!(store.prepare_record(new_acct(Provider::Google, "other@example.org")).is_ok());
        assert_eq!(store.list(), vec![rec]);
    }

    fn id_for_provider_str(p: &str, email: &str) -> String {
        let s = engine_json::server_settings(p).unwrap();
        id_for_account(
            email,
            &[
                ("imap_username", email),
                ("imap_host", s.imap_host),
                ("smtp_username", email),
                ("smtp_host", s.smtp_host),
            ],
        )
    }
}
