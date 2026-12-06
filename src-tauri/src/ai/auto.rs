//! Automatic AI (PRD AI-5, AI-8, SPL-6): one opt-in background queue for AI work nobody
//! asked for thread by thread. Design: docs/m1-design.md "Automatic AI".
//!
//! * Two features share it: one-line summaries of long inbox threads (AI-8, `ai_cache` kind
//!   `line`) and AI categories for split rules (SPL-6, kind `category`). Each has its own
//!   setting, **off by default**; the per-account AI switch (AI-5) still applies, and nothing
//!   is sent without a key for the active provider.
//! * Limits: a daily request cap and a daily token cap (local day, user-visible and editable),
//!   at most [`CONCURRENCY`] requests at once, exponential back-off on 429 / 5xx / network
//!   errors (honouring `retry-after`), a long pause on key or billing errors, and a pause while
//!   the Mac runs on battery at 20 % or less (`pmset`, checked at most every two minutes).
//!   Being offline shows up as network errors, so it backs off too (those attempts never left
//!   the Mac and do not count against the request cap). [`REJECT_LIMIT`] rejected requests in
//!   a row pause the queue like a key error. After the category list is edited nothing is
//!   classified for [`CATEGORY_SETTLE_SECS`].
//! * A thread whose newest message has no body yet (the engine stores headers first, bodies a
//!   moment later; a newly added account syncs thousands of headers before their bodies) waits
//!   up to [`BODY_WAIT_SECS`] for it, looked at again every [`BODY_RECHECK_SECS`]: a category
//!   is sticky and a summary is keyed by the message, so an answer made from the snippet alone
//!   would stay. After that (a message outside the ACC-7 body window never gets one) the
//!   snippet is used.
//! * An account that is being removed (ACC-6) or is gone is skipped, and a reply that arrives
//!   for it is not stored.
//! * Order: the newest [`WINDOW`] unified-inbox threads, newest first; per thread the
//!   category first (it moves the thread between splits), then the summary.
//! * The queue runs on its own thread with its own single-threaded runtime: it never blocks a
//!   command or the UI. Results reach the UI as `ai:auto` events; classifications are pushed
//!   to the split engine (`splits::SplitEngine::set_ai_labels`), which re-evaluates
//!   membership without touching the mail DB.
//!
//! Models: each feature has its own (`jobs.rs`: `auto-summary`, `auto-category`; unset = the
//! provider's default), and its cache rows are keyed by it, so a new model for one feature
//! starts that feature over without touching the other.
//!
//! Cache keys (`ai_cache`: thread, kind, provider, model, `version_key`):
//! * `line`: `l1:<newest non-draft message id>:<non-draft count>`; new mail makes it stale and
//!   the thread is summarised again.
//! * `category`: the answer is the category id (or `none`). Its `version_key` fingerprints the
//!   definition it was made against: `c1:<id>:<hash of id, name, description>` for a category,
//!   `c1:none:<hash of every category>` for `none`. Editing a category's name or description
//!   invalidates the threads classified into it; any change to the list invalidates the
//!   `none` answers (the new definition might fit them). Categories are sticky per thread
//!   otherwise (new replies do not re-classify).

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::client::{self, ChatRequest, StreamError};
use super::jobs::Job as AiJob;
use super::provider::{Effort, Provider};
use super::{AiService, MailSource, Prepared, context, prompts, spend};
use crate::appdb::{AiCacheEntry, AppDb};
use crate::settings::registry as reg;
use crate::types::{AiAutoEvent, AiAutoStatus, AiAutoSummary, AiAutoUsage, AiCategory, AiPreview, AiUsage, ThreadDetail};

pub const KIND_LINE: &str = "line";
pub const KIND_CATEGORY: &str = "category";
/// The classifier's answer when no category fits.
pub const NONE: &str = "none";
/// AI-8 "long": at least this many non-draft messages …
pub const LONG_MIN_MESSAGES: usize = 4;
/// … or at least this much message text (characters, HTML stripped; about 1 500 tokens).
pub const LONG_MIN_CHARS: usize = 6_000;
/// Newest unified-inbox threads considered on each pass.
pub const WINDOW: usize = 300;
/// Requests in flight at once.
pub const CONCURRENCY: usize = 2;
pub const EFFORT_AUTO: Effort = Effort::Low;
/// The sentence and its "Action for you" verdict line, with room for Devanagari.
/// The shortest system prompt worth a cache breakpoint (the provider's minimum cacheable
/// prefix on the current models, by the local estimate).
pub const CACHE_MIN_TOKENS: usize = 512;
const LINE_MAX_TOKENS: u32 = 200;
/// Answer chips' lite chips on the line (§7.6): the reply budget rises by this much.
const LINE_CHIPS_TOKENS: u32 = 160;
const CATEGORY_MAX_TOKENS: u32 = 60;
const LINE_THREAD_TOKENS: usize = 6_000;
const CATEGORY_THREAD_TOKENS: usize = 1_500;
const LINE_PROMPT: &str = "l1";
const CATEGORY_PROMPT: &str = "c1";
/// Internal app-DB key (not a user setting): today's usage.
const S_USAGE: &str = "ai.auto.usage";
const BACKOFF_BASE_SECS: i64 = 30;
const BACKOFF_MAX_SECS: i64 = 3_600;
/// Key, billing or model errors: wait this long (or until the settings change).
const BLOCKED_SECS: i64 = 6 * 3_600;
const LINE_MAX_CHARS: usize = 160;
/// After the category list changes, wait this long before classifying again: the editor saves
/// field by field, and every save invalidates cached answers.
pub const CATEGORY_SETTLE_SECS: i64 = 45;
/// This many thread-level rejections in a row (bad request, unreadable reply, …) with no
/// success in between mean the requests themselves are wrong for this model (for example it
/// rejects structured output): pause like a key error instead of spending one request a thread.
pub const REJECT_LIMIT: u32 = 3;
/// How long a thread waits for the body of its newest message before the snippet is used.
pub const BODY_WAIT_SECS: i64 = 600;
/// A waiting thread is read again at most this often.
pub const BODY_RECHECK_SECS: i64 = 10;

pub const EV_AUTO: &str = "ai:auto";

#[cfg(test)]
mod tests;

/// One unified-inbox thread as the queue sees it (from the list row: no body read).
#[derive(Debug, Clone, PartialEq)]
pub struct Recent {
    pub id: String,
    pub account_id: String,
    pub message_count: u32,
    pub last_message_at: i64,
}

// ------------------------------------------------------------------ settings

