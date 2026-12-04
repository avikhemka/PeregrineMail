//! macOS Keychain access (generic passwords under `paths::keychain_service()`). Owner: W1.
//! Item keys (the Keychain "account" attribute): `<accountId>:refresh_token`,
//! `<accountId>:password` (ACC-9 IMAP/SMTP password accounts),
//! `google:client_secret:<clientId>` (one per Google OAuth client, so an account keeps working
//! with the secret of the client its token was issued to after the configured client changes).
//! The pre-M1-fix single item `google:client_secret` is migrated to the per-client key of the
//! client configured at the time (`migrate_legacy_google_secret`).
//!
//! Items are written by this signed binary through the Security framework, so the item ACL
//! trusts Peregrine. `set` updates an existing item in place (add, then update on
//! `errSecDuplicateItem`) rather than delete-then-add: a crash between the delete and the add
//! would lose a freshly rotated refresh token, which the engine reports exactly once.
//! Secret values are never logged or put in error messages.

use anyhow::{Context, Result};
use security_framework::passwords;

use crate::paths::keychain_service;

/// `errSecItemNotFound`.
const ERR_SEC_ITEM_NOT_FOUND: i32 = -25300;

pub fn refresh_token_key(account_id: &str) -> String {
    format!("{account_id}:refresh_token")
}

/// ACC-9: the password of a generic IMAP/SMTP account (used for both IMAP and SMTP).
pub fn password_key(account_id: &str) -> String {
    format!("{account_id}:password")
}

/// Legacy single Google client secret item (before per-client keys). Migrated on first use.
pub const LEGACY_GOOGLE_CLIENT_SECRET_KEY: &str = "google:client_secret";

pub fn google_client_secret_key(client_id: &str) -> String {
    format!("{LEGACY_GOOGLE_CLIENT_SECRET_KEY}:{client_id}")
}

/// The Google client secret stored for `client_id` (after migrating the legacy item to the
/// client configured now, `configured_id`). Empty values count as missing.
pub fn google_client_secret(client_id: &str, configured_id: Option<&str>) -> Result<Option<String>> {
    google_client_secret_in(keychain_service(), client_id, configured_id)
}

/// Store the secret of Google client `client_id` (and drop the legacy item).
pub fn set_google_client_secret(client_id: &str, secret: &str) -> Result<()> {
    set_in(keychain_service(), &google_client_secret_key(client_id), secret)?;
    delete_in(keychain_service(), LEGACY_GOOGLE_CLIENT_SECRET_KEY)
}

/// Moves the legacy `google:client_secret` item to `google:client_secret:<configured_id>`: the
/// legacy secret was entered for the client configured in oauth-clients.json. An existing
/// per-client item wins. Call with the configuration as it was before any change.
pub fn migrate_legacy_google_secret(configured_id: Option<&str>) -> Result<()> {
    migrate_legacy_google_secret_in(keychain_service(), configured_id)
}

pub(crate) fn migrate_legacy_google_secret_in(service: &str, configured_id: Option<&str>) -> Result<()> {
    let Some(cid) = configured_id.filter(|c| !c.is_empty()) else {
        return Ok(());
    };
    let Some(legacy) = get_in(service, LEGACY_GOOGLE_CLIENT_SECRET_KEY)? else {
        return Ok(());
    };
    let key = google_client_secret_key(cid);
    if get_in(service, &key)?.is_none_or(|s| s.is_empty()) && !legacy.is_empty() {
        set_in(service, &key, &legacy)?;
    }
    delete_in(service, LEGACY_GOOGLE_CLIENT_SECRET_KEY)
}

pub(crate) fn google_client_secret_in(
    service: &str,
    client_id: &str,
    configured_id: Option<&str>,
) -> Result<Option<String>> {
    migrate_legacy_google_secret_in(service, configured_id)?;
    Ok(get_in(service, &google_client_secret_key(client_id))?.filter(|s| !s.is_empty()))
}

pub fn set(key: &str, secret: &str) -> Result<()> {
    set_in(keychain_service(), key, secret)
}

