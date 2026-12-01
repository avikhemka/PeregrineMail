use std::sync::Arc;

use tauri::State;

use crate::db::Db;
use crate::state::AppState;
use crate::types::{CmdError, CmdResult, Mailbox, ThreadDetail, ThreadPage, View};

/// Run a blocking DB closure off the async runtime.
async fn blocking<R: Send + 'static>(
    db: &Arc<Db>,
    f: impl FnOnce(&Db) -> anyhow::Result<R> + Send + 'static,
) -> CmdResult<R> {
    let db = db.clone();
    tauri::async_runtime::spawn_blocking(move || f(&db))
        .await
        .map_err(|e| CmdError::new("internal", e.to_string()))?
        .map_err(CmdError::from)
}

#[tauri::command]
pub async fn mailboxes_list(state: State<'_, AppState>) -> CmdResult<Vec<Mailbox>> {
    blocking(&state.db, |db| db.mailboxes_list()).await
}

#[tauri::command]
pub async fn threads_page(state: State<'_, AppState>, view: View, offset: u32, limit: u32) -> CmdResult<ThreadPage> {
    let me: Vec<String> = state.accounts.list().into_iter().map(|a| a.email).collect();
    blocking(&state.db, move |db| db.threads_page(&view, offset, limit, &me)).await
}

#[tauri::command]
pub async fn thread_get(state: State<'_, AppState>, thread_id: String) -> CmdResult<ThreadDetail> {
    let id = thread_id.clone();
    blocking(&state.db, move |db| db.thread_get(&id))
        .await?
        .ok_or_else(|| CmdError::new("not-found", format!("thread {thread_id}")))
}