#[derive(Debug, Clone, PartialEq)]
pub struct AutoConfig {
    pub summaries: bool,
    pub categorize: bool,
    pub max_requests: u32,
    pub max_tokens: u64,
    pub pause_on_low_battery: bool,
    pub categories: Vec<AiCategory>,
}

impl AutoConfig {
    pub fn load(db: &AppDb) -> Self {
        let get = |k: &str| -> Option<Value> {
            let v = db.setting_get::<Value>(k).ok().flatten()?;
            // Same rule as the settings snapshot: a value that no longer validates is the default.
            (reg::get(k)?.validate)(&v).ok()
        };
        let def = |k: &str| reg::get(k).map(|d| (d.default)()).unwrap_or(Value::Null);
        let val = |k: &str| get(k).unwrap_or_else(|| def(k));
        Self {
            summaries: val(reg::AUTO_SUMMARIES_KEY).as_bool().unwrap_or(false),
            categorize: val(reg::AUTO_CATEGORIZE_KEY).as_bool().unwrap_or(false),
            max_requests: val(reg::AUTO_MAX_REQUESTS_KEY).as_u64().unwrap_or(200) as u32,
            max_tokens: val(reg::AUTO_MAX_TOKENS_KEY).as_u64().unwrap_or(300_000),
            pause_on_low_battery: val(reg::AUTO_PAUSE_BATTERY_KEY).as_bool().unwrap_or(true),
            categories: serde_json::from_value(val(reg::AI_CATEGORIES_KEY)).unwrap_or_default(),
        }
    }

    fn classify(&self) -> bool {
        self.categorize && !self.categories.is_empty()
    }

    fn any(&self) -> bool {
        self.summaries || self.classify()
    }

    /// The model to show for the features that are on (summaries' first), given each
    /// feature's model. None: no feature that is on has a model (or none is on).
    fn shown_model<'a>(&self, line: Option<&'a str>, cat: Option<&'a str>) -> Option<&'a str> {
        let line = line.filter(|_| self.summaries);
        let cat = cat.filter(|_| self.classify());
        line.or(cat)
    }
}

// ------------------------------------------------------------------ keys and parsing

fn short_hash(s: &str) -> String {
    Sha256::digest(s.as_bytes()).iter().take(6).map(|b| format!("{b:02x}")).collect()
}

fn category_fp(c: &AiCategory) -> String {
    short_hash(&format!("{}\n{}\n{}", c.id, c.name.trim(), c.description.trim()))
}

/// `version_key` of a thread classified into `c`.
pub fn category_key(c: &AiCategory) -> String {
    format!("{CATEGORY_PROMPT}:{}:{}", c.id, category_fp(c))
}

/// `version_key` of a `none` answer: depends on every category.
pub fn none_key(cats: &[AiCategory]) -> String {
    let mut fps: Vec<String> = cats.iter().map(|c| format!("{}={}", c.id, category_fp(c))).collect();
    fps.sort();
    format!("{CATEGORY_PROMPT}:{NONE}:{}", short_hash(&fps.join(",")))
}

/// The category a cached answer still stands for, or None when the definitions moved on.
pub fn valid_label(e: &AiCacheEntry, cats: &[AiCategory]) -> Option<String> {
    if e.text == NONE {
        return (e.version_key == none_key(cats)).then(|| NONE.to_string());
    }
    let c = cats.iter().find(|c| c.id == e.text)?;
    (e.version_key == category_key(c)).then(|| c.id.clone())
}

fn key_for_answer(answer: &str, cats: &[AiCategory]) -> String {
    match cats.iter().find(|c| c.id == answer) {
        Some(c) => category_key(c),
        None => none_key(cats),
    }
}

/// The structured-output schema: `{"category": <one of the ids or "none">}`.
pub fn category_schema(cats: &[AiCategory]) -> Value {
    let mut ids: Vec<&str> = cats.iter().map(|c| c.id.as_str()).collect();
    ids.push(NONE);
    json!({
        "type": "object",
        "properties": { "category": { "type": "string", "enum": ids } },
        "required": ["category"],
        "additionalProperties": false,
    })
}

/// The classifier's reply → a known category id, else `none` (invalid JSON, unknown id, …).
pub fn parse_category(text: &str, cats: &[AiCategory]) -> String {
    let t = text.trim();
    let t = t.strip_prefix("```json").or_else(|| t.strip_prefix("```")).unwrap_or(t);
    let t = t.strip_suffix("```").unwrap_or(t).trim();
    let id = serde_json::from_str::<Value>(t)
        .ok()
        .and_then(|v| v.get("category").and_then(Value::as_str).map(|s| s.trim().to_ascii_lowercase()));
    match id {
        Some(id) if cats.iter().any(|c| c.id == id) => id,
        _ => NONE.to_string(),
    }
}

/// The model's reply → one short line (first non-empty line, quotes and labels stripped).
pub fn clean_line(text: &str) -> Option<String> {
    let line = text.lines().map(str::trim).find(|l| !l.is_empty())?;
    let mut s = line.trim_start_matches(['-', '*', '•']).trim().to_string();
    for p in ["Summary:", "summary:", "SUMMARY:"] {
        if let Some(r) = s.strip_prefix(p) {
            s = r.trim().to_string();
        }
    }
    let s = s.trim_matches(|c| c == '"' || c == '“' || c == '”' || c == '\'').trim();
    let s: String = s.split_whitespace().collect::<Vec<_>>().join(" ");
    if s.is_empty() {
        return None;
    }
    Some(if s.chars().count() > LINE_MAX_CHARS {
        format!("{}…", s.chars().take(LINE_MAX_CHARS - 1).collect::<String>().trim_end())
    } else {
        s
    })
}

/// AI-8: whether `t` is long enough to get an automatic summary.
pub fn is_long(t: &ThreadDetail) -> bool {
    let msgs: Vec<_> = t.messages.iter().filter(|m| !m.draft).collect();
    if msgs.len() >= LONG_MIN_MESSAGES {
        return true;
    }
    let mut chars = 0usize;
    for m in msgs {
        chars += m.body_html.as_deref().map(|h| context::html_to_text(h).chars().count()).unwrap_or(m.snippet.len());
        if chars >= LONG_MIN_CHARS {
            return true;
        }
    }
    false
}

/// `version_key` of the one-line summary of `t` as it is now, written in `lang` (the Summary
/// language setting; see `super::summary_key_matches` for rows from before it).
pub fn line_key(t: &ThreadDetail, lang: &str) -> String {
    super::with_lang(&format!("{LINE_PROMPT}:{}", super::summary_version(t).0), lang)
}

// ------------------------------------------------------------------ seams

