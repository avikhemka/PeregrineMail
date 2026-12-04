//! Tauri commands for snooze / follow-up (contract: docs/m1-design.md "Workflow (M4)").

use std::sync::Arc;

use tauri::State;

use super::Workflow;
use crate::appdb::now_unix;
use crate::types::{CmdError, CmdResult, FollowUpView, ReturnedView, SnoozeTarget, SnoozeView};

async fn blocking<T: Send + 'static>(
    w: &State<'_, Arc<Workflow>>,
    f: impl FnOnce(&Workflow) -> super::Result<T> + Send + 'static,
) -> CmdResult<T> {
    let w = Arc::clone(w);
    tauri::async_runtime::spawn_blocking(move || f(&w))
        .await
        .map_err(|e| CmdError::new("internal", e.to_string()))?
        .map_err(Into::into)
}

#[tauri::command]
pub async fn snooze_set(w: State<'_, Arc<Workflow>>, items: Vec<SnoozeTarget>, until: i64) -> CmdResult<Vec<SnoozeView>> {
    blocking(&w, move |w| w.snooze_set(&items, until, now_unix())).await
}

#[tauri::command]
pub async fn snooze_cancel(w: State<'_, Arc<Workflow>>, thread_ids: Vec<String>) -> CmdResult<()> {
    blocking(&w, move |w| w.snooze_cancel(&thread_ids, now_unix())).await
}

#[tauri::command]
pub async fn snoozes_list(w: State<'_, Arc<Workflow>>) -> CmdResult<Vec<SnoozeView>> {
    blocking(&w, |w| w.snoozes_list()).await
}

#[tauri::command]
pub async fn snooze_edit(w: State<'_, Arc<Workflow>>, id: String, until: i64) -> CmdResult<SnoozeView> {
    blocking(&w, move |w| w.snooze_edit(&id, until, now_unix())).await
}

#[tauri::command]
pub async fn snooze_returned_list(w: State<'_, Arc<Workflow>>) -> CmdResult<Vec<ReturnedView>> {
    blocking(&w, |w| Ok(w.returned_list())).await
}

#[tauri::command]
pub async fn snooze_returned_clear(w: State<'_, Arc<Workflow>>, thread_ids: Vec<String>) -> CmdResult<()> {
    blocking(&w, move |w| w.returned_clear(&thread_ids)).await
}

#[tauri::command]
pub async fn follow_up_set(
    w: State<'_, Arc<Workflow>>,
    account_id: String,
    thread_id: String,
    due: i64,
    cancel_on_reply: Option<bool>,
) -> CmdResult<FollowUpView> {
    blocking(&w, move |w| w.follow_up_set(&account_id, &thread_id, due, cancel_on_reply.unwrap_or(true), now_unix())).await
}

#[tauri::command]
pub async fn follow_up_cancel(w: State<'_, Arc<Workflow>>, thread_ids: Vec<String>) -> CmdResult<()> {
    blocking(&w, move |w| w.follow_up_cancel(&thread_ids, now_unix())).await
}

#[tauri::command]
pub async fn follow_ups_list(w: State<'_, Arc<Workflow>>) -> CmdResult<Vec<FollowUpView>> {
    blocking(&w, |w| w.follow_ups_list()).await
}
