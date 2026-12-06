//! M5 AI backend (PRD §5.10 AI-1..AI-7, §7.4 AI cache, §7.5). See docs/m1-design.md "AI".
//!
//! Two providers behind one event stream (`provider.rs`): OpenRouter and the Claude API
//! (owner request, 2 Dec 2026). Requests go only to the active provider, with the user's own
//! key for it (Keychain `openrouter:key` / `anthropic:key`), and only when the user triggers
//! an action. Every action first builds an [`AiPreview`] (the exact messages sent, kept
//! internal: the UI shows no request details); the streaming commands send that preview.
//! Settings live in the app DB (`ai.provider`, `ai.defaultModel`, `ai.anthropic.defaultModel`,
//! the per-job models `ai.models` / `ai.anthropic.models` (`jobs.rs`), `ai.accountEnabled`, the
//! model caches); finished summaries and translations in the `ai_cache` table; every
//! request's tokens and cost in `ai_usage` (`spend.rs`, shown in Settings → AI).

pub mod action;
pub mod anthropic;
pub mod ask;
pub mod auto;
pub mod client;
pub mod commands;
pub mod context;
pub mod insights;
pub mod jobs;
pub mod lang;
pub mod prompts;
pub mod provider;
pub mod recommended;
pub mod reply;
pub mod reply_commands;
pub mod spend;
pub mod sse;
pub mod voice;
#[cfg(test)]
mod tests;

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

use crate::appdb::{AiCacheEntry, AppDb};
use crate::types::{
    AiAskArgs, AiCachedSummary, AiChunkEvent, AiDoneEvent, AiErrorEvent, AiKeySaved, AiModel, AiOpenRouterUsage,
    AiEditOp, AiMessageLanguage, AiPreview, AiProviderStatus, AiRequest, AiRewriteArgs, AiRewriteOrigin, AiSettingsInput, AiSource, AiSpend,
    AiStarted, AiStatus, AiStoredTranslation, AiThreadExtras, AiThreadLanguages, CmdError, CmdResult, ThreadDetail,
};
use client::{ApiKey, ChatRequest, Meter};
use spend::Recorder;
use jobs::Job;
use provider::{Effort, Provider};
use recommended::Preset;
use crate::settings::registry as reg;

const S_PROVIDER: &str = "ai.provider";
const S_ACCOUNT_ENABLED: &str = "ai.accountEnabled";
const MODELS_TTL_SECS: i64 = 86_400;
/// How long OpenRouter's key total is reused before Settings fetches it again.
const KEY_USAGE_TTL_SECS: i64 = 600;
/// Context length assumed when the model is not in the cached list.
const DEFAULT_CONTEXT: usize = 16_384;
/// Cap on thread context regardless of model size (cost control).
const MAX_THREAD_TOKENS: usize = 24_000;
/// Cap on one message sent for translation (tokens).
const MAX_TRANSLATE_TOKENS: usize = 12_000;
/// AI-6: `{accountId: text}` writing-style profiles (registered setting, user-editable).
pub const S_STYLE_PROFILES: &str = "ai.styleProfiles";
/// Longest style profile kept (chars).
pub const STYLE_MAX_CHARS: usize = 2000;
/// Reply budget for a generated style profile.
const STYLE_MAX_TOKENS: u32 = 900;
/// The automatic queue's daily caps written for a new setup with the recommended models
/// (ai-speed §5.5 item 4); existing setups keep theirs (default 200 / 300,000).
pub const NEW_SETUP_MAX_REQUESTS: u32 = 400;
pub const NEW_SETUP_MAX_TOKENS: u64 = 600_000;
/// Fewest sent emails a style profile is generated from.
const STYLE_MIN_SAMPLES: usize = 3;
/// Reply budget for an answer from the inbox (AI-7).
const ASK_MAX_TOKENS: u32 = 800;
/// Ask your inbox: the sources' token cap (ai-speed §4.3).
pub const ASK_SOURCE_TOKENS: usize = 16_000;
/// A summary's reply budget (OpenRouter sends it as is): the lead, five lines and the "Action for
/// you" line, with room for Devanagari (several tokens a word) and models that reason by default.
pub const SUMMARY_MAX_TOKENS: u32 = 900;
/// AI bar v3 (`ai_rewrite`) limits.
pub const REWRITE_INSTRUCTION_MAX: usize = 4_000;
pub const REWRITE_TEXT_MAX: usize = 24_000;
pub const REWRITE_HISTORY_MAX: usize = 6;
pub const REWRITE_HISTORY_ENTRY_MAX: usize = 500;
pub const REWRITE_CONTEXT_MAX: usize = 1_500;
/// `ai_cache.kind` of a thread summary.
pub const CACHE_SUMMARY: &str = "summary";
/// `ai_cache.kind` prefix of a message translation: `translation:<language>:<message id>`.
pub const CACHE_TRANSLATION: &str = "translation";
/// Language detections kept in memory (by message id) before the map starts over.
const LANG_CACHE_MAX: usize = 4096;

/// `ai_cache.kind` of the translation of `message_id` into `lang`.
pub fn translation_kind(lang: &str, message_id: &str) -> String {
    format!("{CACHE_TRANSLATION}:{lang}:{message_id}")
}

pub const EV_CHUNK: &str = "ai:chunk";
pub const EV_DONE: &str = "ai:done";
pub const EV_ERROR: &str = "ai:error";
/// Answer chips: a chip set landed (or a preparation finished) for a thread.
pub const EV_CHIPS: &str = "ai:chips";
/// Answer chips: one more chip painted while the reply streams (docs/ai-speed-and-cost.md §2.3).
pub const EV_CHIP: &str = "ai:chip";
/// Answer chips: a chip draft's verification (`local`, then `final`).
pub const EV_VERIFY: &str = "ai:verify";

// ------------------------------------------------------------------ seams

/// Where each provider's key is stored. Real: Keychain (one item per provider). Tests: memory.
pub trait KeyStore: Send + Sync {
    fn get(&self, p: Provider) -> anyhow::Result<Option<String>>;
    fn set(&self, p: Provider, key: &str) -> anyhow::Result<()>;
    fn delete(&self, p: Provider) -> anyhow::Result<()>;
}

pub struct KeychainStore;

impl KeyStore for KeychainStore {
    fn get(&self, p: Provider) -> anyhow::Result<Option<String>> {
        crate::keychain::get(p.keychain_item())
    }
    fn set(&self, p: Provider, key: &str) -> anyhow::Result<()> {
        crate::keychain::set(p.keychain_item(), key)
    }
    fn delete(&self, p: Provider) -> anyhow::Result<()> {
        crate::keychain::delete(p.keychain_item())
    }
}

