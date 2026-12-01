//! Tauri commands for settings (contract: docs/m1-design.md "M6 Settings").

use std::sync::Arc;

use serde::Deserialize;
use serde_json::Value;
use tauri::State;

use super::{FromRuleView, Settings, SettingsError, SettingsSnapshot};
use crate::state::AppState;
use crate::types::{CmdError, CmdResult};

impl From<SettingsError> for CmdError {
    fn from(e: SettingsError) -> Self {
        CmdError::new(e.code(), e.to_string())
    }
}

async fn blocking<T: Send + 'static>(
    s: &State<'_, Arc<Settings>>,
    f: impl FnOnce(&Settings) -> super::Result<T> + Send + 'static,
) -> CmdResult<T> {
    let s = Arc::clone(s);
    tauri::async_runtime::spawn_blocking(move || f(&s))
        .await
        .map_err(|e| CmdError::new("internal", e.to_string()))?
        .map_err(Into::into)
}

#[tauri::command]
pub async fn settings_get_all(s: State<'_, Arc<Settings>>) -> CmdResult<SettingsSnapshot> {
    blocking(&s, |s| {
        // Identities may have been seeded since launch (first identities_list): keep the file current.
        let _ = s.export();
        s.snapshot()
    })
    .await
}

/// Validates per key; returns the stored (normalised) value. Error code `invalid` carries a
/// user-facing sentence.
#[tauri::command]
pub async fn settings_set(
    app: tauri::AppHandle,
    s: State<'_, Arc<Settings>>,
    state: State<'_, AppState>,
    key: String,
    value: Value,
) -> CmdResult<Value> {
    if key == crate::autostart::SETTING_KEY {
        let label = app.config().identifier.clone();
        return blocking(&s, move |s| s.set_launch_at_login(&value, &label)).await;
    }
    let body_window = key == super::registry::SYNC_BODY_WINDOW_KEY;
    let k = key.clone();
    let out = blocking(&s, move |s| s.set(&k, &value)).await?;
    if body_window {
        // ACC-7: the engine reads the window at launch; restart the running ones (no-op
        // when the value did not change).
        state.engine.apply_body_window(&crate::engine::process::body_window_env(Some(&out)));
    }
    // NAV-7: the Dock badge follows notify.enabled / notify.splits.
    {
        use tauri::Emitter;
        let _ = app.emit(crate::tray::EVENT_SETTINGS_CHANGED, key);
    }
    Ok(out)
}

/// Show `settings.json` in Finder.
#[tauri::command]
pub async fn settings_reveal_file(s: State<'_, Arc<Settings>>) -> CmdResult<()> {
    s.export().map_err(CmdError::from)?;
    tauri_plugin_opener::reveal_item_in_dir(s.path()).map_err(|e| CmdError::new("io", e.to_string()))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IdentityInput {
    /// Absent = add an alias to `accountId`.
    pub id: Option<String>,
    pub account_id: String,
    #[serde(default)]
    pub email: String,
    pub name: String,
    #[serde(default)]
    pub signature_html: String,
}

#[tauri::command]
pub async fn identity_save(s: State<'_, Arc<Settings>>, identity: IdentityInput) -> CmdResult<crate::appdb::Identity> {
    blocking(&s, move |s| {
        s.identity_save(identity.id.as_deref(), &identity.account_id, &identity.email, &identity.name, &identity.signature_html)
    })
    .await
}

#[tauri::command]
pub async fn identity_delete(s: State<'_, Arc<Settings>>, app: State<'_, AppState>, id: String) -> CmdResult<()> {
    let emails: Vec<String> = app.accounts.list().into_iter().map(|a| a.email).collect();
    blocking(&s, move |s| s.identity_delete(&id, &emails)).await
}

#[tauri::command]
pub async fn identity_set_default(s: State<'_, Arc<Settings>>, id: String) -> CmdResult<()> {
    blocking(&s, move |s| s.identity_set_default(&id)).await
}

#[tauri::command]
pub async fn from_rules_list(s: State<'_, Arc<Settings>>) -> CmdResult<Vec<FromRuleView>> {
    blocking(&s, |s| s.from_rules()).await
}

#[tauri::command]
pub async fn from_rule_set(s: State<'_, Arc<Settings>>, domain: String, identity_id: String) -> CmdResult<FromRuleView> {
    blocking(&s, move |s| s.from_rule_set(&domain, &identity_id)).await
}

#[tauri::command]
pub async fn from_rule_remove(s: State<'_, Arc<Settings>>, domain: String) -> CmdResult<bool> {
    blocking(&s, move |s| s.from_rule_remove(&domain)).await
}
