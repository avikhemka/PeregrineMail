//! Tauri commands for READ-3/4/6, ACT-6 and CMP-11 (types in `types.rs` "Reading"; UI wrappers
//! in `src/features/thread/readingApi.ts`).

use std::sync::Arc;

use tauri::State;

use super::Reading;
use crate::types::{CmdError, CmdResult, ImageTrustInfo, MutedThread, Snippet, Unsubscribe};

type R<'a> = State<'a, Arc<Reading>>;

/// READ-3 "Always load from <sender>" (or stop). Returns the new allowlist; allowing also
/// removes the address from the block list.
#[tauri::command]
pub async fn image_allow_sender(reading: R<'_>, email: String, allow: bool) -> CmdResult<Vec<String>> {
    Ok(reading.image_allow_sender(&email, allow)?)
}

/// READ-3 "Never load images from <sender>" (or undo). Returns the new block list; blocking
/// also removes the address from the allow list.
#[tauri::command]
pub async fn image_block_sender(reading: R<'_>, email: String, block: bool) -> CmdResult<Vec<String>> {
    Ok(reading.image_block_sender(&email, block)?)
}

/// READ-3 Settings: organisation domains found and the frequent-correspondent count.
#[tauri::command]
pub async fn image_trust_info(reading: R<'_>) -> CmdResult<ImageTrustInfo> {
    let r = reading.inner().clone();
    tauri::async_runtime::spawn_blocking(move || r.image_trust_info())
        .await
        .map_err(|e| CmdError::new("internal", e.to_string()))
}

/// READ-3: one remote image through the proxy, as a `data:` URL.
#[tauri::command]
pub async fn remote_image(url: String) -> CmdResult<String> {
    super::images::fetch(&url).await.map_err(|e| CmdError::new("image", e.to_string()))
}

/// READ-4: local path of an attachment (downloads through the engine if needed; `file:progress`).
#[tauri::command]
pub async fn file_ensure(reading: R<'_>, file_id: String) -> CmdResult<String> {
    let (_, p) = reading.ensure(&file_id).await.map_err(|e| CmdError::new("file", e.to_string()))?;
    Ok(p.display().to_string())
}

#[tauri::command]
pub async fn file_open(reading: R<'_>, file_id: String) -> CmdResult<()> {
    reading.open(&file_id).await.map_err(|e| CmdError::new("file", e.to_string()))
}

/// Save a copy; without `path` the system Save dialog asks. None = cancelled.
#[tauri::command]
pub async fn file_save(reading: R<'_>, file_id: String, path: Option<String>) -> CmdResult<Option<String>> {
    reading.save(&file_id, path).await.map_err(|e| CmdError::new("file", e.to_string()))
}

/// Quick Look (toggle). True when a preview is showing.
#[tauri::command]
pub async fn file_quicklook(reading: R<'_>, file_id: String) -> CmdResult<bool> {
    reading.quicklook(&file_id).await.map_err(|e| CmdError::new("file", e.to_string()))
}

/// Inline `cid:` image as a `data:` URL.
#[tauri::command]
pub async fn file_data_url(reading: R<'_>, file_id: String) -> CmdResult<String> {
    reading.data_url(&file_id).await.map_err(|e| CmdError::new("file", e.to_string()))
}

/// READ-6: the method for a message (from the mail DB).
#[tauri::command]
pub async fn unsubscribe_info(reading: R<'_>, message_id: String) -> CmdResult<Option<Unsubscribe>> {
    Ok(reading.unsubscribe_of(&message_id)?)
}

/// READ-6: RFC 8058 one-click POST for a message whose header allows it. The UI confirms first.
#[tauri::command]
pub async fn unsubscribe_one_click(reading: R<'_>, message_id: String) -> CmdResult<u16> {
    let u = reading
        .unsubscribe_of(&message_id)?
        .filter(|u| u.method == "one-click")
        .ok_or_else(|| CmdError::new("unsubscribe", "this message has no one-click unsubscribe"))?;
    super::unsub::one_click(&u.target).await.map_err(|e| CmdError::new("unsubscribe", e.to_string()))
}

/// ACT-6: mute / unmute threads of one account. Returns the full muted list.
#[tauri::command]
pub async fn thread_mute(reading: R<'_>, account_id: String, thread_ids: Vec<String>, muted: bool) -> CmdResult<Vec<MutedThread>> {
    Ok(reading.set_muted(&account_id, &thread_ids, muted)?)
}

#[tauri::command]
pub async fn muted_list(reading: R<'_>) -> CmdResult<Vec<MutedThread>> {
    Ok(reading.muted())
}

/// CMP-11.
#[tauri::command]
pub async fn snippets_list(reading: R<'_>) -> CmdResult<Vec<Snippet>> {
    Ok(reading.snippets())
}

#[tauri::command]
pub async fn snippets_save(reading: R<'_>, snippets: Vec<Snippet>) -> CmdResult<Vec<Snippet>> {
    reading.snippets_save(snippets).map_err(|e| CmdError::new("invalid", e.to_string()))
}
