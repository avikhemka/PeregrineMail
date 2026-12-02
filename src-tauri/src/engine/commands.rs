use tauri::State;

use crate::state::AppState;
use crate::types::{CmdResult, TaskQueueResult};

/// Message ids may span accounts; the supervisor groups them by account (read-only lookup of
/// `Message.accountId`) and keeps re-sending `need-bodies` until each body arrives.
#[tauri::command]
pub async fn bodies_request(state: State<'_, AppState>, message_ids: Vec<String>) -> CmdResult<()> {
    if crate::paths::engines_disabled() || message_ids.is_empty() {
        return Ok(());
    }
    state.engine.request_bodies_any(message_ids).await?;
    Ok(())
}

/// The last `engine:sync-state` of each account (`{accountId, state, detail, at}`). Events
/// are emitted only on change, and those from before the UI's listener (launch, reload) are
/// gone: read this once, then listen (engine-protocol §4.4).
#[tauri::command]
pub async fn engine_sync_states(
    state: State<'_, AppState>,
) -> CmdResult<Vec<crate::engine::sync_state::SyncStateEvent>> {
    Ok(state.engine.sync_states())
}

#[tauri::command]
pub async fn engine_wake(state: State<'_, AppState>) -> CmdResult<()> {
    state.engine.wake_all();
    Ok(())
}

/// Validates each task against the allowlist in `engine::tasks` and queues it on the engine of
/// its `aid`. Per-task results in input order; invalid tasks are rejected, never written.
#[tauri::command]
pub async fn tasks_queue(
    state: State<'_, AppState>,
    tasks: Vec<serde_json::Value>,
) -> CmdResult<Vec<TaskQueueResult>> {
    Ok(state.engine.queue_tasks(tasks))
}
