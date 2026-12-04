//! Tauri commands for AI (see docs/m1-design.md "AI"). Blocking work (Keychain, SQLite)
//! runs on the blocking pool.

use std::collections::HashMap;
use std::sync::Arc;

use tauri::{AppHandle, State};

use super::{AiService, AiSink, AppMail, TauriSink};
use crate::search::SearchService;
use crate::state::AppState;
use crate::types::{
    AiAskArgs, AiAutoStatus, AiAutoSummary, AiCachedSummary, AiDraftArgs, AiEditArgs, AiKeySaved, AiModel, AiOpenRouterUsage, AiProvider,
    AiRequest, AiRewriteArgs, AiSettingsInput, AiSpend, AiStarted, AiStatus, AiStyleArgs, AiSummarizeArgs, AiThreadExtras, AiThreadLanguages,
    AiTranslateArgs, CmdError, CmdResult,
};

type Ai<'a> = State<'a, Arc<AiService>>;
type Auto<'a> = State<'a, Arc<super::auto::AutoAi>>;
type Search<'a> = State<'a, Arc<SearchService>>;

fn mail(state: &AppState, search: Option<&Search<'_>>) -> AppMail {
    AppMail { db: state.db.clone(), accounts: state.accounts.clone(), search: search.map(|s| s.inner().clone()) }
}

async fn blocking<R: Send + 'static>(f: impl FnOnce() -> CmdResult<R> + Send + 'static) -> CmdResult<R> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| CmdError::new("internal", e.to_string()))?
}

/// Called by the add-account commands for an account that did not exist before, before its
/// engine starts (`AiService::account_added`): with an automatic AI feature on, the new
/// mailbox starts with its AI switch off. A failure is logged and, to stay on the safe side,
/// retried once; the account is added either way.
pub async fn new_account_ai_default(ai: &Arc<AiService>, account_id: &str) {
    let ai = ai.clone();
    let id = account_id.to_string();
    let r = tauri::async_runtime::spawn_blocking(move || {
        ai.account_added(&id).or_else(|_| ai.account_added(&id)).map(|off| (off, id))
    })
    .await;
    match r {
        Ok(Ok((true, id))) => log::info!("ai: automatic AI is on, so the new account {id} starts with AI off"),
        Ok(Ok(_)) => {}
        Ok(Err(e)) => log::warn!("ai: AI switch of the new account not set: {}", e.message),
        Err(e) => log::warn!("ai: AI switch of the new account not set: {e}"),
    }
}

/// Save (or, with null/blank, delete) a provider's key; `provider` defaults to the active one.
/// A Claude API key is checked against `GET /v1/models` first (see `AiService::key_set`).
#[tauri::command]
pub async fn ai_key_set(ai: Ai<'_>, auto: Auto<'_>, key: Option<String>, provider: Option<AiProvider>) -> CmdResult<AiKeySaved> {
    let ai = ai.inner().clone();
    let auto = auto.inner().clone();
    let p = match provider {
        Some(p) => p,
        None => {
            let a = ai.clone();
            blocking(move || a.provider()).await?
        }
    };
    let r = ai.key_set(p, key).await;
    auto.nudge(true);
    r
}

/// PRD §7.4: the persisted summary of a thread, when it still matches the thread. Local only.
#[tauri::command]
pub async fn ai_cached_summary(ai: Ai<'_>, state: State<'_, AppState>, thread_id: String) -> CmdResult<Option<AiCachedSummary>> {
    let ai = ai.inner().clone();
    let m = mail(&state, None);
    blocking(move || ai.cached_summary(&thread_id, &m)).await
}

/// Translate: each message's language (detected on this Mac, cached per message) and the
/// stored translations into the "Translate to" language. Local only, never sends anything.
#[tauri::command]
pub async fn ai_thread_languages(ai: Ai<'_>, state: State<'_, AppState>, thread_id: String) -> CmdResult<AiThreadLanguages> {
    let ai = ai.inner().clone();
    let m = mail(&state, None);
    blocking(move || ai.thread_languages(&thread_id, &m)).await
}