pub type SendFuture = Pin<Box<dyn Future<Output = Result<(String, Option<AiUsage>), StreamError>> + Send>>;
/// Sends one built request and returns the whole reply (tests: a fake provider).
pub type Transport = Arc<dyn Fn(ChatRequest) -> SendFuture + Send + Sync>;
/// True while the queue should pause for the battery.
pub type PowerFn = Arc<dyn Fn() -> bool + Send + Sync>;

pub fn http_transport(http: reqwest::Client) -> Transport {
    Arc::new(move |req: ChatRequest| {
        let http = http.clone();
        Box::pin(async move { client::stream_chat(&http, &req, |_| {}).await })
    })
}

/// Where results go: `ai:auto` events for the UI, labels for the split engine.
pub trait AutoSink: Send + Sync {
    /// New one-line summaries for these threads.
    fn summaries(&self, thread_ids: Vec<String>);
    /// The full, current classification map (thread id → category id or `none`).
    fn labels(&self, by_thread: HashMap<String, String>);
    /// Answer chips prepared in the background (`ai.chips.auto`): `ai:chips`.
    fn chips(&self, _ev: crate::types::AiChipsEvent) {}
}

/// The chips call's events from the automatic queue: only `ai:chips` goes anywhere.
struct ChipsOnly(Arc<dyn AutoSink>);

impl super::AiSink for ChipsOnly {
    fn chunk(&self, _ev: crate::types::AiChunkEvent) {}
    fn done(&self, _ev: crate::types::AiDoneEvent) {}
    fn error(&self, ev: crate::types::AiErrorEvent) {
        log::info!("ai auto: answer chips not prepared: {}", ev.code);
    }
    fn chips(&self, ev: crate::types::AiChipsEvent) {
        self.0.chips(ev);
    }
}

/// `reply_state` key of the day's count of background chip sets.
fn chips_quota_key(now: i64) -> String {
    format!("auto:chips:{}", local_day(now))
}

pub struct TauriAutoSink {
    pub app: tauri::AppHandle,
    pub splits: Arc<crate::splits::SplitEngine>,
}

impl AutoSink for TauriAutoSink {
    fn summaries(&self, thread_ids: Vec<String>) {
        use tauri::Emitter;
        let _ = self.app.emit(EV_AUTO, AiAutoEvent { kind: "summary".into(), thread_ids });
    }
    fn labels(&self, by_thread: HashMap<String, String>) {
        use tauri::Emitter;
        if self.splits.set_ai_labels(by_thread) {
            let _ = self.app.emit(EV_AUTO, AiAutoEvent { kind: "category".into(), thread_ids: Vec::new() });
            let _ = self.app.emit(crate::tray::EVENT_SPLITS_CHANGED, ());
        }
    }
    fn chips(&self, ev: crate::types::AiChipsEvent) {
        use tauri::Emitter;
        let _ = self.app.emit(super::EV_CHIPS, ev);
    }
}

/// On battery power at 20 % or less (`pmset -g batt`), cached for two minutes. A Mac without a
/// battery, or a failed `pmset`, never pauses.
pub fn pmset_low_battery() -> bool {
    static CACHE: Mutex<Option<(Instant, bool)>> = Mutex::new(None);
    let mut g = CACHE.lock();
    if let Some((at, v)) = *g
        && at.elapsed() < Duration::from_secs(120)
    {
        return v;
    }
    let v = std::process::Command::new("/usr/bin/pmset")
        .args(["-g", "batt"])
        .output()
        .ok()
        .map(|o| parse_pmset(&String::from_utf8_lossy(&o.stdout)))
        .unwrap_or(false);
    *g = Some((Instant::now(), v));
    v
}

pub fn parse_pmset(out: &str) -> bool {
    if !out.contains("'Battery Power'") {
        return false;
    }
    let pct = out
        .split(|c: char| c.is_whitespace() || c == ';' || c == '\t')
        .find_map(|w| w.strip_suffix('%').and_then(|n| n.parse::<u32>().ok()));
    pct.is_some_and(|p| p <= 20)
}

// ------------------------------------------------------------------ the queue

#[derive(Debug, Clone, PartialEq)]
pub enum Outcome {
    Off,
    NoKey,
    NoModel,
    PausedBattery,
    Backoff(i64),
    CapReached,
    Idle,
    /// Requests sent this pass.
    Worked(usize),
}

impl Outcome {
    fn state(&self) -> &'static str {
        match self {
            Outcome::Off => "off",
            Outcome::NoKey => "no-key",
            Outcome::NoModel => "no-model",
            Outcome::PausedBattery => "paused-battery",
            Outcome::Backoff(_) => "backoff",
            Outcome::CapReached => "cap-reached",
            Outcome::Idle => "idle",
            Outcome::Worked(_) => "working",
        }
    }
}

#[derive(Default)]
struct State {
    backoff_until: i64,
    failures: u32,
    last_error: Option<String>,
    /// Threads with nothing to do for the summary, at this (message count, last message) hint.
    seen_line: HashMap<String, (u32, i64)>,
    /// Provider and model `seen_line` was worked out for: a new summaries model starts over
    /// (its cache is its own).
    line_for: Option<String>,
    /// Threads the classifier answered or can't classify (drafts only, a refused request).
    seen_cat: HashSet<String>,
    /// Current valid classifications, and what they were loaded for.
    labels: HashMap<String, String>,
    labels_for: Option<String>,
    /// Fingerprint of the category list last seen while classifying, and the time before
    /// which nothing is classified ([`CATEGORY_SETTLE_SECS`] after it changed).
    cats_key: Option<String>,
    settle_until: i64,
    /// Thread-level rejections in a row ([`REJECT_LIMIT`]).
    rejects: u32,
    /// Threads waiting for the body of their newest message: that message's id, when the
    /// wait began and when to look again ([`BODY_WAIT_SECS`], [`BODY_RECHECK_SECS`]).
    body_wait: HashMap<String, (String, i64, i64)>,
    last: Option<Outcome>,
}

enum JobKind {
    /// `chips`: the thread, kept when the line also asks for lite chips (§5.2).
    Line { version_key: String, message_count: u32, hint: (u32, i64), chips: Option<Box<ThreadDetail>> },
    Category,
}

struct Job {
    thread_id: String,
    account_id: String,
    kind: JobKind,
    prepared: Prepared,
    est_tokens: u64,
}

pub struct AutoAi {
    ai: Arc<AiService>,
    send: Transport,
    power: PowerFn,
    sink: Arc<dyn AutoSink>,
    state: Mutex<State>,
    wake: tokio::sync::Notify,
    /// The mail source the queue runs with (answer chips' background preparations need it).
    mail: Mutex<Option<Arc<dyn MailSource>>>,
}

