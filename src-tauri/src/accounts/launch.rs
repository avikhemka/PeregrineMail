//! `AccountStore` as the supervisor's `AccountSource`: builds each spawn's account JSON and
//! env from the record, oauth-clients.json and the Keychain (read fresh on every spawn, so a
//! rotated refresh token is used on the next restart).

use anyhow::Result;

use super::AccountStore;
use super::engine_json::{OAuthClients, build_account_json, build_password_account_json, provider_env};
use crate::engine::process::LaunchSpec;
use crate::engine::{AccountSource, LaunchError};
use crate::keychain;
use crate::types::Provider;

impl AccountSource for AccountStore {
    fn account_ids(&self) -> Vec<String> {
        self.list().into_iter().map(|r| r.id).collect()
    }

    fn launch_spec(&self, account_id: &str) -> Result<LaunchSpec, LaunchError> {
        let rec = self
            .get(account_id)
            .ok_or_else(|| LaunchError::Config(format!("unknown account {account_id}")))?;
        if rec.provider == Provider::Imap {
            // ACC-9: the password, read fresh from the Keychain on every spawn.
            let password = self
                .password(account_id)
                .map_err(|e| LaunchError::Config(format!("{e:#}")))?
                .filter(|p| !p.is_empty())
                .ok_or_else(|| {
                    LaunchError::NeedsAuth("no password in the Keychain; enter it again".into())
                })?;
            let account_json = build_password_account_json(&rec, &password)
                .map_err(|e| LaunchError::Config(format!("{e:#}")))?;
            return Ok(LaunchSpec {
                email: rec.email.clone(),
                account_json,
                env: Vec::new(),
                secrets: vec![password],
            });
        }
        let clients = OAuthClients::load().map_err(|e| LaunchError::Config(format!("{e:#}")))?;
        let token = self
            .refresh_token(account_id)
            .map_err(|e| LaunchError::Config(format!("{e:#}")))?
            .filter(|t| !t.is_empty())
            .ok_or_else(|| {
                LaunchError::NeedsAuth("no refresh token in the Keychain; sign in again".into())
            })?;
        // The secret of the client this account's token was issued to (per-client item).
        let google_secret = match rec.provider {
            Provider::Google => match super::engine_json::client_id_for(&rec, &clients) {
                Some(cid) => {
                    keychain::google_client_secret(&cid, clients.google_client_id.as_deref())
                        .map_err(|e| LaunchError::Config(format!("{e:#}")))?
                }
                None => None,
            },
            Provider::Microsoft | Provider::Imap => None,
        };
        let account_json = build_account_json(&rec, &token, &clients)
            .map_err(|e| LaunchError::Config(format!("{e:#}")))?;
        let env = provider_env(&rec, &clients, google_secret.as_deref());
        let mut secrets = vec![token];
        secrets.extend(google_secret);
        Ok(LaunchSpec {
            email: rec.email.clone(),
            account_json,
            env,
            secrets,
        })
    }

    fn save_refresh_token(&self, account_id: &str, token: &str) -> Result<()> {
        self.save_rotated_refresh_token(account_id, token)
    }
}

/// Account JSON for `--mode reset` during removal. Reset reads the account but never talks
/// to the network, so a missing token or client id is replaced by a placeholder (the engine
/// only checks that the fields are present).
pub fn reset_account_json(store: &AccountStore, account_id: &str) -> Result<serde_json::Value> {
    let mut rec = store
        .get(account_id)
        .ok_or_else(|| anyhow::anyhow!("unknown account {account_id}"))?;
    if rec.provider == Provider::Imap {
        let password = store
            .password(account_id)
            .ok()
            .flatten()
            .filter(|p| !p.is_empty())
            .unwrap_or_else(|| "peregrine-reset-placeholder".into());
        return build_password_account_json(&rec, &password);
    }
    let clients = OAuthClients::load().unwrap_or_default();
    if super::engine_json::client_id_for(&rec, &clients).is_none() {
        rec.client_id = Some("peregrine-reset".into());
    }
    let token = store
        .refresh_token(account_id)
        .ok()
        .flatten()
        .filter(|t| !t.is_empty())
        .unwrap_or_else(|| "peregrine-reset-placeholder".into());
    build_account_json(&rec, &token, &clients)
}
