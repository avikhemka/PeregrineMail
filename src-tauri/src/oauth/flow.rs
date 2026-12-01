//! The browser sign-in: PKCE + state, loopback redirect, code exchange, profile lookup and
//! scope checks. A port of tools/m0/oauth.py `run()`. Tokens, codes and the verifier are
//! never logged; provider error text is scrubbed of them before it is surfaced.

use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde_json::Value;

use super::loopback::{Callback, Receiver, safe_text};
use super::pkce::{Pkce, random_token};
use super::providers as p;
use crate::types::{CmdError, Provider};

/// How long to wait for the browser redirect.
pub const BROWSER_TIMEOUT: Duration = Duration::from_secs(300);
const HTTP_TIMEOUT: Duration = Duration::from_secs(30);

pub enum Client {
    Google { client_id: String, client_secret: String },
    Microsoft { client_id: String, tenant: String },
}

impl Client {
    pub fn provider(&self) -> Provider {
        match self {
            Client::Google { .. } => Provider::Google,
            Client::Microsoft { .. } => Provider::Microsoft,
        }
    }
}

/// Result of a successful sign-in; handed to `AccountStore::add` as a `NewAccount`.
pub struct SignedIn {
    pub email: String,
    pub display_name: String,
    pub refresh_token: String,
    pub graph_send: bool,
}

impl std::fmt::Debug for SignedIn {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SignedIn")
            .field("email", &self.email)
            .field("graph_send", &self.graph_send)
            .finish_non_exhaustive()
    }
}

/// Replaces known secrets in text with `[redacted]`.
#[derive(Default)]
pub struct Scrubber(Vec<String>);

impl Scrubber {
    pub fn add(&mut self, s: &str) {
        if s.len() >= 8 {
            self.0.push(s.to_string());
        }
    }
    pub fn scrub(&self, text: &str) -> String {
        let mut out = text.to_string();
        for s in &self.0 {
            out = out.replace(s.as_str(), "[redacted]");
        }
        out
    }
}

fn err(code: &str, msg: impl Into<String>) -> CmdError {
    CmdError::new(code, msg)
}

fn with_hint(msg: String) -> String {
    match p::hint_for_error(&msg) {
        Some(h) => format!("{msg}\n{h}"),
        None => msg,
    }
}