fn local_day(now: i64) -> String {
    let (y, m, d) = crate::search::dates::date_of(now, crate::search::dates::Tz::Local);
    format!("{y:04}-{m:02}-{d:02}")
}

impl AutoAi {
    pub fn new(ai: Arc<AiService>, send: Transport, power: PowerFn, sink: Arc<dyn AutoSink>) -> Arc<Self> {
        Arc::new(Self { ai, send, power, sink, state: Mutex::new(State::default()), wake: tokio::sync::Notify::new(), mail: Mutex::new(None) })
    }

    /// Settings, key or mail changed: run a pass soon. `reset` also ends a back-off (a new key
    /// or provider may fix what failed).
    pub fn nudge(&self, reset: bool) {
        if reset {
            let mut s = self.state.lock();
            s.backoff_until = 0;
            s.failures = 0;
            s.rejects = 0;
            s.last_error = None;
        }
        self.wake.notify_one();
    }

    fn appdb(&self) -> Option<Arc<AppDb>> {
        self.ai.appdb().map_err(|e| log::warn!("ai auto: app db: {}", e.message)).ok()
    }

    pub fn usage(&self, db: &AppDb, now: i64) -> AiAutoUsage {
        let day = local_day(now);
        match db.setting_get::<AiAutoUsage>(S_USAGE).ok().flatten() {
            Some(u) if u.day == day => u,
            _ => AiAutoUsage { day, requests: 0, tokens: 0 },
        }
    }

    /// Reload the classifications when categories, provider or the categories' model changed,
    /// and push them. `model`: the Automatic categories model (`AiJob::AutoCategory`).
    fn refresh_labels(&self, db: &AppDb, cfg: &AutoConfig, p: Provider, model: Option<&str>, now: i64) {
        {
            // An edited category list: let the edits settle before anything is re-classified.
            let ck = cfg.classify().then(|| none_key(&cfg.categories));
            let mut s = self.state.lock();
            if s.cats_key.is_some() && ck.is_some() && s.cats_key != ck {
                s.settle_until = now + CATEGORY_SETTLE_SECS;
            }
            s.cats_key = ck;
        }
        let want = match (cfg.classify(), model) {
            (true, Some(m)) => Some(format!("{}|{m}|{}", p.id(), none_key(&cfg.categories))),
            _ => None,
        };
        if self.state.lock().labels_for == want && want.is_some() {
            return;
        }
        let map: HashMap<String, String> = match (&want, model) {
            (Some(_), Some(m)) => db
                .ai_cache_list(KIND_CATEGORY, p.id(), m)
                .unwrap_or_default()
                .into_iter()
                .filter_map(|e| valid_label(&e, &cfg.categories).map(|c| (e.thread_id, c)))
                .collect(),
            _ => HashMap::new(),
        };
        let changed = {
            let mut s = self.state.lock();
            let changed = s.labels != map || s.labels_for != want;
            if s.labels_for != want {
                s.seen_cat.clear();
            }
            s.labels = map.clone();
            s.labels_for = want;
            changed
        };
        if changed {
            self.sink.labels(map);
        }
    }

    /// Load the cached classifications and push them to the splits. Sends nothing.
    pub fn prime(&self) {
        let Some(db) = self.appdb() else { return };
        let cfg = AutoConfig::load(&db);
        let p = self.ai.provider().unwrap_or_default();
        let model = self.ai.job_model(p, AiJob::AutoCategory).ok().flatten();
        self.refresh_labels(&db, &cfg, p, model.as_deref(), crate::appdb::now_unix());
    }

    /// Seconds until the category edits have settled (None: not waiting).
    fn settle_left(&self, now: i64) -> Option<u64> {
        let until = self.state.lock().settle_until;
        (now < until).then(|| (until - now) as u64)
    }

    /// Seconds until a thread waiting for a body is due for another look (None: none waits).
    fn body_recheck_left(&self, now: i64) -> Option<u64> {
        let s = self.state.lock();
        s.body_wait.values().filter(|w| w.2 > now).map(|w| (w.2 - now) as u64).min()
    }

    fn finish(&self, o: Outcome) -> Outcome {
        self.state.lock().last = Some(o.clone());
        o
    }

