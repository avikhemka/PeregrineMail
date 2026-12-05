use std::sync::Arc;

use tauri::State;

use super::purge::{AccountDataOwner, Removal};
use crate::compose::Compose;
use crate::settings::Settings;
use crate::snooze::Workflow;
use crate::state::AppState;
use crate::types::{AccountSummary, CmdError, CmdResult};

#[tauri::command]
pub async fn accounts_list(state: State<'_, AppState>) -> CmdResult<Vec<AccountSummary>> {
    Ok(state
        .accounts
        .list()
        .into_iter()
        .map(|r| {
            let (s, detail) = state.engine.state_of(&r.id);
            r.summary(s, detail)
        })
        .collect())
}

/// ACC-6: removes the account and its local data (`purge::Removal`): stops the engine, runs
/// `--mode reset` (its mail-DB rows), deletes its app-DB rows (drafts, outbox in every state,
/// snoozes, follow-ups, undo history, identities, From rules) and staged copies, its
/// attachment files and engine logs, then its Keychain item and record. If the reset fails
/// nothing is deleted, so the removal can be retried. On success emits `mail:changed`
/// (Thread, Message, Folder, Label; no ids), `account:state` `stopped`, `outbox:update`
/// `cancelled` for each of its outbox rows and `snooze:changed`.
#[tauri::command]
pub async fn account_remove(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    compose: State<'_, Arc<Compose>>,
    workflow: State<'_, Arc<Workflow>>,
    settings: State<'_, Arc<Settings>>,
    sigimport: State<'_, Arc<crate::gmailsig::SigImport>>,
    account_id: String,
) -> CmdResult<()> {
    if state.accounts.get(&account_id).is_none() {
        return Err(CmdError::new("not-found", format!("no account {account_id}")));
    }
    let json = crate::accounts::launch::reset_account_json(&state.accounts, &account_id)?;
    let engine_dir = crate::paths::engine_config_dir();
    // Signature import before settings: settings.json is rewritten last.
    let owners: [&dyn AccountDataOwner; 3] =
        [workflow.inner().as_ref(), sigimport.inner().as_ref(), settings.inner().as_ref()];
    // Holds thread ids and correspondents of every account; rebuilt on the next inbox read.
    let cache_files = [crate::paths::support_dir().join("splits-features.json")];
    let attachment_cache = crate::reading::attachment_cache_root(&app);
    let removal = Removal {
        accounts: &state.accounts,
        engine: &state.engine,
        mail: &state.db,
        compose: compose.inner().as_ref(),
        owners: &owners,
        files_root: &compose.files_root,
        engine_dir: &engine_dir,
        cache_files: &cache_files,
        attachment_cache: Some(&attachment_cache),
    };
    removal.run(&account_id, &json).await.map(|_| ())
}