/// A conversation's stored summary and languages / stored translations in one local read: the
/// UI fetches it with the thread detail, so both show on the first frame. Never sends anything.
#[tauri::command]
pub async fn ai_thread_extras(ai: Ai<'_>, state: State<'_, AppState>, thread_id: String, body_ids: Option<Vec<String>>) -> CmdResult<AiThreadExtras> {
    let ai = ai.inner().clone();
    let m = mail(&state, None);
    blocking(move || ai.thread_extras(&thread_id, body_ids.as_deref(), &m)).await
}

/// Translate one message into the "Translate to" language (user-triggered only). The finished
/// text is kept in the app DB, so opening the conversation again shows it with no request.
#[tauri::command]
pub async fn ai_translate(ai: Ai<'_>, state: State<'_, AppState>, app: AppHandle, args: AiTranslateArgs) -> CmdResult<AiStarted> {
    run(ai.inner(), mail(&state, None), app, AiRequest::Translate(args)).await
}

#[tauri::command]
pub async fn ai_status(ai: Ai<'_>, state: State<'_, AppState>) -> CmdResult<AiStatus> {
    let ai = ai.inner().clone();
    let m = mail(&state, None);
    blocking(move || ai.status(&m)).await
}

#[tauri::command]
pub async fn ai_settings_set(ai: Ai<'_>, auto: Auto<'_>, settings: AiSettingsInput) -> CmdResult<()> {
    let ai = ai.inner().clone();
    let r = blocking(move || ai.settings_set(settings)).await;
    auto.nudge(true);
    r
}

/// Automatic AI (AI-5, AI-8, SPL-6): state, today's usage and the caps. Local only.
#[tauri::command]
pub async fn ai_auto_status(auto: Auto<'_>) -> CmdResult<AiAutoStatus> {
    let auto = auto.inner().clone();
    blocking(move || Ok(auto.status(crate::appdb::now_unix()))).await
}

/// AI-8: the cached one-line summaries of these threads (absent = none yet). Local only.
#[tauri::command]
pub async fn ai_auto_summaries(auto: Auto<'_>, thread_ids: Vec<String>) -> CmdResult<HashMap<String, AiAutoSummary>> {
    let auto = auto.inner().clone();
    blocking(move || Ok(auto.summaries_for(&thread_ids))).await
}

#[tauri::command]
pub async fn ai_models(ai: Ai<'_>, refresh: Option<bool>, provider: Option<AiProvider>) -> CmdResult<Vec<AiModel>> {
    ai.models(provider, refresh.unwrap_or(false)).await
}

async fn prepare(ai: &Arc<AiService>, m: AppMail, req: AiRequest) -> CmdResult<super::Prepared> {
    let ai = ai.clone();
    blocking(move || ai.prepare(&req, &m)).await
}

async fn run(ai: &Arc<AiService>, m: AppMail, app: AppHandle, req: AiRequest) -> CmdResult<AiStarted> {
    let p = prepare(ai, m, req).await?;
    let sink: Arc<dyn AiSink> = Arc::new(TauriSink(app));
    let request_id = ai.start(&p, sink)?;
    Ok(AiService::started(request_id, p))
}

#[tauri::command]
pub async fn ai_draft(ai: Ai<'_>, state: State<'_, AppState>, app: AppHandle, args: AiDraftArgs) -> CmdResult<AiStarted> {
    run(ai.inner(), mail(&state, None), app, AiRequest::Draft(args)).await
}

#[tauri::command]
pub async fn ai_edit(ai: Ai<'_>, state: State<'_, AppState>, app: AppHandle, args: AiEditArgs) -> CmdResult<AiStarted> {
    run(ai.inner(), mail(&state, None), app, AiRequest::Edit(args)).await
}

