//! Tauri commands for search (PRD SRC-1..3, SRC-5). Contract: docs/m1-design.md "M3 search".

use std::sync::Arc;

use tauri::State;

use super::compile::Ctx;
use super::service::{SearchError, SearchService};
use crate::state::AppState;
use crate::types::{CmdError, CmdResult, ThreadPage};

async fn blocking<R: Send + 'static>(f: impl FnOnce() -> Result<R, CmdError> + Send + 'static) -> CmdResult<R> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| CmdError::new("internal", e.to_string()))?
}

/// One page of local search results, newest first, rows shaped like `threads_page`.
/// Errors: `superseded` when a call with different query text arrived meanwhile.
#[tauri::command]
pub async fn search_threads(
    state: State<'_, AppState>,
    search: State<'_, Arc<SearchService>>,
    query: String,
    offset: u32,
    limit: u32,
) -> CmdResult<ThreadPage> {
    let me: Vec<String> = state.accounts.list().into_iter().map(|a| a.email).collect();
    let db = state.db.clone();
    let svc = search.inner().clone();
    blocking(move || {
        svc.page(&db, &query, offset, limit, &me, &Ctx::local_now()).map_err(|e| match e {
            SearchError::Superseded => CmdError::new("superseded", "a newer search replaced this one"),
            SearchError::Other(e) => CmdError::from(e),
        })
    })
    .await
}

/// Recent searches, newest first (SRC-5).
#[tauri::command]
pub async fn search_recent(search: State<'_, Arc<SearchService>>) -> CmdResult<Vec<String>> {
    let svc = search.inner().clone();
    blocking(move || svc.recent().map_err(CmdError::from)).await
}

/// Remember a search; returns the updated list.
#[tauri::command]
pub async fn search_recent_add(search: State<'_, Arc<SearchService>>, query: String) -> CmdResult<Vec<String>> {
    let svc = search.inner().clone();
    blocking(move || svc.recent_add(&query).map_err(CmdError::from)).await
}

#[tauri::command]
pub async fn search_recent_clear(search: State<'_, Arc<SearchService>>) -> CmdResult<()> {
    let svc = search.inner().clone();
    blocking(move || svc.recent_clear().map_err(CmdError::from)).await
}
