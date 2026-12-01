use tauri::State;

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

/// Stops the engine, runs `--mode reset` for the account (deletes its rows from the shared
/// DB), then deletes its Keychain items and record. If the reset fails the record and token
/// are kept so the removal can be retried (otherwise its mail would linger in the DB with no
/// way to remove it from the UI). On success emits `mail:changed` (Thread, Message, Folder,
/// Label; no ids) and `account:state` `stopped` for the account.
#[tauri::command]
pub async fn account_remove(state: State<'_, AppState>, account_id: String) -> CmdResult<()> {
    if state.accounts.get(&account_id).is_none() {
        return Err(CmdError::new(
            "not-found",
            format!("no account {account_id}"),
        ));
    }
    state.engine.stop_account_wait(&account_id).await;
    let json = crate::accounts::launch::reset_account_json(&state.accounts, &account_id)?;
    if let Err(e) = state.engine.reset_account(&json).await {
        log::error!("account_remove {account_id}: {e:#}");
        return Err(CmdError::new("reset-failed", format!("{e:#}")));
    }
    drop(json);
    state.accounts.remove(&account_id)?;
    // Tell the UI its rows are gone (sidebar mailboxes, unified thread list) and that it
    // stopped; also forgets its state.
    state.engine.announce_removed(&account_id);
    log::info!("account {account_id} removed");
    Ok(())
}
