//! M5 AI backend (PRD §5.10 AI-1..AI-6, §7.5). See docs/m1-design.md "AI".
//!
//! Requests go only to OpenRouter with the user's key (Keychain `openrouter:key`), and only
//! when the user triggers an action. Every action first builds an [`AiPreview`] (the exact
//! messages sent); the streaming commands send that same preview. Settings live in the app
//! DB (`ai.defaultModel`, `ai.accountEnabled`, `ai.modelsCache`).

pub mod ask;
pub mod client;
pub mod commands;
pub mod context;
pub mod prompts;
pub mod sse;
#[cfg(test)]
mod tests;

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::Arc;

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

use crate::appdb::AppDb;
use crate::types::{
    AiAskArgs, AiChunkEvent, AiDoneEvent, AiErrorEvent, AiModel, AiPreview, AiRequest, AiSettingsInput,
    AiSource, AiStatus, CmdError, CmdResult, ThreadDetail,
};
use client::{ApiKey, ChatRequest};

pub const KEYCHAIN_KEY: &str = "openrouter:key";
const S_DEFAULT_MODEL: &str = "ai.defaultModel";
const S_ACCOUNT_ENABLED: &str = "ai.accountEnabled";
const S_MODELS_CACHE: &str = "ai.modelsCache";
const MODELS_TTL_SECS: i64 = 86_400;
/// Context length assumed when the model is not in the cached list.
const DEFAULT_CONTEXT: usize = 16_384;
/// Cap on thread context regardless of model size (cost control).
const MAX_THREAD_TOKENS: usize = 24_000;
const VOICE_SAMPLES: usize = 4;
const VOICE_SAMPLE_CHARS: usize = 700;
/// Reply budget for an answer from the inbox (AI-7).
const ASK_MAX_TOKENS: u32 = 800;

pub const EV_CHUNK: &str = "ai:chunk";
pub const EV_DONE: &str = "ai:done";
pub const EV_ERROR: &str = "ai:error";

// ------------------------------------------------------------------ seams

/// Where the key is stored. Real: Keychain. Tests: memory.
pub trait KeyStore: Send + Sync {
    fn get(&self) -> anyhow::Result<Option<String>>;
    fn set(&self, key: &str) -> anyhow::Result<()>;
    fn delete(&self) -> anyhow::Result<()>;
}

pub struct KeychainStore;

impl KeyStore for KeychainStore {
    fn get(&self) -> anyhow::Result<Option<String>> {
        crate::keychain::get(KEYCHAIN_KEY)
    }
    fn set(&self, key: &str) -> anyhow::Result<()> {
        crate::keychain::set(KEYCHAIN_KEY, key)
    }
    fn delete(&self) -> anyhow::Result<()> {
        crate::keychain::delete(KEYCHAIN_KEY)
    }
}

/// Read-only mail access needed for context.
pub trait MailSource: Send + Sync {
    fn thread(&self, thread_id: &str) -> anyhow::Result<Option<ThreadDetail>>;
    /// (email, display name) of an account.
    fn account(&self, account_id: &str) -> Option<(String, String)>;
    fn account_ids(&self) -> Vec<String>;
    fn voice_samples(&self, account_id: &str, email: &str, n: usize, max_chars: usize) -> anyhow::Result<Vec<String>>;
    /// Local search (AI-7): total matches for `query` and the newest `limit` (thread id, date).
    fn search(&self, _query: &str, _limit: usize) -> anyhow::Result<ask::Hits> {
        Ok((0, Vec::new()))
    }
}

/// Real mail source: the engine's mail DB (read-only) + the account store.
pub struct AppMail {
    pub db: Arc<crate::db::Db>,
    pub accounts: Arc<crate::accounts::AccountStore>,
    /// Local search, for AI-7 (ask your inbox).
    pub search: Option<Arc<crate::search::SearchService>>,
}

