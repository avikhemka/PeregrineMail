//! Tauri commands for snooze / follow-up (contract: docs/m1-design.md "Workflow (M4)").

use std::sync::Arc;

use tauri::State;

use super::Workflow;
use crate::appdb::now_unix;
use crate::types::{CmdError, CmdResult, FollowUpView, ReminderView, RemindSetResult, ReturnedView, SnoozeTarget, SnoozeView, ThinkLaterView};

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

// ---- Remind me (docs/remind-me.md §6.1): what the UI uses ------------------------------------

/// `H` + a time: a snooze for conversations in an inbox, a follow-up for the rest.
#[tauri::command]
pub async fn remind_set(w: State<'_, Arc<Workflow>>, items: Vec<SnoozeTarget>, due: i64, if_no_reply: Option<bool>) -> CmdResult<RemindSetResult> {
    blocking(&w, move |w| w.remind_set(&items, due, if_no_reply.unwrap_or(true), now_unix())).await
}

#[tauri::command]
pub async fn remind_edit(w: State<'_, Arc<Workflow>>, thread_id: String, due: i64, if_no_reply: bool) -> CmdResult<ReminderView> {
    blocking(&w, move |w| w.remind_edit(&thread_id, due, if_no_reply, now_unix())).await
}

#[tauri::command]
pub async fn remind_cancel(w: State<'_, Arc<Workflow>>, thread_ids: Vec<String>) -> CmdResult<Vec<ReminderView>> {
    blocking(&w, move |w| w.remind_cancel(&thread_ids, now_unix())).await
}

/// Z after `remind_set`: back to what it replaced (`previous` = its `replaced`).
#[tauri::command]
pub async fn remind_restore(
    w: State<'_, Arc<Workflow>>,
    thread_ids: Vec<String>,
    previous: Vec<ReminderView>,
    unpiled: Option<Vec<ThinkLaterView>>,
    returned: Option<Vec<ReturnedView>>,
) -> CmdResult<()> {
    let (unpiled, returned) = (unpiled.unwrap_or_default(), returned.unwrap_or_default());
    blocking(&w, move |w| w.remind_restore(&thread_ids, &previous, &unpiled, &returned, now_unix())).await
}

#[tauri::command]
pub async fn reminders_list(w: State<'_, Arc<Workflow>>) -> CmdResult<Vec<ReminderView>> {
    blocking(&w, |w| w.reminders_list()).await
}

// ---- the mechanisms (old callers, tests) ------------------------------------------------------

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

/// Think later (docs/focus-mode.md §5): park these conversations, with an optional time to
/// bring them back (or change it).
#[tauri::command]
pub async fn think_later_set(w: State<'_, Arc<Workflow>>, items: Vec<SnoozeTarget>, resurface_at: Option<i64>) -> CmdResult<Vec<ThinkLaterView>> {
    blocking(&w, move |w| w.think_later_set(&items, resurface_at, now_unix())).await
}

#[tauri::command]
pub async fn think_later_remove(w: State<'_, Arc<Workflow>>, thread_ids: Vec<String>) -> CmdResult<()> {
    blocking(&w, move |w| w.think_later_remove(&thread_ids)).await
}

/// Z: entries back exactly as they were before a park / un-park.
#[tauri::command]
pub async fn think_later_restore(w: State<'_, Arc<Workflow>>, thread_ids: Vec<String>, entries: Vec<ThinkLaterView>) -> CmdResult<()> {
    blocking(&w, move |w| w.think_later_restore(&thread_ids, &entries)).await
}

#[tauri::command]
pub async fn think_later_list(w: State<'_, Arc<Workflow>>) -> CmdResult<Vec<ThinkLaterView>> {
    blocking(&w, |w| w.think_later_list(now_unix())).await
}