    /// One pass: pick up to [`CONCURRENCY`] jobs (newest first), send them, store results.
    pub async fn run_once(&self, mail: &dyn MailSource, now: i64) -> Outcome {
        let Some(db) = self.appdb() else { return self.finish(Outcome::Off) };
        let cfg = AutoConfig::load(&db);
        let p = self.ai.provider().unwrap_or_default();
        // Each feature has its own model (per-job choice, else the default; `jobs.rs`).
        let line_model = self.ai.job_model(p, AiJob::AutoSummary).ok().flatten();
        let cat_model = self.ai.job_model(p, AiJob::AutoCategory).ok().flatten();
        self.refresh_labels(&db, &cfg, p, cat_model.as_deref(), now);
        {
            let lf = line_model.as_ref().map(|m| format!("{}|{m}", p.id()));
            let mut s = self.state.lock();
            if s.line_for != lf {
                s.seen_line.clear();
                s.line_for = lf;
            }
        }
        if !cfg.any() {
            return self.finish(Outcome::Off);
        }
        let Some(key) = self.ai.key(p).ok().flatten() else { return self.finish(Outcome::NoKey) };
        // No-model when no feature that is on has a model (a model for a feature that is off
        // does not count: nothing would run).
        if cfg.shown_model(line_model.as_deref(), cat_model.as_deref()).is_none() {
            return self.finish(Outcome::NoModel);
        }
        let until = self.state.lock().backoff_until;
        if now < until {
            return self.finish(Outcome::Backoff(until));
        }
        if cfg.pause_on_low_battery && (self.power)() {
            return self.finish(Outcome::PausedBattery);
        }
        let mut usage = self.usage(&db, now);
        if usage.requests >= cfg.max_requests || usage.tokens >= cfg.max_tokens {
            return self.finish(Outcome::CapReached);
        }
        let slots = CONCURRENCY.min((cfg.max_requests - usage.requests) as usize);
        let mut jobs = self.collect(mail, &db, &cfg, p, (line_model.as_deref(), cat_model.as_deref()), slots, now);
        if jobs.is_empty() {
            return self.finish(Outcome::Idle);
        }
        // Token cap: never start a request whose estimate would cross it.
        let mut budget = cfg.max_tokens.saturating_sub(usage.tokens);
        jobs.retain(|j| {
            let fits = j.est_tokens <= budget;
            if fits {
                budget -= j.est_tokens;
            }
            fits
        });
        if jobs.is_empty() {
            return self.finish(Outcome::CapReached);
        }

        let handles: Vec<_> = jobs.iter().map(|j| tokio::spawn((self.send)(self.ai.build(&j.prepared, &key)))).collect();
        let mut results = Vec::with_capacity(handles.len());
        for h in handles {
            results.push(h.await.unwrap_or_else(|e| Err(StreamError::new("internal", e.to_string()))));
        }

        let sent = jobs.len();
        let mut new_lines = Vec::new();
        // Answer chips (`ai.chips.auto`): threads whose new line asks him to act.
        let mut needs_me: Vec<(String, String)> = Vec::new();
        let mut labels_changed = false;
        let mut failure: Option<StreamError> = None;
        let mut rejected: Option<StreamError> = None;
        for (job, res) in jobs.into_iter().zip(results) {
            // Spend log: what the provider billed, finished or not.
            let rec = self.ai.recorder(&job.prepared);
            match &res {
                Ok((_, u)) => {
                    let est = || AiUsage { prompt_tokens: job.est_tokens, total_tokens: job.est_tokens, ..Default::default() };
                    rec.record(&u.clone().unwrap_or_else(est), spend::OUTCOME_OK);
                }
                Err(e) => {
                    if let Some(u) = &e.usage {
                        rec.record(u, spend::OUTCOME_ERROR);
                    }
                }
            }
            match res {
                Ok((text, u)) => {
                    self.state.lock().rejects = 0;
                    usage.requests += 1;
                    usage.tokens += u.as_ref().map(|u| u.total_tokens).filter(|&t| t > 0).unwrap_or(job.est_tokens);
                    // ACC-6: the account was removed while the request was out. Its cache rows
                    // are gone (or about to go); the answer is dropped, not stored.
                    if !mail.account_active(&job.account_id) {
                        log::info!("ai auto: {} dropped: its account was removed", job.thread_id);
                        continue;
                    }
                    match job.kind {
                        JobKind::Line { version_key, message_count, hint, chips } => {
                            // Answer chips: the `Chips:` line comes out first (§7.6).
                            let (text, lite) = super::action::split_chips(&text);
                            let lite_meta = match (lite, &chips) {
                                (Some(j), Some(t)) => self.ai.lite_meta(t, &j, mail),
                                _ => None,
                            };
                            // The sentence, then its "Action for you" verdict (no detail).
                            let (sentence, action) = super::action::split(&text);
                            let action = action.map(|a| crate::types::AiSummaryAction { detail: String::new(), ..a });
                            // Stopped at its limit before the verdict: not stored, so it is not
                            // kept for good without one (tried again after a restart).
                            let cut = action.is_none() && u.as_ref().is_some_and(|u| u.completion_tokens >= u64::from(job.prepared.preview.max_tokens));
                            if cut {
                                log::info!("ai auto: {} line cut short before its verdict; not cached", job.thread_id);
                            }
                            if let Some(line) = clean_line(&sentence).filter(|_| !cut) {
                                let e = AiCacheEntry {
                                    thread_id: job.thread_id.clone(),
                                    kind: KIND_LINE.into(),
                                    provider: p.id().into(),
                                    model: job.prepared.preview.model.clone(),
                                    version_key,
                                    text: line,
                                    message_count,
                                    created_at: now,
                                    action,
                                };
                                if let Err(er) = db.ai_cache_put_meta(&e, lite_meta.as_deref()) {
                                    log::warn!("ai auto: summary not cached: {er}");
                                }
                                if matches!(e.action.as_ref().map(|a| a.action), Some(crate::types::AiActionKind::Yes | crate::types::AiActionKind::Waiting)) {
                                    needs_me.push((job.thread_id.clone(), job.account_id.clone()));
                                }
                                new_lines.push(job.thread_id.clone());
                            }
                            self.state.lock().seen_line.insert(job.thread_id, hint);
                        }
                        JobKind::Category => {
                            let answer = parse_category(&text, &cfg.categories);
                            let e = AiCacheEntry {
                                thread_id: job.thread_id.clone(),
                                kind: KIND_CATEGORY.into(),
                                provider: p.id().into(),
                                model: job.prepared.preview.model.clone(),
                                version_key: key_for_answer(&answer, &cfg.categories),
                                text: answer.clone(),
                                message_count: 0,
                                created_at: now,
                                action: None,
                            };
                            if let Err(er) = db.ai_cache_put(&e) {
                                log::warn!("ai auto: category not cached: {er}");
                            }
                            let mut s = self.state.lock();
                            s.seen_cat.insert(job.thread_id.clone());
                            s.labels.insert(job.thread_id, answer);
                            labels_changed = true;
                        }
                    }
                }
                Err(e) => {
                    // A request that reached the provider counts against the cap; one that never
                    // left (offline) does not, or a day offline would use the day up.
                    if e.code != "network" {
                        usage.requests += 1;
                    }
                    // The provider may have worked on (and billed) a request that died midway.
                    if matches!(e.code.as_str(), "timeout" | "bad-response") {
                        usage.tokens += job.est_tokens;
                    }
                    if is_retryable(&e.code) || is_blocking(&e.code) {
                        if failure.is_none() {
                            failure = Some(e);
                        }
                    } else {
                        // This thread's request can't succeed as is (refusal, too long, bad
                        // request): don't retry it until the thread changes.
                        log::info!("ai auto: {} skipped: {}", job.thread_id, e.code);
                        let mut s = self.state.lock();
                        s.rejects += 1;
                        match job.kind {
                            JobKind::Line { hint, .. } => {
                                s.seen_line.insert(job.thread_id, hint);
                            }
                            JobKind::Category => {
                                s.seen_cat.insert(job.thread_id);
                            }
                        }
                        drop(s);
                        rejected = Some(e);
                    }
                }
            }
        }
        if let Err(e) = db.setting_set(S_USAGE, &usage) {
            log::warn!("ai auto: usage not saved: {e}");
        }
        // Background chips only after a clean pass: never on the path that just backed off.
        let clean_pass = failure.is_none() && rejected.is_none();
        {
            let mut s = self.state.lock();
            match &failure {
                Some(e) if is_blocking(&e.code) => {
                    s.backoff_until = now + BLOCKED_SECS;
                    s.last_error = Some(e.message.clone());
                }
                Some(e) => {
                    s.failures += 1;
                    let exp = BACKOFF_BASE_SECS.saturating_mul(1i64 << (s.failures - 1).min(10));
                    let wait = e.retry_after.map(|r| r as i64).unwrap_or(exp).clamp(1, BACKOFF_MAX_SECS);
                    s.backoff_until = now + wait;
                    s.last_error = Some(e.message.clone());
                }
                None if s.rejects >= REJECT_LIMIT => {
                    // Every recent request was turned down: stop until the settings change.
                    s.rejects = 0;
                    s.backoff_until = now + BLOCKED_SECS;
                    s.last_error = rejected.as_ref().map(|e| e.message.clone());
                    failure = rejected.take();
                }
                None => {
                    s.failures = 0;
                    s.last_error = None;
                }
            }
        }
        if !new_lines.is_empty() {
            self.sink.summaries(new_lines);
        }
        if clean_pass {
            self.auto_chips(&db, needs_me, now);
        }
        if labels_changed {
            let map = self.state.lock().labels.clone();
            self.sink.labels(map);
        }
        let until = self.state.lock().backoff_until;
        match failure {
            Some(_) => self.finish(Outcome::Backoff(until)),
            None => self.finish(Outcome::Worked(sent)),
        }
    }

