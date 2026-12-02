//! Google access tokens for the core's own Gmail API calls (signature import). The engine
//! refreshes its own token for IMAP/SMTP; this is a separate, small refresh: the account's
//! refresh token (Keychain) is exchanged at the Google token endpoint with the client id and
//! secret the token was issued to. The access token lives only in memory, with its expiry,
//! and is reused while it is valid. Tokens are never logged or put in error messages.

use std::collections::HashMap;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde_json::Value;

use super::{Http, ImportError, NetError};
use crate::oauth::flow::Scrubber;
use crate::oauth::providers::GOOGLE_TOKEN_URL;

/// A token is not reused in its last minute.
const EXPIRY_MARGIN: Duration = Duration::from_secs(60);

/// What the exchange needs. Debug never prints the secrets.
#[derive(Clone)]
pub struct GoogleCreds {
    pub client_id: String,
    pub client_secret: String,
    pub refresh_token: String,
}

impl std::fmt::Debug for GoogleCreds {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("GoogleCreds").field("client_id", &self.client_id).finish_non_exhaustive()
    }
}

struct Cached {
    token: String,
    expires_at: Instant,
}

/// Per-account access tokens, in memory only.
#[derive(Default)]
pub struct TokenCache {
    by_account: Mutex<HashMap<String, Cached>>,
}

impl TokenCache {
    /// A valid access token for `account_id`: the cached one, or a fresh exchange.
    pub async fn get(&self, http: &dyn Http, account_id: &str, creds: &GoogleCreds) -> Result<String, ImportError> {
        if let Some(c) = self.by_account.lock().get(account_id)
            && c.expires_at > Instant::now() + EXPIRY_MARGIN
        {
            return Ok(c.token.clone());
        }
        let (token, ttl) = exchange(http, creds).await?;
        self.by_account
            .lock()
            .insert(account_id.to_string(), Cached { token: token.clone(), expires_at: Instant::now() + ttl });
        Ok(token)
    }

    /// Forget the account's token (the API refused it, or the account was removed).
    pub fn invalidate(&self, account_id: &str) {
        self.by_account.lock().remove(account_id);
    }
}

fn scrubber(creds: &GoogleCreds) -> Scrubber {
    let mut s = Scrubber::default();
    s.add(&creds.client_secret);
    s.add(&creds.refresh_token);
    s
}

/// refresh_token grant. Returns the access token and its lifetime.
async fn exchange(http: &dyn Http, creds: &GoogleCreds) -> Result<(String, Duration), ImportError> {
    let scrub = scrubber(creds);
    let form = vec![
        ("client_id".to_string(), creds.client_id.clone()),
        ("client_secret".to_string(), creds.client_secret.clone()),
        ("refresh_token".to_string(), creds.refresh_token.clone()),
        ("grant_type".to_string(), "refresh_token".to_string()),
    ];
    let resp = http.post_form(GOOGLE_TOKEN_URL, form).await.map_err(|e| match e {
        NetError::Offline => ImportError::offline(),
        NetError::Other(m) => ImportError::new("network", format!("Could not reach Google: {}", scrub.scrub(&m))),
    })?;
    let body: Value = serde_json::from_str(&resp.body).unwrap_or(Value::Null);
    if !(200..300).contains(&resp.status) {
        let error = body.get("error").and_then(Value::as_str).unwrap_or("");
        return Err(match error {
            "invalid_grant" => ImportError::token_refused(),
            "invalid_client" | "unauthorized_client" => ImportError::new(
                "oauth-client",
                "Google rejected the OAuth client for this account. Check the Google client ID and secret in Settings → Accounts, then sign in again.",
            ),
            _ => ImportError::new(
                "token",
                format!("Google did not issue an access token (HTTP {}{}).", resp.status, if error.is_empty() { String::new() } else { format!(", {}", scrub.scrub(error)) }),
            ),
        });
    }
    let token = body.get("access_token").and_then(Value::as_str).unwrap_or("").to_string();
    if token.is_empty() {
        return Err(ImportError::new("token", "Google's token response had no access token."));
    }
    let ttl = body.get("expires_in").and_then(Value::as_u64).unwrap_or(3600);
    Ok((token, Duration::from_secs(ttl)))
}
