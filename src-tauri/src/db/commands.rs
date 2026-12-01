use std::sync::Arc;

use tauri::State;

use crate::db::Db;
use crate::state::AppState;
use crate::types::{CmdError, CmdResult, Mailbox, ThreadDetail, ThreadGetOptions, ThreadPage, View};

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
    let page = blocking(&state.db, move |db| db.threads_page(&view, offset, limit, &me)).await;
    // Cold-launch marker for scripts/bench-launch.sh (process start → first page served).
    static FIRST_PAGE: std::sync::Once = std::sync::Once::new();
    FIRST_PAGE.call_once(|| log::info!("bench: first threads_page served"));
    page
}

/// ACT-4: every thread of `view` as light rows (select all in a view of any size).
#[tauri::command]
pub async fn thread_refs(state: State<'_, AppState>, view: View) -> CmdResult<ThreadPage> {
    blocking(&state.db, move |db| db.thread_refs(&view)).await
}

#[tauri::command]
pub async fn thread_get(
    state: State<'_, AppState>,
    reading: State<'_, Arc<crate::reading::Reading>>,
    thread_id: String,
    options: Option<ThreadGetOptions>,
) -> CmdResult<ThreadDetail> {
    let id = thread_id.clone();
    // READ-3: settings (global policy, sender allowlist) + this call's "Load images" ids.
    let policy = reading.remote_policy(options.unwrap_or_default().load_remote);
    let r = reading.inner().clone();
    blocking(&state.db, move |db| {
        let mut d = db.thread_get_with(&id, &policy)?;
        // READ-7: invitations of downloaded messages (local file read, cached per file).
        if let Some(d) = d.as_mut() {
            r.attach_invites(d);
        }
        Ok(d)
    })
        .await?
        .ok_or_else(|| CmdError::new("not-found", format!("thread {thread_id}")))
}