/// AI bar v3: one edit or refine round over the region's current text.
#[tauri::command]
pub async fn ai_rewrite(ai: Ai<'_>, state: State<'_, AppState>, app: AppHandle, args: AiRewriteArgs) -> CmdResult<AiStarted> {
    run(ai.inner(), mail(&state, None), app, AiRequest::Rewrite(args)).await
}

#[tauri::command]
pub async fn ai_summarize(ai: Ai<'_>, state: State<'_, AppState>, app: AppHandle, args: AiSummarizeArgs) -> CmdResult<AiStarted> {
    run(ai.inner(), mail(&state, None), app, AiRequest::Summarize(args)).await
}

/// AI-7: answer a question from mail found by local search (or from `threadIds`). The
/// reply names the sources sent, numbered as the answer cites them.
#[tauri::command]
pub async fn ai_ask(ai: Ai<'_>, state: State<'_, AppState>, search: Search<'_>, app: AppHandle, args: AiAskArgs) -> CmdResult<AiStarted> {
    run(ai.inner(), mail(&state, Some(&search)), app, AiRequest::Ask(args)).await
}

/// AI-6: the account's writing-style profile ("" when none). Local only.
#[tauri::command]
pub async fn ai_style_get(ai: Ai<'_>, account_id: String) -> CmdResult<String> {
    let ai = ai.inner().clone();
    blocking(move || ai.style_get(&account_id)).await
}

/// AI-6: save the account's writing-style profile (≤ 2,000 chars; blank deletes). Returns what
/// was stored. `settings.json` is rewritten so the file mirrors it (SET-5). Local only.
#[tauri::command]
pub async fn ai_style_set(
    ai: Ai<'_>,
    settings: State<'_, Arc<crate::settings::Settings>>,
    account_id: String,
    text: String,
) -> CmdResult<String> {
    let ai = ai.inner().clone();
    let settings = settings.inner().clone();
    blocking(move || {
        let out = ai.style_set(&account_id, &text)?;
        if let Err(e) = settings.export() {
            log::warn!("ai: settings.json not rewritten after a style change: {e}");
        }
        Ok(out)
    })
    .await
}

/// AI-6 "Generate from my sent mail": sends ~36 of the account's recent sent emails (quotes
/// and signatures removed; no `to=` labels, but names inside the text stay) to the active
/// provider and streams back a style guide. User-triggered only.
#[tauri::command]
pub async fn ai_style_generate(ai: Ai<'_>, state: State<'_, AppState>, app: AppHandle, account_id: String) -> CmdResult<AiStarted> {
    run(ai.inner(), mail(&state, None), app, AiRequest::Style(AiStyleArgs { account_id, model: None })).await
}

/// AI spend from the local log: today (since `dayStart`), this month (since `monthStart`;
/// both unix seconds of the user's local midnight), all time, and 30-day breakdowns.
#[tauri::command]
pub async fn ai_spend(ai: Ai<'_>, day_start: i64, month_start: i64) -> CmdResult<AiSpend> {
    let ai = ai.inner().clone();
    blocking(move || ai.spend(day_start, month_start)).await
}

/// Forget the AI spend log.
#[tauri::command]
pub async fn ai_spend_clear(ai: Ai<'_>) -> CmdResult<u32> {
    let ai = ai.inner().clone();
    blocking(move || ai.spend_clear()).await
}

/// OpenRouter's own total for the saved key (cached ten minutes). Null without a key.
#[tauri::command]
pub async fn ai_openrouter_usage(ai: Ai<'_>, refresh: Option<bool>) -> CmdResult<Option<AiOpenRouterUsage>> {
    ai.openrouter_usage(refresh.unwrap_or(false)).await
}

/// Returns false when the request had already finished.
#[tauri::command]
pub fn ai_cancel(ai: Ai<'_>, app: AppHandle, request_id: String) -> bool {
    ai.cancel(&request_id, &TauriSink(app))
}
