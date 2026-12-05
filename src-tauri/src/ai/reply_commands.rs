//! Tauri commands for answer chips (docs/answer-chips.md §12.2). Blocking work (SQLite, mail
//! reads, prompt assembly) runs on the blocking pool; requests stream on the async runtime.

use std::sync::Arc;

use tauri::{AppHandle, State};

use super::{AiService, AiSink, AppMail, MailSource, TauriSink};
use crate::state::AppState;
use crate::types::{
    AiChipSet, AiChipsArgs, AiLessonState, AiReplyDraftArgs, AiReplyEvent, AiReplyMemoryStatus, AiReplyStarted, AiStarted, CmdError, CmdResult,
};

type Ai<'a> = State<'a, Arc<AiService>>;

fn mail(state: &AppState) -> AppMail {
    AppMail { db: state.db.clone(), accounts: state.accounts.clone(), search: None }
}

async fn blocking<R: Send + 'static>(f: impl FnOnce() -> CmdResult<R> + Send + 'static) -> CmdResult<R> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| CmdError::new("internal", e.to_string()))?
}

/// Send the chips call (⇧S / ↻ with answer chips on). Emits `ai:chips` (again when a
/// preparation finishes) or `ai:error`. Refuses `ai-disabled`, `chips-off`, `not-found`,
/// `no-model`, `no-key`.
#[tauri::command]
pub async fn ai_chips_request(ai: Ai<'_>, state: State<'_, AppState>, app: AppHandle, args: AiChipsArgs) -> CmdResult<AiStarted> {
    let ai = ai.inner().clone();
    let m: Arc<dyn MailSource> = Arc::new(mail(&state));
    let sink: Arc<dyn AiSink> = Arc::new(TauriSink(app));
    blocking(move || ai.chips_request(&args, m, sink)).await
}

/// Write a chip's email: `ai:chunk` / `ai:done` (clean text), then `ai:verify` once or twice.
/// Errors: `stale`, `ai-disabled`, `not-found`, `no-model`, `too-long`.
#[tauri::command]
pub async fn ai_reply_draft(ai: Ai<'_>, state: State<'_, AppState>, app: AppHandle, args: AiReplyDraftArgs) -> CmdResult<AiReplyStarted> {
    let ai = ai.inner().clone();
    let m = mail(&state);
    let sink: Arc<dyn AiSink> = Arc::new(TauriSink(app));
    blocking(move || ai.reply_draft(&args, &m, sink)).await
}

/// The question card opened: warm the provider cache (Claude API). Best effort; never errors.
#[tauri::command]
pub async fn ai_reply_warm(ai: Ai<'_>, state: State<'_, AppState>, account_id: String, thread_id: String, version: String, chip_id: String) -> CmdResult<()> {
    let ai = ai.inner().clone();
    let m = mail(&state);
    let _ = blocking(move || {
        ai.reply_warm(&account_id, &thread_id, &version, &chip_id, &m);
        Ok(())
    })
    .await;
    Ok(())
}

/// Local only: picks, answers, edits (learning). Fire and forget.
#[tauri::command]
pub async fn ai_reply_feedback(ai: Ai<'_>, event: AiReplyEvent) -> CmdResult<()> {
    let ai = ai.inner().clone();
    blocking(move || ai.reply_feedback(&event)).await
}

/// Remember (or forget, with null) the composer draft a chip wrote.
#[tauri::command]
pub async fn ai_reply_keep(ai: Ai<'_>, thread_id: String, version: String, chip_id: String, draft_id: Option<String>) -> CmdResult<()> {
    let ai = ai.inner().clone();
    blocking(move || ai.reply_keep(&thread_id, &version, &chip_id, draft_id.as_deref())).await
}

/// §6.7 local chips (offline / no key). Never network.
#[tauri::command]
pub async fn ai_reply_local(ai: Ai<'_>, state: State<'_, AppState>, thread_id: String) -> CmdResult<Option<AiChipSet>> {
    let ai = ai.inner().clone();
    let m = mail(&state);
    blocking(move || ai.reply_local(&thread_id, &m)).await
}

#[tauri::command]
pub async fn ai_reply_memory_status(ai: Ai<'_>, state: State<'_, AppState>) -> CmdResult<AiReplyMemoryStatus> {
    let ai = ai.inner().clone();
    let m = mail(&state);
    blocking(move || ai.reply_memory_status(&m)).await
}

#[tauri::command]
pub async fn ai_reply_memory_rebuild(ai: Ai<'_>) -> CmdResult<()> {
    let ai = ai.inner().clone();
    blocking(move || ai.reply_memory_rebuild()).await
}

#[tauri::command]
pub async fn ai_reply_memory_forget(ai: Ai<'_>) -> CmdResult<()> {
    let ai = ai.inner().clone();
    blocking(move || ai.reply_memory_forget()).await
}

/// Remove an avoided phrase, or accept a proposed note (appended to the writing-style profile).
#[tauri::command]
pub async fn ai_reply_lesson_set(ai: Ai<'_>, settings: State<'_, Arc<crate::settings::Settings>>, id: i64, state: AiLessonState) -> CmdResult<()> {
    let ai = ai.inner().clone();
    let settings = settings.inner().clone();
    blocking(move || {
        ai.reply_lesson_set(id, state)?;
        if let Err(e) = settings.export() {
            log::warn!("ai: settings.json not rewritten after a learned note: {e}");
        }
        Ok(())
    })
    .await
}
