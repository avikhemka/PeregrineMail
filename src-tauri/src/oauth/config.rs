//! Non-secret OAuth client configuration in `paths::oauth_clients_file()`:
//! `{ "googleClientId", "microsoftClientId", "microsoftTenant" }`, written atomically, mode 0600.
//! The Google client secret lives in the Keychain, one item per client id
//! (`keychain::google_client_secret_key`).
//! W1 reads the same file (accounts::OAuthClients) for `GMAIL_CLIENT_ID` and `MS_OAUTH_TOKEN_URL`.

use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};

use super::providers;
use crate::types::OAuthConfigInput;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OAuthClients {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub google_client_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub microsoft_client_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub microsoft_tenant: Option<String>,
}

impl OAuthClients {
    /// Tenant used for authorize/token URLs (`organizations` when none is configured).
    pub fn microsoft_tenant_or_default(&self) -> &str {
        self.microsoft_tenant.as_deref().unwrap_or(providers::MS_DEFAULT_TENANT)
    }
}

/// Load the saved config; a missing or unreadable file is an empty config.
pub fn load() -> OAuthClients {
    load_from(&crate::paths::oauth_clients_file())
}

pub fn load_from(path: &Path) -> OAuthClients {
    match std::fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_else(|e| {
            log::warn!("ignoring malformed {}: {e}", path.display());
            OAuthClients::default()
        }),
        Err(_) => OAuthClients::default(),
    }
}

pub fn save(cfg: &OAuthClients) -> Result<()> {
    save_to(&crate::paths::oauth_clients_file(), cfg)
}

/// Write to a 0600 temp file in the same directory, fsync, then rename over the target.
pub fn save_to(path: &Path, cfg: &OAuthClients) -> Result<()> {
    let dir = path.parent().context("config path has no parent")?;
    std::fs::create_dir_all(dir).with_context(|| format!("creating {}", dir.display()))?;
    let tmp = dir.join(format!(
        ".{}.tmp-{}",
        path.file_name().and_then(|n| n.to_str()).unwrap_or("oauth-clients.json"),
        std::process::id()
    ));
    let mut data = serde_json::to_vec_pretty(cfg)?;
    data.push(b'\n');
    let result = (|| -> Result<()> {
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&tmp)
            .with_context(|| format!("creating {}", tmp.display()))?;
        f.write_all(&data)?;
        f.sync_all()?;
        std::fs::rename(&tmp, path).with_context(|| format!("replacing {}", path.display()))?;
        Ok(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    result
}

fn clean(v: &Option<String>) -> Option<Option<String>> {
    v.as_ref().map(|s| {
        let t = s.trim();
        (!t.is_empty()).then(|| t.to_string())
    })
}

/// Merge an input into the current config. For each field: `None` keeps the current value,
/// `Some("")` clears it, `Some(v)` sets the trimmed value. Validates the tenant (it goes into
/// a URL path) and that ids contain no whitespace/control characters.
pub fn merge(current: &OAuthClients, input: &OAuthConfigInput) -> Result<OAuthClients, String> {
    let mut out = current.clone();
    if let Some(v) = clean(&input.google_client_id) {
        out.google_client_id = v;
    }
    if let Some(v) = clean(&input.microsoft_client_id) {
        out.microsoft_client_id = v;
    }
    if let Some(v) = clean(&input.microsoft_tenant) {
        out.microsoft_tenant = v;
    }
    for (name, v) in [("Google client ID", &out.google_client_id), ("Microsoft client ID", &out.microsoft_client_id)] {
        if let Some(v) = v {
            if v.len() > 512 || v.chars().any(|c| c.is_whitespace() || c.is_control()) {
                return Err(format!("{name} must be a single value without spaces."));
            }
        }
    }
    if let Some(t) = &out.microsoft_tenant {
        if !providers::valid_tenant(t) {
            return Err("Microsoft tenant must be a Directory (tenant) ID, a domain such as contoso.onmicrosoft.com, or \"organizations\".".into());
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn input(g: Option<&str>, m: Option<&str>, t: Option<&str>) -> OAuthConfigInput {
        OAuthConfigInput {
            google_client_id: g.map(Into::into),
            google_client_secret: None,
            microsoft_client_id: m.map(Into::into),
            microsoft_tenant: t.map(Into::into),
        }
    }

    #[test]
    fn merge_semantics() {
        let cur = OAuthClients {
            google_client_id: Some("g".into()),
            microsoft_client_id: Some("m".into()),
            microsoft_tenant: Some("t".into()),
        };
        let out = merge(&cur, &input(None, Some("  m2 "), Some(""))).unwrap();
        assert_eq!(out.google_client_id.as_deref(), Some("g"));
        assert_eq!(out.microsoft_client_id.as_deref(), Some("m2"));
        assert_eq!(out.microsoft_tenant, None);
        assert_eq!(out.microsoft_tenant_or_default(), "organizations");
        assert!(merge(&cur, &input(None, None, Some("evil/x"))).is_err());
        assert!(merge(&cur, &input(Some("a b"), None, None)).is_err());
    }

    #[test]
    fn atomic_save_roundtrip_0600() {
        let dir = std::env::temp_dir().join(format!("peregrine-oauth-test-{}", std::process::id()));
        let path = dir.join("oauth-clients.json");
        let cfg = OAuthClients {
            google_client_id: Some("x.apps.googleusercontent.com".into()),
            microsoft_client_id: Some("abc".into()),
            microsoft_tenant: Some("contoso.onmicrosoft.com".into()),
        };
        save_to(&path, &cfg).unwrap();
        assert_eq!(load_from(&path), cfg);
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        let raw = std::fs::read_to_string(&path).unwrap();
        assert!(raw.contains("\"googleClientId\""));
        assert!(raw.contains("\"microsoftTenant\""));
        std::fs::write(&path, b"not json").unwrap();
        assert_eq!(load_from(&path), OAuthClients::default());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
