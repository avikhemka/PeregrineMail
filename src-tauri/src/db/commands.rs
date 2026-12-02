use std::sync::Arc;

use tauri::State;

use crate::db::Db;
use crate::db::queries::{BodySelect, ThreadPages};
use crate::state::AppState;
use crate::types::{CmdError, CmdResult, Mailbox, ThreadDetail, ThreadGetOptions, View};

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

/// Most pages one `threads_pages` call may ask for (the list holds at most 4).
const MAX_OFFSETS: usize = 16;

/// B3: pages at `offsets` of `view` (each `limit` rows) from one snapshot, in one call. With
/// `since` equal to the current version the reply is "unchanged" (`pages: null`). B1: a
/// view's first pages are served before its snapshot exists; it is then built here in the
/// background and `totalExact` is false until it is.
#[tauri::command]
pub async fn threads_pages(
    state: State<'_, AppState>,
    view: View,
    offsets: Vec<u32>,
    limit: u32,
    since: Option<String>,
) -> CmdResult<ThreadPages> {
    if offsets.is_empty() || offsets.len() > MAX_OFFSETS {
        return Err(CmdError::new("invalid", format!("expected 1..={MAX_OFFSETS} offsets")));
    }
    let me: Vec<String> = state.accounts.list().into_iter().map(|a| a.email).collect();
    let v = view.clone();
    let out = blocking(&state.db, move |db| db.threads_pages(&v, &offsets, limit, &me, since.as_deref())).await?;
    if let Some(at) = out.build_at {
        state.db.build_in_background(view, at);
    }
    note_first_page();
    Ok(out)
}

/// Cold-launch marker for scripts/bench-launch.sh (process start → first page served), once:
/// from `bootstrap` (B4) or the first `threads_pages`.
pub fn note_first_page() {
    static FIRST_PAGE: std::sync::Once = std::sync::Once::new();
    FIRST_PAGE.call_once(|| log::info!("bench: first threads_page served"));
}


#[tauri::command]
pub async fn thread_get(
    state: State<'_, AppState>,
    reading: State<'_, Arc<crate::reading::Reading>>,
    thread_id: String,
    options: Option<ThreadGetOptions>,
) -> CmdResult<ThreadDetail> {
    let id = thread_id.clone();
    let options = options.unwrap_or_default();
    // READ-3: settings (global policy, sender allowlist) + this call's "Load images" ids.
    let policy = reading.remote_policy(options.load_remote);
    // B5: only the bodies the view shows expanded.
    let select = BodySelect { expanded_only: options.expanded_only, expand: options.expand.into_iter().collect() };
    let r = reading.inner().clone();
    blocking(&state.db, move |db| {
        let mut d = db.thread_get_with(&id, &policy, &select)?;
        // READ-7: invitations of downloaded messages (local file read, cached per file).
        if let Some(d) = d.as_mut() {
            r.attach_invites(d);
        }
        Ok(d)
    })
        .await?
        .ok_or_else(|| CmdError::new("not-found", format!("thread {thread_id}")))
}