/// Run the whole sign-in. `open_browser` is called with the authorize URL. `login_hint`
/// (re-authentication of a known account, ACC-5) pre-selects that mailbox at the provider.
pub async fn sign_in(
    client: Client,
    login_hint: Option<&str>,
    open_browser: impl FnOnce(&str) -> anyhow::Result<()>,
) -> Result<SignedIn, CmdError> {
    let pkce = Pkce::new();
    let state = random_token();
    let mut scrub = Scrubber::default();
    scrub.add(&pkce.verifier);

    let is_ms = matches!(client, Client::Microsoft { .. });
    let mut receiver = Receiver::bind(state.clone(), is_ms)
        .await
        .map_err(|e| err("oauth-loopback", format!("Could not open the local sign-in listener: {e}")))?;
    let (redirect_uri, url) = match &client {
        Client::Google { client_id, .. } => {
            let r = p::google_redirect_uri(receiver.port);
            let u = p::google_auth_url(client_id, &r, &pkce.challenge, &state, login_hint);
            (r, u)
        }
        Client::Microsoft { client_id, tenant } => {
            let r = p::microsoft_redirect_uri(receiver.port);
            let u = p::microsoft_auth_url(client_id, tenant, &r, &pkce.challenge, &state, login_hint);
            (r, u)
        }
    };
    log::info!("oauth: waiting for {:?} sign-in redirect on {redirect_uri}", client.provider());
    open_browser(&url).map_err(|e| err("oauth-browser", format!("Could not open the browser: {e}")))?;

    let cb = receiver.wait(BROWSER_TIMEOUT).await.map_err(|_| {
        err(
            "oauth-timeout",
            "Timed out after 5 minutes waiting for the browser. Start the sign-in again.",
        )
    })?;
    if receiver.ignored() > 0 {
        log::info!("oauth: ignored {} stray request(s) to the loopback listener", receiver.ignored());
    }
    drop(receiver);
    let code = match cb {
        Callback::Code(c) => c,
        Callback::Error { error, description } => {
            let text = safe_text(&format!("{error}: {description}"));
            let code = if error == "access_denied" { "oauth-denied" } else { "oauth-provider" };
            return Err(err(code, with_hint(format!("Sign-in failed: {text}"))));
        }
    };
    scrub.add(&code);

    let http = reqwest::Client::builder()
        .timeout(HTTP_TIMEOUT)
        .user_agent("Peregrine")
        .build()
        .map_err(|e| err("internal", e.to_string()))?;

    match client {
        Client::Google { client_id, client_secret } => {
            scrub.add(&client_secret);
            let form = [
                ("code", code.as_str()),
                ("client_id", client_id.as_str()),
                ("client_secret", client_secret.as_str()),
                ("redirect_uri", redirect_uri.as_str()),
                ("code_verifier", pkce.verifier.as_str()),
                ("grant_type", "authorization_code"),
            ];
            let tok = post_form(&http, p::GOOGLE_TOKEN_URL, &form, &mut scrub)
                .await
                .map_err(|m| err("oauth-token", with_hint(format!("Token exchange failed: {m}"))))?;
            let refresh_token = require_refresh_token(&tok, false)?;
            let granted = str_field(&tok, "scope");
            if !p::google_grants_mail(&granted) {
                return Err(err(
                    "oauth-scope-missing",
                    "Google did not grant full Gmail access (https://mail.google.com/). The box for reading and \
                     sending mail was probably left unticked, or the scope is missing from the consent screen. \
                     Sign in again and allow full Gmail access.",
                ));
            }
            let access = str_field(&tok, "access_token");
            let me = get_json(&http, p::GOOGLE_USERINFO_URL, &access, &scrub)
                .await
                .map_err(|m| err("oauth-profile", format!("Could not read the signed-in user's profile: {m}")))?;
            let claims = id_token_claims(&str_field(&tok, "id_token"));
            let email = first_non_empty(&[str_field(&me, "email"), str_field(&claims, "email")]).to_lowercase();
            let name = first_non_empty(&[str_field(&me, "name"), str_field(&claims, "name")]);
            finish(email, name, refresh_token, false)
        }
        Client::Microsoft { client_id, tenant } => {
            let token_url = p::microsoft_token_url(&tenant);
            let exchange_scopes = p::microsoft_exchange_scopes(&p::microsoft_scopes()).join(" ");
            let form = [
                ("code", code.as_str()),
                ("client_id", client_id.as_str()),
                ("scope", exchange_scopes.as_str()),
                ("code_verifier", pkce.verifier.as_str()),
                ("grant_type", "authorization_code"),
                ("redirect_uri", redirect_uri.as_str()),
            ];
            let tok = post_form(&http, &token_url, &form, &mut scrub)
                .await
                .map_err(|m| err("oauth-token", with_hint(format!("Token exchange failed: {m}"))))?;
            let refresh_token = require_refresh_token(&tok, true)?;
            let granted = str_field(&tok, "scope");
            let graph_send = p::grants_graph_send(&granted);

            // Make the exact refresh the engine makes for its IMAP/SMTP token (Mail audience).
            let refresh_token = verify_outlook_consent(&http, &token_url, &client_id, refresh_token, &mut scrub).await?;

            let access = str_field(&tok, "access_token");
            let me = get_json(&http, p::GRAPH_ME_URL, &access, &scrub)
                .await
                .map_err(|m| err("oauth-profile", format!("Could not read the signed-in user's profile: {m}")))?;
            let claims = id_token_claims(&str_field(&tok, "id_token"));
            let email = first_non_empty(&[
                str_field(&me, "mail"),
                str_field(&me, "userPrincipalName"),
                str_field(&claims, "email"),
                str_field(&claims, "preferred_username"),
            ])
            .to_lowercase();
            let name = first_non_empty(&[str_field(&me, "displayName"), str_field(&claims, "name")]);
            finish(email, name, refresh_token, graph_send)
        }
    }
}

