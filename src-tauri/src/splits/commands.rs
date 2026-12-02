//! Tauri commands for split inboxes. Thread pages use `threads_pages({kind:"split", id}, …)`.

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

/// NAV-7: the Dock badge follows the chosen splits' counts.
fn changed(app: &tauri::AppHandle) {
    use tauri::Emitter;
    let _ = app.emit(crate::tray::EVENT_SPLITS_CHANGED, ());
}

#[tauri::command]
pub async fn split_create(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    splits: State<'_, Arc<SplitEngine>>,
    name: String,
    rules: serde_json::Value,
) -> CmdResult<SplitSummary> {
    let r = blocking(&state.db, &splits, move |_, s| s.create(&name, &rules)).await;
    changed(&app);
    r
}

#[tauri::command]
pub async fn split_update(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    splits: State<'_, Arc<SplitEngine>>,
    id: String,
    name: String,
    rules: serde_json::Value,
) -> CmdResult<SplitSummary> {
    let r = blocking(&state.db, &splits, move |_, s| s.update(&id, &name, &rules)).await;
    changed(&app);
    r
}

#[tauri::command]
pub async fn split_delete(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    splits: State<'_, Arc<SplitEngine>>,
    id: String,
) -> CmdResult<()> {
    let r = blocking(&state.db, &splits, move |_, s| s.delete(&id)).await;
    changed(&app);
    r
}

#[tauri::command]
pub async fn split_reorder(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    splits: State<'_, Arc<SplitEngine>>,
    ids: Vec<String>,
) -> CmdResult<()> {
    let r = blocking(&state.db, &splits, move |_, s| s.reorder(&ids)).await;
    changed(&app);
    r
}

#[tauri::command]
pub async fn split_preview(
    state: State<'_, AppState>,
    splits: State<'_, Arc<SplitEngine>>,
    rules: serde_json::Value,
) -> CmdResult<SplitPreview> {
    blocking(&state.db, &splits, move |db, s| s.preview(db, &rules)).await
}
