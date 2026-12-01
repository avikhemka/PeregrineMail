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
