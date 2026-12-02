use std::sync::atomic::{AtomicU64, Ordering};

use parking_lot::Mutex;
use tauri::State;
use tokio::sync::oneshot;

use super::config;
use super::flow::{self, Client};
use crate::accounts::NewAccount;
use crate::keychain;
use crate::state::AppState;
use crate::types::{AccountSummary, CmdError, CmdResult, OAuthConfig, OAuthConfigInput, Provider};

/// The sign-in in progress, if any: (id, cancel sender). Starting a new one cancels it.
static ACTIVE: Mutex<Option<(u64, oneshot::Sender<()>)>> = Mutex::new(None);
static NEXT_ID: AtomicU64 = AtomicU64::new(1);

/// The Google client secret saved for the configured Google client (per-client Keychain item).
fn google_secret(cfg: &config::OAuthClients) -> CmdResult<Option<String>> {
    let Some(cid) = cfg.google_client_id.as_deref() else {
        return Ok(None);
    };
    keychain::google_client_secret(cid, Some(cid))
        .map_err(|e| CmdError::new("keychain", format!("Could not read the Google client secret from the Keychain: {e:#}")))
}

#[tauri::command]
pub async fn oauth_config_get() -> CmdResult<OAuthConfig> {
    let cfg = config::load();
    let c2 = cfg.clone();
    let google_secret_set = tokio::task::spawn_blocking(move || google_secret(&c2))
        .await
        .map_err(|e| CmdError::new("internal", e.to_string()))?
        .unwrap_or_else(|e| {
            log::warn!("{}", e.message);
            None
        })
        .is_some();
    Ok(OAuthConfig {
        google_client_id: cfg.google_client_id,
        google_secret_set,
        microsoft_client_id: cfg.microsoft_client_id,
        microsoft_tenant: cfg.microsoft_tenant,
    })
}

#[tauri::command]
pub async fn oauth_config_set(config: OAuthConfigInput) -> CmdResult<()> {
    tokio::task::spawn_blocking(move || -> CmdResult<()> {
        let current = config::load();
        let merged = config::merge(&current, &config).map_err(|m| CmdError::new("invalid-config", m))?;
        // The legacy single secret belongs to the client configured before this change.
        if let Err(e) = keychain::migrate_legacy_google_secret(current.google_client_id.as_deref()) {
            log::warn!("oauth: could not migrate the legacy Google client secret: {e:#}");
        }
        if let Some(secret) = config.google_client_secret.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let cid = merged.google_client_id.as_deref().ok_or_else(|| {
                CmdError::new("invalid-config", "Set the Google client ID together with its secret.")
            })?;
            keychain::set_google_client_secret(cid, secret).map_err(|e| {
                CmdError::new("keychain", format!("Could not store the Google client secret in the Keychain: {e:#}"))
            })?;
        }
        config::save(&merged)?;
        Ok(())
    })
    .await
    .map_err(|e| CmdError::new("internal", e.to_string()))?
}

/// Cancel the sign-in in progress (no-op when there is none). Additive to the M1 contract.
#[tauri::command]
pub async fn oauth_cancel() -> CmdResult<()> {
    if let Some((_, tx)) = ACTIVE.lock().take() {
        let _ = tx.send(());
    }
    Ok(())
}

fn client_for(provider: Provider) -> CmdResult<Client> {
    let cfg = config::load();
    match provider {
        Provider::Google => {
            let client_id = cfg.google_client_id.clone().ok_or_else(|| {
                CmdError::new("oauth-config-missing", "Set the Google OAuth client ID first.")
            })?;
            let client_secret = google_secret(&cfg)?.ok_or_else(|| {
                CmdError::new("oauth-config-missing", "Set the Google OAuth client secret first.")
            })?;
            Ok(Client::Google { client_id, client_secret })
        }
        Provider::Microsoft => {
            let client_id = cfg.microsoft_client_id.clone().ok_or_else(|| {
                CmdError::new("oauth-config-missing", "Set the Microsoft (Entra) application client ID first.")
            })?;
            Ok(Client::Microsoft { client_id, tenant: cfg.microsoft_tenant_or_default().to_string() })
        }
        Provider::Imap => Err(imap_not_oauth()),
    }
}