/// Read-only mail access needed for context.
pub trait MailSource: Send + Sync {
    fn thread(&self, thread_id: &str) -> anyhow::Result<Option<ThreadDetail>>;
    /// The thread with bodies for `ids` and the ones a view always shows (unread, newest) only:
    /// the open path's read (`ai_thread_extras`), which must not sanitise every collapsed body
    /// of a long conversation. Sources without the choice read the whole thread.
    fn thread_bodies(&self, thread_id: &str, _ids: &[String]) -> anyhow::Result<Option<ThreadDetail>> {
        self.thread(thread_id)
    }
    /// (email, display name) of an account.
    fn account(&self, account_id: &str) -> Option<(String, String)>;
    fn account_ids(&self) -> Vec<String>;
    /// Whether the account exists and is not being removed (ACC-6). The automatic queue
    /// neither reads nor stores anything for an account that is not.
    fn account_active(&self, account_id: &str) -> bool {
        self.account(account_id).is_some()
    }
    /// Answer chips' risk checks: how many messages from `address` the account has received
    /// (the mail DB's own count, capped), or None when the source cannot tell.
    fn messages_from(&self, _account_id: &str, _address: &str) -> Option<u32> {
        None
    }
    /// Answer chips' reply memory: a page of the account's sent threads, newest first.
    fn sent_threads(&self, _account_id: &str, _offset: usize, _limit: usize) -> anyhow::Result<Vec<String>> {
        Ok(Vec::new())
    }
    /// AI-6: the user's own sent mail as style examples (`voice::select`).
    fn voice_samples(&self, _q: &voice::VoiceQuery) -> anyhow::Result<Vec<voice::VoiceSample>> {
        Ok(Vec::new())
    }
    /// Local search (AI-7): total matches for `query` and the newest `limit` (thread id, date).
    fn search(&self, _query: &str, _limit: usize) -> anyhow::Result<ask::Hits> {
        Ok((0, Vec::new()))
    }
    /// Automatic AI (AI-8, SPL-6): the newest `limit` unified-inbox threads, newest first.
    fn inbox_recent(&self, _limit: usize) -> anyhow::Result<Vec<auto::Recent>> {
        Ok(Vec::new())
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
    fn thread_bodies(&self, thread_id: &str, ids: &[String]) -> anyhow::Result<Option<ThreadDetail>> {
        let select = crate::db::queries::BodySelect { expanded_only: true, expand: ids.iter().cloned().collect() };
        self.db.thread_get_with(thread_id, &crate::db::sanitize::RemotePolicy::default(), &select)
    }
    fn account(&self, account_id: &str) -> Option<(String, String)> {
        self.accounts.get(account_id).map(|a| (a.email, a.display_name))
    }
    fn account_ids(&self) -> Vec<String> {
        self.accounts.list().into_iter().map(|a| a.id).collect()
    }
    fn account_active(&self, account_id: &str) -> bool {
        self.accounts.active().iter().any(|a| a.id == account_id)
    }
    fn voice_samples(&self, q: &voice::VoiceQuery) -> anyhow::Result<Vec<voice::VoiceSample>> {
        Ok(self.db.with_conn(|c| voice::select(c, q))?.unwrap_or_default())
    }
    fn messages_from(&self, account_id: &str, address: &str) -> Option<u32> {
        // The engine's contact row counts received mail (1 per message, saturating at 9) and
        // sent mail (10 per message); indexed by (accountId, email). Read-only.
        let addr = address.trim().to_ascii_lowercase();
        let refs = self
            .db
            .with_conn(|c| {
                let r: Option<i64> = c
                    .query_row("SELECT MAX(refs) FROM Contact WHERE accountId = ?1 AND email = ?2", rusqlite::params![account_id, addr], |r| r.get(0))
                    .ok()
                    .flatten();
                Ok(r)
            })
            .ok()
            .flatten()
            .flatten()?;
        Some(((refs % 10) + (refs / 10)).clamp(0, 1_000) as u32)
    }
    fn sent_threads(&self, account_id: &str, offset: usize, limit: usize) -> anyhow::Result<Vec<String>> {
        let Some((email, _)) = self.account(account_id) else { return Ok(Vec::new()) };
        Ok(self.db.with_conn(|c| Ok(voice::sent_thread_page(c, account_id, &email, offset, limit)?))?.unwrap_or_default())
    }
    fn search(&self, query: &str, limit: usize) -> anyhow::Result<ask::Hits> {
        let Some(s) = &self.search else { return Ok((0, Vec::new())) };
        Ok(s.thread_ids(&self.db, query, limit, &crate::search::Ctx::local_now())?.unwrap_or_default())
    }
    fn inbox_recent(&self, limit: usize) -> anyhow::Result<Vec<auto::Recent>> {
        let view = crate::types::View::Role { role: "inbox".into() };
        let page = self.db.threads_page(&view, 0, limit as u32, &[])?;
        Ok(page
            .rows
            .into_iter()
            .map(|r| auto::Recent {
                id: r.id,
                account_id: r.account_id,
                message_count: r.message_count,
                last_message_at: r.last_message_at,
            })
            .collect())
    }
}

/// Event sink (Tauri `emit` in the app, a collector in tests).
pub trait AiSink: Send + Sync + 'static {
    fn chunk(&self, ev: AiChunkEvent);
    fn done(&self, ev: AiDoneEvent);
    fn error(&self, ev: AiErrorEvent);
    /// Answer chips: `ai:chips`.
    fn chips(&self, _ev: crate::types::AiChipsEvent) {}
    /// Answer chips: `ai:verify`.
    fn verify(&self, _ev: crate::types::AiVerifyEvent) {}
    /// Answer chips: `ai:chip`, the set painted so far while the chips reply streams.
    fn chip_head(&self, _ev: crate::types::AiChipHeadEvent) {}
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
    fn chips(&self, ev: crate::types::AiChipsEvent) {
        use tauri::Emitter;
        let _ = self.0.emit(EV_CHIPS, ev);
    }
    fn verify(&self, ev: crate::types::AiVerifyEvent) {
        use tauri::Emitter;
        let _ = self.0.emit(EV_VERIFY, ev);
    }
    fn chip_head(&self, ev: crate::types::AiChipHeadEvent) {
        use tauri::Emitter;
        let _ = self.0.emit(EV_CHIP, ev);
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
    openrouter_base: String,
    anthropic_base: String,
    appdb_path: PathBuf,
    appdb: Mutex<Option<Arc<AppDb>>>,
    keys: Box<dyn KeyStore>,
    /// Cached key lookups per provider (absent = not read yet).
    key_cache: Mutex<HashMap<Provider, Option<ApiKey>>>,
    inflight: Arc<Mutex<HashMap<String, Inflight>>>,
    /// OpenRouter's total (`ai_openrouter_usage`), in memory only, with the key generation
    /// it was fetched for: a total is only ever served for the key it belongs to.
    key_usage: Mutex<Option<(u64, AiOpenRouterUsage)>>,
    /// Bumped whenever the OpenRouter key is saved or removed.
    key_gen: std::sync::atomic::AtomicU64,
    /// Model ids each provider's cached model list offers, parsed once per list (absent = not
    /// read yet; `None` = no list). Cleared whenever a model list is written.
    offered: Mutex<HashMap<Provider, Option<Arc<HashSet<String>>>>>,
    /// Stale per-job choices already logged (provider, job, model): logged once, not per call.
    stale_logged: Mutex<HashSet<(Provider, &'static str, String)>>,
    /// Translate: each message's detected language by message id (`None` = too short to tell).
    /// Message text never changes, so an entry stays valid; capped at [`LANG_CACHE_MAX`].
    langs: Mutex<HashMap<String, Option<lang::Detected>>>,
    /// Answer chips: preparations running, warm-ups sent (docs/answer-chips.md §9).
    reply: reply::Runtime,
}

/// A running request: how to stop it, and how to log what it consumed if it is stopped.
struct Inflight {
    abort: tokio::task::AbortHandle,
    meter: Arc<Meter>,
    rec: Recorder,
}

/// Where a finished summary or translation is cached (PRD §7.4).
#[derive(Debug, Clone, PartialEq)]
pub struct CacheTarget {
    pub thread_id: String,
    /// `ai_cache.kind`: [`CACHE_SUMMARY`] or a [`translation_kind`].
    pub kind: String,
    pub version_key: String,
    pub message_count: u32,
}

/// A request ready to send: the preview plus how to send it.
#[derive(Debug, Clone)]
pub struct Prepared {
    pub preview: AiPreview,
    /// OpenRouter sampling temperature (never sent to the Claude API).
    pub temperature: f32,
    /// Claude API `output_config.effort` (fixed per feature).
    pub effort: Effort,
    /// Mark the system prompt for prompt caching (a large stable prefix: AI-6 voice samples).
    pub cache_system: bool,
    /// Claude API: a second cache breakpoint inside the user message, at this byte offset (the
    /// end of the `<thread>` block, the same in every refine round of an AI bar session).
    pub cache_user_prefix: Option<usize>,
    /// Claude API: a third cache breakpoint (answer chips: after `<memory>`, §5.4).
    pub cache_user_second: Option<usize>,
    /// Summaries and translations: store the finished text in `ai_cache`.
    pub cache: Option<CacheTarget>,
    /// Structured output: the reply must be JSON matching this schema (SPL-6 categories).
    /// OpenRouter `response_format: json_schema`, Claude API `output_config.format`.
    pub json_schema: Option<serde_json::Value>,
    /// `ai_usage.kind` (`spend::KIND_*`).
    pub kind: &'static str,
    /// The account whose mail (or composer) the request is for, when there is exactly one.
    pub account_id: Option<String>,
    /// AI bar Shorten / Lengthen: the result must be shorter (longer) than the text; if it is
    /// not, `retry` is sent once (the stream restarts with a `reset` chunk), and if that fails
    /// too the request ends with `no-change` instead of an unchanged text.
    pub length_check: Option<LengthCheck>,
}

#[derive(Debug, Clone)]
pub struct LengthCheck {
    pub op: crate::types::AiEditOp,
    pub input_words: usize,
    /// The same request with a firmer instruction (`prompts::firm_length`).
    pub retry: Box<Prepared>,
}

fn err(code: &str, msg: impl Into<String>) -> CmdError {
    CmdError::new(code, msg)
}

/// The text of a message that Translate sends: its own text (quoted history dropped by the
/// sanitiser), links kept as `text (address)`; the snippet when the body is not downloaded.
pub fn translation_source(m: &crate::types::MessageView) -> String {
    match &m.body_html {
        Some(h) => context::html_to_text_links(h),
        None => m.snippet.trim().to_string(),
    }
}

/// Fewest characters of a message worth sending for translation when it has to be cut to fit
/// the model: less is refused (`too-long`) rather than sent and stored as "the translation".
const MIN_TRANSLATE_CHARS: usize = 400;

/// Translate's input and reply budget for a model with `ctx` tokens of context: the source
/// text to send (cut when it does not fit), the `max_tokens` to ask for, and whether it was cut.
/// The budget is worked out from the source first and the reply from what is actually sent.
/// Tokens are counted pessimistically: up to one per source character (Devanagari, CJK), and
/// up to 1.5 per source character for the reply (a CJK character often becomes a word or
/// two of English). Errors with `too-long` when the model's context leaves too little room.
pub fn translate_budget(text: &str, ctx: usize, system_tokens: usize) -> CmdResult<(String, u32, bool)> {
    const REPLY_MIN: usize = 1024;
    const REPLY_MAX: usize = 16_000;
    const OVERHEAD: usize = 512 + 400;
    let room = ctx.saturating_sub(system_tokens + OVERHEAD);
    // c chars in: up to c tokens of prompt and 1.5c of reply.
    let fit_chars = (room * 2 / 5).min(MAX_TRANSLATE_TOKENS * 2);
    let total = text.chars().count();
    if total > fit_chars && fit_chars < MIN_TRANSLATE_CHARS {
        return Err(err(
            "too-long",
            "This message is too long for the Translation model. Choose a model with a larger context under Settings \u{2192} AI \u{2192} Model for each job.",
        ));
    }
    let (sent, cut) = context::truncate_chars(text, fit_chars);
    let chars = sent.chars().count();
    let reply = (chars * 3 / 2 + 400).clamp(REPLY_MIN, REPLY_MAX).min(room.saturating_sub(chars)).max(256);
    Ok((sent, reply as u32, cut))
}

/// The thread state a summary describes: newest non-draft message id + message count.
pub fn summary_version(t: &ThreadDetail) -> (String, u32) {
    let msgs: Vec<_> = t.messages.iter().filter(|m| !m.draft).collect();
    let newest = msgs.iter().enumerate().max_by_key(|(i, m)| (m.date, *i)).map(|(_, m)| m.id.as_str()).unwrap_or("");
    (format!("{newest}:{}", msgs.len()), msgs.len() as u32)
}

/// `version_key` of a summary of `t` written in `lang`: the thread state, then `|lang`. A
/// summary in another language than the Summary language setting is not current.
pub fn summary_key(t: &ThreadDetail, lang: &str) -> String {
    with_lang(&summary_version(t).0, lang)
}

/// `state|lang`.
pub fn with_lang(state: &str, lang: &str) -> String {
    format!("{state}|{lang}")
}

/// A stored summary's `version_key` against the one for the thread now (`now`, from
/// [`summary_key`] / `auto::line_key`): (same thread state, written in `lang`). Rows from
/// before the language rule carry no `|lang`: their text is checked on this Mac instead, so
/// one already in `lang` stays current and one in the mail's language does not.
pub fn summary_key_matches(stored: &str, now: &str, text: &str, lang: &str) -> (bool, bool) {
    let (now_state, _) = split_lang(now);
    let (state, l) = split_lang(stored);
    let lang_ok = match l {
        Some(l) => l == lang,
        None => text_in_language(text, lang),
    };
    (state == now_state, lang_ok)
}

fn split_lang(key: &str) -> (&str, Option<&str>) {
    match key.rsplit_once('|') {
        Some((s, l)) => (s, Some(l)),
        None => (key, None),
    }
}

/// Is `text` written in `lang` (a language name, "English")? Too short to tell counts as yes.
pub fn text_in_language(text: &str, lang: &str) -> bool {
    match lang::detect_plain(text) {
        None => true,
        Some(d) if lang.trim().eq_ignore_ascii_case("english") => d.english,
        Some(d) => d.name.eq_ignore_ascii_case(lang.trim()),
    }
}

impl AiService {
    /// The app's service: real endpoints, Keychain, and the app DB opened at startup.
    pub fn new_default(appdb: Arc<AppDb>) -> Arc<Self> {
        let s = Self::new(client::DEFAULT_BASE_URL, appdb.path().to_path_buf(), Box::new(KeychainStore));
        *s.appdb.lock() = Some(appdb);
        Arc::new(s)
    }

    /// `openrouter_base` for OpenRouter; the Claude API uses its default until
    /// [`with_anthropic_base`](Self::with_anthropic_base).
    pub fn new(openrouter_base: &str, appdb_path: PathBuf, keys: Box<dyn KeyStore>) -> Self {
        Self {
            http: client::http_client(),
            openrouter_base: openrouter_base.to_string(),
            anthropic_base: anthropic::DEFAULT_BASE_URL.to_string(),
            appdb_path,
            appdb: Mutex::new(None),
            keys,
            key_cache: Mutex::new(HashMap::new()),
            inflight: Arc::new(Mutex::new(HashMap::new())),
            key_usage: Mutex::new(None),
            key_gen: std::sync::atomic::AtomicU64::new(0),
            offered: Mutex::new(HashMap::new()),
            stale_logged: Mutex::new(HashSet::new()),
            langs: Mutex::new(HashMap::new()),
            reply: reply::Runtime::default(),
        }
    }

    #[cfg_attr(not(test), allow(dead_code))] // tests point it at a fake server
    pub fn with_anthropic_base(mut self, base: &str) -> Self {
        self.anthropic_base = base.to_string();
        self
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

    /// "Action for you": who the owner is: every account's address and display name, then every
    /// identity (aliases) and its name. Local reads only.
    pub fn owner(&self, mail: &dyn MailSource) -> action::Owner {
        let accounts: Vec<(String, String)> = mail.account_ids().iter().filter_map(|id| mail.account(id)).collect();
        let identities = self.appdb().ok().and_then(|db| db.identity_list(None).ok()).unwrap_or_default();
        action::Owner::from_parts(
            accounts.iter().map(|(e, n)| (e.as_str(), n.as_str())),
            identities.iter().map(|i| (i.email.as_str(), i.name.as_str())),
        )
    }

    fn setting<T: serde::de::DeserializeOwned>(&self, key: &str) -> CmdResult<Option<T>> {
        self.appdb()?.setting_get(key).map_err(|e| err("internal", format!("settings: {e}")))
    }

    fn set_setting<T: Serialize + ?Sized>(&self, key: &str, v: &T) -> CmdResult<()> {
        let r = self.appdb()?.setting_set(key, v).map_err(|e| err("internal", format!("settings: {e}")));
        if let Some(p) = Provider::ALL.into_iter().find(|p| p.s_models_cache() == key) {
            self.offered.lock().remove(&p);
        }
        r
    }

    // ---------------------------------------------------------------- provider, key, settings

    /// The active provider (`ai.provider`; OpenRouter when unset or unknown).
    pub fn provider(&self) -> CmdResult<Provider> {
        Ok(self.setting::<String>(S_PROVIDER)?.and_then(|s| Provider::parse(&s)).unwrap_or_default())
    }

    pub fn key(&self, p: Provider) -> CmdResult<Option<ApiKey>> {
        let mut c = self.key_cache.lock();
        if let Some(k) = c.get(&p) {
            return Ok(k.clone());
        }
        let k = self.keys.get(p).map_err(CmdError::from)?.and_then(ApiKey::new);
        c.insert(p, k.clone());
        Ok(k)
    }

    /// Store (or, with `None`/blank, delete) `p`'s key without checking it.
    pub fn set_key(&self, p: Provider, key: Option<String>) -> CmdResult<()> {
        if p == Provider::Openrouter {
            // Another key, another total; a fetch still running for the old key is dropped.
            self.key_gen.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            *self.key_usage.lock() = None;
        }
        match key.and_then(ApiKey::new) {
            Some(k) => {
                self.keys.set(p, k.expose()).map_err(CmdError::from)?;
                self.key_cache.lock().insert(p, Some(k));
            }
            None => {
                self.keys.delete(p).map_err(CmdError::from)?;
                self.key_cache.lock().insert(p, None);
            }
        }
        Ok(())
    }

    /// `ai_key_set`. OpenRouter keys are stored as given (OpenRouter judges them on first use).
    /// A Claude API key must look like `sk-ant-…` and is checked with `GET /v1/models`: a
    /// rejected key (401/403) is not saved; when the check can't run (offline, 429, 5xx) the
    /// key is saved and `verified` is false. A successful check also fills the model cache.
    pub async fn key_set(&self, p: Provider, key: Option<String>) -> CmdResult<AiKeySaved> {
        let Some(k) = key.and_then(ApiKey::new) else {
            self.set_key(p, None)?;
            return Ok(AiKeySaved { verified: false, message: None });
        };
        // Decided before the key is saved: a setup with no key and no choice is new.
        let fresh = self.fresh_setup();
        let r = self.key_set_inner(p, k).await;
        if r.is_ok() && fresh {
            self.adopt_recommended()?;
        }
        r
    }

    async fn key_set_inner(&self, p: Provider, k: ApiKey) -> CmdResult<AiKeySaved> {
        match p {
            Provider::Openrouter => {
                self.set_key(p, Some(k.expose().to_string()))?;
                Ok(AiKeySaved { verified: false, message: None })
            }
            Provider::Anthropic => {
                if !anthropic::key_shape_ok(k.expose()) {
                    return Err(err(
                        "invalid-key",
                        "That doesn’t look like a Claude API key. Keys start with “sk-ant-”; copy the whole key from the Claude Console.",
                    ));
                }
                match anthropic::fetch_models(&self.http, &self.anthropic_base, &k).await {
                    Ok(models) => {
                        self.set_key(p, Some(k.expose().to_string()))?;
                        if !models.is_empty() {
                            let now = crate::appdb::now_unix();
                            self.set_setting(p.s_models_cache(), &ModelsCache { fetched_at: now, models })?;
                        }
                        Ok(AiKeySaved { verified: true, message: None })
                    }
                    Err(e) if e.code == "invalid-key" || e.code == "forbidden" => Err(err(&e.code, e.message)),
                    Err(e) => {
                        self.set_key(p, Some(k.expose().to_string()))?;
                        Ok(AiKeySaved { verified: false, message: Some(e.message) })
                    }
                }
            }
        }
    }

    /// `p`'s default model: the chosen one, else the provider's built-in default.
    pub fn default_model(&self, p: Provider) -> CmdResult<Option<String>> {
        Ok(self
            .setting::<String>(p.s_default_model())?
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .or_else(|| p.fallback_model().map(String::from)))
    }

    // ---------------------------------------------------------------- recommended models

    /// `ai.modelPreset` (docs/ai-speed-and-cost.md §6.1). Not decided yet and a key exists: this
    /// setup predates the preset, so it is marked `custom` now (nothing it resolves changes).
    pub fn model_preset(&self) -> Preset {
        match self.setting::<String>(recommended::S_MODEL_PRESET).ok().flatten().and_then(|s| Preset::parse(&s)) {
            Some(x) => x,
            None => {
                if Provider::ALL.into_iter().any(|p| self.key(p).ok().flatten().is_some()) {
                    let _ = self.set_setting(recommended::S_MODEL_PRESET, Preset::Custom.id());
                }
                Preset::Custom
            }
        }
    }

    /// No preset decided, no key for any provider, and no model ever chosen: a new setup.
    fn fresh_setup(&self) -> bool {
        if self.setting::<String>(recommended::S_MODEL_PRESET).ok().flatten().is_some() {
            return false;
        }
        Provider::ALL.into_iter().all(|p| {
            self.key(p).ok().flatten().is_none()
                && self.setting::<String>(p.s_default_model()).ok().flatten().is_none_or(|s| s.trim().is_empty())
                && self.job_models(p).map(|m| m.is_empty()).unwrap_or(false)
        })
    }

    /// A new setup's first key: the recommended models, and the automatic queue's caps for
    /// them (it also carries chip sets on the fast model; about $0.08 a day at most).
    fn adopt_recommended(&self) -> CmdResult<()> {
        self.set_setting(recommended::S_MODEL_PRESET, Preset::Recommended.id())?;
        let db = self.appdb()?;
        for (k, v) in [(reg::AUTO_MAX_REQUESTS_KEY, serde_json::json!(NEW_SETUP_MAX_REQUESTS)), (reg::AUTO_MAX_TOKENS_KEY, serde_json::json!(NEW_SETUP_MAX_TOKENS))] {
            if db.setting_get::<serde_json::Value>(k).ok().flatten().is_none() {
                self.set_setting(k, &v)?;
            }
        }
        Ok(())
    }

    /// The recommended model of each job on `p` (empty when the provider offers none of them).
    pub fn recommended_models(&self, p: Provider) -> BTreeMap<String, String> {
        let offered = self.offered_ids(p);
        Job::ALL
            .into_iter()
            .filter_map(|j| recommended::model_for(p, j, offered.as_deref()).map(|m| (j.id().to_string(), m.to_string())))
            .collect()
    }

    /// `p`'s per-job model choices as stored (`{job id: model id}`; blank entries left out).
    pub fn job_models(&self, p: Provider) -> CmdResult<BTreeMap<String, String>> {
        let m: BTreeMap<String, String> = self.setting(p.s_job_models())?.unwrap_or_default();
        Ok(m.into_iter()
            .map(|(k, v)| (k, v.trim().to_string()))
            .filter(|(k, v)| Job::parse(k).is_some() && !v.is_empty())
            .collect())
    }

    /// The ids `p`'s model list offers (the cached list, else the Claude API's built-in one),
    /// parsed once per list. For the Claude API each dated snapshot also offers its alias.
    fn offered_ids(&self, p: Provider) -> Option<Arc<HashSet<String>>> {
        if let Some(hit) = self.offered.lock().get(&p) {
            return hit.clone();
        }
        let list = self
            .cached_models(p)
            .map(|c| c.models)
            .filter(|m| !m.is_empty())
            .or_else(|| (p == Provider::Anthropic).then(anthropic::default_models));
        let ids = list.map(|l| {
            let mut ids = HashSet::with_capacity(l.len() * 2);
            for m in l {
                if p == Provider::Anthropic {
                    ids.insert(anthropic::price_id(&m.id).to_string());
                }
                ids.insert(m.id);
            }
            Arc::new(ids)
        });
        self.offered.lock().insert(p, ids.clone());
        ids
    }

    /// Whether `p` still offers `model`: `Some(false)` only when a model list is known (the
    /// cached one, or the Claude API's built-in list) and it is not in it. `None`: can't tell.
    /// Ids the list names another way count as offered: a Claude API alias or snapshot of a
    /// listed model (`claude-haiku-4-5` for `claude-haiku-4-5-20251001`), and an OpenRouter
    /// variant of a listed model (`openai/gpt-5:nitro`, `:floor`, `:online`).
    fn model_offered(&self, p: Provider, model: &str) -> Option<bool> {
        let ids = self.offered_ids(p)?;
        let found = ids.contains(model)
            || match p {
                Provider::Anthropic => ids.contains(anthropic::price_id(model)),
                Provider::Openrouter => model.rsplit_once(':').is_some_and(|(base, _)| ids.contains(base)),
            };
        Some(found)
    }

    /// Jobs whose chosen model `p` no longer offers (they use the default model instead).
    pub fn stale_jobs(&self, p: Provider) -> CmdResult<Vec<String>> {
        let chosen = self.job_models(p)?;
        if chosen.is_empty() {
            return Ok(Vec::new());
        }
        Ok(chosen.into_iter().filter(|(_, m)| self.model_offered(p, m) == Some(false)).map(|(j, _)| j).collect())
    }

    /// The model `job` uses on `p`: its own choice when `p` still offers it, else the default
    /// model (None: neither is set). A stale choice never fails a request; it falls back.
    pub fn job_model(&self, p: Provider, job: Job) -> CmdResult<Option<String>> {
        if let Some(m) = self.job_models(p)?.remove(job.id()) {
            if self.model_offered(p, &m) != Some(false) {
                return Ok(Some(m));
            }
            if self.stale_logged.lock().insert((p, job.id(), m.clone())) {
                log::info!("ai: {} model {m} is no longer offered by {}; using the default", job.id(), p.service());
            }
        }
        // Recommended models (ai-speed §6.1): a job without its own choice takes the preset's.
        if self.model_preset() == Preset::Recommended
            && let Some(m) = recommended::model_for(p, job, self.offered_ids(p).as_deref())
        {
            return Ok(Some(m.to_string()));
        }
        // Answer chips' jobs fall back along their own chain (docs/answer-chips.md §5.3): a chip
        // draft uses the draft job's model; on the Claude API chips use Sonnet and the judge Haiku.
        match (job, p) {
            (Job::ReplyDraft, _) => {
                if let Some(m) = self.job_models(p)?.remove(Job::Draft.id()).filter(|m| self.model_offered(p, m) != Some(false)) {
                    return Ok(Some(m));
                }
            }
            (Job::Chips, Provider::Anthropic) => return Ok(Some(reply::CHIPS_MODEL_ANTHROPIC.to_string())),
            (Job::Verify, Provider::Anthropic) => return Ok(Some(reply::VERIFY_MODEL_ANTHROPIC.to_string())),
            _ => {}
        }
        self.default_model(p)
    }

    fn account_flags(&self) -> CmdResult<BTreeMap<String, bool>> {
        Ok(self.setting(S_ACCOUNT_ENABLED)?.unwrap_or_default())
    }

    /// AI-5: on by default once a key exists; off only when switched off.
    pub fn account_enabled(&self, account_id: &str) -> CmdResult<bool> {
        Ok(self.account_flags()?.get(account_id).copied().unwrap_or(true))
    }

    /// AI-5 with automatic AI: the background features were switched on for the mailboxes
    /// that existed then. An account added while one of them is on therefore starts with its
    /// AI switch **off** (nothing of it is sent until the user turns it on in Settings → AI);
    /// with both off it starts like any other (missing = on: AI then only runs when asked).
    /// An account that already has a switch position keeps it. Returns whether it was set.
    pub fn account_added(&self, account_id: &str) -> CmdResult<bool> {
        let cfg = auto::AutoConfig::load(self.appdb()?.as_ref());
        if !(cfg.summaries || cfg.categorize) {
            return Ok(false);
        }
        let mut flags = self.account_flags()?;
        if flags.contains_key(account_id) {
            return Ok(false);
        }
        flags.insert(account_id.to_string(), false);
        self.set_setting(S_ACCOUNT_ENABLED, &flags)?;
        Ok(true)
    }

    pub fn status(&self, mail: &dyn MailSource) -> CmdResult<AiStatus> {
        let flags = self.account_flags()?;
        let active = self.provider()?;
        let mut providers = BTreeMap::new();
        for p in Provider::ALL {
            providers.insert(
                p.id().to_string(),
                AiProviderStatus {
                    configured: self.key(p)?.is_some(),
                    default_model: self.default_model(p)?,
                    job_models: self.job_models(p)?,
                    stale_jobs: self.stale_jobs(p)?,
                    recommended: self.recommended_models(p),
                },
            );
        }
        let cur = providers[active.id()].clone();
        Ok(AiStatus {
            configured: cur.configured,
            default_model: cur.default_model,
            per_account_enabled: mail
                .account_ids()
                .into_iter()
                .map(|id| {
                    let on = flags.get(&id).copied().unwrap_or(true);
                    (id, on)
                })
                .collect(),
            provider: active,
            providers,
            style_profiles: self.style_profiles()?.into_keys().map(|k| (k, true)).collect(),
            chips: self.chips_settings(),
            model_preset: self.model_preset().id().to_string(),
        })
    }

    // ---------------------------------------------------------------- AI-6 writing style

    /// Every saved writing-style profile, by account id (blank ones left out).
    pub fn style_profiles(&self) -> CmdResult<BTreeMap<String, String>> {
        let m: BTreeMap<String, String> = self.setting(S_STYLE_PROFILES)?.unwrap_or_default();
        Ok(m.into_iter().filter(|(_, v)| !v.trim().is_empty()).collect())
    }

    /// The account's writing-style profile ("" when none).
    pub fn style_get(&self, account_id: &str) -> CmdResult<String> {
        Ok(self.style_profiles()?.remove(account_id).unwrap_or_default())
    }

    /// Save (trimmed) or, when blank, delete the account's profile. At most
    /// [`STYLE_MAX_CHARS`] characters (`too-long`). Returns what was stored.
    pub fn style_set(&self, account_id: &str, text: &str) -> CmdResult<String> {
        let t = text.trim().replace("\r\n", "\n");
        if t.chars().count() > STYLE_MAX_CHARS {
            return Err(err("too-long", format!("Keep the writing style under {STYLE_MAX_CHARS} characters.")));
        }
        let mut m = self.style_profiles()?;
        if t.is_empty() {
            m.remove(account_id);
        } else {
            m.insert(account_id.to_string(), t.clone());
        }
        if m.is_empty() {
            self.appdb()?.setting_delete(S_STYLE_PROFILES).map_err(|e| err("internal", e.to_string()))?;
        } else {
            self.set_setting(S_STYLE_PROFILES, &m)?;
        }
        Ok(t)
    }

    pub fn settings_set(&self, input: AiSettingsInput) -> CmdResult<()> {
        if let Some(p) = input.provider {
            self.set_setting(S_PROVIDER, p.id())?;
        }
        if let Some(m) = input.default_model {
            let p = match input.model_provider {
                Some(p) => p,
                None => self.provider()?,
            };
            let m = m.trim().to_string();
            if m.is_empty() {
                self.appdb()?.setting_delete(p.s_default_model()).map_err(|e| err("internal", e.to_string()))?;
            } else {
                self.set_setting(p.s_default_model(), &m)?;
                // Choosing a default model means "use this one": under the recommended preset
                // every job would otherwise keep its recommended model and the choice would do
                // nothing. The preset goes back to `custom` (the same call can set it again).
                if input.model_preset.is_none() && self.model_preset() == Preset::Recommended {
                    self.set_setting(recommended::S_MODEL_PRESET, Preset::Custom.id())?;
                }
            }
        }
        if let Some(changes) = input.job_models {
            let p = match input.model_provider {
                Some(p) => p,
                None => self.provider()?,
            };
            let mut m = self.job_models(p)?;
            for (job, model) in changes {
                let Some(j) = Job::parse(&job) else {
                    return Err(err("invalid", format!("unknown AI job {job}")));
                };
                let model = model.trim();
                if model.is_empty() {
                    m.remove(j.id());
                } else if model.len() > jobs::MODEL_ID_MAX {
                    return Err(err("invalid", "model id too long"));
                } else {
                    m.insert(j.id().to_string(), model.to_string());
                }
            }
            if m.is_empty() {
                self.appdb()?.setting_delete(p.s_job_models()).map_err(|e| err("internal", e.to_string()))?;
            } else {
                self.set_setting(p.s_job_models(), &m)?;
            }
        }
        if let Some(changes) = input.account_enabled {
            let mut flags = self.account_flags()?;
            flags.extend(changes);
            self.set_setting(S_ACCOUNT_ENABLED, &flags)?;
        }
        if let Some(c) = input.chips {
            self.chips_settings_set(&c)?;
        }
        if let Some(x) = input.model_preset.as_deref() {
            let x = Preset::parse(x).ok_or_else(|| err("invalid", format!("unknown model preset {x}")))?;
            self.set_setting(recommended::S_MODEL_PRESET, x.id())?;
        }
        Ok(())
    }

    fn cached_models(&self, p: Provider) -> Option<ModelsCache> {
        self.setting::<ModelsCache>(p.s_models_cache()).ok().flatten()
    }

    /// `p`'s model list (default: the active provider), cached for a day in the app DB. On a
    /// failed refresh a stale list is returned; the Claude API falls back to the built-in list
    /// of current models (also before a key is saved).
    pub async fn models(&self, p: Option<Provider>, refresh: bool) -> CmdResult<Vec<AiModel>> {
        let p = match p {
            Some(p) => p,
            None => self.provider()?,
        };
        let now = crate::appdb::now_unix();
        let cached = self.cached_models(p);
        if let Some(c) = &cached {
            if !refresh && now - c.fetched_at < MODELS_TTL_SECS && !c.models.is_empty() {
                return Ok(c.models.clone());
            }
        }
        let fetched = match p {
            Provider::Openrouter => client::fetch_models(&self.http, &self.openrouter_base).await,
            Provider::Anthropic => match self.key(p)? {
                Some(k) => anthropic::fetch_models(&self.http, &self.anthropic_base, &k).await,
                None => return Ok(cached.map(|c| c.models).filter(|m| !m.is_empty()).unwrap_or_else(anthropic::default_models)),
            },
        };
        match fetched {
            Ok(models) if !models.is_empty() => {
                self.set_setting(p.s_models_cache(), &ModelsCache { fetched_at: now, models: models.clone() })?;
                Ok(models)
            }
            other => match cached {
                Some(c) if !c.models.is_empty() => Ok(c.models),
                _ if p == Provider::Anthropic => Ok(anthropic::default_models()),
                _ => match other {
                    Err(e) => Err(err(&e.code, e.message)),
                    Ok(m) => Ok(m),
                },
            },
        }
    }

    fn model_info(&self, p: Provider, model: &str) -> Option<AiModel> {
        self.cached_models(p)
            .and_then(|c| c.models.into_iter().find(|m| m.id == model))
            .or_else(|| match p {
                Provider::Anthropic => anthropic::default_models().into_iter().find(|m| m.id == model),
                Provider::Openrouter => None,
            })
    }

    /// The model's input context (OpenRouter `context_length`, Claude API `max_input_tokens`).
    fn context_length(&self, p: Provider, model: &str) -> usize {
        self.model_info(p, model)
            .map(|m| m.context_length as usize)
            .filter(|&n| n > 0)
            .unwrap_or(DEFAULT_CONTEXT)
    }

    // ---------------------------------------------------------------- prepare

    /// The one place a request's model is decided: the request's own model, else the job's
    /// (per-job choice, else the provider default; [`job_model`](Self::job_model)).
    pub(crate) fn model_for(&self, p: Provider, job: Job, explicit: Option<&String>) -> CmdResult<String> {
        if let Some(m) = explicit.map(|s| s.trim()).filter(|s| !s.is_empty()) {
            return Ok(m.to_string());
        }
        self.job_model(p, job)?.ok_or_else(|| err("no-model", "Pick a default AI model in Settings first."))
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

    /// `max_tokens` actually sent: the feature's reply budget for OpenRouter; for the Claude
    /// API the same budget when the job (`kind`) runs with thinking off on a model that can turn
    /// it off, else the budget plus room for thinking; capped by the model's own output limit
    /// (docs/ai-speed-and-cost.md §3.2).
    pub(crate) fn sent_max_tokens(&self, p: Provider, model: &str, feature: u32, kind: &str) -> u32 {
        match p {
            Provider::Openrouter => feature,
            Provider::Anthropic => anthropic::job_max_tokens(
                model,
                self.model_info(p, model).and_then(|m| m.max_output_tokens),
                feature,
                provider::Thinking::for_job(kind, model),
            ),
        }
    }

    /// Who is writing and with what: the From name, the thread (its account must have AI on),
    /// and with `voice` the AI-6 writing style (profile + samples, recipient-matched first).
    #[allow(clippy::type_complexity)]
    fn writer(
        &self,
        account_id: &str,
        from_name: Option<&String>,
        thread_id: Option<&String>,
        voice: bool,
        recipients: &[String],
        mail: &dyn MailSource,
    ) -> CmdResult<(String, Option<ThreadDetail>, Option<String>, Vec<voice::VoiceSample>)> {
        let (email, display) = mail.account(account_id).ok_or_else(|| err("not-found", format!("account {account_id}")))?;
        let from_name = from_name
            .cloned()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| Some(display).filter(|s| !s.trim().is_empty()))
            .unwrap_or_else(|| email.split('@').next().unwrap_or(&email).to_string());
        let thread = match thread_id {
            Some(tid) => {
                let t = mail.thread(tid).map_err(CmdError::from)?.ok_or_else(|| err("not-found", format!("thread {tid}")))?;
                if t.account_id != account_id && !t.account_id.is_empty() {
                    self.require_enabled(&t.account_id)?;
                }
                // Stored translations go in with their messages (as the summary and Ask see them).
                Some(self.with_translations(t))
            }
            None => None,
        };
        // AI-6 "Use my writing style": the profile and examples of the user's own mail,
        // preferring mail to this draft's recipients (To/Cc, plus a reply's participants).
        let (profile, samples) = if voice {
            let participants = thread.iter().flat_map(|t| {
                t.messages.iter().filter(|m| !m.draft).flat_map(|m| m.from.iter().chain(&m.to).chain(&m.cc))
            });
            let recipients = voice::normalize_recipients(
                recipients.iter().map(String::as_str).chain(participants.map(|p| p.email.as_str())),
                &email,
                10,
            );
            let q = voice::VoiceQuery::draft(account_id, &email, recipients, thread_id.is_some(), thread_id.cloned());
            let samples = mail.voice_samples(&q).unwrap_or_else(|e| {
                log::warn!("ai: voice samples unavailable: {e:#}");
                Vec::new()
            });
            (Some(self.style_get(account_id)?).filter(|p| !p.is_empty()), samples)
        } else {
            (None, Vec::new())
        };
        Ok((from_name, thread, profile, samples))
    }

    /// AI bar v3: one edit / refine round. Draft origin uses the draft job (model, spend kind,
    /// writing style); selection and whole-email edits the edit job.
    fn prepare_rewrite(&self, p: Provider, a: &AiRewriteArgs, mail: &dyn MailSource) -> CmdResult<Prepared> {
        let typed = a.instruction.as_deref().map(str::trim).filter(|s| !s.is_empty());
        if a.text.trim().is_empty() || (typed.is_none() && a.op.is_none()) {
            return Err(err("empty", "Type what to change first."));
        }
        if typed.is_some_and(|t| t.chars().count() > REWRITE_INSTRUCTION_MAX) {
            return Err(err("too-long", "Keep the instruction under 4,000 characters."));
        }
        if a.text.chars().count() > REWRITE_TEXT_MAX {
            return Err(err("too-long", "This is too long to rewrite in one go. Select a part of it."));
        }
        self.require_enabled(&a.account_id)?;
        let draft = a.origin == AiRewriteOrigin::Draft;
        let job = if draft { Job::Draft } else { Job::Edit };
        let model = self.model_for(p, job, a.model.as_ref())?;
        let (from_name, thread, profile, samples) =
            self.writer(&a.account_id, a.from_name.as_ref(), a.thread_id.as_ref(), draft && a.use_voice_samples, &a.recipients, mail)?;
        let system = prompts::rewrite_system(a.origin, &from_name, profile.as_deref(), &samples);
        let in_words = prompts::words(&a.text);
        let instruction = prompts::rewrite_instruction(a.op, a.tone.as_deref(), typed, Some(in_words));
        // History: the newest six, each cut to 500 characters (the oldest go first).
        let all: Vec<String> = a.history.iter().flatten().map(|h| h.trim()).filter(|h| !h.is_empty()).map(|h| h.chars().take(REWRITE_HISTORY_ENTRY_MAX).collect()).collect();
        let history = &all[all.len().saturating_sub(REWRITE_HISTORY_MAX)..];
        // Context around a selection: the nearest 1,500 characters on each side.
        let near_end = |s: &str| {
            let n = s.chars().count();
            s.chars().skip(n.saturating_sub(REWRITE_CONTEXT_MAX)).collect::<String>()
        };
        let sel = a.origin == AiRewriteOrigin::Selection;
        let before = a.context_before.as_deref().filter(|_| sel).map(near_end);
        let after = a.context_after.as_deref().filter(|_| sel).map(|s| s.chars().take(REWRITE_CONTEXT_MAX).collect::<String>());
        let est = context::estimate_tokens(&a.text);
        let max_tokens = if draft { (est * 2).max(1200).min(4000) as u32 } else { (est * 2 + 200).clamp(256, 4000) as u32 };
        let fixed = format!("{system}{}{instruction}{}{}{}", a.text, history.join("\n"), before.as_deref().unwrap_or(""), after.as_deref().unwrap_or(""));
        let ctx = self.context_length(p, &model);
        if context::estimate_tokens(&fixed) + max_tokens as usize + 256 > ctx {
            return Err(err("too-long", "This is too long to rewrite in one go. Select a part of it."));
        }
        let fit = thread.as_ref().map(|t| context::fit_thread(t, Self::thread_budget(ctx, max_tokens, &fixed)));
        let (user, cut) = prompts::rewrite_user(a.origin, &a.text, &instruction, history, before.as_deref(), after.as_deref(), fit.as_ref().map(|f| f.text.as_str()));
        let messages = prompts::messages(system, user);
        let est_prompt: usize = messages.iter().map(|m| context::estimate_tokens(&m.content) + 4).sum();
        let temperature = if draft {
            0.6
        } else if a.op.is_some() {
            0.3
        } else {
            0.4
        };
        let mut prepared = Prepared {
            preview: AiPreview {
                provider: p,
                max_tokens: self.sent_max_tokens(p, &model, max_tokens, if draft { spend::KIND_DRAFT } else { spend::KIND_EDIT }),
                model,
                messages,
                estimated_prompt_tokens: est_prompt as u32,
                truncated: fit.as_ref().is_some_and(|f| f.truncated),
                omitted_messages: fit.as_ref().map(|f| f.omitted as u32).unwrap_or(0),
                thread_messages: fit.as_ref().map(|f| f.included as u32).unwrap_or(0),
                voice_samples: samples.len() as u32,
                sources: Vec::new(),
                search_queries: Vec::new(),
                sources_left_out: 0,
                style_profile: profile.is_some(),
                voice_matched: samples.iter().filter(|s| s.to.is_some()).count() as u32,
            },
            temperature,
            effort: if draft { provider::EFFORT_DRAFT } else { provider::EFFORT_EDIT },
            // The system prompt is the same in every round of a session: worth a breakpoint.
            cache_system: true,
            cache_user_prefix: cut,
            cache_user_second: None,
            cache: None,
            json_schema: None,
            kind: if draft { spend::KIND_DRAFT } else { spend::KIND_EDIT },
            account_id: Some(a.account_id.clone()),
            length_check: None,
        };
        // Shorten / Lengthen are checked against the text's length; the second attempt says
        // so firmly (appended last, so the cached prefix stays the same).
        if let Some(op @ (AiEditOp::Shorten | AiEditOp::Lengthen)) = a.op {
            let mut retry = prepared.clone();
            if let Some(last) = retry.preview.messages.last_mut() {
                let firm = prompts::firm_length(op, in_words);
                retry.preview.estimated_prompt_tokens += context::estimate_tokens(&firm) as u32;
                last.content.push_str(&firm);
            }
            prepared.length_check = Some(LengthCheck { op, input_words: in_words, retry: Box::new(retry) });
        }
        Ok(prepared)
    }

    /// Build the exact request for an action. Refuses (`ai-disabled`) when the account has
    /// AI off, `not-found` for a missing thread, `no-model`, `empty`, `too-long`.
    pub fn prepare(&self, req: &AiRequest, mail: &dyn MailSource) -> CmdResult<Prepared> {
        let p = self.provider()?;
        if let AiRequest::Ask(a) = req {
            return self.prepare_ask(p, a, mail);
        }
        if let AiRequest::Rewrite(a) = req {
            return self.prepare_rewrite(p, a, mail);
        }
        // (style profile included, recipient-matched samples): AI-6 drafts only.
        let mut style = (false, 0usize);
        let (model, messages, max_tokens, temperature, effort, fit, voice, cache, kind, account) = match req {
            AiRequest::Draft(a) => {
                if a.instruction.trim().is_empty() {
                    return Err(err("empty", "Write a short instruction first."));
                }
                self.require_enabled(&a.account_id)?;
                let model = self.model_for(p, Job::Draft, a.model.as_ref())?;
                let (from_name, thread, profile, samples) =
                    self.writer(&a.account_id, a.from_name.as_ref(), a.thread_id.as_ref(), a.use_voice_samples, &a.recipients, mail)?;
                let system = prompts::draft_system(&from_name, profile.as_deref(), &samples);
                style = (profile.is_some(), samples.iter().filter(|s| s.to.is_some()).count());
                let max_tokens = 1000;
                let mut fit = None;
                let thread_text = match &thread {
                    Some(t) => {
                        let fixed = format!("{system}{}", a.instruction);
                        let f = context::fit_thread(t, Self::thread_budget(self.context_length(p, &model), max_tokens, &fixed));
                        let text = f.text.clone();
                        fit = Some(f);
                        Some(text)
                    }
                    None => None,
                };
                let user = prompts::draft_user(&a.instruction, thread_text.as_deref());
                let acct = Some(a.account_id.clone());
                (model, prompts::messages(system, user), max_tokens, 0.7, provider::EFFORT_DRAFT, fit, samples.len(), None, spend::KIND_DRAFT, acct)
            }
            AiRequest::Edit(a) => {
                if a.text.trim().is_empty() {
                    return Err(err("empty", "Select some text to edit."));
                }
                if let Some(acct) = &a.account_id {
                    self.require_enabled(acct)?;
                }
                let model = self.model_for(p, Job::Edit, a.model.as_ref())?;
                let system = prompts::edit_system(a.op, a.tone.as_deref());
                let est = context::estimate_tokens(&a.text);
                let max_tokens = (est * 2 + 200).clamp(256, 4000) as u32;
                if est + context::estimate_tokens(&system) + max_tokens as usize + 256 > self.context_length(p, &model) {
                    return Err(err("too-long", "The selected text is too long for this model."));
                }
                let acct = a.account_id.clone();
                (model, prompts::messages(system, a.text.clone()), max_tokens, 0.3, provider::EFFORT_EDIT, None, 0, None, spend::KIND_EDIT, acct)
            }
            AiRequest::Summarize(a) => {
                let model = self.model_for(p, Job::Summarize, a.model.as_ref())?;
                let t = mail
                    .thread(&a.thread_id)
                    .map_err(CmdError::from)?
                    .ok_or_else(|| err("not-found", format!("thread {}", a.thread_id)))?;
                self.require_enabled(&t.account_id)?;
                let today = context::fmt_date(crate::appdb::now_unix());
                let system = prompts::summarize_system(&self.summary_language(), &self.owner(mail), &today[..10]);
                let max_tokens = SUMMARY_MAX_TOKENS;
                let f = context::fit_thread(&t, Self::thread_budget(self.context_length(p, &model), max_tokens, &system));
                let user = prompts::summarize_user(&f.text);
                let message_count = summary_version(&t).1;
                let version_key = summary_key(&t, &self.summary_language());
                let cache = CacheTarget { thread_id: a.thread_id.clone(), kind: CACHE_SUMMARY.into(), version_key, message_count };
                let acct = Some(t.account_id.clone());
                (model, prompts::messages(system, user), max_tokens, 0.2, provider::EFFORT_SUMMARY, Some(f), 0, Some(cache), spend::KIND_SUMMARIZE, acct)
            }
            AiRequest::Style(a) => {
                self.require_enabled(&a.account_id)?;
                let model = self.model_for(p, Job::Style, a.model.as_ref())?;
                let (email, display) = mail
                    .account(&a.account_id)
                    .ok_or_else(|| err("not-found", format!("account {}", a.account_id)))?;
                let name = Some(display)
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| email.split('@').next().unwrap_or(&email).to_string());
                let samples = mail.voice_samples(&voice::VoiceQuery::style(&a.account_id, &email)).map_err(CmdError::from)?;
                if samples.len() < STYLE_MIN_SAMPLES {
                    return Err(err(
                        "no-samples",
                        "Not enough sent mail in this account to learn your style from yet. Write the notes yourself, or try again once more of your sent mail has synced.",
                    ));
                }
                let system = prompts::style_system(&name);
                let user = prompts::style_user(&samples);
                let acct = Some(a.account_id.clone());
                (model, prompts::messages(system, user), STYLE_MAX_TOKENS, 0.3, provider::EFFORT_STYLE, None, samples.len(), None, spend::KIND_STYLE, acct)
            }
            AiRequest::Translate(a) => {
                let model = self.model_for(p, Job::Translate, a.model.as_ref())?;
                let t = mail
                    .thread(&a.thread_id)
                    .map_err(CmdError::from)?
                    .ok_or_else(|| err("not-found", format!("thread {}", a.thread_id)))?;
                self.require_enabled(&t.account_id)?;
                let m = t
                    .messages
                    .iter()
                    .find(|m| m.id == a.message_id)
                    .ok_or_else(|| err("not-found", format!("message {}", a.message_id)))?;
                let text = translation_source(m);
                if text.trim().is_empty() {
                    return Err(err("empty", "This message has no text to translate."));
                }
                let target = self.translate_to();
                let system = prompts::translate_system(&target);
                let (text, max_tokens, cut) = translate_budget(&text, self.context_length(p, &model), context::estimate_tokens(&system))?;
                let fit = context::FittedThread { text: String::new(), truncated: cut, omitted: 0, included: 1 };
                let user = prompts::translate_user(&text);
                let cache = CacheTarget {
                    thread_id: a.thread_id.clone(),
                    kind: translation_kind(&target, &a.message_id),
                    version_key: a.message_id.clone(),
                    message_count: 0,
                };
                let acct = Some(t.account_id.clone());
                (model, prompts::messages(system, user), max_tokens, 0.2, provider::EFFORT_TRANSLATE, Some(fit), 0, Some(cache), spend::KIND_TRANSLATE, acct)
            }
            AiRequest::Ask(_) | AiRequest::Rewrite(_) => unreachable!("handled above"),
        };
        let est: usize = messages.iter().map(|m| context::estimate_tokens(&m.content) + 4).sum();
        Ok(Prepared {
            preview: AiPreview {
                provider: p,
                max_tokens: self.sent_max_tokens(p, &model, max_tokens, kind),
                model,
                messages,
                estimated_prompt_tokens: est as u32,
                truncated: fit.as_ref().is_some_and(|f| f.truncated),
                omitted_messages: fit.as_ref().map(|f| f.omitted as u32).unwrap_or(0),
                thread_messages: fit.as_ref().map(|f| f.included as u32).unwrap_or(0),
                voice_samples: voice as u32,
                sources: Vec::new(),
                search_queries: Vec::new(),
                sources_left_out: 0,
                style_profile: style.0,
                voice_matched: style.1 as u32,
            },
            temperature,
            effort,
            cache_system: voice > 0 || style.0,
            cache_user_prefix: None,
            cache_user_second: None,
            length_check: None,
            cache,
            json_schema: None,
            kind,
            account_id: account,
        })
    }

    /// AI-7: find the threads for a question (local search, or the pinned `threadIds`), fit
    /// them into the budget as numbered sources, and build the request. Errors: `empty`,
    /// `no-model`, `no-results` (nothing matched, or nothing left to search for), `ai-disabled`
    /// (every match is on an account with AI off).
    pub fn prepare_ask(&self, p: Provider, a: &AiAskArgs, mail: &dyn MailSource) -> CmdResult<Prepared> {
        let question = a.question.trim();
        if question.is_empty() {
            return Err(err("empty", "Type a question first."));
        }
        let model = self.model_for(p, Job::Ask, a.model.as_ref())?;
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
        let system = prompts::ask_system(&today[..10], &self.summary_language());
        // Sources capped at 16k tokens (ai-speed §4.3): the measured average was 38k, most of
        // it older messages of long conversations that rarely hold the answer.
        let budget = Self::thread_budget(self.context_length(p, &model), ASK_MAX_TOKENS, &format!("{system}{question}")).min(ASK_SOURCE_TOKENS);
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
        let account = sources.first().map(|s| s.account_id.clone()).filter(|a| sources.iter().all(|s| &s.account_id == a));
        Ok(Prepared {
            preview: AiPreview {
                provider: p,
                max_tokens: self.sent_max_tokens(p, &model, ASK_MAX_TOKENS, spend::KIND_ASK),
                model,
                messages,
                estimated_prompt_tokens: est as u32,
                truncated: sources.iter().any(|s: &AiSource| s.truncated),
                omitted_messages: 0,
                thread_messages: sources.iter().map(|s| s.messages).sum(),
                voice_samples: 0,
                sources,
                search_queries: queries,
                sources_left_out: left_out,
                style_profile: false,
                voice_matched: 0,
            },
            temperature: 0.2,
            effort: provider::EFFORT_ASK,
            cache_system: false,
            cache_user_prefix: None,
            cache_user_second: None,
            length_check: None,
            cache: None,
            json_schema: None,
            kind: spend::KIND_ASK,
            account_id: account,
        })
    }

    // ---------------------------------------------------------------- AI cache (§7.4)

    /// The stored summary of `thread_id` (owner request, 4 Dec 2026: "if I have created a
    /// summary, I'd like to see that"): the newest one written by hand, by whichever provider
    /// and model (they are metadata: changing the model does not discard a summary), else the
    /// automatic one-line summary (AI-8). `current` says whether it was written for the thread
    /// as it is now (newest message id + count); an older one is still returned, with how many
    /// messages arrived since, and is only redone when the user asks. Local only: never sends
    /// anything. None for an account with AI off.
    pub fn cached_summary(&self, thread_id: &str, mail: &dyn MailSource) -> CmdResult<Option<AiCachedSummary>> {
        let Some(t) = mail.thread(thread_id).map_err(CmdError::from)? else { return Ok(None) };
        self.cached_summary_of(&t)
    }

    /// `ai_thread_extras`: what a conversation shows from the AI cache when it opens: its stored
    /// summary and each message's language with the stored translations, from one read of the
    /// thread. The UI fetches it with the thread detail so both are there on the first frame.
    /// Local only: never sends anything.
    ///
    /// `body_ids`: the messages whose bodies the UI's detail has (its expanded-only read). Only
    /// those not in the language cache are read and sanitised (with the ones a view always
    /// shows), so a first open costs no more than the view's own read, and a re-open reads no
    /// body at all (THREAD-open path: up to EXTRAS_WAIT_MS of it gates the first frame). Languages
    /// of the other messages come from the cache or with `ai_thread_languages` once their
    /// bodies are in (translate.ts `bodiesKey`). None: the whole thread, every body.
    pub fn thread_extras(&self, thread_id: &str, body_ids: Option<&[String]>, mail: &dyn MailSource) -> CmdResult<AiThreadExtras> {
        let read = match body_ids {
            Some(ids) => {
                let missing: Vec<String> = {
                    let c = self.langs.lock();
                    ids.iter().filter(|id| !c.contains_key(*id)).cloned().collect()
                };
                mail.thread_bodies(thread_id, &missing)
            }
            None => mail.thread(thread_id),
        };
        let Some(t) = read.map_err(CmdError::from)? else {
            return Ok(AiThreadExtras { summary: None, languages: AiThreadLanguages { target: self.translate_to(), messages: Vec::new(), translations: Vec::new() }, chips: None });
        };
        Ok(AiThreadExtras { summary: self.cached_summary_of(&t)?, languages: self.thread_languages_of(&t)?, chips: self.chips_of(&t, mail) })
    }

    fn cached_summary_of(&self, t: &ThreadDetail) -> CmdResult<Option<AiCachedSummary>> {
        let thread_id = t.id.as_str();
        if !self.account_enabled(&t.account_id)? {
            return Ok(None);
        }
        let db = self.appdb()?;
        let ce = |e: crate::appdb::AppDbError| err("internal", format!("ai cache: {e}"));
        let count = summary_version(t).1;
        let lang = self.summary_language();
        let (e, auto, now_key) = match db.ai_cache_latest(thread_id, CACHE_SUMMARY).map_err(ce)? {
            Some(e) => (e, false, summary_key(t, &lang)),
            None => match db.ai_cache_latest(thread_id, auto::KIND_LINE).map_err(ce)? {
                Some(e) => (e, true, auto::line_key(t, &lang)),
                None => return Ok(None),
            },
        };
        let (same_state, lang_ok) = summary_key_matches(&e.version_key, &now_key, &e.text, &lang);
        let current = same_state && lang_ok;
        Ok(Some(AiCachedSummary {
            provider: Provider::parse(&e.provider).unwrap_or_default(),
            text: e.text,
            model: e.model,
            // An automatic row keeps the list row's count (drafts included): report the
            // thread's non-draft count while it still describes the thread.
            message_count: if auto && same_state { count } else { e.message_count },
            created_at: e.created_at,
            current,
            newer_messages: if same_state { 0 } else { count.saturating_sub(e.message_count).max(1) },
            auto,
            other_language: !lang_ok,
            action: e.action,
        }))
    }

    // ---------------------------------------------------------------- languages, Translate

    /// `ai.summaryLanguage` (default English): what summaries and answers are written in.
    pub fn summary_language(&self) -> String {
        self.language_setting(crate::settings::registry::SUMMARY_LANGUAGE_KEY)
    }

    /// `ai.translateTo` (default English).
    pub fn translate_to(&self) -> String {
        self.language_setting(crate::settings::registry::TRANSLATE_TO_KEY)
    }

    fn language_setting(&self, key: &str) -> String {
        self.setting::<String>(key)
            .ok()
            .flatten()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "English".to_string())
    }

    /// A message's main language, from the in-memory cache or detected now (< 2 ms). `None`:
    /// no body yet (not cached, so it is looked at again once the body arrives) or too short.
    pub fn message_language(&self, m: &crate::types::MessageView) -> Option<lang::Detected> {
        if let Some(d) = self.langs.lock().get(&m.id) {
            return d.clone();
        }
        let h = m.body_html.as_deref()?;
        let d = lang::detect_plain(&context::html_to_text(h));
        let mut c = self.langs.lock();
        if c.len() >= LANG_CACHE_MAX {
            c.clear();
        }
        c.insert(m.id.clone(), d.clone());
        d
    }

    /// `ai_thread_languages`: the language of each non-draft message with text to tell from,
    /// and the stored translations into the "Translate to" language. Local only.
    pub fn thread_languages(&self, thread_id: &str, mail: &dyn MailSource) -> CmdResult<AiThreadLanguages> {
        let Some(t) = mail.thread(thread_id).map_err(CmdError::from)? else {
            return Ok(AiThreadLanguages { target: self.translate_to(), messages: Vec::new(), translations: Vec::new() });
        };
        self.thread_languages_of(&t)
    }

    fn thread_languages_of(&self, t: &ThreadDetail) -> CmdResult<AiThreadLanguages> {
        let target = self.translate_to();
        let messages = t
            .messages
            .iter()
            .filter(|m| !m.draft)
            .filter_map(|m| {
                self.message_language(m).map(|d| AiMessageLanguage { message_id: m.id.clone(), code: d.code, name: d.name, english: d.english })
            })
            .collect();
        let translations = self.stored_translations(t, &target)?;
        Ok(AiThreadLanguages { target, messages, translations })
    }

    /// Stored translations of `t`'s messages into `target`, newest per message.
    fn stored_translations(&self, t: &ThreadDetail, target: &str) -> CmdResult<Vec<AiStoredTranslation>> {
        if !self.account_enabled(&t.account_id)? {
            return Ok(Vec::new());
        }
        let prefix = format!("{CACHE_TRANSLATION}:{target}:");
        let rows = self
            .appdb()?
            .ai_cache_kind_prefix(&t.id, &prefix, true)
            .map_err(|e| err("internal", format!("ai cache: {e}")))?;
        let mut seen = HashSet::new();
        Ok(rows
            .into_iter()
            .filter(|e| t.messages.iter().any(|m| m.id == e.version_key) && seen.insert(e.version_key.clone()))
            .map(|e| AiStoredTranslation {
                message_id: e.version_key,
                lang: target.to_string(),
                text: e.text,
                provider: e.provider,
                model: e.model,
                created_at: e.created_at,
            })
            .collect())
    }

    /// An AI draft's thread with each translated message's English (Translate-to) text added
    /// after its original, so the draft has it as context. Nothing else changes.
    fn with_translations(&self, mut t: ThreadDetail) -> ThreadDetail {
        let target = self.translate_to();
        let Ok(tr) = self.stored_translations(&t, &target) else { return t };
        for x in tr {
            if let Some(m) = t.messages.iter_mut().find(|m| m.id == x.message_id) {
                let esc = x.text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('\n', "<br>");
                let orig = m.body_html.clone().unwrap_or_else(|| format!("<p>{}</p>", m.snippet));
                m.body_html = Some(format!("{orig}<div><p>[{target} translation]</p><p>{esc}</p></div>"));
            }
        }
        t
    }

    // ---------------------------------------------------------------- streaming

    fn build(&self, p: &Prepared, key: &ApiKey) -> ChatRequest {
        let mut req = self.build_plain(p, key);
        if let Some(schema) = &p.json_schema {
            match req.provider {
                Provider::Openrouter => {
                    req.body["response_format"] = serde_json::json!({
                        "type": "json_schema",
                        "json_schema": { "name": "answer", "strict": true, "schema": schema },
                    });
                }
                Provider::Anthropic => {
                    if !req.body["output_config"].is_object() {
                        req.body["output_config"] = serde_json::json!({});
                    }
                    req.body["output_config"]["format"] = serde_json::json!({ "type": "json_schema", "schema": schema });
                }
            }
        }
        req
    }

    fn build_plain(&self, p: &Prepared, key: &ApiKey) -> ChatRequest {
        let pv = &p.preview;
        match pv.provider {
            Provider::Openrouter => {
                client::build_chat_request(&self.openrouter_base, key, &pv.model, &pv.messages, pv.max_tokens, p.temperature)
            }
            Provider::Anthropic => {
                // Effort is always set, except for a model the list says has no effort control.
                let no_effort = self.model_info(Provider::Anthropic, &pv.model).and_then(|m| m.supports_effort) == Some(false);
                let mut req = anthropic::build_request(
                    &self.anthropic_base,
                    key,
                    &pv.model,
                    &pv.messages,
                    pv.max_tokens,
                    (!no_effort).then_some(p.effort),
                    p.cache_system,
                    provider::Thinking::for_job(p.kind, &pv.model),
                );
                match (p.cache_user_prefix, p.cache_user_second) {
                    (Some(a), Some(b)) => anthropic::cache_user_prefixes(&mut req.body, &[a, b]),
                    (Some(n), None) => anthropic::cache_user_prefix(&mut req.body, n),
                    _ => {}
                }
                req
            }
        }
    }

    /// How to log `p`'s usage once it has run.
    pub(crate) fn recorder(&self, p: &Prepared) -> Recorder {
        let pv = &p.preview;
        Recorder {
            db: self.appdb().ok(),
            kind: p.kind,
            account_id: p.account_id.clone(),
            provider: pv.provider,
            model: pv.model.clone(),
            info: match pv.provider {
                Provider::Openrouter => self.model_info(pv.provider, &pv.model),
                Provider::Anthropic => None,
            },
        }
    }

    /// The command's reply for a started request.
    pub fn started(request_id: String, p: Prepared) -> AiStarted {
        AiStarted { request_id, model: p.preview.model, provider: p.preview.provider, sources: p.preview.sources }
    }

    /// Start streaming `p` to the provider it was prepared for. Returns the request id at
    /// once; events follow on `sink`. Its usage is logged (`ai_usage`) after the last event,
    /// also when it fails or is cancelled once the provider had accepted it.
    pub fn start(&self, p: &Prepared, sink: Arc<dyn AiSink>) -> CmdResult<String> {
        let prov = p.preview.provider;
        let key = self.key(prov)?.ok_or_else(|| {
            err(
                "no-key",
                match prov {
                    Provider::Openrouter => "Add an OpenRouter API key in Settings first.",
                    Provider::Anthropic => "Add a Claude API key in Settings first.",
                },
            )
        })?;
        let req = self.build(p, &key);
        // A translation of a cut source is not the message's translation: shown with a note,
        // never stored (nor is one whose reply stopped at its length limit, below).
        let is_translation = p.cache.as_ref().is_some_and(|c| c.kind.starts_with(CACHE_TRANSLATION));
        let source_cut = is_translation && p.preview.truncated;
        // Summaries and translations are kept in the AI cache once finished (§7.4).
        let cache = match &p.cache {
            Some(c) => self.appdb().ok().map(|db| {
                (db, AiCacheEntry {
                    thread_id: c.thread_id.clone(),
                    kind: c.kind.clone(),
                    provider: prov.id().into(),
                    model: p.preview.model.clone(),
                    version_key: c.version_key.clone(),
                    text: String::new(),
                    message_count: c.message_count,
                    created_at: 0,
                    action: None,
                })
            }),
            None => None,
        };
        let id = uuid::Uuid::new_v4().to_string();
        let http = self.http.clone();
        let inflight = self.inflight.clone();
        let meter = Arc::new(Meter::new(p.preview.estimated_prompt_tokens as u64));
        let rec = self.recorder(p);
        // Shorten / Lengthen: what to check, and the second attempt ready to send.
        let check = p.length_check.as_ref().map(|c| (c.op, c.input_words));
        let retry = p.length_check.as_ref().map(|c| (self.build(&c.retry, &key), self.recorder(&c.retry), c.retry.preview.estimated_prompt_tokens as u64));
        let mut map = self.inflight.lock();
        let rid = id.clone();
        let (meter2, rec2) = (meter.clone(), rec.clone());
        let task = tokio::spawn(async move {
            let (mut req, mut meter2, mut rec2, mut retry, mut cache) = (req, meter2, rec2, retry, cache);
            loop {
                let s2 = sink.clone();
                let rid2 = rid.clone();
                let result = client::stream_chat_metered(
                    &http,
                    &req,
                    move |d| s2.chunk(AiChunkEvent { request_id: rid2.clone(), delta: d.to_string(), reset: false }),
                    &meter2,
                )
                .await;
                // Shorten / Lengthen came back no shorter (longer): try once more, firmly, then
                // say so rather than hand back an unchanged text.
                if let (Ok((text, usage)), Some((op, input))) = (&result, check) {
                    if !prompts::length_ok(op, input, text) {
                        let billed = usage.clone().or_else(|| meter2.partial());
                        if let Some((req3, rec3, est)) = retry.take() {
                            let m3 = Arc::new(Meter::new(est));
                            {
                                // Cancelled meanwhile: ai_cancel sent the terminal event.
                                let mut g = inflight.lock();
                                let Some(f) = g.get_mut(&rid) else { return };
                                f.meter = m3.clone();
                                f.rec = rec3.clone();
                            }
                            rec2.record_later(billed, spend::OUTCOME_OK);
                            log::info!("ai: {op:?} result not {} enough; retrying once", if op == AiEditOp::Shorten { "short" } else { "long" });
                            sink.chunk(AiChunkEvent { request_id: rid.clone(), delta: String::new(), reset: true });
                            (req, meter2, rec2) = (req3, m3, rec3);
                            continue;
                        }
                        if inflight.lock().remove(&rid).is_none() {
                            return;
                        }
                        rec2.record_later(billed, spend::OUTCOME_OK);
                        let what = if op == AiEditOp::Shorten { "shorten" } else { "lengthen" };
                        sink.error(AiErrorEvent {
                            request_id: rid,
                            code: "no-change".into(),
                            message: format!("Couldn't {what} this further."),
                            retry_after: None,
                        });
                        return;
                    }
                }
                // Cancelled meanwhile: ai_cancel already sent the terminal event and logged usage.
                if inflight.lock().remove(&rid).is_none() {
                    return;
                }
                match result {
                    Ok((text, usage)) => {
                        // A finished stream without a usage report still cost something.
                        let billed = usage.clone().or_else(|| meter2.partial());
                        let incomplete = is_translation && (source_cut || meter2.cut_short());
                        if let Some((db, mut e)) = cache.take() {
                            if !text.trim().is_empty() && !incomplete {
                                // A summary's "Action for you" line is kept as its own field.
                                let mut keep = true;
                                if e.kind == CACHE_SUMMARY {
                                    (e.text, e.action) = action::split(&text);
                                    // Stopped at max_tokens before its "Action for you" line (the
                                    // last thing written): shown, but not stored as the thread's
                                    // current summary, which would never be redone without it.
                                    if e.action.is_none() && meter2.cut_short() {
                                        log::info!("ai: summary cut short before its action line; not cached");
                                        keep = false;
                                    }
                                } else {
                                    e.text = text.clone();
                                }
                                e.created_at = crate::appdb::now_unix();
                                if keep {
                                    if let Err(er) = db.ai_cache_put(&e) {
                                        log::warn!("ai: {} not cached: {er}", e.kind.split(':').next().unwrap_or("result"));
                                    }
                                }
                            }
                        }
                        sink.done(AiDoneEvent { request_id: rid, text, usage, incomplete });
                        rec2.record_later(billed, spend::OUTCOME_OK);
                    }
                    Err(e) => {
                        log::info!("ai: request failed: {}", e.code);
                        let billed = e.usage.clone();
                        sink.error(AiErrorEvent { request_id: rid, code: e.code, message: e.message, retry_after: e.retry_after });
                        rec2.record_later(billed, spend::OUTCOME_ERROR);
                    }
                }
                return;
            }
        });
        map.insert(id.clone(), Inflight { abort: task.abort_handle(), meter, rec });
        Ok(id)
    }

    /// Abort a running request (drops the HTTP stream) and emit `ai:error {code:"cancelled"}`.
    /// What it had consumed is still logged. Returns false when it had already finished.
    pub fn cancel(&self, request_id: &str, sink: &dyn AiSink) -> bool {
        let Some(f) = self.inflight.lock().remove(request_id) else { return false };
        f.abort.abort();
        f.rec.record_later(f.meter.partial(), spend::OUTCOME_CANCELLED);
        let ev = AiErrorEvent {
            request_id: request_id.into(),
            code: "cancelled".into(),
            message: "Cancelled.".into(),
            retry_after: None,
        };
        // A chips call: nothing can join it or draft from its painted heads any more, and a
        // ⇧S that had joined it is told.
        for j in self.forget_running(request_id) {
            j.error(ev.clone());
        }
        sink.error(ev);
        true
    }

    // ---------------------------------------------------------------- spend

    /// `ai_spend`: totals and breakdowns from the local log (SQL aggregates, no network).
    pub fn spend(&self, day_start: i64, month_start: i64) -> CmdResult<AiSpend> {
        self.appdb()?
            .ai_spend(day_start, month_start, crate::appdb::now_unix())
            .map_err(|e| err("internal", format!("ai spend: {e}")))
    }

    /// `ai_spend_clear`: forget the spend log. Returns how many entries went.
    pub fn spend_clear(&self) -> CmdResult<u32> {
        self.appdb()?.ai_usage_clear().map(|n| n as u32).map_err(|e| err("internal", format!("ai spend: {e}")))
    }

    /// `ai_openrouter_usage`: OpenRouter's own total for the saved key, reused for ten
    /// minutes (`refresh` forces a fetch). None unless OpenRouter is the chosen provider and
    /// has a key (nothing is sent to a provider the user is not using), and when OpenRouter
    /// can't be reached (the last known value for this key then, if any).
    pub async fn openrouter_usage(&self, refresh: bool) -> CmdResult<Option<AiOpenRouterUsage>> {
        use std::sync::atomic::Ordering;
        if self.provider()? != Provider::Openrouter {
            return Ok(None);
        }
        let key_gen = self.key_gen.load(Ordering::SeqCst);
        let Some(key) = self.key(Provider::Openrouter)? else { return Ok(None) };
        let now = crate::appdb::now_unix();
        let cached = self.key_usage.lock().clone().filter(|(g, _)| *g == key_gen).map(|(_, u)| u);
        if let Some(c) = &cached {
            if !refresh && now - c.fetched_at < KEY_USAGE_TTL_SECS {
                return Ok(cached);
            }
        }
        match client::fetch_key_usage(&self.http, &self.openrouter_base, &key).await {
            Ok(usd) => {
                let u = AiOpenRouterUsage { usage_usd: usd, fetched_at: now };
                let mut slot = self.key_usage.lock();
                if self.key_gen.load(Ordering::SeqCst) != key_gen {
                    return Ok(None); // the key changed while this was in flight
                }
                *slot = Some((key_gen, u.clone()));
                Ok(Some(u))
            }
            Err(e) => {
                log::info!("ai: OpenRouter key total unavailable: {}", e.code);
                Ok(cached)
            }
        }
    }

    #[cfg(test)]
    pub(crate) fn inflight_len(&self) -> usize {
        self.inflight.lock().len()
    }
}
