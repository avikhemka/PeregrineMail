//! Tauri commands for split inboxes. Thread pages use `threads_page({kind:"split", id})`.

use std::sync::Arc;

use tauri::State;

use super::{SplitEngine, SplitPreview, SplitSummary};
use crate::db::Db;
use crate::state::AppState;
use crate::types::{CmdError, CmdResult};

async fn blocking<R: Send + 'static>(
    db: &Arc<Db>,
    splits: &Arc<SplitEngine>,
    f: impl FnOnce(&Db, &SplitEngine) -> anyhow::Result<R> + Send + 'static,
) -> CmdResult<R> {
    let (db, splits) = (db.clone(), splits.clone());
    tauri::async_runtime::spawn_blocking(move || f(&db, &splits))
        .await
        .map_err(|e| CmdError::new("internal", e.to_string()))?
        .map_err(CmdError::from)
}

#[tauri::command]
pub async fn splits_list(state: State<'_, AppState>, splits: State<'_, Arc<SplitEngine>>) -> CmdResult<Vec<SplitSummary>> {
    blocking(&state.db, &splits, |db, s| s.list(db)).await
}

#[tauri::command]
pub async fn split_create(
    state: State<'_, AppState>,
    splits: State<'_, Arc<SplitEngine>>,
    name: String,
    rules: serde_json::Value,
) -> CmdResult<SplitSummary> {
    blocking(&state.db, &splits, move |_, s| s.create(&name, &rules)).await
}

#[tauri::command]
pub async fn split_update(
    state: State<'_, AppState>,
    splits: State<'_, Arc<SplitEngine>>,
    id: String,
    name: String,
    rules: serde_json::Value,
) -> CmdResult<SplitSummary> {
    blocking(&state.db, &splits, move |_, s| s.update(&id, &name, &rules)).await
}

#[tauri::command]
pub async fn split_delete(state: State<'_, AppState>, splits: State<'_, Arc<SplitEngine>>, id: String) -> CmdResult<()> {
    blocking(&state.db, &splits, move |_, s| s.delete(&id)).await
}

#[tauri::command]
pub async fn split_reorder(
    state: State<'_, AppState>,
    splits: State<'_, Arc<SplitEngine>>,
    ids: Vec<String>,
) -> CmdResult<()> {
    blocking(&state.db, &splits, move |_, s| s.reorder(&ids)).await
}

#[tauri::command]
pub async fn split_preview(
    state: State<'_, AppState>,
    splits: State<'_, Arc<SplitEngine>>,
    rules: serde_json::Value,
) -> CmdResult<SplitPreview> {
    blocking(&state.db, &splits, move |db, s| s.preview(db, &rules)).await
}
