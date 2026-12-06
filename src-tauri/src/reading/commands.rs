//! Tauri commands for READ-3/4/6, ACT-6 and CMP-11 (types in `types.rs` "Reading"; UI wrappers
//! in `src/features/thread/readingApi.ts`).

use std::sync::Arc;

use tauri::State;

use super::{OpenResult, PreviewSource, Reading, SavedFiles};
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

/// Open in its app (a quarantined read-only copy). A program answers `needsConfirm` until the
/// owner confirms (`confirmed`), and nothing opens.
#[tauri::command]
pub async fn file_open(reading: R<'_>, file_id: String, confirmed: Option<bool>) -> CmdResult<OpenResult> {
    reading.open(&file_id, confirmed.unwrap_or(false)).await.map_err(|e| CmdError::new("file", e.to_string()))
}

/// Save a copy; without `path` the system Save dialog asks. None = cancelled.
#[tauri::command]
pub async fn file_save(reading: R<'_>, file_id: String, path: Option<String>) -> CmdResult<Option<String>> {
    reading.save(&file_id, path).await.map_err(|e| CmdError::new("file", e.to_string()))
}

/// ⌘S / ⇧⌘S: save the files into the save folder (Settings → General), never overwriting.
#[tauri::command]
pub async fn file_save_to(reading: R<'_>, file_ids: Vec<String>) -> CmdResult<SavedFiles> {
    reading.save_to_folder(&file_ids).await.map_err(|e| CmdError::new("file", e.to_string()))
}

/// "Show in Finder" for a file saved by `file_save_to`.
#[tauri::command]
pub async fn file_reveal(reading: R<'_>, path: String) -> CmdResult<()> {
    reading.reveal(&path).map_err(|e| CmdError::new("file", e.to_string()))
}

/// One item of a Quick Look set: a stored attachment, or a draft's attachment.
#[derive(Debug, Clone, serde::Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum PreviewItem {
    File { id: String },
    #[serde(rename_all = "camelCase")]
    Draft { draft_id: String, attachment_id: String },
}

/// Quick Look over `items`, opened at `index` (toggle: the item showing closes it). The
/// webview never passes a path. True when a preview is showing.
#[tauri::command]
pub async fn file_preview(
    reading: R<'_>,
    compose: State<'_, Arc<crate::compose::Compose>>,
    items: Vec<PreviewItem>,
    index: usize,
    token: String,
) -> CmdResult<bool> {
    let mut drafts: std::collections::HashMap<String, crate::types::DraftState> = Default::default();
    let mut out = Vec::with_capacity(items.len());
    for it in items {
        match it {
            PreviewItem::File { id } => out.push(PreviewSource::File { id }),
            PreviewItem::Draft { draft_id, attachment_id } => {
                if !drafts.contains_key(&draft_id) {
                    let d = compose.draft_get(&draft_id).map_err(CmdError::from)?;
                    drafts.insert(draft_id.clone(), d);
                }
                let path = drafts[&draft_id]
                    .attachments
                    .iter()
                    .find(|a| a.id == attachment_id)
                    .and_then(|a| a.path.clone())
                    .ok_or_else(|| CmdError::new("file", "that attachment isn't ready yet"))?;
                out.push(PreviewSource::Path { key: format!("{draft_id}/{attachment_id}"), path });
            }
        }
    }
    reading.preview(out, index, token).await.map_err(|e| CmdError::new("file", e.to_string()))
}

/// Close Quick Look (and drop a preview still waiting on a download).
#[tauri::command]
pub async fn file_preview_close(reading: R<'_>) -> CmdResult<()> {
    reading.preview_close();
    Ok(())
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