    /// The next jobs, newest thread first. `models`: (Automatic summaries, Automatic categories);
    /// a feature without a model is skipped.
    #[allow(clippy::too_many_arguments)]
    fn collect(&self, mail: &dyn MailSource, db: &AppDb, cfg: &AutoConfig, p: Provider, models: (Option<&str>, Option<&str>), slots: usize, now: i64) -> Vec<Job> {
        let (line_model, cat_model) = models;
        let recents = match mail.inbox_recent(WINDOW) {
            Ok(r) => r,
            Err(e) => {
                log::warn!("ai auto: inbox: {e:#}");
                return Vec::new();
            }
        };
        let in_window: HashSet<String> = recents.iter().map(|r| r.id.clone()).collect();
        // "Action for you": who the owner is, read once per pass when a line is to be written.
        let mut owner: Option<super::action::Owner> = None;
        let (labelled, seen_cat, seen_line, settling, body_wait) = {
            let s = self.state.lock();
            (s.labels.keys().cloned().collect::<HashSet<_>>(), s.seen_cat.clone(), s.seen_line.clone(), now < s.settle_until, s.body_wait.clone())
        };
        // Changes to the body waits: Some = (re)start or extend, None = the body is here.
        let mut waits: Vec<(String, Option<(String, i64, i64)>)> = Vec::new();
        let classify = cfg.classify() && !settling && cat_model.is_some();
        // Cached summaries whose row count moved without new mail (a draft came or went).
        let mut recounted = Vec::new();
        let mut enabled: HashMap<String, bool> = HashMap::new();
        let mut jobs = Vec::new();
        let mut new_seen_line = Vec::new();
        let mut new_seen_cat = Vec::new();
        let summary_lang = self.ai.summary_language();
        for r in recents {
            if jobs.len() >= slots {
                break;
            }
            let on = *enabled
                .entry(r.account_id.clone())
                .or_insert_with(|| mail.account_active(&r.account_id) && self.ai.account_enabled(&r.account_id).unwrap_or(false));
            if !on {
                continue;
            }
            let hint = (r.message_count, r.last_message_at);
            let want_cat = classify && !labelled.contains(&r.id) && !seen_cat.contains(&r.id);
            let want_line = cfg.summaries && line_model.is_some() && seen_line.get(&r.id) != Some(&hint);
            if !want_cat && !want_line {
                continue;
            }
            // Waiting for a body and not due for another look yet.
            if body_wait.get(&r.id).is_some_and(|w| now < w.2) {
                continue;
            }
            let t = match mail.thread(&r.id) {
                Ok(Some(t)) => t,
                Ok(None) => continue,
                Err(e) => {
                    log::warn!("ai auto: thread {}: {e:#}", r.id);
                    continue;
                }
            };
            // The thread's own account decides too (AI-5).
            if t.account_id != r.account_id && !t.account_id.is_empty() && !self.ai.account_enabled(&t.account_id).unwrap_or(false) {
                continue;
            }
            // The newest message came without its body so far: give the sync a moment, so the
            // (sticky) answer is made from the mail and not from its snippet.
            let newest = t.messages.iter().filter(|m| !m.draft).max_by_key(|m| m.date);
            match newest.filter(|m| m.body_html.is_none()) {
                Some(m) => {
                    let since = body_wait.get(&r.id).filter(|w| w.0 == m.id).map(|w| w.1).unwrap_or(now);
                    if now - since < BODY_WAIT_SECS {
                        waits.push((r.id.clone(), Some((m.id.clone(), since, now + BODY_RECHECK_SECS))));
                        continue;
                    }
                    // Waited long enough (outside the body window, or the fetch failed).
                    waits.push((r.id.clone(), Some((m.id.clone(), since, 0))));
                }
                None if body_wait.contains_key(&r.id) => waits.push((r.id.clone(), None)),
                None => {}
            }
            let has_mail = newest.is_some();
            if want_cat {
                if has_mail {
                    let prepared = self.prepare_category(p, cat_model.unwrap_or_default(), &t, &cfg.categories);
                    jobs.push(job(&r, JobKind::Category, prepared, CATEGORY_MAX_TOKENS));
                } else {
                    new_seen_cat.push(r.id.clone());
                }
            }
            if want_line && jobs.len() < slots {
                if !has_mail || !is_long(&t) {
                    new_seen_line.push((r.id.clone(), hint));
                } else {
                    let vk = line_key(&t, &summary_lang);
                    let model = line_model.unwrap_or_default();
                    let cached = db.ai_cache_get(&r.id, KIND_LINE, p.id(), model).ok().flatten();
                    let fits = |c: &AiCacheEntry| super::summary_key_matches(&c.version_key, &vk, &c.text, &summary_lang) == (true, true);
                    if let Some(c) = cached.filter(fits) {
                        // Still the summary of this mail. The row shows it only while its
                        // message count agrees, and drafts count there: keep it in step.
                        if c.message_count != r.message_count {
                            match db.ai_cache_put(&AiCacheEntry { message_count: r.message_count, ..c }) {
                                Ok(()) => recounted.push(r.id.clone()),
                                Err(e) => log::warn!("ai auto: summary count not updated: {e}"),
                            }
                        }
                        new_seen_line.push((r.id.clone(), hint));
                    } else {
                        let owner = owner.get_or_insert_with(|| self.ai.owner(mail));
                        let chips_on = self.ai.chips_settings().enabled;
                        let prepared = self.prepare_line(p, model, &t, owner, chips_on);
                        // The list row's count (what the UI compares with), drafts included.
                        let kind = JobKind::Line { version_key: vk, message_count: r.message_count, hint, chips: chips_on.then(|| Box::new(t.clone())) };
                        jobs.push(job(&r, kind, prepared, LINE_MAX_TOKENS + if chips_on { LINE_CHIPS_TOKENS } else { 0 }));
                    }
                }
            }
        }
        if !recounted.is_empty() {
            self.sink.summaries(recounted);
        }
        let mut s = self.state.lock();
        s.seen_line.extend(new_seen_line);
        s.seen_cat.extend(new_seen_cat);
        for (id, w) in waits {
            match w {
                Some(w) => s.body_wait.insert(id, w),
                None => s.body_wait.remove(&id),
            };
        }
        if s.body_wait.len() > 2 * WINDOW {
            s.body_wait.retain(|id, _| in_window.contains(id));
        }
        // Forget threads that left the window (bounded memory).
        if s.seen_line.len() > 2 * WINDOW {
            s.seen_line.retain(|id, _| in_window.contains(id));
        }
        if s.seen_cat.len() > 2 * WINDOW {
            s.seen_cat.retain(|id| in_window.contains(id));
        }
        jobs
    }

