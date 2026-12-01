//! Tauri commands for AI (see docs/m1-design.md "AI"). Blocking work (Keychain, SQLite)
//! runs on the blocking pool.

use std::sync::Arc;

use tauri::{AppHandle, State};

use super::{AiService, AiSink, AppMail, TauriSink};
use crate::state::AppState;
use crate::types::{
    AiDraftArgs, AiEditArgs, AiModel, AiPreview, AiRequest, AiSettingsInput, AiStarted, AiStatus,
    AiSummarizeArgs, CmdError, CmdResult,
};

type Ai<'a> = State<'a, Arc<AiService>>;

fn mail(state: &AppState) -> AppMail {
    AppMail { db: state.db.clone(), accounts: state.accounts.clone() }
}

async fn blocking<R: Send + 'static>(f: impl FnOnce() -> CmdResult<R> + Send + 'static) -> CmdResult<R> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| CmdError::new("internal", e.to_string()))?
}

#[tauri::command]
pub async fn ai_key_set(ai: Ai<'_>, key: Option<String>) -> CmdResult<()> {
    let ai = ai.inner().clone();
    blocking(move || ai.set_key(key)).await
}

#[tauri::command]
pub async fn ai_status(ai: Ai<'_>, state: State<'_, AppState>) -> CmdResult<AiStatus> {
    let ai = ai.inner().clone();
    let m = mail(&state);
    blocking(move || ai.status(&m)).await
}

#[tauri::command]
pub async fn ai_settings_set(ai: Ai<'_>, settings: AiSettingsInput) -> CmdResult<()> {
    let ai = ai.inner().clone();
    blocking(move || ai.settings_set(settings)).await
}

#[tauri::command]
pub async fn ai_models(ai: Ai<'_>, refresh: Option<bool>) -> CmdResult<Vec<AiModel>> {
    ai.models(refresh.unwrap_or(false)).await
}

async fn prepare(ai: &Arc<AiService>, state: &AppState, req: AiRequest) -> CmdResult<super::Prepared> {
    let ai = ai.clone();
    let m = mail(state);
    blocking(move || ai.prepare(&req, &m)).await
}

/// Exactly what an action would send (PRD §7.5). Sends nothing.
#[tauri::command]
pub async fn ai_preview(ai: Ai<'_>, state: State<'_, AppState>, request: AiRequest) -> CmdResult<AiPreview> {
    Ok(prepare(ai.inner(), &state, request).await?.preview)
}

async fn run(ai: &Arc<AiService>, state: &AppState, app: AppHandle, req: AiRequest) -> CmdResult<AiStarted> {
    let p = prepare(ai, state, req).await?;
    let sink: Arc<dyn AiSink> = Arc::new(TauriSink(app));
    let request_id = ai.start(&p, sink)?;
    Ok(AiStarted { request_id, preview: p.preview })
}

#[tauri::command]
pub async fn ai_draft(ai: Ai<'_>, state: State<'_, AppState>, app: AppHandle, args: AiDraftArgs) -> CmdResult<AiStarted> {
    run(ai.inner(), &state, app, AiRequest::Draft(args)).await
}

#[tauri::command]
pub async fn ai_edit(ai: Ai<'_>, state: State<'_, AppState>, app: AppHandle, args: AiEditArgs) -> CmdResult<AiStarted> {
    run(ai.inner(), &state, app, AiRequest::Edit(args)).await
}

#[tauri::command]
pub async fn ai_summarize(ai: Ai<'_>, state: State<'_, AppState>, app: AppHandle, args: AiSummarizeArgs) -> CmdResult<AiStarted> {
    run(ai.inner(), &state, app, AiRequest::Summarize(args)).await
}

/// Returns false when the request had already finished.
#[tauri::command]
pub fn ai_cancel(ai: Ai<'_>, app: AppHandle, request_id: String) -> bool {
    ai.cancel(&request_id, &TauriSink(app))
}