impl MailSource for AppMail {
    fn thread(&self, thread_id: &str) -> anyhow::Result<Option<ThreadDetail>> {
        self.db.thread_get(thread_id)
    }
    fn account(&self, account_id: &str) -> Option<(String, String)> {
        self.accounts.get(account_id).map(|a| (a.email, a.display_name))
    }
    fn account_ids(&self) -> Vec<String> {
        self.accounts.list().into_iter().map(|a| a.id).collect()
    }
    fn voice_samples(&self, account_id: &str, email: &str, n: usize, max_chars: usize) -> anyhow::Result<Vec<String>> {
        Ok(self
            .db
            .with_conn(|c| context::voice_samples(c, account_id, email, n, max_chars))?
            .unwrap_or_default())
    }
    fn search(&self, query: &str, limit: usize) -> anyhow::Result<ask::Hits> {
        let Some(s) = &self.search else { return Ok((0, Vec::new())) };
        Ok(s.thread_ids(&self.db, query, limit, &crate::search::Ctx::local_now())?.unwrap_or_default())
    }
}

/// Event sink (Tauri `emit` in the app, a collector in tests).
pub trait AiSink: Send + Sync + 'static {
    fn chunk(&self, ev: AiChunkEvent);
    fn done(&self, ev: AiDoneEvent);
    fn error(&self, ev: AiErrorEvent);
}

pub struct TauriSink(pub tauri::AppHandle);

impl AiSink for TauriSink {
    fn chunk(&self, ev: AiChunkEvent) {
        use tauri::Emitter;
        let _ = self.0.emit(EV_CHUNK, ev);
    }
    fn done(&self, ev: AiDoneEvent) {
        use tauri::Emitter;
        let _ = self.0.emit(EV_DONE, ev);
    }
    fn error(&self, ev: AiErrorEvent) {
        use tauri::Emitter;
        let _ = self.0.emit(EV_ERROR, ev);
    }
}

// ------------------------------------------------------------------ service

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ModelsCache {
    fetched_at: i64,
    models: Vec<AiModel>,
}

/// Managed as `Arc<AiService>` (`app.manage(ai::AiService::new_default(appdb))`).
pub struct AiService {
    http: reqwest::Client,
    base_url: String,
    appdb_path: PathBuf,
    appdb: Mutex<Option<Arc<AppDb>>>,
    keys: Box<dyn KeyStore>,
    /// Cached key lookup (`None` = not read yet).
    key_cache: Mutex<Option<Option<ApiKey>>>,
    inflight: Arc<Mutex<HashMap<String, tokio::task::AbortHandle>>>,
}

/// A request ready to send: the preview plus sampling parameters.
#[derive(Debug, Clone)]
pub struct Prepared {
    pub preview: AiPreview,
    pub temperature: f32,
}

fn err(code: &str, msg: impl Into<String>) -> CmdError {
    CmdError::new(code, msg)
}

impl AiService {
    /// The app's service: OpenRouter, Keychain, and the app DB opened at startup.
    pub fn new_default(appdb: Arc<AppDb>) -> Arc<Self> {
        let s = Self::new(client::DEFAULT_BASE_URL, appdb.path().to_path_buf(), Box::new(KeychainStore));
        *s.appdb.lock() = Some(appdb);
        Arc::new(s)
    }

