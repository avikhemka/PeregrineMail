//! Tauri commands for search (PRD SRC-1..3, SRC-5). Contract: docs/m1-design.md "M3 search".

use std::sync::Arc;

use tauri::State;

use super::compile::Ctx;
use super::remote::{FolderInfo, RemoteStatus, load_folders};
use super::service::{SearchError, SearchService};
use crate::state::AppState;
use crate::types::{CmdError, CmdResult, Provider, ThreadPage};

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

/// Event carrying a [`RemoteStatus`] whenever the current server search changes.
pub const EVENT_SEARCH_REMOTE: &str = "search:remote";
/// B9: a keystroke was answered from the previous search base and the current one is now
/// built; the UI re-runs the query on screen (no payload).
pub const EVENT_SEARCH_BASE: &str = "search:base";

/// Starts a server search for `query` on every account (SRC-4), replacing any other; the same
/// text again returns the one already running. Returns at once: results arrive as
/// `search:remote` events and are read through `search_threads` (rows with `server: true`).
/// `null` for an empty query.
#[tauri::command]
pub async fn search_remote_start(
    state: State<'_, AppState>,
    search: State<'_, Arc<SearchService>>,
    query: String,
) -> CmdResult<Option<RemoteStatus>> {
    let accounts: Vec<(String, Provider)> = state.accounts.list().into_iter().map(|a| (a.id, a.provider)).collect();
    let db = state.db.clone();
    let engine = state.engine.clone();
    let svc = search.inner().clone();
    blocking(move || {
        let folders = |id: &str| -> Vec<FolderInfo> {
            db.with_conn(|c| Ok(load_folders(c, id)?)).ok().flatten().unwrap_or_default()
        };
        Ok(svc.remote.start(&query, &accounts, &folders, engine.as_ref(), &Ctx::local_now()))
    })
    .await
}

/// Cancels the current server search (new local query, or search closed). With `query`, only
/// when the current search is for that text, so a cancel that arrives after a newer
/// `search_remote_start` leaves the newer search alone.
#[tauri::command]
pub async fn search_remote_cancel(
    state: State<'_, AppState>,
    search: State<'_, Arc<SearchService>>,
    query: Option<String>,
) -> CmdResult<()> {
    search.remote.cancel(state.engine.as_ref(), query.as_deref());
    Ok(())
}

#[tauri::command]
pub async fn search_remote_status(search: State<'_, Arc<SearchService>>) -> CmdResult<Option<RemoteStatus>> {
    Ok(search.remote.status())
}

#[tauri::command]
pub async fn search_recent_clear(search: State<'_, Arc<SearchService>>) -> CmdResult<()> {
    let svc = search.inner().clone();
    blocking(move || svc.recent_clear().map_err(CmdError::from)).await
}