    #[allow(clippy::too_many_arguments)]
    fn prepared(&self, p: Provider, model: &str, system: String, user: String, fit: &context::FittedThread, max_tokens: u32, schema: Option<Value>, kind: &'static str) -> Prepared {
        // The system prompt is the same for every thread that day (§4.3): cached when it is long
        // enough to be cached at all (shorter prefixes are never cached by the provider, and a
        // breakpoint on one does nothing). The queue runs in bursts, so reads follow writes;
        // spread-out lines pay a write each (cents a year either way): this is for the wait.
        let cache_system = context::estimate_tokens(&system) >= CACHE_MIN_TOKENS;
        let messages = prompts::messages(system, user);
        let est: usize = messages.iter().map(|m| context::estimate_tokens(&m.content) + 4).sum();
        Prepared {
            preview: AiPreview {
                provider: p,
                max_tokens: self.ai.sent_max_tokens(p, model, max_tokens, kind),
                model: model.to_string(),
                messages,
                estimated_prompt_tokens: est as u32,
                truncated: fit.truncated,
                omitted_messages: fit.omitted as u32,
                thread_messages: fit.included as u32,
                voice_samples: 0,
                sources: Vec::new(),
                search_queries: Vec::new(),
                sources_left_out: 0,
                style_profile: false,
                voice_matched: 0,
            },
            temperature: 0.2,
            effort: EFFORT_AUTO,
            cache_system,
            cache_user_prefix: None,
            cache_user_second: None,
            length_check: None,
            cache: None,
            json_schema: schema,
            kind,
            account_id: None,
        }
    }

    fn budget(&self, p: Provider, model: &str, max_tokens: u32, system: &str, cap: usize) -> usize {
        AiService::thread_budget(self.ai.context_length(p, model), max_tokens, system).min(cap)
    }

    fn prepare_line(&self, p: Provider, model: &str, t: &ThreadDetail, owner: &super::action::Owner, chips: bool) -> Prepared {
        let today = super::context::fmt_date(crate::appdb::now_unix());
        let system = prompts::line_summary_system_with(&self.ai.summary_language(), owner, &today[..10], chips);
        // Lite chips (§7.6): ≈ 80 more output tokens; the budget rises by 160.
        let max_tokens = LINE_MAX_TOKENS + if chips { LINE_CHIPS_TOKENS } else { 0 };
        // The newest messages in full, older ones in brief (ai-speed §4.1); never above the
        // model's room either.
        let budget = self.budget(p, model, max_tokens, &system, LINE_THREAD_TOKENS);
        let mut fit = context::fit_line(t, &owner.addresses);
        if context::estimate_tokens(&fit.text) > budget {
            fit = context::fit_thread(t, budget);
        }
        let user = prompts::summarize_user(&fit.text);
        let mut pr = self.prepared(p, model, system, user, &fit, max_tokens, None, spend::KIND_AUTO_SUMMARY);
        pr.account_id = Some(t.account_id.clone());
        pr
    }

    fn prepare_category(&self, p: Provider, model: &str, t: &ThreadDetail, cats: &[AiCategory]) -> Prepared {
        let system = prompts::categorize_system(cats);
        let fit = context::fit_thread(t, self.budget(p, model, CATEGORY_MAX_TOKENS, &system, CATEGORY_THREAD_TOKENS));
        let user = prompts::summarize_user(&fit.text);
        let mut pr = self.prepared(p, model, system, user, &fit, CATEGORY_MAX_TOKENS, Some(category_schema(cats)), spend::KIND_AUTO_CATEGORY);
        pr.account_id = Some(t.account_id.clone());
        pr
    }

    // ---------------------------------------------------------------- reads for the UI

    /// `ai_auto_status`.
    pub fn status(&self, now: i64) -> AiAutoStatus {
        let db = self.appdb();
        let cfg = db.as_deref().map(AutoConfig::load);
        let p = self.ai.provider().unwrap_or_default();
        // The model shown: that of a feature that is on (the summaries' first).
        let line_model = self.ai.job_model(p, AiJob::AutoSummary).ok().flatten();
        let cat_model = self.ai.job_model(p, AiJob::AutoCategory).ok().flatten();
        let model = cfg.as_ref().and_then(|c| c.shown_model(line_model.as_deref(), cat_model.as_deref())).map(String::from);
        let usage = db.as_deref().map(|d| self.usage(d, now)).unwrap_or_default();
        let s = self.state.lock();
        let cfg = cfg.unwrap_or(AutoConfig {
            summaries: false,
            categorize: false,
            max_requests: 200,
            max_tokens: 300_000,
            pause_on_low_battery: true,
            categories: Vec::new(),
        });
        // Settings may have changed since the last pass; the obvious states are known at once.
        let state = if !cfg.any() {
            Outcome::Off
        } else if self.ai.key(p).ok().flatten().is_none() {
            Outcome::NoKey
        } else if model.is_none() {
            Outcome::NoModel
        } else if usage.requests >= cfg.max_requests || usage.tokens >= cfg.max_tokens {
            Outcome::CapReached
        } else if now < s.backoff_until {
            Outcome::Backoff(s.backoff_until)
        } else {
            match &s.last {
                Some(o @ (Outcome::PausedBattery | Outcome::Worked(_) | Outcome::Idle)) => o.clone(),
                _ => Outcome::Idle,
            }
        };
        AiAutoStatus {
            summaries: cfg.summaries,
            categorize: cfg.categorize,
            state: state.state().into(),
            detail: if matches!(state, Outcome::Backoff(_)) { s.last_error.clone() } else { None },
            usage,
            max_requests: cfg.max_requests,
            max_tokens: cfg.max_tokens,
            resume_at: match state {
                Outcome::Backoff(t) => Some(t),
                _ => None,
            },
            provider: p,
            model,
        }
    }