pub fn get(key: &str) -> Result<Option<String>> {
    get_in(keychain_service(), key)
}

/// Deleting a missing item is not an error.
pub fn delete(key: &str) -> Result<()> {
    delete_in(keychain_service(), key)
}

pub(crate) fn set_in(service: &str, key: &str, secret: &str) -> Result<()> {
    passwords::set_generic_password(service, key, secret.as_bytes())
        .with_context(|| format!("keychain: could not store item {key}"))
}

pub(crate) fn get_in(service: &str, key: &str) -> Result<Option<String>> {
    match passwords::get_generic_password(service, key) {
        Ok(bytes) => {
            let s = String::from_utf8(bytes)
                .map_err(|_| anyhow::anyhow!("keychain: item {key} is not UTF-8"))?;
            Ok(Some(s))
        }
        Err(e) if e.code() == ERR_SEC_ITEM_NOT_FOUND => Ok(None),
        Err(e) => Err(anyhow::anyhow!("keychain: could not read item {key}: {e}")),
    }
}

pub(crate) fn delete_in(service: &str, key: &str) -> Result<()> {
    match passwords::delete_generic_password(service, key) {
        Ok(()) => Ok(()),
        Err(e) if e.code() == ERR_SEC_ITEM_NOT_FOUND => Ok(()),
        Err(e) => Err(anyhow::anyhow!(
            "keychain: could not delete item {key}: {e}"
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Uses a throwaway service so it never touches real Peregrine items, and cleans up.
    #[test]
    fn roundtrip_with_throwaway_service() {
        let service = format!("com.peregrine.test.{}", uuid::Uuid::new_v4());
        let key = "acct1:refresh_token";
        assert_eq!(get_in(&service, key).unwrap(), None);
        set_in(&service, key, "first-value").unwrap();
        assert_eq!(
            get_in(&service, key).unwrap().as_deref(),
            Some("first-value")
        );
        // Update in place (rotation).
        set_in(&service, key, "second-value").unwrap();
        assert_eq!(
            get_in(&service, key).unwrap().as_deref(),
            Some("second-value")
        );
        delete_in(&service, key).unwrap();
        assert_eq!(get_in(&service, key).unwrap(), None);
        // Deleting again is fine.
        delete_in(&service, key).unwrap();
    }

    #[test]
    fn google_secret_is_per_client_and_legacy_migrates_to_configured_client() {
        let service = format!("com.peregrine.test.{}", uuid::Uuid::new_v4());
        // Legacy item belongs to the client configured when it was saved (A).
        set_in(&service, LEGACY_GOOGLE_CLIENT_SECRET_KEY, "secret-a").unwrap();
        assert_eq!(
            google_client_secret_in(&service, "A", Some("A")).unwrap().as_deref(),
            Some("secret-a")
        );
        assert_eq!(get_in(&service, LEGACY_GOOGLE_CLIENT_SECRET_KEY).unwrap(), None);
        // A new client B gets its own secret; A's account still finds A's.
        set_in(&service, &google_client_secret_key("B"), "secret-b").unwrap();
        assert_eq!(
            google_client_secret_in(&service, "A", Some("B")).unwrap().as_deref(),
            Some("secret-a")
        );
        assert_eq!(
            google_client_secret_in(&service, "B", Some("B")).unwrap().as_deref(),
            Some("secret-b")
        );
        // An unknown client has no secret (never falls back to another client's).
        assert_eq!(google_client_secret_in(&service, "C", Some("B")).unwrap(), None);
        // A stale legacy item never overwrites an existing per-client secret.
        set_in(&service, LEGACY_GOOGLE_CLIENT_SECRET_KEY, "stale").unwrap();
        assert_eq!(
            google_client_secret_in(&service, "B", Some("B")).unwrap().as_deref(),
            Some("secret-b")
        );
        assert_eq!(get_in(&service, LEGACY_GOOGLE_CLIENT_SECRET_KEY).unwrap(), None);
        for k in ["A", "B"] {
            delete_in(&service, &google_client_secret_key(k)).unwrap();
        }
    }
}