fn finish(email: String, name: String, refresh_token: String, graph_send: bool) -> Result<SignedIn, CmdError> {
    let email = safe_text(email.trim());
    if !email.contains('@') {
        return Err(err(
            "oauth-profile",
            "The provider did not return an email address for this account (does it have a mailbox?).",
        ));
    }
    let display_name = safe_text(name.trim());
    Ok(SignedIn { email, display_name, refresh_token, graph_send })
}

fn require_refresh_token(tok: &Value, microsoft: bool) -> Result<String, CmdError> {
    let rt = str_field(tok, "refresh_token");
    if rt.is_empty() {
        let mut m = "The token response had no refresh token, so Peregrine could not keep the mailbox in sync.".to_string();
        if microsoft {
            m.push_str(" Check that offline_access is among the app's delegated permissions.");
        }
        return Err(err("oauth-token", m));
    }
    Ok(rt)
}

/// tools/m0/oauth.py verify_outlook_consent: refresh with scope = IMAP.AccessAsUser.All +
/// SMTP.Send, no secret, against the tenant token URL. Returns the refresh token to keep
/// (Microsoft may rotate it here).
async fn verify_outlook_consent(
    http: &reqwest::Client,
    token_url: &str,
    client_id: &str,
    refresh_token: String,
    scrub: &mut Scrubber,
) -> Result<String, CmdError> {
    let scope = p::MS_OUTLOOK_SCOPES.join(" ");
    let form = [
        ("grant_type", "refresh_token"),
        ("client_id", client_id),
        ("refresh_token", refresh_token.as_str()),
        ("scope", scope.as_str()),
    ];
    let tok = post_form(http, token_url, &form, scrub).await.map_err(|m| {
        err(
            "oauth-scope-missing",
            with_hint(format!(
                "Microsoft refused the IMAP/SMTP token the mail engine needs (IMAP.AccessAsUser.All + SMTP.Send): {m}\n\
                 The engine requests SMTP.Send on every mail-token refresh, even when mail is sent through Graph, \
                 so SMTP.Send must be consented (delegated permission, with admin consent where the tenant requires it)."
            )),
        )
    })?;
    let missing = p::missing_outlook_scopes(&str_field(&tok, "scope"));
    if str_field(&tok, "access_token").is_empty() || !missing.is_empty() {
        let what = if missing.is_empty() { "an access token".to_string() } else { missing.join(" ") };
        return Err(err(
            "oauth-scope-missing",
            format!(
                "Microsoft issued the IMAP/SMTP token without {what}. The mail engine needs both \
                 IMAP.AccessAsUser.All and SMTP.Send. Add them under API permissions in the Entra app, \
                 grant admin consent, and sign in again."
            ),
        ));
    }
    let rotated = str_field(&tok, "refresh_token");
    Ok(if rotated.is_empty() { refresh_token } else { rotated })
}

async fn post_form(
    http: &reqwest::Client,
    url: &str,
    form: &[(&str, &str)],
    scrub: &mut Scrubber,
) -> Result<Value, String> {
    let resp = http
        .post(url)
        .header("Accept", "application/json")
        .form(form)
        .send()
        .await
        .map_err(|e| format!("could not reach {}: {}", strip_query(url), e.without_url()))?;
    let v = read_json(resp, url, scrub).await?;
    for k in ["access_token", "refresh_token", "id_token"] {
        scrub.add(&str_field(&v, k));
    }
    Ok(v)
}

async fn get_json(http: &reqwest::Client, url: &str, bearer: &str, scrub: &Scrubber) -> Result<Value, String> {
    let resp = http
        .get(url)
        .header("Accept", "application/json")
        .bearer_auth(bearer)
        .send()
        .await
        .map_err(|e| format!("could not reach {}: {}", strip_query(url), e.without_url()))?;
    read_json(resp, url, scrub).await
}

