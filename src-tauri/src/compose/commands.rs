//! Tauri commands for compose / send (contract: docs/m1-design.md "Compose").

use std::sync::Arc;

use tauri::State;

use super::Compose;
use crate::types::{
    CmdError, CmdResult, DraftCreateArgs, DraftPatch, DraftState, OutboxItemView, Participant,
    SendIdentity, SendOptions, SendResult,
};

async fn blocking<T: Send + 'static>(
    c: &State<'_, Arc<Compose>>,
    f: impl FnOnce(&Compose) -> super::Result<T> + Send + 'static,
) -> CmdResult<T> {
    let c = Arc::clone(c);
    tauri::async_runtime::spawn_blocking(move || f(&c))
        .await
        .map_err(|e| CmdError::new("internal", e.to_string()))?
        .map_err(Into::into)
}

#[tauri::command]
pub async fn identities_list(c: State<'_, Arc<Compose>>) -> CmdResult<Vec<SendIdentity>> {
    blocking(&c, |c| c.identities()).await
}

#[tauri::command]
pub async fn draft_create(c: State<'_, Arc<Compose>>, args: DraftCreateArgs) -> CmdResult<DraftState> {
    blocking(&c, move |c| c.draft_create(args)).await
}

#[tauri::command]
pub async fn draft_get(c: State<'_, Arc<Compose>>, draft_id: String) -> CmdResult<DraftState> {
    blocking(&c, move |c| c.draft_get(&draft_id)).await
}

#[tauri::command]
pub async fn drafts_list(c: State<'_, Arc<Compose>>) -> CmdResult<Vec<DraftState>> {
    blocking(&c, |c| c.drafts_list()).await
}

#[tauri::command]
pub async fn draft_update(
    c: State<'_, Arc<Compose>>,
    draft_id: String,
    patch: DraftPatch,
) -> CmdResult<DraftState> {
    blocking(&c, move |c| c.draft_update(&draft_id, patch)).await
}

#[tauri::command]
pub async fn draft_attach(
    c: State<'_, Arc<Compose>>,
    draft_id: String,
    paths: Vec<String>,
    inline: Option<bool>,
) -> CmdResult<DraftState> {
    blocking(&c, move |c| c.draft_attach(&draft_id, paths, inline.unwrap_or(false))).await
}

#[tauri::command]
pub async fn draft_detach(
    c: State<'_, Arc<Compose>>,
    draft_id: String,
    file_id: String,
) -> CmdResult<DraftState> {
    blocking(&c, move |c| c.draft_detach(&draft_id, &file_id)).await
}

#[tauri::command]
pub async fn draft_send(
    c: State<'_, Arc<Compose>>,
    draft_id: String,
    options: Option<SendOptions>,
) -> CmdResult<SendResult> {
    blocking(&c, move |c| c.draft_send(&draft_id, options.unwrap_or_default())).await
}

#[tauri::command]
pub async fn draft_discard(c: State<'_, Arc<Compose>>, draft_id: String) -> CmdResult<()> {
    blocking(&c, move |c| c.draft_discard(&draft_id)).await
}

#[tauri::command]
pub async fn send_undo(c: State<'_, Arc<Compose>>, outbox_id: String) -> CmdResult<DraftState> {
    blocking(&c, move |c| c.send_undo(&outbox_id)).await
}

#[tauri::command]
pub async fn outbox_list(c: State<'_, Arc<Compose>>) -> CmdResult<Vec<OutboxItemView>> {
    blocking(&c, |c| c.outbox_list()).await
}

#[tauri::command]
pub async fn outbox_retry(
    c: State<'_, Arc<Compose>>,
    outbox_id: String,
    confirm_duplicate: Option<bool>,
) -> CmdResult<OutboxItemView> {
    blocking(&c, move |c| c.outbox_retry(&outbox_id, confirm_duplicate.unwrap_or(false))).await
}

/// CMP-7: open an engine draft message for editing (adopting it into the cache if needed).
#[tauri::command]
pub async fn draft_resume(c: State<'_, Arc<Compose>>, message_id: String) -> CmdResult<DraftState> {
    blocking(&c, move |c| c.draft_resume(&message_id)).await
}

/// SND-3 / SND-5: send a held or scheduled (or late-held) send now.
#[tauri::command]
pub async fn outbox_send_now(c: State<'_, Arc<Compose>>, outbox_id: String) -> CmdResult<OutboxItemView> {
    blocking(&c, move |c| c.outbox_send_now(&outbox_id)).await
}

/// SND-3 / SND-5: move a held or scheduled (or late-held) send to `sendAt`.
#[tauri::command]
pub async fn outbox_reschedule(
    c: State<'_, Arc<Compose>>,
    outbox_id: String,
    send_at: i64,
) -> CmdResult<OutboxItemView> {
    blocking(&c, move |c| c.outbox_reschedule(&outbox_id, send_at)).await
}

#[tauri::command]
pub async fn contacts_search(
    c: State<'_, Arc<Compose>>,
    query: String,
    limit: Option<u32>,
) -> CmdResult<Vec<Participant>> {
    blocking(&c, move |c| c.contacts_search(&query, limit.unwrap_or(8) as usize)).await
}