    pub fn new(base_url: &str, appdb_path: PathBuf, keys: Box<dyn KeyStore>) -> Self {
        Self {
            http: client::http_client(),
            base_url: base_url.to_string(),
            appdb_path,
            appdb: Mutex::new(None),
            keys,
            key_cache: Mutex::new(None),
            inflight: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    /// The app DB handed in at startup; tests (and a missing handle) open it lazily, without
    /// outbox crash-recovery, which only startup may run.
    fn appdb(&self) -> CmdResult<Arc<AppDb>> {
        let mut g = self.appdb.lock();
        if let Some(db) = g.as_ref() {
            return Ok(db.clone());
        }
        let db = Arc::new(
            AppDb::open_without_recovery(&self.appdb_path).map_err(|e| err("internal", format!("app db: {e}")))?,
        );
        *g = Some(db.clone());
        Ok(db)
    }

    fn setting<T: serde::de::DeserializeOwned>(&self, key: &str) -> CmdResult<Option<T>> {
        self.appdb()?.setting_get(key).map_err(|e| err("internal", format!("settings: {e}")))
    }

    fn set_setting<T: Serialize + ?Sized>(&self, key: &str, v: &T) -> CmdResult<()> {
        self.appdb()?.setting_set(key, v).map_err(|e| err("internal", format!("settings: {e}")))
    }

    // ---------------------------------------------------------------- key + settings

    pub fn key(&self) -> CmdResult<Option<ApiKey>> {
        let mut c = self.key_cache.lock();
        if let Some(k) = c.as_ref() {
            return Ok(k.clone());
        }
        let k = self.keys.get().map_err(CmdError::from)?.and_then(ApiKey::new);
        *c = Some(k.clone());
        Ok(k)
    }

    pub fn set_key(&self, key: Option<String>) -> CmdResult<()> {
        match key.and_then(ApiKey::new) {
            Some(k) => {
                self.keys.set(k.expose()).map_err(CmdError::from)?;
                *self.key_cache.lock() = Some(Some(k));
            }
            None => {
                self.keys.delete().map_err(CmdError::from)?;
                *self.key_cache.lock() = Some(None);
            }
        }
        Ok(())
    }

    fn account_flags(&self) -> CmdResult<BTreeMap<String, bool>> {
        Ok(self.setting(S_ACCOUNT_ENABLED)?.unwrap_or_default())
    }

    /// AI-5: on by default once a key exists; off only when switched off.
    pub fn account_enabled(&self, account_id: &str) -> CmdResult<bool> {
        Ok(self.account_flags()?.get(account_id).copied().unwrap_or(true))
    }

    pub fn status(&self, mail: &dyn MailSource) -> CmdResult<AiStatus> {
        let flags = self.account_flags()?;
        Ok(AiStatus {
            configured: self.key()?.is_some(),
            default_model: self.setting::<String>(S_DEFAULT_MODEL)?.filter(|s| !s.is_empty()),
            per_account_enabled: mail
                .account_ids()
                .into_iter()
                .map(|id| {
                    let on = flags.get(&id).copied().unwrap_or(true);
                    (id, on)
                })
                .collect(),
        })
    }

    pub fn settings_set(&self, input: AiSettingsInput) -> CmdResult<()> {
        if let Some(m) = input.default_model {
            let m = m.trim().to_string();
            if m.is_empty() {
                self.appdb()?.setting_delete(S_DEFAULT_MODEL).map_err(|e| err("internal", e.to_string()))?;
            } else {
                self.set_setting(S_DEFAULT_MODEL, &m)?;
            }
        }
        if let Some(changes) = input.account_enabled {
            let mut flags = self.account_flags()?;
            flags.extend(changes);
            self.set_setting(S_ACCOUNT_ENABLED, &flags)?;
        }
        Ok(())
    }

    fn cached_models(&self) -> Option<ModelsCache> {
        self.setting::<ModelsCache>(S_MODELS_CACHE).ok().flatten()
    }

    /// Model list, cached for a day in the app DB. On a failed refresh a stale list is returned.
    pub async fn models(&self, refresh: bool) -> CmdResult<Vec<AiModel>> {
        let now = crate::appdb::now_unix();
        let cached = self.cached_models();
        if let Some(c) = &cached {
            if !refresh && now - c.fetched_at < MODELS_TTL_SECS && !c.models.is_empty() {
                return Ok(c.models.clone());
            }
        }
        match client::fetch_models(&self.http, &self.base_url).await {
            Ok(models) => {
                self.set_setting(S_MODELS_CACHE, &ModelsCache { fetched_at: now, models: models.clone() })?;
                Ok(models)
            }
            Err(e) => match cached {
                Some(c) if !c.models.is_empty() => Ok(c.models),
                _ => {
                    let (c, m) = e.parts();
                    Err(err(c, m))
                }
            },
        }
    }

    fn context_length(&self, model: &str) -> usize {
        self.cached_models()
            .and_then(|c| c.models.into_iter().find(|m| m.id == model))
            .map(|m| m.context_length as usize)
            .filter(|&n| n > 0)
            .unwrap_or(DEFAULT_CONTEXT)
    }

    // ---------------------------------------------------------------- prepare

    fn model_for(&self, explicit: Option<&String>) -> CmdResult<String> {
        if let Some(m) = explicit.map(|s| s.trim()).filter(|s| !s.is_empty()) {
            return Ok(m.to_string());
        }
        self.setting::<String>(S_DEFAULT_MODEL)?
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| err("no-model", "Pick a default AI model in Settings first."))
    }

    fn require_enabled(&self, account_id: &str) -> CmdResult<()> {
        if self.account_enabled(account_id)? {
            Ok(())
        } else {
            Err(err("ai-disabled", "AI is turned off for this account."))
        }
    }

    /// Thread token budget: what the model can take after the reply and fixed prompt text.
    fn thread_budget(ctx: usize, max_tokens: u32, fixed: &str) -> usize {
        ctx.saturating_sub(max_tokens as usize + context::estimate_tokens(fixed) + 256)
            .min(MAX_THREAD_TOKENS)
    }

    /// Build the exact request for an action. Refuses (`ai-disabled`) when the account has
    /// AI off, `not-found` for a missing thread, `no-model`, `empty`, `too-long`.
    pub fn prepare(&self, req: &AiRequest, mail: &dyn MailSource) -> CmdResult<Prepared> {
        if let AiRequest::Ask(a) = req {
            return self.prepare_ask(a, mail);
        }
        let (model, messages, max_tokens, temperature, fit, voice) = match req {
            AiRequest::Draft(a) => {
                if a.instruction.trim().is_empty() {
                    return Err(err("empty", "Write a short instruction first."));
                }
                self.require_enabled(&a.account_id)?;
                let model = self.model_for(a.model.as_ref())?;
                let (email, display) = mail
                    .account(&a.account_id)
                    .ok_or_else(|| err("not-found", format!("account {}", a.account_id)))?;
                let from_name = a
                    .from_name
                    .clone()
                    .filter(|s| !s.trim().is_empty())
                    .or_else(|| Some(display).filter(|s| !s.trim().is_empty()))
                    .unwrap_or_else(|| email.split('@').next().unwrap_or(&email).to_string());
                let samples = if a.use_voice_samples {
                    mail.voice_samples(&a.account_id, &email, VOICE_SAMPLES, VOICE_SAMPLE_CHARS)
                        .unwrap_or_else(|e| {
                            log::warn!("ai: voice samples unavailable: {e:#}");
                            Vec::new()
                        })
                } else {
                    Vec::new()
                };
                let system = prompts::draft_system(&from_name, &samples);
                let max_tokens = 1000;
                let mut fit = None;
                let thread_text = match &a.thread_id {
                    Some(tid) => {
                        let t = mail.thread(tid).map_err(CmdError::from)?.ok_or_else(|| err("not-found", format!("thread {tid}")))?;
                        if t.account_id != a.account_id && !t.account_id.is_empty() {
                            self.require_enabled(&t.account_id)?;
                        }
                        let fixed = format!("{system}{}", a.instruction);
                        let f = context::fit_thread(&t, Self::thread_budget(self.context_length(&model), max_tokens, &fixed));
                        let text = f.text.clone();
                        fit = Some(f);
                        Some(text)
                    }
                    None => None,
                };
                let user = prompts::draft_user(&a.instruction, thread_text.as_deref());
                (model, prompts::messages(system, user), max_tokens, 0.7, fit, samples.len())
            }
            AiRequest::Edit(a) => {
                if a.text.trim().is_empty() {
                    return Err(err("empty", "Select some text to edit."));
                }
                if let Some(acct) = &a.account_id {
                    self.require_enabled(acct)?;
                }
                let model = self.model_for(a.model.as_ref())?;
                let system = prompts::edit_system(a.op, a.tone.as_deref());
                let est = context::estimate_tokens(&a.text);
                let max_tokens = (est * 2 + 200).clamp(256, 4000) as u32;
                if est + context::estimate_tokens(&system) + max_tokens as usize + 256 > self.context_length(&model) {
                    return Err(err("too-long", "The selected text is too long for this model."));
                }
                (model, prompts::messages(system, a.text.clone()), max_tokens, 0.3, None, 0)
            }
            AiRequest::Summarize(a) => {
                let model = self.model_for(a.model.as_ref())?;
                let t = mail
                    .thread(&a.thread_id)
                    .map_err(CmdError::from)?
                    .ok_or_else(|| err("not-found", format!("thread {}", a.thread_id)))?;
                self.require_enabled(&t.account_id)?;
                let system = prompts::summarize_system();
                let max_tokens = 500;
                let f = context::fit_thread(&t, Self::thread_budget(self.context_length(&model), max_tokens, &system));
                let user = prompts::summarize_user(&f.text);
                (model, prompts::messages(system, user), max_tokens, 0.2, Some(f), 0)
            }
            AiRequest::Ask(_) => unreachable!("handled above"),
        };
        let est: usize = messages.iter().map(|m| context::estimate_tokens(&m.content) + 4).sum();
        Ok(Prepared {
            preview: AiPreview {
                model,
                messages,
                max_tokens,
                estimated_prompt_tokens: est as u32,
                truncated: fit.as_ref().is_some_and(|f| f.truncated),
                omitted_messages: fit.as_ref().map(|f| f.omitted as u32).unwrap_or(0),
                thread_messages: fit.as_ref().map(|f| f.included as u32).unwrap_or(0),
                voice_samples: voice as u32,
                sources: Vec::new(),
                search_queries: Vec::new(),
                sources_left_out: 0,
            },
            temperature,
        })
    }

    /// AI-7: find the threads for a question (local search, or the pinned `threadIds`), fit
    /// them into the budget as numbered sources, and build the request. Errors: `empty`,
    /// `no-model`, `no-results` (nothing matched, or nothing left to search for), `ai-disabled`
    /// (every match is on an account with AI off).
    pub fn prepare_ask(&self, a: &AiAskArgs, mail: &dyn MailSource) -> CmdResult<Prepared> {
        let question = a.question.trim();
        if question.is_empty() {
            return Err(err("empty", "Type a question first."));
        }
        let model = self.model_for(a.model.as_ref())?;
        let (candidates, queries): (Vec<String>, Vec<String>) = match &a.thread_ids {
            Some(ids) => (ids.iter().take(ask::MAX_SOURCES).cloned().collect(), Vec::new()),
            None => {
                let terms = ask::extract_terms(question);
                let queries = ask::queries(&terms);
                if queries.is_empty() {
                    return Err(err(
                        "no-results",
                        "Nothing to search for. Add a name, a subject or a word that would appear in the mail.",
                    ));
                }
                let mut results = Vec::with_capacity(queries.len());
                for q in &queries {
                    results.push(mail.search(q, ask::PER_QUERY).map_err(CmdError::from)?);
                }
                (ask::rank(&terms, &results), queries.iter().map(|q| q.trim().to_string()).collect())
            }
        };
        let flags = self.account_flags()?;
        let mut threads: Vec<ThreadDetail> = Vec::new();
        let mut disabled = 0usize;
        for id in &candidates {
            if threads.len() >= ask::MAX_SOURCES {
                break;
            }
            let Some(t) = mail.thread(id).map_err(CmdError::from)? else { continue };
            if !flags.get(&t.account_id).copied().unwrap_or(true) {
                disabled += 1;
                continue;
            }
            if t.messages.iter().all(|m| m.draft) {
                continue;
            }
            threads.push(t);
        }
        if threads.is_empty() {
            return Err(if disabled > 0 {
                err("ai-disabled", "The mail that matches is on an account with AI turned off.")
            } else {
                err("no-results", "No mail matched that question. Try other words, a name or a subject.")
            });
        }
        let today = context::fmt_date(crate::appdb::now_unix());
        let system = prompts::ask_system(&today[..10]);
        let budget = Self::thread_budget(self.context_length(&model), ASK_MAX_TOKENS, &format!("{system}{question}"));
        let (sources_text, sources, _) = ask::fit_sources(&threads, budget);
        if sources.is_empty() {
            // No room for even one source (a very long question, or a tiny context): never
            // send a request with nothing to answer from.
            return Err(err("too-long", "The question is too long for this model. Shorten it, or pick a model with a larger context."));
        }
        let user = prompts::ask_user(&sources_text, question);
        let messages = prompts::messages(system, user);
        let est: usize = messages.iter().map(|m| context::estimate_tokens(&m.content) + 4).sum();
        let matched = candidates.len().max(threads.len() + disabled);
        let left_out = matched.saturating_sub(sources.len()) as u32;
        Ok(Prepared {
            preview: AiPreview {
                model,
                messages,
                max_tokens: ASK_MAX_TOKENS,
                estimated_prompt_tokens: est as u32,
                truncated: sources.iter().any(|s: &AiSource| s.truncated),
                omitted_messages: 0,
                thread_messages: sources.iter().map(|s| s.messages).sum(),
                voice_samples: 0,
                sources,
                search_queries: queries,
                sources_left_out: left_out,
            },
            temperature: 0.2,
        })
    }

    // ---------------------------------------------------------------- streaming

    /// Start streaming `p`. Returns the request id at once; events follow on `sink`.
    pub fn start(&self, p: &Prepared, sink: Arc<dyn AiSink>) -> CmdResult<String> {
        let key = self.key()?.ok_or_else(|| err("no-key", "Add an OpenRouter API key in Settings first."))?;
        let req: ChatRequest = client::build_chat_request(
            &self.base_url,
            &key,
            &p.preview.model,
            &p.preview.messages,
            p.preview.max_tokens,
            p.temperature,
        );
        let id = uuid::Uuid::new_v4().to_string();
        let http = self.http.clone();
        let inflight = self.inflight.clone();
        let mut map = self.inflight.lock();
        let rid = id.clone();
        let task = tokio::spawn(async move {
            let s2 = sink.clone();
            let rid2 = rid.clone();
            let result = client::stream_chat(&http, &req, move |d| {
                s2.chunk(AiChunkEvent { request_id: rid2.clone(), delta: d.to_string() })
            })
            .await;
            // Cancelled meanwhile: ai_cancel already sent the terminal event.
            if inflight.lock().remove(&rid).is_none() {
                return;
            }
            match result {
                Ok((text, usage)) => sink.done(AiDoneEvent { request_id: rid, text, usage }),
                Err(e) => {
                    let (code, message) = e.parts();
                    log::info!("ai: request failed: {code}");
                    sink.error(AiErrorEvent { request_id: rid, code: code.into(), message: message.into() });
                }
            }
        });
        map.insert(id.clone(), task.abort_handle());
        Ok(id)
    }

    /// Abort a running request (drops the HTTP stream) and emit `ai:error {code:"cancelled"}`.
    /// Returns false when it had already finished.
    pub fn cancel(&self, request_id: &str, sink: &dyn AiSink) -> bool {
        let Some(h) = self.inflight.lock().remove(request_id) else { return false };
        h.abort();
        sink.error(AiErrorEvent {
            request_id: request_id.into(),
            code: "cancelled".into(),
            message: "Cancelled.".into(),
        });
        true
    }

    #[cfg(test)]
    pub(crate) fn inflight_len(&self) -> usize {
        self.inflight.lock().len()
    }
}