async fn read_json(resp: reqwest::Response, url: &str, scrub: &Scrubber) -> Result<Value, String> {
    let status = resp.status();
    let body = resp.text().await.map_err(|e| format!("reading {}: {}", strip_query(url), e.without_url()))?;
    if !status.is_success() {
        return Err(format!(
            "{} returned HTTP {}: {}",
            strip_query(url),
            status.as_u16(),
            safe_text(&scrub.scrub(&provider_error_text(&body)))
        ));
    }
    serde_json::from_str(&body).map_err(|_| format!("{} returned a response that is not JSON", strip_query(url)))
}

fn strip_query(url: &str) -> &str {
    url.split('?').next().unwrap_or(url)
}

/// OAuth (`{error, error_description}`) or Graph (`{error: {code, message}}`) error text.
pub fn provider_error_text(body: &str) -> String {
    match serde_json::from_str::<Value>(body) {
        Ok(j) => match j.get("error") {
            Some(Value::Object(o)) => format!(
                "{}: {}",
                o.get("code").and_then(Value::as_str).unwrap_or(""),
                o.get("message").and_then(Value::as_str).unwrap_or("")
            ),
            Some(e) => format!(
                "{}: {}",
                e.as_str().unwrap_or(""),
                j.get("error_description").and_then(Value::as_str).unwrap_or("")
            ),
            None => body.chars().take(400).collect(),
        },
        Err(_) => body.chars().take(400).collect(),
    }
}

fn str_field(v: &Value, k: &str) -> String {
    v.get(k).and_then(Value::as_str).unwrap_or("").to_string()
}

fn first_non_empty(vals: &[String]) -> String {
    vals.iter().find(|s| !s.trim().is_empty()).cloned().unwrap_or_default()
}

/// Claims of an id_token received directly from the token endpoint over TLS (not verified;
/// only used as a fallback for the email/name).
pub fn id_token_claims(token: &str) -> Value {
    token
        .split('.')
        .nth(1)
        .and_then(|part| URL_SAFE_NO_PAD.decode(part.trim_end_matches('=')).ok())
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or(Value::Null)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn jwt_claims() {
        let payload = URL_SAFE_NO_PAD.encode(br#"{"email":"a@b.com","preferred_username":"x@y.com","name":"A"}"#);
        let tok = format!("eyJhbGciOiJub25lIn0.{payload}.sig");
        let c = id_token_claims(&tok);
        assert_eq!(str_field(&c, "email"), "a@b.com");
        assert_eq!(str_field(&c, "name"), "A");
        assert_eq!(id_token_claims("garbage"), Value::Null);
        assert_eq!(id_token_claims(""), Value::Null);
    }

    #[test]
    fn error_text() {
        assert_eq!(
            provider_error_text(r#"{"error":"invalid_grant","error_description":"AADSTS65001: no consent"}"#),
            "invalid_grant: AADSTS65001: no consent"
        );
        assert_eq!(
            provider_error_text(r#"{"error":{"code":"InvalidAuthenticationToken","message":"bad"}}"#),
            "InvalidAuthenticationToken: bad"
        );
        assert_eq!(provider_error_text("oops"), "oops");
    }

    #[test]
    fn scrubber_redacts() {
        let mut s = Scrubber::default();
        s.add("secret-code-123");
        s.add("short"); // too short to scrub safely
        assert_eq!(s.scrub("x secret-code-123 y short"), "x [redacted] y short");
    }

    #[test]
    fn finish_requires_email() {
        assert!(finish("".into(), "n".into(), "rt".into(), false).is_err());
        let ok = finish(" a@b.com ".into(), " Name ".into(), "rt".into(), true).unwrap();
        assert_eq!(ok.email, "a@b.com");
        assert_eq!(ok.display_name, "Name");
        assert!(!format!("{ok:?}").contains("rt\""));
    }

    #[test]
    fn missing_refresh_token() {
        let e = require_refresh_token(&serde_json::json!({"access_token": "x"}), true).unwrap_err();
        assert_eq!(e.code, "oauth-token");
        assert!(e.message.contains("offline_access"));
    }
}
