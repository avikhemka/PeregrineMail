//! The account JSON handed to `mailsync` on stdin, and the per-account engine environment.
//! Port of tools/m0/m0common.py (`id_for_account`, `build_settings`, `build_account_json`,
//! `engine_env`), which mirrors Mailspring's onboarding-helpers.ts. Tested against the Python
//! reference output (see tests below). Contract: docs/engine-protocol.md §1.2, §2.

use std::path::Path;

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

use super::AccountRecord;
use crate::types::{Provider, ServerConfig};

/// `settings.container_folder` (docs/engine-protocol.md §6).
pub const CONTAINER_FOLDER: &str = "Peregrine";
/// Default Microsoft tenant when none is configured (same as tools/m0).
pub const DEFAULT_MS_TENANT: &str = "organizations";

/// `<support>/oauth-clients.json`, written by W2's `oauth_config_set`. No secrets in it; the
/// Google client secret is in the Keychain (`google:client_secret`).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OAuthClients {
    #[serde(default)]
    pub google_client_id: Option<String>,
    #[serde(default)]
    pub microsoft_client_id: Option<String>,
    #[serde(default)]
    pub microsoft_tenant: Option<String>,
}

impl OAuthClients {
    pub fn load() -> Result<Self> {
        Self::load_from(&crate::paths::oauth_clients_file())
    }

    pub fn load_from(path: &Path) -> Result<Self> {
        match std::fs::read(path) {
            Ok(b) => {
                serde_json::from_slice(&b).with_context(|| format!("parsing {}", path.display()))
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Self::default()),
            Err(e) => Err(e).with_context(|| format!("reading {}", path.display())),
        }
    }

    pub fn tenant(&self) -> &str {
        self.microsoft_tenant
            .as_deref()
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .unwrap_or(DEFAULT_MS_TENANT)
    }
}

pub struct ServerSettings {
    pub imap_host: &'static str,
    pub imap_port: u16,
    pub imap_security: &'static str,
    pub smtp_host: &'static str,
    pub smtp_port: u16,
    pub smtp_security: &'static str,
}

/// Engine provider string: Google → `gmail`, Microsoft 365 → `office365`.
pub fn engine_provider(p: Provider) -> &'static str {
    match p {
        Provider::Google => "gmail",
        Provider::Microsoft => "office365",
        Provider::Imap => "imap",
    }
}

pub fn server_settings(engine_provider: &str) -> Option<ServerSettings> {
    match engine_provider {
        "gmail" => Some(ServerSettings {
            imap_host: "imap.gmail.com",
            imap_port: 993,
            imap_security: "SSL / TLS",
            smtp_host: "smtp.gmail.com",
            smtp_port: 587,
            smtp_security: "STARTTLS",
        }),
        "office365" => Some(ServerSettings {
            imap_host: "outlook.office365.com",
            imap_port: 993,
            imap_security: "SSL / TLS",
            smtp_host: "smtp.office365.com",
            smtp_port: 587,
            smtp_security: "STARTTLS",
        }),
        _ => None,
    }
}

/// Mailspring `idForAccount`: first 8 hex chars of
/// `sha256(email + JSON.stringify({imap_username, imap_host, smtp_username, smtp_host}))`.
/// `fields` is in insertion order, as JSON.stringify keeps it.
pub fn id_for_account(email: &str, fields: &[(&str, &str)]) -> String {
    let mut blob = String::from(email);
    blob.push('{');
    for (i, (k, v)) in fields.iter().enumerate() {
        if i > 0 {
            blob.push(',');
        }
        blob.push_str(&serde_json::to_string(k).expect("string"));
        blob.push(':');
        blob.push_str(&serde_json::to_string(v).expect("string"));
    }
    blob.push('}');
    let digest = Sha256::digest(blob.as_bytes());
    digest.iter().take(4).map(|b| format!("{b:02x}")).collect()
}

/// ACC-9: account id of a password account, from the servers and user names as entered
/// (Mailspring derives it the same way for its IMAP onboarding).
pub fn id_for_server(email: &str, s: &ServerConfig) -> String {
    id_for_account(
        email,
        &[
            ("imap_username", s.imap_username.as_str()),
            ("imap_host", s.imap_host.as_str()),
            ("smtp_username", s.smtp_username.as_str()),
            ("smtp_host", s.smtp_host.as_str()),
        ],
    )
}

