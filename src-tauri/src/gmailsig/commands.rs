//! Tauri commands for the Gmail signature import (Settings → Identities).

use std::sync::Arc;

use tauri::State;

use super::{ImportStatus, SigImport};
use crate::types::{CmdError, CmdResult};

/// Every Google account's import status (local reads only).
#[tauri::command]
pub async fn signatures_import_status(s: State<'_, Arc<SigImport>>) -> CmdResult<Vec<ImportStatus>> {
    let s = Arc::clone(&s);
    tauri::async_runtime::spawn_blocking(move || s.statuses())
        .await
        .map_err(|e| CmdError::new("internal", e.to_string()))
}

/// "Refresh from Gmail": fetch the account's send-as signatures now. `overwrite` replaces
/// signatures edited here (the UI confirms first). Errors carry a user-facing message
/// (`gmail-api-disabled`, `offline`, `token-refused`, ...); the status event follows either way.
#[tauri::command]
pub async fn signatures_import(s: State<'_, Arc<SigImport>>, account_id: String, overwrite: Option<bool>) -> CmdResult<ImportStatus> {
    let s = Arc::clone(&s);
    s.import(&account_id, overwrite.unwrap_or(false)).await.map_err(Into::into)
}