    /// `ai_auto_summaries`: cached one-line summaries of these threads for the active provider
    /// and the Automatic summaries model. Local only; empty while the feature is off.
    pub fn summaries_for(&self, thread_ids: &[String]) -> HashMap<String, AiAutoSummary> {
        let Some(db) = self.appdb() else { return HashMap::new() };
        if !AutoConfig::load(&db).summaries {
            return HashMap::new();
        }
        let p = self.ai.provider().unwrap_or_default();
        let Some(model) = self.ai.job_model(p, AiJob::AutoSummary).ok().flatten() else { return HashMap::new() };
        let ids: Vec<String> = thread_ids.iter().take(500).cloned().collect();
        db.ai_cache_get_many(&ids, KIND_LINE, p.id(), &model)
            .unwrap_or_default()
            .into_iter()
            .map(|e| (e.thread_id, AiAutoSummary { text: e.text, message_count: e.message_count, created_at: e.created_at, action: e.action }))
            .collect()
    }

    /// The current classifications.
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn labels(&self) -> HashMap<String, String> {
        self.state.lock().labels.clone()
    }

    // ---------------------------------------------------------------- the background loop

    fn wait_after(o: &Outcome, now: i64) -> Duration {
        Duration::from_secs(match o {
            Outcome::Worked(_) => 1,
            Outcome::Idle => 120,
            Outcome::Backoff(t) => (*t - now).clamp(1, BLOCKED_SECS) as u64,
            Outcome::CapReached => 900,
            Outcome::Off | Outcome::NoKey | Outcome::NoModel | Outcome::PausedBattery => 300,
        })
    }

    /// The mail source answer chips' background preparations read (set by [`start`](Self::start)).
    pub fn set_mail(&self, mail: Arc<dyn MailSource>) {
        *self.mail.lock() = Some(mail);
    }

    /// Answer chips, opt-in (`ai.chips.auto`, §5.1): for threads whose new line says the owner
    /// has to act, the full chips call and its preparation, at most `ai.chips.autoPerDay` a day
    /// (counted in `reply_state`). Only from a pass that already passed the queue's gates (key,
    /// caps, battery, account active and enabled). Returns how many were started.
    fn auto_chips(&self, db: &AppDb, threads: Vec<(String, String)>, now: i64) -> usize {
        let cfg = self.ai.chips_settings();
        if !(cfg.enabled && cfg.auto) || threads.is_empty() {
            return 0;
        }
        let Some(mail) = self.mail.lock().clone() else { return 0 };
        let key = chips_quota_key(now);
        let mut used: u32 = db.reply_state_get(&key).ok().flatten().and_then(|v| v.parse().ok()).unwrap_or(0);
        let mut started = 0;
        for (thread_id, account_id) in threads {
            // The queue's own pacing: no more requests at once than it sends itself.
            if used >= cfg.auto_per_day || started >= CONCURRENCY {
                break;
            }
            if !mail.account_active(&account_id) || !self.ai.account_enabled(&account_id).unwrap_or(false) {
                continue;
            }
            let args = crate::types::AiChipsArgs { account_id, thread_id, reason: crate::types::AiChipsReason::Summary };
            // Counted before the request goes (its task gives the place back if it fails), and
            // only for a request that went: a refusal costs nothing.
            let _ = db.reply_state_set(&key, &(used + 1).to_string());
            match self.ai.chips_request_with(&args, mail.clone(), Arc::new(ChipsOnly(self.sink.clone())), Some(key.clone())) {
                Ok(_) => {
                    used += 1;
                    started += 1;
                }
                Err(e) => {
                    let _ = db.reply_state_set(&key, &used.to_string());
                    log::info!("ai auto: answer chips not requested: {}", e.code);
                }
            }
        }
        started
    }

    /// Run the queue on its own thread (single-threaded runtime) until the app exits.
    pub fn start(self: &Arc<Self>, mail: Arc<dyn MailSource>) {
        self.set_mail(mail.clone());
        let me = self.clone();
        let spawned = std::thread::Builder::new().name("ai-auto".into()).spawn(move || {
            let rt = match tokio::runtime::Builder::new_current_thread().enable_all().build() {
                Ok(rt) => rt,
                Err(e) => {
                    log::warn!("ai auto: no runtime: {e}");
                    return;
                }
            };
            // Classified threads go to their splits from the first frame (local only).
            me.prime();
            rt.block_on(async move {
                // Let launch and the first sync settle.
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_secs(20)) => {}
                    _ = me.wake.notified() => {}
                }
                loop {
                    let now = crate::appdb::now_unix();
                    let out = me.run_once(mail.as_ref(), now).await;
                    let mut wait = Self::wait_after(&out, now);
                    if let Some(left) = me.settle_left(now) {
                        // Classify as soon as the category edits have settled.
                        wait = wait.min(Duration::from_secs(left + 1));
                    }
                    if let Some(left) = me.body_recheck_left(now) {
                        // Threads waiting for a message body: look again when they are due.
                        wait = wait.min(Duration::from_secs(left + 1));
                    }
                    tokio::select! {
                        _ = tokio::time::sleep(wait) => {}
                        // Coalesce bursts (a sync emits many mail:changed events).
                        _ = me.wake.notified() => tokio::time::sleep(Duration::from_secs(2)).await,
                    }
                }
            });
        });
        if let Err(e) = spawned {
            log::warn!("ai auto: thread not started: {e}");
        }
    }
}

fn job(r: &Recent, kind: JobKind, prepared: Prepared, reply: u32) -> Job {
    let est_tokens = prepared.preview.estimated_prompt_tokens as u64 + reply as u64;
    Job { thread_id: r.id.clone(), account_id: r.account_id.clone(), kind, prepared, est_tokens }
}

fn is_retryable(code: &str) -> bool {
    matches!(code, "rate-limited" | "provider-error" | "timeout" | "network" | "internal")
}

/// Errors no other thread would avoid: wait long (or until the user changes the settings).
fn is_blocking(code: &str) -> bool {
    matches!(code, "invalid-key" | "insufficient-credits" | "forbidden" | "no-key" | "model-unavailable")
}