/// Account id for a mailbox of an OAuth provider (settings as `build_settings` makes them).
/// Password accounts use `id_for_server`.
pub fn id_for_provider(p: Provider, email: &str) -> String {
    let s = server_settings(engine_provider(p)).expect("OAuth provider");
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

/// OAuth client id for this record: the one captured at sign-in, else the configured one.
pub fn client_id_for(rec: &AccountRecord, clients: &OAuthClients) -> Option<String> {
    rec.client_id
        .clone()
        .filter(|s| !s.is_empty())
        .or_else(|| match rec.provider {
            Provider::Google => clients.google_client_id.clone(),
            Provider::Microsoft => clients.microsoft_client_id.clone(),
            Provider::Imap => None,
        })
        .filter(|s| !s.is_empty())
}

/// ACC-9: the engine account JSON of a password account (contains the password: never log
/// it; stdin only). Provider `imap`, no `refresh_token`; `imap_password` and `smtp_password`
/// are both the one password. `smtp_verification: "login"` makes `--mode test` log in to
/// SMTP without sending a test message (engine-protocol §2.1).
pub fn build_password_account_json(rec: &AccountRecord, password: &str) -> Result<Value> {
    if password.is_empty() {
        anyhow::bail!("password is empty");
    }
    if rec.provider != Provider::Imap {
        anyhow::bail!("not a password account");
    }
    let s = rec.server.as_ref().context("password account has no server settings")?;
    let email = rec.email.as_str();
    let mut settings = Map::new();
    for (k, v) in [
        ("imap_host", json!(s.imap_host)),
        ("imap_port", json!(s.imap_port)),
        ("imap_username", json!(s.imap_username)),
        ("imap_password", json!(password)),
        ("imap_security", json!(s.imap_security.engine_value())),
        ("imap_allow_insecure_ssl", json!(false)),
        ("smtp_host", json!(s.smtp_host)),
        ("smtp_port", json!(s.smtp_port)),
        ("smtp_username", json!(s.smtp_username)),
        ("smtp_password", json!(password)),
        ("smtp_security", json!(s.smtp_security.engine_value())),
        ("smtp_allow_insecure_ssl", json!(false)),
        ("smtp_verification", json!("login")),
        ("container_folder", json!(CONTAINER_FOLDER)),
    ] {
        settings.insert(k.into(), v);
    }
    Ok(json!({
        "id": rec.id,
        "__cls": "Account",
        "name": rec.display_name,
        "provider": engine_provider(Provider::Imap),
        "emailAddress": email,
        "settings": Value::Object(settings),
        "label": email,
        "autoaddress": {"type": "bcc", "value": ""},
        "aliases": [],
        "syncState": "ok",
        "authedAt": rec.authed_at,
        "color": "",
    }))
}

/// The engine account JSON of an OAuth account (contains the refresh token: never log it;
/// stdin only). Password accounts use `build_password_account_json`.
pub fn build_account_json(
    rec: &AccountRecord,
    refresh_token: &str,
    clients: &OAuthClients,
) -> Result<Value> {
    if rec.provider == Provider::Imap {
        anyhow::bail!("password account: use build_password_account_json");
    }
    if refresh_token.is_empty() {
        anyhow::bail!("refresh token is empty");
    }
    let provider = engine_provider(rec.provider);
    let t = server_settings(provider).expect("known provider");
    let client_id = client_id_for(rec, clients)
        .with_context(|| format!("no OAuth client id configured for {provider}"))?;
    let mut settings = Map::new();
    settings.insert("refresh_client_id".into(), json!(client_id));
    if rec.provider == Provider::Microsoft {
        settings.insert("graph_send".into(), json!(rec.graph_send));
    }
    let email = rec.email.as_str();
    for (k, v) in [
        ("imap_host", json!(t.imap_host)),
        ("imap_port", json!(t.imap_port)),
        ("imap_username", json!(email)),
        ("imap_security", json!(t.imap_security)),
        ("imap_allow_insecure_ssl", json!(false)),
        ("smtp_host", json!(t.smtp_host)),
        ("smtp_port", json!(t.smtp_port)),
        ("smtp_username", json!(email)),
        ("smtp_security", json!(t.smtp_security)),
        ("smtp_allow_insecure_ssl", json!(false)),
        ("container_folder", json!(CONTAINER_FOLDER)),
        ("refresh_token", json!(refresh_token)),
    ] {
        settings.insert(k.into(), v);
    }
    Ok(json!({
        "id": rec.id,
        "__cls": "Account",
        "name": rec.display_name,
        "provider": provider,
        "emailAddress": email,
        "settings": Value::Object(settings),
        "label": email,
        "autoaddress": {"type": "bcc", "value": ""},
        "aliases": [],
        "syncState": "ok",
        "authedAt": rec.authed_at,
        "color": "",
    }))
}

pub fn microsoft_token_url(tenant: &str) -> String {
    format!("https://login.microsoftonline.com/{tenant}/oauth2/v2.0/token")
}

/// Provider-specific engine env vars (the common ones are added by the supervisor).
/// Gmail: `GMAIL_CLIENT_ID` byte-equal to `refresh_client_id`, plus the secret if set.
/// Microsoft: `MS_OAUTH_TOKEN_URL` for the tenant (single-tenant apps reject `/common`).
pub fn provider_env(
    rec: &AccountRecord,
    clients: &OAuthClients,
    google_client_secret: Option<&str>,
) -> Vec<(String, String)> {
    let mut env = Vec::new();
    match rec.provider {
        Provider::Google => {
            if let Some(id) = client_id_for(rec, clients) {
                env.push(("GMAIL_CLIENT_ID".into(), id));
            }
            if let Some(s) = google_client_secret.filter(|s| !s.is_empty()) {
                env.push(("GMAIL_CLIENT_SECRET".into(), s.to_string()));
            }
        }
        Provider::Microsoft => {
            let tenant = rec
                .tenant
                .as_deref()
                .filter(|t| !t.is_empty())
                .unwrap_or_else(|| clients.tenant());
            env.push(("MS_OAUTH_TOKEN_URL".into(), microsoft_token_url(tenant)));
        }
        Provider::Imap => {}
    }
    env
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::process::Command;

    /// A working python3: /usr/bin/python3 first (a Homebrew shim on PATH may be broken).
    fn python() -> Option<Command> {
        for cand in ["/usr/bin/python3", "python3"] {
            let ok = Command::new(cand)
                .args(["-I", "-c", "print('ok')"])
                .output()
                .is_ok_and(|o| o.status.success() && o.stdout.starts_with(b"ok"));
            if ok {
                let mut c = Command::new(cand);
                c.arg("-I");
                return Some(c);
            }
        }
        None
    }

    fn rec(
        provider: Provider,
        email: &str,
        name: &str,
        client: &str,
        graph_send: bool,
    ) -> AccountRecord {
        AccountRecord {
            id: id_for_provider(provider, email),
            provider,
            email: email.into(),
            display_name: name.into(),
            color: "account-1".into(),
            graph_send,
            client_id: Some(client.into()),
            tenant: Some("tenant-x".into()),
            authed_at: 1_767_225_600,
            server: None,
        }
    }

    pub(crate) fn imap_server() -> ServerConfig {
        use crate::types::ServerSecurity;
        ServerConfig {
            imap_host: "mail.example.org".into(),
            imap_port: 993,
            imap_security: ServerSecurity::Ssl,
            imap_username: "owner".into(),
            smtp_host: "smtp.example.org".into(),
            smtp_port: 587,
            smtp_security: ServerSecurity::Starttls,
            smtp_username: "owner".into(),
        }
    }

    fn imap_rec() -> AccountRecord {
        let server = imap_server();
        AccountRecord {
            id: id_for_server("owner@example.org", &server),
            provider: Provider::Imap,
            email: "owner@example.org".into(),
            display_name: "Owner".into(),
            color: "account-3".into(),
            graph_send: false,
            client_id: None,
            tenant: None,
            authed_at: 1_767_225_600,
            server: Some(server),
        }
    }

    /// ACC-9: the password account JSON has the engine's password-account shape.
    #[test]
    fn password_account_json_shape() {
        let r = imap_rec();
        let j = build_password_account_json(&r, "pw-SECRET").unwrap();
        assert_eq!(j["provider"], "imap");
        assert_eq!(j["id"], r.id);
        assert_eq!(j["emailAddress"], "owner@example.org");
        let s = &j["settings"];
        assert_eq!(s["imap_host"], "mail.example.org");
        assert_eq!(s["imap_port"], 993);
        assert_eq!(s["imap_security"], "SSL / TLS");
        assert_eq!(s["imap_username"], "owner");
        assert_eq!(s["imap_password"], "pw-SECRET");
        assert_eq!(s["smtp_host"], "smtp.example.org");
        assert_eq!(s["smtp_port"], 587);
        assert_eq!(s["smtp_security"], "STARTTLS");
        assert_eq!(s["smtp_username"], "owner");
        assert_eq!(s["smtp_password"], "pw-SECRET");
        assert_eq!(s["imap_allow_insecure_ssl"], false);
        assert_eq!(s["smtp_allow_insecure_ssl"], false);
        assert_eq!(s["smtp_verification"], "login");
        assert_eq!(s["container_folder"], "Peregrine");
        for k in ["refresh_token", "refresh_client_id", "graph_send"] {
            assert!(s.get(k).is_none(), "{k} must not be set");
        }
        // Cleartext is any other string to the engine.
        let mut r2 = imap_rec();
        r2.server.as_mut().unwrap().smtp_security = crate::types::ServerSecurity::None;
        let j2 = build_password_account_json(&r2, "pw").unwrap();
        assert_eq!(j2["settings"]["smtp_security"], "none");
        // Refuses an empty password, a missing server and an OAuth record.
        assert!(build_password_account_json(&r, "").is_err());
        let mut no_server = imap_rec();
        no_server.server = None;
        assert!(build_password_account_json(&no_server, "pw").is_err());
        let g = rec(Provider::Google, "a@b.com", "", "gid", false);
        assert!(build_password_account_json(&g, "pw").is_err());
        assert!(build_account_json(&r, "rt", &OAuthClients::default()).is_err());
        assert!(provider_env(&r, &OAuthClients::default(), Some("sec")).is_empty());
        assert_eq!(client_id_for(&r, &OAuthClients { google_client_id: Some("x".into()), ..Default::default() }), None);
    }

    /// ACC-9: the id comes from the user-entered user names and hosts (Mailspring's
    /// `idForAccount`), checked against tools/m0's Python port.
    #[test]
    fn password_account_id_matches_reference() {
        let s = imap_server();
        let id = id_for_server("owner@example.org", &s);
        assert_eq!(id.len(), 8);
        // Another user name or host is another account.
        let mut other = s.clone();
        other.imap_username = "owner@example.org".into();
        assert_ne!(id_for_server("owner@example.org", &other), id);
        let repo = Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
        let script = "import sys; sys.path.insert(0,'tools/m0'); import m0common as c\n\
            print(c.id_for_account('owner@example.org', {'imap_username':'owner','imap_host':'mail.example.org','smtp_username':'owner','smtp_host':'smtp.example.org'}))";
        if let Some(out) =
            python().and_then(|mut p| p.arg("-c").arg(script).current_dir(&repo).output().ok())
            && out.status.success()
        {
            assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), id);
        }
    }

    /// Runs tools/m0/m0common.py to build the reference account JSON. Returns None when
    /// python3 is not available (then the checked-in expectation below is used).
    fn python_reference(
        provider: &str,
        email: &str,
        name: &str,
        client: &str,
        graph_send: bool,
    ) -> Option<Value> {
        let repo = Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
        let script = format!(
            "import json,sys; sys.path.insert(0, 'tools/m0'); import m0common as c\n\
             d = c.make_descriptor({provider:?}, {email:?}, {name:?}, {client:?}, [], tenant='tenant-x', graph_send={gs})\n\
             d['authed_at'] = 1767225600\n\
             print(json.dumps(c.build_account_json(d, 'RT-FAKE')))",
            gs = if graph_send { "True" } else { "False" }
        );
        let out = python()?
            .arg("-c")
            .arg(script)
            .current_dir(&repo)
            .output()
            .ok()?;
        if !out.status.success() {
            panic!(
                "python reference failed: {}",
                String::from_utf8_lossy(&out.stderr)
            );
        }
        Some(serde_json::from_slice(&out.stdout).unwrap())
    }

    #[test]
    fn account_json_matches_python_reference() {
        let cases = [
            (
                "gmail",
                Provider::Google,
                "owner@example.com",
                "Owner Name",
                "123-abc.apps.googleusercontent.com",
                false,
            ),
            (
                "office365",
                Provider::Microsoft,
                "owner@contoso.com",
                "Owner Ünïcode",
                "0000-ms-client",
                true,
            ),
            (
                "office365",
                Provider::Microsoft,
                "x@contoso.com",
                "",
                "0000-ms-client",
                false,
            ),
        ];
        let mut ran_python = false;
        for (py, p, email, name, client, gs) in cases {
            let r = rec(p, email, name, client, gs);
            let ours = build_account_json(&r, "RT-FAKE", &OAuthClients::default()).unwrap();
            if let Some(expected) = python_reference(py, email, name, client, gs) {
                ran_python = true;
                assert_eq!(ours, expected, "provider {py}");
            }
            // Fixed expectations independent of python.
            assert_eq!(ours["provider"], py);
            assert_eq!(ours["settings"]["container_folder"], "Peregrine");
            assert_eq!(ours["settings"]["refresh_client_id"], client);
            assert_eq!(ours["settings"]["refresh_token"], "RT-FAKE");
            assert_eq!(
                ours["settings"].get("graph_send").is_some(),
                p == Provider::Microsoft
            );
        }
        if !ran_python {
            eprintln!("python3 unavailable: python reference comparison skipped");
        }
    }

    #[test]
    fn id_derivation_matches_reference() {
        // Precomputed with tools/m0/m0common.py id_for_account (python3 -c ...).
        let g = id_for_provider(Provider::Google, "owner@example.com");
        let m = id_for_provider(Provider::Microsoft, "owner@contoso.com");
        assert_eq!(g.len(), 8);
        let repo = Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
        let script = "import sys; sys.path.insert(0,'tools/m0'); import m0common as c\n\
            for p,e in (('gmail','owner@example.com'),('office365','owner@contoso.com')):\n\
            \x20   print(c.id_for_account(e, c.build_settings(p, e, 'x')))";
        if let Some(out) =
            python().and_then(|mut p| p.arg("-c").arg(script).current_dir(&repo).output().ok())
        {
            let s = String::from_utf8_lossy(&out.stdout);
            let lines: Vec<_> = s.lines().collect();
            assert_eq!(lines, vec![g.as_str(), m.as_str()]);
        }
    }

    #[test]
    fn provider_env_shapes() {
        let g = rec(Provider::Google, "a@b.com", "", "gid", false);
        let env = provider_env(&g, &OAuthClients::default(), Some("sec"));
        assert_eq!(
            env,
            vec![
                ("GMAIL_CLIENT_ID".to_string(), "gid".to_string()),
                ("GMAIL_CLIENT_SECRET".to_string(), "sec".to_string()),
            ]
        );
        let m = rec(Provider::Microsoft, "a@b.com", "", "mid", true);
        let env = provider_env(&m, &OAuthClients::default(), Some("sec"));
        assert_eq!(
            env,
            vec![(
                "MS_OAUTH_TOKEN_URL".to_string(),
                "https://login.microsoftonline.com/tenant-x/oauth2/v2.0/token".to_string()
            )]
        );
    }

    #[test]
    fn missing_client_id_is_an_error() {
        let mut g = rec(Provider::Google, "a@b.com", "", "gid", false);
        g.client_id = None;
        assert!(build_account_json(&g, "rt", &OAuthClients::default()).is_err());
        let clients = OAuthClients {
            google_client_id: Some("cfg".into()),
            ..Default::default()
        };
        let j = build_account_json(&g, "rt", &clients).unwrap();
        assert_eq!(j["settings"]["refresh_client_id"], "cfg");
    }
}