/// ACC-9: IMAP/SMTP accounts use a password (`imap_account_add` / `imap_password_update`).
fn imap_not_oauth() -> CmdError {
    CmdError::new("invalid", "IMAP/SMTP accounts use a password, not a browser sign-in.")
}

/// ACC-5: re-authentication of `expected` must come back as that mailbox. Signing in as
/// someone else in the browser would otherwise add a second account and leave this one at
/// needs-auth. Case-insensitive, surrounding blanks ignored. Returns the address to store:
/// on re-auth the stored one (the account id is derived from it case-sensitively, so a
/// provider that changes the case must not mint a second account), else the signed-in one.
pub(crate) fn check_reauth_email(expected: Option<&str>, signed_in: &str) -> CmdResult<String> {
    let Some(expected) = expected else { return Ok(signed_in.to_string()) };
    if expected.trim().eq_ignore_ascii_case(signed_in.trim()) {
        return Ok(expected.to_string());
    }
    Err(CmdError::new(
        "oauth-wrong-account",
        format!(
            "Signed in as {}, but this account is {}. Sign in with {} instead.",
            signed_in.trim(),
            expected.trim(),
            expected.trim()
        ),
    ))
}

/// Runs the browser sign-in, then `state.accounts.add(..)`, then starts the account's engine
/// (or restarts it when the account is already running).
///
/// `account_id` (optional, ACC-5): re-authenticate that existing account. The provider is
/// asked to pre-select its address (`login_hint`), and a sign-in that returns a different
/// mailbox fails with `oauth-wrong-account` before anything is stored or restarted.
#[tauri::command]
pub async fn oauth_sign_in(
    state: State<'_, AppState>,
    ai: State<'_, std::sync::Arc<crate::ai::AiService>>,
    sigimport: State<'_, std::sync::Arc<crate::gmailsig::SigImport>>,
    provider: Provider,
    account_id: Option<String>,
) -> CmdResult<AccountSummary> {
    if provider == Provider::Imap {
        return Err(imap_not_oauth());
    }
    let expected_email = match account_id.as_deref() {
        None => None,
        Some(id) => {
            let rec = state
                .accounts
                .get(id)
                .ok_or_else(|| CmdError::new("not-found", format!("No account {id}")))?;
            if rec.provider != provider {
                let name = match provider {
                    Provider::Google => "Google",
                    Provider::Microsoft => "Microsoft 365",
                    Provider::Imap => "IMAP/SMTP",
                };
                return Err(CmdError::new("invalid", format!("{} is not a {name} account", rec.email)));
            }
            Some(rec.email)
        }
    };
    let client = tokio::task::spawn_blocking(move || client_for(provider))
        .await
        .map_err(|e| CmdError::new("internal", e.to_string()))??;
    let (used_client_id, used_tenant) = match &client {
        Client::Google { client_id, .. } => (client_id.clone(), None),
        Client::Microsoft { client_id, tenant } => (client_id.clone(), Some(tenant.clone())),
    };

    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    let (cancel_tx, cancel_rx) = oneshot::channel::<()>();
    if let Some((_, prev)) = ACTIVE.lock().replace((id, cancel_tx)) {
        let _ = prev.send(()); // a new sign-in supersedes the old one
    }

    let open = |url: &str| -> anyhow::Result<()> {
        tauri_plugin_opener::open_url(url, None::<&str>).map_err(|e| anyhow::anyhow!("{e}"))
    };
    let result = tokio::select! {
        r = flow::sign_in(client, expected_email.as_deref(), open) => r,
        _ = cancel_rx => Err(CmdError::new("oauth-cancelled", "Sign-in cancelled.")),
    };
    {
        let mut slot = ACTIVE.lock();
        if slot.as_ref().is_some_and(|(i, _)| *i == id) {
            *slot = None;
        }
    }
    let signed_in = result?;
    // The browser step can take minutes: the account may have been removed meanwhile, and a
    // re-auth must not bring it back.
    if let Some(id) = account_id.as_deref()
        && (state.accounts.get(id).is_none() || state.engine.is_removing(id))
    {
        return Err(CmdError::new(
            "not-found",
            "This account was removed while you were signing in. Nothing was saved.",
        ));
    }
    // Nothing is saved and no engine is touched when the wrong mailbox came back.
    let email = check_reauth_email(expected_email.as_deref(), &signed_in.email)?;

    // The record keeps the client that issued the token (not oauth-clients.json as it is
    // now: the user may have edited it while the browser step was pending).
    let new = NewAccount {
        provider,
        email,
        display_name: signed_in.display_name,
        refresh_token: signed_in.refresh_token,
        graph_send: signed_in.graph_send,
        client_id: used_client_id,
        tenant: used_tenant,
    };
    let accounts = state.accounts.clone();
    let before: std::collections::HashSet<String> = state.accounts.list().into_iter().map(|r| r.id).collect();
    let record = tokio::task::spawn_blocking(move || accounts.add(new))
        .await
        .map_err(|e| CmdError::new("internal", e.to_string()))?
        .map_err(|e| CmdError::new("account", format!("Signed in, but the account could not be saved: {e:#}")))?;
    log::info!("oauth: added {:?} account {}", provider, record.id);
    if !before.contains(&record.id) {
        // Before its engine starts: with automatic AI on, a new mailbox starts with AI off.
        crate::ai::commands::new_account_ai_default(ai.inner(), &record.id).await;
    }

    // Re-sign-in of a running account: restart it so it picks up the new token and client
    // (restart_account holds for remote tasks such as an in-flight send); rotations reported
    // by the old process from now on are ignored (credentials generation).
    state.engine.credentials_replaced(&record.id);
    if state.engine.is_running(&record.id) {
        let engine = state.engine.clone();
        let rid = record.id.clone();
        tauri::async_runtime::spawn(async move { engine.restart_account(&rid).await });
    } else {
        state.engine.start_account(&record.id);
    }
    // Gmail signatures: in the background, after the first inbox paint; never delays this
    // result. A re-auth of an account never imported (e.g. the Gmail API was off) retries too.
    if provider == Provider::Google {
        let s = sigimport.inner().clone();
        let rid = record.id.clone();
        let new = !before.contains(&record.id);
        tauri::async_runtime::spawn(async move {
            let todo = new || tokio::task::spawn_blocking({
                let s = s.clone();
                let rid = rid.clone();
                move || s.never_imported().contains(&rid)
            })
            .await
            .unwrap_or(false);
            if todo {
                s.spawn_auto(rid, crate::gmailsig::SIGN_IN_DELAY);
            }
        });
    }
    let (sync_state, detail) = state.engine.state_of(&record.id);
    Ok(record.summary(sync_state, detail))
}

#[cfg(test)]
mod tests {
    use super::check_reauth_email;

    #[test]
    fn reauth_without_an_expected_account_accepts_anyone() {
        assert_eq!(check_reauth_email(None, "new@example.com").unwrap(), "new@example.com");
    }

    #[test]
    fn reauth_same_mailbox_matches_case_insensitively() {
        // The stored address is kept, so the derived account id cannot change.
        assert_eq!(check_reauth_email(Some("Owner@Example.com"), "owner@example.com").unwrap(), "Owner@Example.com");
        assert_eq!(check_reauth_email(Some("owner@example.com"), "OWNER@EXAMPLE.COM").unwrap(), "owner@example.com");
        assert!(check_reauth_email(Some(" owner@example.com "), "owner@example.com").is_ok());
    }

    #[test]
    fn reauth_other_mailbox_is_refused_with_both_addresses() {
        let e = check_reauth_email(Some("owner@example.com"), "someone@example.com").unwrap_err();
        assert_eq!(e.code, "oauth-wrong-account");
        assert!(e.message.contains("someone@example.com"), "{}", e.message);
        assert!(e.message.contains("owner@example.com"), "{}", e.message);
    }
}
