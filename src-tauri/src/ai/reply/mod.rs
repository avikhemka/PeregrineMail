//! Answer chips (docs/answer-chips.md): chips under the conversation summary that answer the
//! email; one key, at most one question, a finished email in his voice, checked against the
//! thread. This module is the service glue: settings, request builders, the chips call, chip
//! drafts (streamed through the citation filter, then checked locally, judged where it pays,
//! repaired at most once), preparations written ahead, the open path's stored set, feedback and
//! the Settings view of what was learned.
//!
//! Network only on a consented trigger (⇧S with chips on, a pick, the opt-in queue); everything
//! learned stays in the app DB.

#[cfg(test)]
mod bench;
pub mod chips;
pub mod claims;
pub mod draft;
pub mod eval;
pub mod facts;
pub mod intent;
pub mod learn;
pub mod memory;
pub mod pack;
pub mod prepare;
pub mod risk;
#[cfg(test)]
pub(crate) mod tests;
pub mod verify;

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use self::chips::{Brief, Learned, StoredChipSet, ValidateCtx};
use self::draft::StreamFilter;
use self::facts::ThreadFacts;
use self::prepare::{PrepRun, PrepareWith};
use self::risk::{RiskFlags, SenderHistory};
use self::verify::{V1, VerifyCtx};
use super::action::Owner;
use super::client::{self, ApiKey, ChatRequest, Meter};
use super::jobs::Job;
use super::provider::{self, Effort, Provider};
use super::spend::{self, Recorder};
use super::{AiService, AiSink, Inflight, MailSource, Prepared, context, prompts};
use crate::appdb::{AiCacheEntry, AppDb, ChipEventRow};
use crate::settings::registry as reg;
use crate::types::*;

pub const CHIPS_MODEL_ANTHROPIC: &str = "claude-sonnet-5-5";
pub const VERIFY_MODEL_ANTHROPIC: &str = "claude-haiku-5-5";
/// `ai_cache.kind` of a full chip set.
pub const CACHE_CHIPS: &str = "chips";
/// `ai_cache.kind` prefix of a prepared draft: `reply:<chipId>`.
pub const CACHE_REPLY: &str = "reply:";
pub const CHIPS_MAX_TOKENS: u32 = 3_000;
pub const DRAFT_MAX_TOKENS: u32 = 900;
pub const JUDGE_MAX_TOKENS: u32 = 900;
/// Thread block cap (tokens) for every reply-engine request.
pub const THREAD_TOKENS: usize = 12_000;
/// A warm-up is skipped when one ran for this prefix within this many seconds (§9.4).
pub const WARM_SKIP_SECS: i64 = 240;
const RETRY_CAP_SECS: u64 = 8;
/// `reply_state` key prefix: when the thread's last chips call failed (unix seconds).
const CHIPS_FAILED: &str = "chipsfail:";
/// How long after a failed chips call local chips stand in.
const CHIPS_FAILED_TTL: i64 = 30 * 60;
/// `quiet.why` when he sent the newest message (the UI keys on `repliedAt`, not this text).
pub const QUIET_REPLIED: &str = "You replied.";

/// Preparations running and warm-ups sent.
#[derive(Default)]
pub struct Runtime {
    pub runs: prepare::Runs,
    warmed: Mutex<HashMap<String, i64>>,
    /// Thread facts per thread version (§6.5: small LRU, newest first): one pass per version
    /// for the chips call, the pick, the lite line and the local chips.
    facts: Mutex<std::collections::VecDeque<(String, Arc<ThreadFacts>)>>,
    /// Chips calls running, by thread (docs/ai-speed-and-cost.md §2.2, §2.3): a second request
    /// for the same version joins the running one, and a pick before the set is complete finds
    /// the chips painted so far here.
    running: Mutex<HashMap<String, Running>>,
}

/// A chips call in flight.
struct Running {
    version_key: String,
    request_id: String,
    model: String,
    provider: Provider,
    /// The set as painted so far (heads only, briefs `lite`), once a head arrived.
    provisional: Option<StoredChipSet>,
    painted: Vec<(AiChip, Brief)>,
    /// Heads validated but not painted yet: from the first one that agrees, approves or pays
    /// until one that declines, holds or sets a condition has arrived (§2.3).
    pending: Vec<(AiChip, Brief)>,
    /// A head that holds back has arrived.
    dissent: bool,
    /// Requests that joined this one: they get its events too.
    joiners: Vec<Arc<dyn AiSink>>,
}

/// What a provisional set (the heads painted while the reply streams) carries besides its
/// chips, so a chip picked from it drafts like one from a stored set: the same thread and
/// memory text, avoided phrases, names, and the language (the reply's own once it arrived).
struct ProvSeed {
    thread_text: String,
    memory_text: String,
    banned: Vec<String>,
    owner_first: String,
    from_name: String,
    language: String,
}

/// Events to several sinks (a call that others joined).
struct Fan(Vec<Arc<dyn AiSink>>);

impl AiSink for Fan {
    fn chunk(&self, ev: AiChunkEvent) {
        self.0.iter().for_each(|s| s.chunk(ev.clone()));
    }
    fn done(&self, ev: AiDoneEvent) {
        self.0.iter().for_each(|s| s.done(ev.clone()));
    }
    fn error(&self, ev: AiErrorEvent) {
        self.0.iter().for_each(|s| s.error(ev.clone()));
    }
    fn chips(&self, ev: AiChipsEvent) {
        self.0.iter().for_each(|s| s.chips(ev.clone()));
    }
    fn chip_head(&self, ev: AiChipHeadEvent) {
        self.0.iter().for_each(|s| s.chip_head(ev.clone()));
    }
    fn verify(&self, ev: AiVerifyEvent) {
        self.0.iter().for_each(|s| s.verify(ev.clone()));
    }
}

/// How many threads' facts the LRU keeps.
const FACTS_LRU: usize = 16;

/// The facts cache key: thread, message ids and body sizes (a translation or a fetched body
/// changes it), owner addresses.
fn facts_key(t: &ThreadDetail, owner: &Owner) -> String {
    let mut k = format!("{}|{}|", t.id, owner.addresses.join(","));
    for m in t.messages.iter().filter(|m| !m.draft) {
        k.push_str(&format!("{}:{}:{};", m.id, m.date, m.body_html.as_ref().map(|b| b.len()).unwrap_or(m.snippet.len())));
    }
    short_hash(&k, 16)
}

fn err(code: &str, msg: impl Into<String>) -> CmdError {
    CmdError::new(code, msg)
}

/// Short hash of `s` (hex).
fn short_hash(s: &str, n: usize) -> String {
    let h = Sha256::digest(s.as_bytes());
    h.iter().map(|b| format!("{b:02x}")).collect::<String>()[..n].to_string()
}

/// `version_key` of a chip set: `c1:<thread state>|<summary language>|<owner hash>`.
pub fn chips_key(state: &str, lang: &str, owner: &Owner) -> String {
    let who = format!("{}|{}", owner.addresses.join(","), owner.names.join(","));
    format!("c1:{state}|{lang}|{}", short_hash(&who, 8))
}

/// `sha256(style profile)[..12]`: a prepared draft dies when the profile changes.
pub fn voice_hash(profile: &str) -> String {
    short_hash(profile.trim(), 12)
}

/// What a prepared draft row keeps in `meta`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PreparedMeta {
    pub verify: AiVerify,
    pub answer: Option<String>,
    pub voice_hash: String,
    pub cost_usd: Option<f64>,
    pub model: String,
    pub provider: AiProvider,
    /// The prepared draft still has a high flag other than a placeholder: kept, never "ready".
    pub blocked: bool,
}

/// Everything a reply-engine request is built from (one thread, one moment).
pub struct Base {
    pub t: ThreadDetail,
    pub f: ThreadFacts,
    pub owner: Owner,
    pub owner_first: String,
    pub from_name: String,
}

/// A chip draft in flight: what to send and how to check it.
struct DraftJob {
    stored: StoredChipSet,
    chip: AiChip,
    /// The effective brief: his answer-each choices and left-out asks resolved.
    brief: Brief,
    /// The memory items the request carries (the set's, or a lite draft's fresh pack).
    memory: Vec<pack::MemItem>,
    facts: ThreadFacts,
    draft: Prepared,
    /// The judge's model and the request prefix it shares.
    judge: Prepared,
    key: ApiKey,
    answer: Option<(String, String)>,
    ahead: bool,
    names: Vec<String>,
    recipient_first: Option<String>,
    card: Option<crate::appdb::ContactCard>,
    banned: Vec<String>,
    request_id: String,
    draft_id: String,
    voice_hash: String,
    lite: bool,
}

/// What a finished chip draft came to.
#[derive(Debug, Clone)]
pub struct DraftOutcome {
    pub body: String,
    pub verify: AiVerify,
    pub cost: Option<f64>,
    pub model: String,
    pub provider: Provider,
    pub blocked: bool,
}

fn first_word(s: &str) -> String {
    s.split_whitespace().next().unwrap_or("").trim_matches(|c: char| !c.is_alphanumeric()).to_string()
}

fn retryable(code: &str) -> bool {
    matches!(code, "rate-limited" | "provider-error" | "network")
}

fn today() -> String {
    context::fmt_date(crate::appdb::now_unix())[..10].to_string()
}

impl AiService {
    /// [`facts::build`] through the per-version LRU.
    pub(crate) fn facts_of(&self, t: &ThreadDetail, owner: &Owner) -> ThreadFacts {
        let k = facts_key(t, owner);
        {
            let mut c = self.reply.facts.lock();
            if let Some(i) = c.iter().position(|(x, _)| *x == k) {
                let e = c.remove(i).expect("present");
                let f = (*e.1).clone();
                c.push_front(e);
                return f;
            }
        }
        let f = facts::build(t, owner);
        let mut c = self.reply.facts.lock();
        c.push_front((k, Arc::new(f.clone())));
        c.truncate(FACTS_LRU);
        f
    }

    // ---------------------------------------------------------------- settings

    /// `ai.chips.*` (defaults: on, prepare on, automatic off at 10 a day, learn on).
    pub fn chips_settings(&self) -> AiChipsSettings {
        let d = AiChipsSettings::default();
        let b = |k: &str, dflt: bool| self.setting::<bool>(k).ok().flatten().unwrap_or(dflt);
        AiChipsSettings {
            enabled: b(reg::CHIPS_ENABLED_KEY, d.enabled),
            prepare: b(reg::CHIPS_PREPARE_KEY, d.prepare),
            auto: b(reg::CHIPS_AUTO_KEY, d.auto),
            auto_per_day: self.setting::<u32>(reg::CHIPS_AUTO_PER_DAY_KEY).ok().flatten().unwrap_or(d.auto_per_day).clamp(1, 200),
            learn: b(reg::CHIPS_LEARN_KEY, d.learn),
        }
    }

    pub fn chips_settings_set(&self, c: &AiChipsSettingsInput) -> CmdResult<()> {
        if let Some(v) = c.enabled {
            self.set_setting(reg::CHIPS_ENABLED_KEY, &v)?;
        }
        if let Some(v) = c.prepare {
            self.set_setting(reg::CHIPS_PREPARE_KEY, &v)?;
        }
        if let Some(v) = c.auto {
            self.set_setting(reg::CHIPS_AUTO_KEY, &v)?;
        }
        if let Some(v) = c.auto_per_day {
            if !(1..=200).contains(&v) {
                return Err(err("invalid", "Daily limit must be 1–200."));
            }
            self.set_setting(reg::CHIPS_AUTO_PER_DAY_KEY, &v)?;
        }
        if let Some(v) = c.learn {
            self.set_setting(reg::CHIPS_LEARN_KEY, &v)?;
        }
        Ok(())
    }

    // ---------------------------------------------------------------- shared context

    pub(crate) fn reply_base(&self, account_id: &str, thread_id: &str, from_name: Option<&String>, mail: &dyn MailSource) -> CmdResult<Base> {
        self.require_enabled(account_id)?;
        let (email, display) = mail.account(account_id).ok_or_else(|| err("not-found", format!("account {account_id}")))?;
        let t = mail.thread(thread_id).map_err(CmdError::from)?.ok_or_else(|| err("not-found", format!("thread {thread_id}")))?;
        if !t.account_id.is_empty() {
            self.require_enabled(&t.account_id)?;
        }
        let t = self.with_translations(t);
        let owner = self.owner(mail);
        let f = self.facts_of(&t, &owner);
        let from_name = from_name
            .cloned()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| Some(display.clone()).filter(|s| !s.trim().is_empty()))
            .unwrap_or_else(|| email.split('@').next().unwrap_or(&email).to_string());
        let owner_first = first_word(&from_name);
        Ok(Base { t, f, owner, owner_first, from_name })
    }

    fn risk_for(&self, db: &AppDb, f: &ThreadFacts, mail: &dyn MailSource) -> RiskFlags {
        let cp = f.msgs.iter().rev().find(|m| !m.from_owner).and_then(|m| m.from.as_ref()).map(|p| p.email.to_ascii_lowercase());
        let earlier = cp.as_deref().map(|c| db.reply_pairs_with(&f.account_id, Some(c), None, 50).unwrap_or_default()).unwrap_or_default();
        // Mail from this sender outside this thread, as the mail DB counts it (he need never have
        // answered it: a vendor's accounts@ that sends an invoice every month is no stranger).
        let in_thread = cp.as_deref().map(|c| f.msgs.iter().filter(|m| m.from.as_ref().is_some_and(|p| p.email.eq_ignore_ascii_case(c))).count() as u32).unwrap_or(0);
        let prior = cp.as_deref().and_then(|c| mail.messages_from(&f.account_id, c)).map(|n| n.saturating_sub(in_thread));
        let h = SenderHistory {
            earlier_texts: earlier.into_iter().filter(|p| p.thread_id != f.thread_id).map(|p| p.in_text).collect(),
            known_domains: db.reply_pair_domains(&f.account_id).unwrap_or_default(),
            has_card: cp.as_deref().is_some_and(|c| db.contact_card_get(&f.account_id, c).ok().flatten().is_some()),
            prior_messages: prior,
        };
        risk::assess(f, &h)
    }

    /// The language a set without a model's word on it (lite, local) is written in: his card's
    /// language with the counterpart, else the newest message from someone else, else English.
    fn local_language(&self, db: &AppDb, f: &ThreadFacts) -> String {
        let cp = f.counterpart.as_ref().map(|p| p.email.to_ascii_lowercase());
        if let Some(l) = cp.as_deref().and_then(|c| db.contact_card_get(&f.account_id, c).ok().flatten()).and_then(|c| c.lang).filter(|l| !l.trim().is_empty()) {
            return l;
        }
        f.msgs
            .iter()
            .rev()
            .find(|m| !m.from_owner)
            .and_then(|m| crate::ai::lang::detect_plain(&m.text))
            .filter(|d| d.code != "und")
            .map(|d| d.name)
            .unwrap_or_else(|| "English".into())
    }

    fn learned_for(&self, db: &AppDb, f: &ThreadFacts) -> Learned {
        let cp = f.counterpart.as_ref().map(|p| p.email.to_ascii_lowercase());
        let dom = cp.as_deref().map(facts::domain_of);
        let who = f.counterpart.as_ref().map(facts::first_name);
        let cx = learn::PriorCtx {
            account_id: &f.account_id,
            counterpart: cp.as_deref(),
            domain: dom.as_deref(),
            thread_kind: f.kind,
            header_role: f.owner_role.id(),
            who: who.as_deref(),
        };
        learn::learned_for(db, &cx, self.chips_settings().learn)
    }

    /// A reply-engine request: system `MAIL_CORE`, user = thread + memory (two cache breakpoints)
    /// + the stage's instruction.
    #[allow(clippy::too_many_arguments)]
    fn reply_request(
        &self,
        p: Provider,
        model: &str,
        system: String,
        user: (String, usize, usize),
        max_tokens: u32,
        temperature: f32,
        effort: Effort,
        kind: &'static str,
        account: &str,
        schema: Option<serde_json::Value>,
    ) -> Prepared {
        let (user, a, b) = user;
        let messages = prompts::messages(system, user);
        let est: usize = messages.iter().map(|m| context::estimate_tokens(&m.content) + 4).sum();
        Prepared {
            preview: AiPreview {
                provider: p,
                max_tokens: self.sent_max_tokens(p, model, max_tokens, kind),
                model: model.to_string(),
                messages,
                estimated_prompt_tokens: est as u32,
                truncated: false,
                omitted_messages: 0,
                thread_messages: 0,
                voice_samples: 0,
                sources: Vec::new(),
                search_queries: Vec::new(),
                sources_left_out: 0,
                style_profile: false,
                voice_matched: 0,
            },
            temperature,
            effort,
            cache_system: true,
            cache_user_prefix: Some(a),
            cache_user_second: Some(b),
            cache: None,
            json_schema: schema,
            kind,
            account_id: Some(account.to_string()),
            length_check: None,
        }
    }

    fn key_for(&self, p: Provider) -> CmdResult<ApiKey> {
        self.key(p)?.ok_or_else(|| {
            err(
                "no-key",
                match p {
                    Provider::Openrouter => "Add an OpenRouter API key in Settings first.",
                    Provider::Anthropic => "Add a Claude API key in Settings first.",
                },
            )
        })
    }

    // ---------------------------------------------------------------- the open path

    /// The stored chip set of `t` for the first frame (local only; ≤ 2 ms): the full set, else the
    /// lite one riding on the automatic line, with `current`, `quiet` (he replied since),
    /// prepared drafts and kept composer drafts attached. None when chips are off, the account
    /// has AI off, or nothing is stored.
    pub fn chips_of(&self, t: &ThreadDetail, mail: &dyn MailSource) -> Option<AiChipSet> {
        if !self.chips_settings().enabled || !self.account_enabled(&t.account_id).unwrap_or(false) {
            return None;
        }
        let db = self.appdb().ok()?;
        let stored = self.stored_set(&db, &t.id, Some(&super::summary_version(t).0))?;
        Some(self.dress(&db, stored, t, &self.owner(mail)))
    }

    /// The stored set for the thread as it is now (`now`: its `summary_version` state): the full
    /// set for this version, else the lite one riding on the automatic line for it; with neither
    /// current (or `now` unknown), the newest of the two.
    fn stored_set(&self, db: &AppDb, thread_id: &str, now: Option<&str>) -> Option<StoredChipSet> {
        let full = db
            .ai_cache_latest_meta(thread_id, CACHE_CHIPS)
            .ok()
            .flatten()
            .and_then(|(_, meta)| meta.and_then(|m| serde_json::from_str::<StoredChipSet>(&m).ok()));
        if let (Some(st), Some(f)) = (now, &full)
            && f.set.version == st
        {
            return full;
        }
        let lite = db.ai_cache_latest_meta(thread_id, super::auto::KIND_LINE).ok().flatten().and_then(|(_, meta)| {
            let v: serde_json::Value = serde_json::from_str(&meta?).ok()?;
            serde_json::from_value::<StoredChipSet>(v.get("lite")?.clone()).ok()
        });
        if let (Some(st), Some(l)) = (now, &lite)
            && l.set.version == st
        {
            return lite;
        }
        match (full, lite) {
            (Some(a), Some(b)) => Some(if b.set.created_at > a.set.created_at { b } else { a }),
            (a, b) => a.or(b),
        }
    }

    /// A stored set as the UI gets it now.
    fn dress(&self, db: &AppDb, stored: StoredChipSet, t: &ThreadDetail, owner: &Owner) -> AiChipSet {
        let mut set = stored.set;
        let (state, count) = super::summary_version(t);
        set.current = set.version == state;
        let stored_count: u32 = set.version.rsplit(':').next().and_then(|n| n.parse().ok()).unwrap_or(count);
        set.newer_messages = if set.current { 0 } else { count.saturating_sub(stored_count).max(1) };
        // He replied since (or last): quiet, and prepared drafts die.
        let rows = db.ai_cache_prefix_meta(&t.id, CACHE_REPLY).unwrap_or_default();
        let newest = t.messages.iter().filter(|m| !m.draft).max_by_key(|m| m.date);
        if let Some(m) = newest.filter(|m| m.from.first().is_some_and(|p| owner.addresses.iter().any(|a| a.eq_ignore_ascii_case(&p.email)))) {
            set.quiet = Some(AiChipQuiet { why: QUIET_REPLIED.into(), replied_at: Some(m.date) });
            if !rows.is_empty() {
                let _ = db.ai_cache_delete_prefix(&t.id, CACHE_REPLY);
            }
        }
        // Prepared drafts for this version and voice.
        let vh = voice_hash(&self.style_get(&set.account_id).unwrap_or_default());
        if set.current && set.quiet.is_none() {
            for (e, meta) in rows {
                let Some(m) = meta.and_then(|m| serde_json::from_str::<PreparedMeta>(&m).ok()) else { continue };
                let chip_id = e.kind.trim_start_matches(CACHE_REPLY);
                if m.voice_hash != vh || !e.version_key.contains(&set.version) || m.blocked {
                    continue;
                }
                if let Some(c) = set.chips.iter_mut().find(|c| c.id == chip_id) {
                    c.prepared = Some(AiPreparedDraft {
                        body: e.text.clone(),
                        verify: m.verify.clone(),
                        answer: m.answer.clone(),
                        model: m.model.clone(),
                        provider: m.provider,
                        created_at: e.created_at,
                    });
                    if let (Some(a), Some(n)) = (&m.answer, c.needs.as_mut()) {
                        for o in n.options.iter_mut() {
                            o.prepared_for = o.value.eq_ignore_ascii_case(a);
                        }
                    }
                }
            }
        }
        // Kept composer drafts.
        for c in set.chips.iter_mut() {
            if let Some(v) = db.reply_state_get(&format!("kept:{}:{}", t.id, c.id)).ok().flatten()
                && let Ok((ver, id)) = serde_json::from_str::<(String, String)>(&v)
                && ver == set.version
            {
                c.draft_id = Some(id);
            }
        }
        set
    }

    // ---------------------------------------------------------------- the chips call

    /// `ai_chips_request`: the chips call (user-triggered: ⇧S / ↻ with chips on). Emits
    /// `ai:chips` (again when a preparation finishes) or `ai:error`.
    pub fn chips_request(self: &Arc<Self>, args: &AiChipsArgs, mail: Arc<dyn MailSource>, sink: Arc<dyn AiSink>) -> CmdResult<AiStarted> {
        self.chips_request_with(args, mail, sink, None)
    }

    /// [`chips_request`](Self::chips_request); `auto_quota`: from the automatic queue
    /// (`ai.chips.auto`), the `reply_state` key of the day's allowance it counted against: slot 2
    /// is never prepared there (§9.1), and a request that fails gives its place back.
    pub fn chips_request_with(self: &Arc<Self>, args: &AiChipsArgs, mail: Arc<dyn MailSource>, sink: Arc<dyn AiSink>, auto_quota: Option<String>) -> CmdResult<AiStarted> {
        let auto = auto_quota.is_some();
        let cfg = self.chips_settings();
        if !cfg.enabled {
            return Err(err("chips-off", "Answer chips are turned off in Settings."));
        }
        let p = self.provider()?;
        let model = self.model_for(p, Job::Chips, None)?;
        let key = self.key_for(p)?;
        let b = self.reply_base(&args.account_id, &args.thread_id, None, mail.as_ref())?;
        let version_key = chips_key(&b.f.version, &self.summary_language(), &b.owner);
        // One request per version, never two (§2.2): ⇧S during a background call joins it.
        if let Some(st) = self.join_running(&b.f.thread_id, &version_key, &sink) {
            if let Some(k) = &auto_quota {
                self.refund_auto_chips(k);
            }
            return Ok(st);
        }
        let db = self.appdb()?;
        let now = crate::appdb::now_unix();
        let pk = pack::build(&db, &b.f, now);
        let risk = self.risk_for(&db, &b.f, mail.as_ref());
        let learned = self.learned_for(&db, &b.f);
        let contacts: HashSet<String> = db.contact_card_addrs(&b.f.account_id).unwrap_or_default().into_iter().collect();
        let (thread_text, _, _) = draft::thread_block(&b.f, THREAD_TOKENS);
        let system = prompts::mail_core(&b.owner_first, &b.owner, &today());
        let instr = prompts::chips_instruction(&b.owner_first, &self.summary_language());
        // Cache layout (§3.3): the thread and memory breakpoints pay only when a chip draft on the
        // same model can read them back (a prepared reply, or a pick within five minutes);
        // otherwise the fixed rules go in a cached second system block, read by every chips call
        // that day, and nothing else is written.
        let shared = self.model_for(p, Job::ReplyDraft, None).ok().as_deref() == Some(model.as_str());
        let pr = if shared {
            let user = draft::user_message(&thread_text, &pk.text, &instr);
            self.reply_request(p, &model, system, user, CHIPS_MAX_TOKENS, 0.3, provider::EFFORT_CHIPS, spend::KIND_CHIPS, &b.f.account_id, Some(prompts::chips_schema()))
        } else {
            let (user, _, _) = draft::user_message(&thread_text, &pk.text, prompts::CHIPS_TRAILER);
            let mut pr = self.reply_request(p, &model, system, (user, 0, 0), CHIPS_MAX_TOKENS, 0.3, provider::EFFORT_CHIPS, spend::KIND_CHIPS, &b.f.account_id, Some(prompts::chips_schema()));
            pr.preview.messages.insert(1, AiMessage::system(instr));
            pr.preview.estimated_prompt_tokens = pr.preview.messages.iter().map(|m| context::estimate_tokens(&m.content) as u32 + 4).sum();
            pr.cache_user_prefix = None;
            pr.cache_user_second = None;
            pr
        };
        let req = self.build(&pr, &key);
        if shared {
            let _ = self.note_prefix(&b.f.thread_id, &b.f.version, &pr.preview.model);
        }
        let rid = uuid::Uuid::new_v4().to_string();
        let meter = Arc::new(Meter::new(pr.preview.estimated_prompt_tokens as u64));
        let rec = self.recorder(&pr);
        let me = self.clone();
        let (rid2, meter2, rec2) = (rid.clone(), meter.clone(), rec.clone());
        // A current lite set is on screen at 0 ms: the full set upgrades it in place (its chips
        // keep their slots and take the plans of full chips with the same label or intent), and
        // no heads are painted over it (§2.3).
        let lite_painted: Vec<(AiChip, Brief)> = self
            .stored_set(&db, &b.f.thread_id, Some(&b.f.version))
            .filter(|s| s.set.source == AiChipSource::Lite && s.set.version == b.f.version && s.set.quiet.is_none())
            .map(|s| s.set.chips.iter().map(|c| (c.clone(), s.briefs.get(&c.id).cloned().unwrap_or(Brief { lite: true, ..Default::default() }))).collect())
            .unwrap_or_default();
        // Heads are read and kept for every call (a ⇧S that joins a background call gets them);
        // only a background call's own sink is not sent them.
        let stream_heads = chips::may_stream(&risk) && lite_painted.is_empty();
        let seed = ProvSeed {
            thread_text: thread_text.clone(),
            memory_text: pk.text.clone(),
            banned: pk.banned.clone(),
            owner_first: b.owner_first.clone(),
            from_name: b.from_name.clone(),
            language: self.local_language(&db, &b.f),
        };
        self.reply.running.lock().insert(
            b.f.thread_id.clone(),
            Running {
                version_key: version_key.clone(),
                request_id: rid.clone(),
                model: model.clone(),
                provider: p,
                provisional: None,
                painted: lite_painted,
                pending: Vec::new(),
                dissent: false,
                joiners: Vec::new(),
            },
        );
        let mut inflight = self.inflight.lock();
        let task = tokio::spawn(async move {
            let ctx = ValidateCtx {
                facts: &b.f,
                memory: &pk.items,
                org_people: &pk.org_people,
                contacts: &contacts,
                owner: &b.owner,
                risk: &risk,
                learned: &learned,
                source: AiChipSource::Full,
            };
            let mut partial = chips::stream::Partial::new();
            let thread_id0 = b.f.thread_id.clone();
            let on_delta = |d: &str| {
                if !stream_heads {
                    return;
                }
                let heads = partial.push(d);
                if heads.is_empty() {
                    return;
                }
                me.paint_heads(&thread_id0, &rid2, &heads, partial.language(), &ctx, &seed, &sink, !auto);
            };
            let res = client::stream_chat_metered(&me.http, &req, on_delta, &meter2).await;
            if me.inflight.lock().remove(&rid2).is_none() {
                me.end_running(&b.f.thread_id, &rid2);
                return; // cancelled
            }
            // The running entry stays until the set is stored: a ⇧S in between joins this call.
            let ended = |me: &Arc<Self>| -> Vec<Arc<dyn AiSink>> { std::iter::once(sink.clone()).chain(me.end_running(&b.f.thread_id, &rid2).0).collect() };
            let (text, usage) = match res {
                Ok(x) => x,
                Err(e) => {
                    let sinks = ended(&me);
                    log::info!("ai chips: request failed: {}", e.code);
                    me.note_chips_failed(&b.f.thread_id);
                    if let Some(k) = &auto_quota {
                        me.refund_auto_chips(k);
                    }
                    rec2.record_later(e.usage.clone(), spend::OUTCOME_ERROR);
                    for s in &sinks {
                        s.error(AiErrorEvent { request_id: rid2.clone(), code: e.code.clone(), message: e.message.clone(), retry_after: e.retry_after });
                    }
                    return;
                }
            };
            let billed = usage.clone().or_else(|| meter2.partial());
            rec2.record_later(billed.clone(), spend::OUTCOME_OK);
            let wire = match chips::parse(&text) {
                Ok(w) => w,
                Err(why) => {
                    let sinks = ended(&me);
                    // Scrubbed: codes and counts only, never mail content.
                    log::warn!("ai chips: reply not usable ({} chars): {}", text.len(), why.split(" at ").next().unwrap_or("invalid"));
                    me.note_chips_failed(&b.f.thread_id);
                    for s in &sinks {
                        s.error(AiErrorEvent { request_id: rid2.clone(), code: "invalid-reply".into(), message: "Couldn't suggest answers.".into(), retry_after: None });
                    }
                    return;
                }
            };
            let mut stored = chips::validate(&wire, &ctx, crate::appdb::now_unix());
            stored.set.provider = Some(p);
            stored.set.model = Some(pr.preview.model.clone());
            stored.set.cost_usd = billed.as_ref().and_then(|u| spend::cost(p, &pr.preview.model, u, None).0);
            stored.memory_text = pk.text.clone();
            stored.thread_text = thread_text.clone();
            stored.banned = pk.banned.clone();
            stored.owner_first = b.owner_first.clone();
            stored.from_name = b.from_name.clone();
            // What is on screen keeps its digits (§2.3); what is stored keeps the validated
            // (learned) order, which the next open shows.
            let painted = me.running_painted(&b.f.thread_id, &rid2);
            let order = chips::stabilize(&mut stored, &painted);
            let mut keep = stored.clone();
            chips::validated_order(&mut keep, &order);
            me.store_set(&keep, &version_key, &b.f);
            let sinks = ended(&me);
            let thread_id = stored.set.thread_id.clone();
            // Dressed against the thread as it is now: a message that came in during the call
            // makes the set stale on arrival, and nothing is prepared for a stale plan.
            let fresh = mail.thread(&thread_id).ok().flatten().unwrap_or_else(|| b.t.clone());
            let shown = match me.appdb() {
                Ok(db) => me.dress(&db, stored.clone(), &fresh, &b.owner),
                Err(_) => stored.set.clone(),
            };
            let current = shown.current;
            for s in &sinks {
                s.chips(AiChipsEvent { request_id: Some(rid2.clone()), thread_id: thread_id.clone(), chips: shown.clone() });
            }
            if current && me.chips_settings().prepare {
                let fan: Arc<dyn AiSink> = if sinks.len() > 1 { Arc::new(Fan(sinks)) } else { sink.clone() };
                me.clone().prepare_set(keep, b, version_key, risk, fan, mail, auto).await;
            }
        });
        inflight.insert(rid.clone(), Inflight { abort: task.abort_handle(), meter, rec });
        drop(inflight);
        Ok(AiStarted { request_id: rid, model, provider: p, sources: Vec::new() })
    }

    /// Join the running chips call for this thread and version, if there is one: `sink` gets its
    /// events from now on, and the chips painted so far at once.
    fn join_running(&self, thread_id: &str, version_key: &str, sink: &Arc<dyn AiSink>) -> Option<AiStarted> {
        // A cancelled call's entry is removed by the cancel itself (`forget_running`).
        let mut r = self.reply.running.lock();
        let run = r.get_mut(thread_id).filter(|x| x.version_key == version_key)?;
        run.joiners.push(sink.clone());
        if let Some(p) = &run.provisional
            && !p.set.chips.is_empty()
        {
            sink.chip_head(AiChipHeadEvent { request_id: run.request_id.clone(), thread_id: thread_id.into(), index: p.set.chips.len() as u32 - 1, chips: p.set.clone() });
        }
        Some(AiStarted { request_id: run.request_id.clone(), model: run.model.clone(), provider: run.provider, sources: Vec::new() })
    }

    /// What call `rid` has painted so far.
    fn running_painted(&self, thread_id: &str, rid: &str) -> Vec<(AiChip, Brief)> {
        self.reply.running.lock().get(thread_id).filter(|x| x.request_id == rid).map(|x| x.painted.clone()).unwrap_or_default()
    }

    /// Call `rid` was cancelled: its entry goes (nothing can join it or draft from its painted
    /// heads any more); returns its joiners, who are told.
    pub(crate) fn forget_running(&self, rid: &str) -> Vec<Arc<dyn AiSink>> {
        let mut r = self.reply.running.lock();
        let Some(tid) = r.iter().find(|(_, x)| x.request_id == rid).map(|(t, _)| t.clone()) else { return Vec::new() };
        r.remove(&tid).map(|x| x.joiners).unwrap_or_default()
    }

    /// The call `rid` ended: its joiners and what was painted.
    fn end_running(&self, thread_id: &str, rid: &str) -> (Vec<Arc<dyn AiSink>>, Vec<(AiChip, Brief)>) {
        let mut r = self.reply.running.lock();
        match r.get(thread_id) {
            Some(x) if x.request_id == rid => {
                let x = r.remove(thread_id).expect("present");
                (x.joiners, x.painted)
            }
            _ => (Vec::new(), Vec::new()),
        }
    }

    /// Heads that just arrived (§2.3): validated one by one and added to the provisional set,
    /// which is sent as `ai:chip` (the set so far) to the joiners and, unless `to_caller` is
    /// false (a background call), to the caller. From the first head that agrees, approves or
    /// pays, nothing more is painted until a head that holds back has arrived; if none does, the
    /// rest waits for the whole set (rule 10 is a whole-set rule).
    #[allow(clippy::too_many_arguments)]
    fn paint_heads(
        &self,
        thread_id: &str,
        rid: &str,
        heads: &[chips::WireHead],
        language: Option<&str>,
        ctx: &ValidateCtx<'_>,
        seed: &ProvSeed,
        sink: &Arc<dyn AiSink>,
        to_caller: bool,
    ) {
        let mut r = self.reply.running.lock();
        let Some(run) = r.get_mut(thread_id).filter(|x| x.request_id == rid) else { return };
        for h in heads {
            let taken: Vec<AiChip> = run.painted.iter().chain(&run.pending).map(|(c, _)| c.clone()).collect();
            if let Some(cb) = chips::head_chip(h, ctx, &taken) {
                run.dissent |= chips::dissents(cb.0.intent);
                run.pending.push(cb);
            }
        }
        if run.pending.is_empty() || !(run.dissent || !run.pending.iter().any(|(c, _)| chips::head_agrees(c))) {
            return;
        }
        let mut more = std::mem::take(&mut run.pending);
        run.painted.append(&mut more);
        let prov = run.provisional.get_or_insert_with(|| {
            let mut s = chips::validate(&chips::WireSet::default(), ctx, crate::appdb::now_unix());
            s.set.quiet = None;
            s.thread_text = seed.thread_text.clone();
            s.memory_text = seed.memory_text.clone();
            s.banned = seed.banned.clone();
            s.owner_first = seed.owner_first.clone();
            s.from_name = seed.from_name.clone();
            s
        });
        prov.set.language = language.map(|l| l.chars().take(40).collect()).unwrap_or_else(|| seed.language.clone());
        prov.set.chips = run.painted.iter().map(|(c, _)| c.clone()).collect();
        prov.briefs = run.painted.iter().map(|(c, b)| (c.id.clone(), b.clone())).collect();
        let ev = AiChipHeadEvent { request_id: rid.to_string(), thread_id: thread_id.to_string(), index: prov.set.chips.len() as u32 - 1, chips: prov.set.clone() };
        let joiners = run.joiners.clone();
        drop(r);
        if to_caller {
            sink.chip_head(ev.clone());
        }
        for j in joiners {
            j.chip_head(ev.clone());
        }
    }

    fn store_set(&self, stored: &StoredChipSet, version_key: &str, f: &ThreadFacts) {
        let Ok(db) = self.appdb() else { return };
        let e = AiCacheEntry {
            thread_id: f.thread_id.clone(),
            kind: CACHE_CHIPS.into(),
            provider: stored.set.provider.map(|p| p.id().to_string()).unwrap_or_default(),
            model: stored.set.model.clone().unwrap_or_default(),
            version_key: version_key.to_string(),
            text: stored.set.chips.iter().map(|c| c.label.clone()).collect::<Vec<_>>().join(" · "),
            message_count: f.msgs.len() as u32,
            created_at: stored.set.created_at,
            action: None,
        };
        let meta = serde_json::to_string(stored).ok();
        if let Err(er) = db.ai_cache_put_meta(&e, meta.as_deref()) {
            log::warn!("ai chips: set not stored: {er}");
        }
        // A new set replaces the old one's prepared drafts.
        let _ = db.ai_cache_delete_prefix(&f.thread_id, CACHE_REPLY);
    }

    /// Lite chips from an automatic line's `Chips:` JSON (§5.2, §7.6), as the line row's `meta`
    /// (`{"lite": StoredChipSet}`). None when there are none or chips are off.
    pub fn lite_meta(&self, t: &ThreadDetail, chips_json: &str, mail: &dyn MailSource) -> Option<String> {
        if !self.chips_settings().enabled {
            return None;
        }
        let lite = chips::parse_lite(chips_json);
        if lite.is_empty() {
            return None;
        }
        let db = self.appdb().ok()?;
        let owner = self.owner(mail);
        let f = self.facts_of(t, &owner);
        let risk = self.risk_for(&db, &f, mail);
        let learned = self.learned_for(&db, &f);
        let contacts = HashSet::new();
        let ctx = ValidateCtx {
            facts: &f,
            memory: &[],
            org_people: &[],
            contacts: &contacts,
            owner: &owner,
            risk: &risk,
            learned: &learned,
            source: AiChipSource::Lite,
        };
        let language = self.local_language(&db, &f);
        let s = chips::validate_lite(&lite, &ctx, crate::appdb::now_unix(), &language);
        if s.set.chips.is_empty() {
            return None;
        }
        serde_json::to_string(&serde_json::json!({ "lite": s })).ok()
    }

    // ---------------------------------------------------------------- chip drafts

    /// The chip a draft is for, from the stored set that must match `version`.
    fn chip_for(&self, db: &AppDb, thread_id: &str, version: &str, chip_id: &str, t: &ThreadDetail) -> CmdResult<(StoredChipSet, AiChip, Brief)> {
        let now_state = super::summary_version(t).0;
        // A chip painted while its set is still streaming (§2.3): planned at draft time.
        let streaming = || {
            let r = self.reply.running.lock();
            let p = r.get(thread_id)?.provisional.clone()?;
            (p.set.version == version && p.set.version == now_state && p.set.chips.iter().any(|c| c.id == chip_id)).then_some(p)
        };
        let stored = match self.stored_set(db, thread_id, Some(&now_state)) {
            Some(s) if s.set.version == version && s.set.chips.iter().any(|c| c.id == chip_id) => s,
            other => match streaming() {
                Some(p) => p,
                None => other.ok_or_else(|| err("not-found", "No suggestions for this conversation."))?,
            },
        };
        if stored.set.version != version || stored.set.version != now_state {
            return Err(err("stale", "The conversation changed since these suggestions."));
        }
        let chip = stored.set.chips.iter().find(|c| c.id == chip_id).cloned().ok_or_else(|| err("not-found", "That suggestion is gone."))?;
        let brief = stored.briefs.get(chip_id).cloned().unwrap_or_default();
        Ok((stored, chip, brief))
    }

    /// The brief this draft follows: the chip's, with his answer-each choices (`answers`) and
    /// the asks he left out (`skip`) resolved once. The draft prompt, V1, the judge and the
    /// repair all read this one, so nothing downstream can bring back a predicted answer he
    /// changed or an ask he left out.
    pub(crate) fn effective_brief(stored: &StoredChipSet, brief: &Brief, answers: Option<&[AiAskAnswer]>, skip: &[String]) -> Brief {
        let mut b = brief.clone();
        if let Some(over) = answers {
            b.answers = over
                .iter()
                .filter(|x| !skip.contains(&x.ask))
                .filter_map(|x| {
                    let a = stored.set.asks.iter().find(|a| a.id == x.ask)?;
                    let o = a.options.iter().find(|o| o.id == x.option)?;
                    Some(chips::BriefAnswer {
                        ask: a.id.clone(),
                        option: o.id.clone(),
                        quote: a.quote.clone(),
                        from: a.from.clone(),
                        option_label: o.label.clone(),
                        stance: format!("{:?}", o.stance).to_lowercase(),
                    })
                })
                .collect();
        } else {
            b.answers.retain(|a| !skip.contains(&a.ask));
        }
        b.left_out = stored.set.asks.iter().filter(|a| skip.contains(&a.id)).map(|a| a.quote.clone()).collect();
        b
    }

    /// The brief as the prompts send it (draft, judge, repair).
    fn brief_json(chip: &AiChip, b: &Brief) -> String {
        serde_json::json!({
            "decision": chip.label,
            "stance": b.stance,
            "points": b.points.iter().map(|p| serde_json::json!({ "text": p.text, "cites": p.cites, "placeholder": p.placeholder })).collect::<Vec<_>>(),
            "commitments": b.commitments,
            "answers": b.answers.iter().map(|a| serde_json::json!({ "ask": a.quote, "from": a.from, "answer": a.option_label })).collect::<Vec<_>>(),
            "left_out": b.left_out,
        })
        .to_string()
    }

    /// Build a chip draft job (blocking work: voice samples, prompt assembly; ≤ 45 ms).
    #[allow(clippy::too_many_arguments)]
    fn draft_job(
        &self,
        base: &Base,
        stored: &StoredChipSet,
        chip: &AiChip,
        brief: &Brief,
        answer: Option<(String, String)>,
        answers: Option<&[AiAskAnswer]>,
        skip: &[String],
        to: &[String],
        cc: &[String],
        ahead: bool,
        request_id: String,
        draft_id: String,
        mail: &dyn MailSource,
    ) -> CmdResult<DraftJob> {
        let p = self.provider()?;
        let model = self.model_for(p, Job::ReplyDraft, None)?;
        let verify_model = self.model_for(p, Job::Verify, None)?;
        let key = self.key_for(p)?;
        let db = self.appdb()?;
        let f = &base.f;
        // Empty lists (a preparation, the warm-up): the chip's own recipients, To and Cc both.
        let use_chip = to.is_empty() && cc.is_empty();
        let to: Vec<String> = if use_chip { chip.to.iter().map(|x| x.email.clone()).collect() } else { to.to_vec() };
        let cc: Vec<String> = if use_chip { chip.cc.iter().map(|x| x.email.clone()).collect() } else { cc.to_vec() };
        let main = to.first().cloned().unwrap_or_default();
        let card = db.contact_card_get(&f.account_id, &main.to_ascii_lowercase()).ok().flatten().filter(|c| c.n_replies >= pack::STRONG_CARD);
        let profile = Some(self.style_get(&f.account_id)?).filter(|s| !s.is_empty());
        let vh = voice_hash(profile.as_deref().unwrap_or(""));
        let (email, _) = mail.account(&f.account_id).unwrap_or_default();
        let recips = super::voice::normalize_recipients(to.iter().chain(&cc).map(String::as_str), &email, 10);
        let q = super::voice::VoiceQuery::draft(&f.account_id, &email, recips, true, Some(f.thread_id.clone()));
        let samples = mail.voice_samples(&q).unwrap_or_default();
        // The thread and memory blocks: the chips call's, byte for byte (cache reads); a lite set
        // has none, so the pack is built now and its items ground the draft like any other
        // (citations, V1, "what was sent", style examples, avoided phrases).
        let (thread_text, memory_text, memory, banned) = if stored.thread_text.is_empty() {
            let pk = pack::build(&db, f, crate::appdb::now_unix());
            (draft::thread_block(f, THREAD_TOKENS).0, pk.text, pk.items, pk.banned)
        } else {
            (stored.thread_text.clone(), stored.memory_text.clone(), stored.memory.clone(), stored.banned.clone())
        };
        let past: Vec<String> = memory.iter().filter_map(|m| m.reply.clone()).collect();
        let first = |e: &str| {
            f.roster
                .iter()
                .find(|r| r.email.eq_ignore_ascii_case(e))
                .map(|r| first_word(&r.name))
                .filter(|n| !n.is_empty())
                .unwrap_or_else(|| e.split('@').next().unwrap_or("").to_string())
        };
        let delegate = (chip.intent == AiChipIntent::Delegate).then(|| first(&main));
        let median = card.as_ref().and_then(|c| c.median_words.map(|w| ((w as f64) * c.length_bias).round().max(5.0) as u32));
        let lite = brief.lite;
        let plan = lite || stored.set.asks.len() >= 2 || chip.risk >= AiChipRisk::Med;
        let eff = Self::effective_brief(stored, brief, answers, skip);
        let bj = Self::brief_json(chip, &eff);
        let dp = prompts::DraftPrompt {
            from_name: &base.from_name,
            brief_json: &bj,
            answer: answer.as_ref().map(|(q, a)| (q.as_str(), a.as_str())),
            profile: profile.as_deref(),
            past_replies: &past,
            samples: &samples,
            greeting: card.as_ref().and_then(|c| c.greeting.as_deref()),
            signoff: card.as_ref().and_then(|c| c.signoff.as_deref()),
            language: &stored.set.language,
            median_words: median,
            banned: &banned,
            delegate_first: delegate.as_deref(),
            to: &to,
            cc: &cc,
            plan,
        };
        let instr = prompts::reply_draft_instruction(&dp);
        // The prefix is the chips call's, byte for byte (cache reads).
        let owner_first = if stored.owner_first.is_empty() { base.owner_first.clone() } else { stored.owner_first.clone() };
        let system = prompts::mail_core(&owner_first, &base.owner, &today());
        let kind = if ahead { spend::KIND_REPLY_PREPARE } else { spend::KIND_REPLY_DRAFT };
        let dpr = self.reply_request(
            p,
            &model,
            system.clone(),
            draft::user_message(&thread_text, &memory_text, &instr),
            DRAFT_MAX_TOKENS,
            0.6,
            provider::EFFORT_REPLY,
            kind,
            &f.account_id,
            None,
        );
        // The judge's request is completed once the draft exists; its prefix is the same.
        let jpr = self.reply_request(
            p,
            &verify_model,
            system,
            draft::user_message(&thread_text, &memory_text, ""),
            JUDGE_MAX_TOKENS,
            0.0,
            provider::EFFORT_VERIFY,
            spend::KIND_VERIFY,
            &f.account_id,
            Some(prompts::judge_schema()),
        );
        let mut names: Vec<String> = f.roster.iter().map(|r| first_word(&r.name)).filter(|n| n.chars().count() >= 3).collect();
        names.extend(memory.iter().filter(|m| m.kind == AiSourceKind::Org).filter_map(|m| m.label.split_whitespace().next().map(String::from)));
        names.sort();
        names.dedup();
        Ok(DraftJob {
            stored: stored.clone(),
            chip: chip.clone(),
            brief: eff,
            memory,
            facts: f.clone(),
            draft: dpr,
            judge: jpr,
            key,
            answer,
            ahead,
            names,
            recipient_first: to.first().map(|e| first(e)),
            card,
            banned,
            request_id,
            draft_id,
            voice_hash: vh,
            lite,
        })
    }

    /// `ai_reply_draft`: write the chip's email. Streams `ai:chunk` / `ai:done` (clean text), then
    /// `ai:verify` (local, then final). Attaches to a running preparation instead of sending a
    /// second request; replays a stored prepared draft with no request.
    pub fn reply_draft(self: &Arc<Self>, args: &AiReplyDraftArgs, mail: &dyn MailSource, sink: Arc<dyn AiSink>) -> CmdResult<AiReplyStarted> {
        if !self.chips_settings().enabled {
            return Err(err("chips-off", "Answer chips are turned off in Settings."));
        }
        let base = self.reply_base(&args.account_id, &args.thread_id, args.from_name.as_ref(), mail)?;
        let db = self.appdb()?;
        let (stored, chip, brief) = self.chip_for(&db, &args.thread_id, &args.version, &args.chip_id, &base.t)?;
        let p = self.provider()?;
        let skip: &[String] = args.skip_asks.as_deref().unwrap_or(&[]);
        // The question his answer is to: with answer-each choices, the one the kept value
        // option asks (§3.5), not necessarily the chip's own.
        let need = chips::question_for(&stored.set, &chip, args.answers.as_deref(), skip);
        let answer: Option<(String, String)> =
            args.answer.as_ref().map(|a| (need.as_ref().or(chip.needs.as_ref()).map(|n| n.question.clone()).unwrap_or_default(), a.value.trim().to_string()));
        let card_greeting = chip
            .to
            .first()
            .and_then(|x| db.contact_card_get(&base.f.account_id, &x.email).ok().flatten())
            .filter(|c| c.n_replies >= pack::STRONG_CARD)
            .and_then(|c| c.greeting);
        let rid = uuid::Uuid::new_v4().to_string();
        // An answer-each sheet sent back unchanged is the chip as planned: its preparation fits.
        let same_answers = |a: &[AiAskAnswer]| {
            let mut x: Vec<(String, String)> = a.iter().map(|y| (y.ask.clone(), y.option.clone())).collect();
            let mut y: Vec<(String, String)> = chip.answers.iter().map(|y| (y.ask.clone(), y.option.clone())).collect();
            x.sort();
            y.sort();
            x == y
        };
        let plain = skip.is_empty() && args.answers.as_deref().is_none_or(same_answers);
        // A preparation counts only for the thread and voice as they are now (§9.3).
        let vh_now = voice_hash(&self.style_get(&base.f.account_id).unwrap_or_default());
        let key_now = format!("{}|{vh_now}", chips_key(&super::summary_version(&base.t).0, &self.summary_language(), &base.owner));
        let wants = answer.as_ref().map(|a| a.1.to_lowercase());
        // A running preparation for this chip (same answer): attach.
        if let Some(run) = self.reply.runs.get(&args.thread_id, &args.chip_id).filter(|_| plain) {
            let same = run.lock().answer.as_ref().map(|a| a.to_lowercase()) == wants;
            if same {
                let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
                let so_far = {
                    let mut g = run.lock();
                    g.subs.push(tx);
                    g.text.clone()
                };
                let me = self.clone();
                let rid2 = rid.clone();
                let (thread_id, chip_id, draft_id) = (args.thread_id.clone(), args.chip_id.clone(), args.draft_id.clone());
                let sink2 = sink.clone();
                let key2 = key_now.clone();
                let vh_attach = vh_now.clone();
                let task = tokio::spawn(async move {
                    sink2.chunk(AiChunkEvent { request_id: rid2.clone(), delta: String::new(), reset: true });
                    if !so_far.is_empty() {
                        sink2.chunk(AiChunkEvent { request_id: rid2.clone(), delta: so_far, reset: false });
                    }
                    while let Some(Some(c)) = rx.recv().await {
                        sink2.chunk(AiChunkEvent { request_id: rid2.clone(), delta: c, reset: false });
                    }
                    me.inflight.lock().remove(&rid2);
                    // The preparation stored its result: replay done + final verify from it (only
                    // while it is for the thread and voice as they are).
                    if let Some(pd) = me.prepared_row(&thread_id, &chip_id).filter(|p| p.2 == key2 && p.1.voice_hash == vh_attach) {
                        sink2.done(AiDoneEvent { request_id: rid2.clone(), text: pd.0.clone(), usage: None, incomplete: false });
                        sink2.verify(AiVerifyEvent {
                            request_id: rid2,
                            thread_id,
                            chip_id,
                            draft_id,
                            stage: AiVerifyStage::Final,
                            verify: pd.1.verify,
                            edits: Vec::new(),
                            rewrite: None,
                        });
                    } else {
                        sink2.error(AiErrorEvent {
                            request_id: rid2,
                            code: "provider-error".into(),
                            message: "Couldn't finish · ⌘J retry".into(),
                            retry_after: None,
                        });
                    }
                });
                self.inflight.lock().insert(
                    rid.clone(),
                    Inflight {
                        abort: task.abort_handle(),
                        meter: Arc::new(Meter::new(0)),
                        rec: Recorder { db: None, kind: spend::KIND_REPLY_DRAFT, account_id: None, provider: p, model: String::new(), info: None },
                    },
                );
                return Ok(AiReplyStarted {
                    request_id: rid,
                    model: self.model_for(p, Job::ReplyDraft, None)?,
                    provider: p,
                    attached: true,
                    greeting: card_greeting,
                });
            }
        }
        // A prepared draft for this answer: replay it, no request.
        let row = self.prepared_row(&args.thread_id, &args.chip_id);
        if let Some((_, m, k)) = &row
            && (m.voice_hash != vh_now || *k != key_now)
        {
            // Written for an older message list or another voice: it dies, never shown.
            let _ = db.ai_cache_delete_prefix(&args.thread_id, &format!("{CACHE_REPLY}{}", args.chip_id));
        }
        if let Some((body, meta, _)) =
            row.filter(|(_, m, k)| plain && !m.blocked && m.answer.as_ref().map(|a| a.to_lowercase()) == wants && m.voice_hash == vh_now && *k == key_now)
        {
            let s2 = sink.clone();
            let rid2 = rid.clone();
            let (thread_id, chip_id, draft_id) = (args.thread_id.clone(), args.chip_id.clone(), args.draft_id.clone());
            tokio::spawn(async move {
                s2.chunk(AiChunkEvent { request_id: rid2.clone(), delta: body.clone(), reset: false });
                s2.done(AiDoneEvent { request_id: rid2.clone(), text: body, usage: None, incomplete: false });
                s2.verify(AiVerifyEvent {
                    request_id: rid2,
                    thread_id,
                    chip_id,
                    draft_id,
                    stage: AiVerifyStage::Final,
                    verify: meta.verify,
                    edits: Vec::new(),
                    rewrite: None,
                });
            });
            return Ok(AiReplyStarted { request_id: rid, model: meta.model, provider: meta.provider, attached: true, greeting: card_greeting });
        }
        let job = self.draft_job(
            &base,
            &stored,
            &chip,
            &brief,
            answer,
            args.answers.as_deref(),
            args.skip_asks.as_deref().unwrap_or(&[]),
            &args.to,
            &args.cc,
            false,
            rid.clone(),
            args.draft_id.clone(),
            mail,
        )?;
        if job.draft.preview.estimated_prompt_tokens as usize + DRAFT_MAX_TOKENS as usize > self.context_length(p, &job.draft.preview.model) {
            return Err(err("too-long", "This conversation is too long for the drafting model."));
        }
        let model = job.draft.preview.model.clone();
        let meter = Arc::new(Meter::new(job.draft.preview.estimated_prompt_tokens as u64));
        let rec = self.recorder(&job.draft);
        let me = self.clone();
        let (m2, s2) = (meter.clone(), sink.clone());
        let mut inflight = self.inflight.lock();
        let task = tokio::spawn(async move {
            let _ = me.run_draft(job, Some(s2), None, m2).await;
        });
        inflight.insert(rid.clone(), Inflight { abort: task.abort_handle(), meter, rec });
        drop(inflight);
        Ok(AiReplyStarted { request_id: rid, model, provider: p, attached: false, greeting: card_greeting })
    }

    /// The stored prepared draft of a chip (body, meta, version key), if any.
    fn prepared_row(&self, thread_id: &str, chip_id: &str) -> Option<(String, PreparedMeta, String)> {
        let db = self.appdb().ok()?;
        db.ai_cache_prefix_meta(thread_id, &format!("{CACHE_REPLY}{chip_id}"))
            .ok()?
            .into_iter()
            .find(|(e, _)| e.kind == format!("{CACHE_REPLY}{chip_id}"))
            .and_then(|(e, m)| Some((e.text, serde_json::from_str::<PreparedMeta>(&m?).ok()?, e.version_key)))
    }

    /// One non-streamed call (judge, repair, prepared draft): its text, usage and cost; logged.
    async fn call(&self, req: &ChatRequest, pr: &Prepared, on_delta: impl FnMut(&str)) -> Result<(String, Option<f64>), client::StreamError> {
        let rec = self.recorder(pr);
        let meter = Meter::new(pr.preview.estimated_prompt_tokens as u64);
        let r = client::stream_chat_metered(&self.http, req, on_delta, &meter).await;
        match r {
            Ok((text, usage)) => {
                let billed = usage.or_else(|| meter.partial());
                let cost = billed.as_ref().and_then(|u| spend::cost(pr.preview.provider, &pr.preview.model, u, rec.info.as_ref()).0);
                rec.record_later(billed, spend::OUTCOME_OK);
                Ok((text, cost))
            }
            Err(e) => {
                rec.record_later(e.usage.clone().or_else(|| meter.partial()), spend::OUTCOME_ERROR);
                Err(e)
            }
        }
    }

    /// The whole chip-draft pipeline: D (streamed through the filter) → V1 → V2 when it pays →
    /// R at most once → V1. Live drafts emit events on `sink`; preparations (`ahead`) feed `run`
    /// (attached picks) and come back applied.
    async fn run_draft(
        self: Arc<Self>,
        job: DraftJob,
        sink: Option<Arc<dyn AiSink>>,
        run: Option<Arc<Mutex<PrepRun>>>,
        meter: Arc<Meter>,
    ) -> Option<DraftOutcome> {
        let rid = job.request_id.clone();
        let req = self.build(&job.draft, &job.key);
        let _ = self.note_prefix(&job.facts.thread_id, &job.stored.set.version, &job.draft.preview.model);
        let rec = self.recorder(&job.draft);
        let filter = Mutex::new(StreamFilter::new());
        let forwarded = std::sync::atomic::AtomicBool::new(false);
        let mut attempt = 0;
        let (text, usage) = loop {
            let r = client::stream_chat_metered(
                &self.http,
                &req,
                |d| {
                    let out = filter.lock().push(d);
                    if !out.is_empty() {
                        forwarded.store(true, std::sync::atomic::Ordering::Relaxed);
                        if let Some(s) = &sink {
                            s.chunk(AiChunkEvent { request_id: rid.clone(), delta: out.clone(), reset: false });
                        }
                        if let Some(r) = &run {
                            prepare::feed(r, &out);
                        }
                    }
                },
                &meter,
            )
            .await;
            match r {
                Ok(x) => break x,
                Err(e) if attempt == 0 && retryable(&e.code) && !forwarded.load(std::sync::atomic::Ordering::Relaxed) => {
                    rec.record_later(e.usage.clone(), spend::OUTCOME_ERROR);
                    attempt += 1;
                    *filter.lock() = StreamFilter::new();
                    tokio::time::sleep(Duration::from_secs(e.retry_after.unwrap_or(2).min(RETRY_CAP_SECS))).await;
                }
                Err(e) => {
                    if sink.is_some() && self.inflight.lock().remove(&rid).is_none() {
                        return None; // cancelled
                    }
                    rec.record_later(e.usage.clone().or_else(|| meter.partial()), spend::OUTCOME_ERROR);
                    if let Some(s) = &sink {
                        s.error(AiErrorEvent { request_id: rid, code: e.code, message: "Couldn't finish · ⌘J retry".into(), retry_after: e.retry_after });
                    }
                    return None;
                }
            }
        };
        if sink.is_some() && self.inflight.lock().remove(&rid).is_none() {
            return None; // cancelled while finishing
        }
        let billed = usage.clone().or_else(|| meter.partial());
        let mut cost = billed.as_ref().and_then(|u| spend::cost(job.draft.preview.provider, &job.draft.preview.model, u, rec.info.as_ref()).0);
        rec.record_later(billed, spend::OUTCOME_OK);
        let _ = text;
        let (body, markers, raw) = {
            let mut f = filter.lock();
            let tail = f.finish();
            if !tail.is_empty() {
                if let Some(s) = &sink {
                    s.chunk(AiChunkEvent { request_id: rid.clone(), delta: tail.clone(), reset: false });
                }
                if let Some(r) = &run {
                    prepare::feed(r, &tail);
                }
            }
            (f.clean.clone(), f.markers.clone(), f.raw.clone())
        };
        if let Some(s) = &sink {
            s.done(AiDoneEvent { request_id: rid.clone(), text: body.clone(), usage, incomplete: meter.cut_short() });
        }
        let answer_text = job.answer.as_ref().map(|a| a.1.clone()).filter(|a| !a.is_empty());
        let vctx = VerifyCtx {
            facts: &job.facts,
            memory: &job.memory,
            answer: answer_text.as_deref(),
            brief: &job.brief,
            language: &job.stored.set.language,
            recipient_first: job.recipient_first.clone(),
            card: job.card.as_ref(),
            banned: &job.banned,
            names: job.names.clone(),
            today: crate::appdb::now_unix(),
        };
        let v1 = verify::check(&body, &markers, &vctx);
        let mut sources_used = v1.cited.clone();
        if answer_text.is_some() {
            sources_used.push("ans".into());
        }
        let local = AiVerify {
            state: if v1.flags.iter().any(|f| f.severity != AiFlagSeverity::Info) { AiVerifyState::Flags } else { AiVerifyState::Checked },
            facts_checked: v1.facts_checked,
            flags: v1.flags.clone(),
            fixed: 0,
            sources: verify::source_refs(&job.facts, &job.memory, answer_text.as_deref(), &sources_used),
            cost_usd: cost,
        };
        if let Some(s) = &sink {
            s.verify(AiVerifyEvent {
                request_id: rid.clone(),
                thread_id: job.facts.thread_id.clone(),
                chip_id: job.chip.id.clone(),
                draft_id: job.draft_id.clone(),
                stage: AiVerifyStage::Local,
                verify: local.clone(),
                edits: v1.edits.clone(),
                rewrite: None,
            });
        }
        // V2: the judge, where it pays (always for drafts written ahead).
        let words = body.split_whitespace().count();
        let mut judge_flags: Vec<AiFlag> = Vec::new();
        let mut judge_edits: Vec<AiEdit> = Vec::new();
        let mut state_unchecked = false;
        let mut judged = false;
        if verify::should_judge(&v1, job.chip.risk >= AiChipRisk::Med, job.lite, words, job.ahead) {
            let mut jp = job.judge.clone();
            let instr = prompts::reply_judge_instruction(
                &Self::brief_json(&job.chip, &job.brief),
                job.answer.as_ref().map(|(q, a)| (q.as_str(), a.as_str())),
                &raw,
                &v1.unresolved,
            );
            if let Some(last) = jp.preview.messages.last_mut() {
                last.content.push_str(&instr);
            }
            let jreq = self.build(&jp, &job.key);
            match self.call(&jreq, &jp, |_| {}).await {
                Ok((t, c)) => {
                    cost = Some(cost.unwrap_or(0.0) + c.unwrap_or(0.0));
                    match verify::parse_judge(&t) {
                        Some(out) => {
                            let (f, e) = verify::validate_judge(&out, &body, &vctx, 0);
                            judge_flags = f;
                            judge_edits = e;
                            judged = true;
                            // An ask he left out is not "missed", whatever the judge says.
                            verify::drop_left_out(&mut judge_flags, &job.brief, &v1);
                        }
                        None => state_unchecked = true,
                    }
                }
                Err(e) => {
                    log::info!("ai chips: judge failed: {}", e.code);
                    state_unchecked = true;
                }
            }
        }
        // R: repair at most once, when the judge's issues call for it.
        let mut rewrite: Option<String> = None;
        let mut final_v1: V1 = v1.clone();
        if verify::needs_repair(&judge_flags) {
            let mut rp = job.draft.clone();
            let issues: Vec<String> = judge_flags.iter().map(|f| format!("{:?} ({:?}): \"{}\" {}", f.kind, f.severity, f.text, f.note)).collect();
            let instr = prompts::reply_repair_instruction(&Self::brief_json(&job.chip, &job.brief), &raw, &issues);
            if let Some(last) = rp.preview.messages.last_mut() {
                // Same prefix (thread + memory), the repair instruction instead of the draft's.
                let cut = job.draft.cache_user_second.unwrap_or(0).min(last.content.len());
                last.content.truncate(cut);
                last.content.push_str(&instr);
            }
            rp.temperature = 0.3;
            let rreq = self.build(&rp, &job.key);
            if let Ok((t, c)) = self.call(&rreq, &rp, |_| {}).await {
                cost = Some(cost.unwrap_or(0.0) + c.unwrap_or(0.0));
                let f = draft::filter_all(&t);
                let v1b = verify::check(&f.clean, &f.markers, &vctx);
                // Worse than the draft it replaces: discarded.
                if !f.clean.trim().is_empty() && v1b.high() <= v1.high() {
                    rewrite = Some(f.clean.clone());
                    final_v1 = v1b;
                    judge_flags.retain(|x| !matches!(x.kind, AiFlagKind::MissedAsk));
                    judge_edits.retain(|e| f.clean.contains(&e.find));
                }
            }
        }
        let mut body_out = rewrite.clone().unwrap_or_else(|| body.clone());
        // V1's missed-ask and language flags are candidates the judge settles (§8.1).
        let mut flags: Vec<AiFlag> = verify::settle(final_v1.flags.clone(), &judge_flags, judged);
        flags.extend(judge_flags.iter().cloned());
        let mut fixed = 0;
        if job.ahead {
            // Written ahead: edits are applied before it is stored; what remains is listed.
            let mut edits = final_v1.edits.clone();
            edits.extend(judge_edits.iter().cloned());
            let (b2, n) = verify::apply_edits(&body_out, &edits);
            body_out = b2;
            fixed = n;
            let again = verify::check(&body_out, &[], &vctx);
            flags = verify::settle(again.flags, &judge_flags, judged);
            flags.extend(judge_flags.into_iter().filter(|f| f.fix.is_none() && body_out.contains(&f.text)));
        }
        let blocked = flags.iter().any(|f| f.severity == AiFlagSeverity::High && f.kind != AiFlagKind::Placeholder);
        let fin = AiVerify {
            state: if state_unchecked {
                AiVerifyState::Unchecked
            } else if flags.iter().any(|f| f.severity != AiFlagSeverity::Info) {
                AiVerifyState::Flags
            } else {
                AiVerifyState::Checked
            },
            facts_checked: final_v1.facts_checked,
            flags,
            fixed,
            sources: local.sources.clone(),
            cost_usd: cost,
        };
        if let Some(s) = &sink {
            s.verify(AiVerifyEvent {
                request_id: rid,
                thread_id: job.facts.thread_id.clone(),
                chip_id: job.chip.id.clone(),
                draft_id: job.draft_id.clone(),
                stage: AiVerifyStage::Final,
                verify: fin.clone(),
                edits: judge_edits,
                rewrite: rewrite.clone(),
            });
        }
        Some(DraftOutcome { body: body_out, verify: fin, cost, model: job.draft.preview.model.clone(), provider: job.draft.preview.provider, blocked })
    }

    // ---------------------------------------------------------------- preparation (§9)

    /// Prepare the eligible chips of a fresh set in the background, store them, re-emit the set.
    #[allow(clippy::too_many_arguments)]
    async fn prepare_set(
        self: Arc<Self>,
        stored: StoredChipSet,
        base: Base,
        version_key: String,
        risk: RiskFlags,
        sink: Arc<dyn AiSink>,
        mail: Arc<dyn MailSource>,
        auto: bool,
    ) {
        let Ok(db) = self.appdb() else { return };
        let threshold = learn::prepare_threshold(&db);
        let account_on = self.account_enabled(&base.f.account_id).unwrap_or(false);
        let mut plans: Vec<(AiChip, PrepareWith)> = Vec::new();
        for slot in 0..2 {
            let Some(c) = stored.set.chips.get(slot) else { break };
            let usual = c.needs.as_ref().and_then(|n| {
                let hist: Vec<String> = db
                    .chip_events(&["answered"], 0, 400)
                    .unwrap_or_default()
                    .into_iter()
                    .filter(|e| e.slot.as_deref() == Some(chips::canon_slot(n.kind, &n.slot, &n.question).as_str()) && e.counterpart == stored.counterpart)
                    .filter_map(|e| e.answer)
                    .collect();
                prepare::answer_prior(&hist)
            });
            let w = prepare::eligible(&stored.set, slot, threshold, &risk, account_on, !auto || slot == 0, usual.as_ref());
            if w != PrepareWith::No {
                plans.push((c.clone(), w));
            }
        }
        if plans.is_empty() {
            return;
        }
        for (chip, with) in plans {
            let brief = stored.briefs.get(&chip.id).cloned().unwrap_or_default();
            let answer = match &with {
                PrepareWith::Answer(a) => Some((chip.needs.as_ref().map(|n| n.question.clone()).unwrap_or_default(), a.clone())),
                _ => None,
            };
            let Some(run) = self.reply.runs.start(&base.f.thread_id, &chip.id, answer.as_ref().map(|a| a.1.clone())) else { continue };
            let job = match self.draft_job_with(&base, &stored, &chip, &brief, answer.clone(), mail.as_ref()) {
                Ok(j) => j,
                Err(e) => {
                    log::info!("ai chips: not prepared: {}", e.code);
                    self.reply.runs.finish(&base.f.thread_id, &chip.id);
                    continue;
                }
            };
            let meter = Arc::new(Meter::new(job.draft.preview.estimated_prompt_tokens as u64));
            let vh = job.voice_hash.clone();
            let out = self.clone().run_draft(job, None, Some(run.clone()), meter).await;
            // Stored only while the set is still the thread's: a message that arrived meanwhile
            // kills the preparation (its plan never saw that message), and the rest are not run.
            let fresh_state = mail.thread(&base.f.thread_id).ok().flatten().map(|t| super::summary_version(&t).0);
            let still = fresh_state.as_deref().is_none_or(|st| st == stored.set.version)
                && self.stored_set(&db, &base.f.thread_id, Some(&stored.set.version)).is_some_and(|s| s.set.version == stored.set.version);
            if !still {
                self.reply.runs.finish(&base.f.thread_id, &chip.id);
                break;
            }
            if let Some(o) = out {
                {
                    let meta = PreparedMeta {
                        verify: o.verify.clone(),
                        answer: answer.as_ref().map(|a| a.1.clone()),
                        voice_hash: vh.clone(),
                        cost_usd: o.cost,
                        model: o.model.clone(),
                        provider: o.provider,
                        blocked: o.blocked,
                    };
                    let e = AiCacheEntry {
                        thread_id: base.f.thread_id.clone(),
                        kind: format!("{CACHE_REPLY}{}", chip.id),
                        provider: o.provider.id().into(),
                        model: o.model.clone(),
                        version_key: format!("{version_key}|{vh}"),
                        text: o.body.clone(),
                        message_count: base.f.msgs.len() as u32,
                        created_at: crate::appdb::now_unix(),
                        action: None,
                    };
                    let _ = db.ai_cache_put_meta(&e, serde_json::to_string(&meta).ok().as_deref());
                    let _ = db.chip_event_add(&ChipEventRow {
                        at: crate::appdb::now_unix(),
                        account_id: base.f.account_id.clone(),
                        thread_id: base.f.thread_id.clone(),
                        version: stored.set.version.clone(),
                        kind: "prepared".into(),
                        chip_id: Some(chip.id.clone()),
                        intent: Some(chips::intent_id(chip.intent).into()),
                        p: o.cost,
                        ..Default::default()
                    });
                }
            }
            self.reply.runs.finish(&base.f.thread_id, &chip.id);
        }
        // Re-emit the set with `prepared` attached, dressed against the thread as it is now.
        let fresh = mail.thread(&base.f.thread_id).ok().flatten().unwrap_or_else(|| base.t.clone());
        if let Some(s) = self.stored_set(&db, &base.f.thread_id, Some(&super::summary_version(&fresh).0)) {
            let set = self.dress(&db, s, &fresh, &base.owner);
            sink.chips(AiChipsEvent { request_id: None, thread_id: base.f.thread_id.clone(), chips: set });
        }
    }

    fn draft_job_with(
        &self,
        base: &Base,
        stored: &StoredChipSet,
        chip: &AiChip,
        brief: &Brief,
        answer: Option<(String, String)>,
        mail: &dyn MailSource,
    ) -> CmdResult<DraftJob> {
        self.draft_job(base, stored, chip, brief, answer, None, &[], &[], &[], true, uuid::Uuid::new_v4().to_string(), String::new(), mail)
    }

    // ---------------------------------------------------------------- warm-up (§9.4)

    /// `ai_reply_warm`: the question card opened. On the Claude API, send the draft's cached
    /// prefix with `max_tokens: 1` (skipped when one ran in the last 4 minutes). Best effort.
    pub fn reply_warm(self: &Arc<Self>, account_id: &str, thread_id: &str, version: &str, chip_id: &str, mail: &dyn MailSource) {
        let Ok(p) = self.provider() else { return };
        if p != Provider::Anthropic || !self.chips_settings().enabled {
            return;
        }
        let Ok(model) = self.model_for(p, Job::ReplyDraft, None) else { return };
        if !self.note_prefix(thread_id, version, &model) {
            return;
        }
        let Ok(base) = self.reply_base(account_id, thread_id, None, mail) else { return };
        let Ok(db) = self.appdb() else { return };
        let Ok((stored, chip, brief)) = self.chip_for(&db, thread_id, version, chip_id, &base.t) else { return };
        let Ok(mut job) = self.draft_job(&base, &stored, &chip, &brief, None, None, &[], &[], &[], false, String::new(), String::new(), mail) else { return };
        // Only the prefix: thread + memory, one output token.
        if let Some(last) = job.draft.preview.messages.last_mut() {
            let cut = job.draft.cache_user_second.unwrap_or(last.content.len()).min(last.content.len());
            last.content.truncate(cut);
            last.content.push_str("Reply with OK.");
        }
        // Both breakpoints stay (the second sits at the end of `<memory>`, before the suffix):
        // the draft that follows reads thread and memory from the cache.
        job.draft.preview.max_tokens = 1;
        let me = self.clone();
        tokio::spawn(async move {
            let req = me.build(&job.draft, &job.key);
            let _ = me.call(&req, &job.draft, |_| {}).await;
        });
    }

    /// A request with this thread's prefix (thread + memory of `version`) goes to `model` now.
    /// False when one went in the last [`WARM_SKIP_SECS`] (the provider still has it cached).
    fn note_prefix(&self, thread_id: &str, version: &str, model: &str) -> bool {
        let k = format!("{thread_id}|{version}|{model}");
        let now = crate::appdb::now_unix();
        let mut w = self.reply.warmed.lock();
        w.retain(|_, t| now - *t < WARM_SKIP_SECS);
        if w.contains_key(&k) {
            return false;
        }
        w.insert(k, now);
        true
    }

    // ---------------------------------------------------------------- feedback, kept drafts, local chips

    /// `ai_reply_feedback` (local only; ignored with learning off).
    pub fn reply_feedback(&self, ev: &AiReplyEvent) -> CmdResult<()> {
        if !self.chips_settings().learn {
            return Ok(());
        }
        let db = self.appdb()?;
        let stored = self.stored_set(&db, &ev.thread_id, None).filter(|s| s.set.version == ev.version).or_else(|| self.stored_set(&db, &ev.thread_id, Some(&ev.version)));
        let now = crate::appdb::now_unix();
        let ctx_row = |kind: &str| ChipEventRow {
            at: now,
            account_id: ev.account_id.clone(),
            thread_id: ev.thread_id.clone(),
            version: ev.version.clone(),
            kind: kind.into(),
            counterpart: stored.as_ref().and_then(|s| s.counterpart.clone()),
            domain: stored.as_ref().and_then(|s| s.counterpart.as_deref().map(facts::domain_of)),
            thread_kind: stored.as_ref().map(|s| s.thread_kind.clone()),
            header_role: stored.as_ref().map(|s| s.header_role.clone()),
            source: stored.as_ref().map(|s| format!("{:?}", s.set.source).to_lowercase()),
            n_shown: stored.as_ref().map(|s| s.set.chips.len() as u32),
            ..Default::default()
        };
        let chip = |id: &Option<String>| stored.as_ref().and_then(|s| s.set.chips.iter().find(|c| Some(&c.id) == id.as_ref()).cloned());
        let ce = |e: crate::appdb::AppDbError| err("internal", format!("chips: {e}"));
        match ev.kind {
            AiReplyEventKind::Shown => {
                let Some(s) = &stored else { return Ok(()) };
                for (i, c) in s.set.chips.iter().enumerate() {
                    let mut r = ctx_row("shown");
                    r.chip_id = Some(c.id.clone());
                    r.intent = Some(chips::intent_id(c.intent).into());
                    r.rank = Some(i as u32 + 1);
                    r.p = Some(s.scores.get(&c.id).copied().unwrap_or(c.p));
                    db.chip_event_add(&r).map_err(ce)?;
                }
            }
            AiReplyEventKind::Picked => {
                let mut r = ctx_row("picked");
                r.chip_id = ev.chip_id.clone();
                r.intent = chip(&ev.chip_id).map(|c| chips::intent_id(c.intent).to_string());
                r.rank = ev.rank;
                r.prepared_hit = ev.prepared_hit;
                db.chip_event_add(&r).map_err(ce)?;
            }
            AiReplyEventKind::Answered => {
                let mut r = ctx_row("answered");
                r.chip_id = ev.chip_id.clone();
                // Remembered under the canonical slot (kind + noun), so the next call's
                // differently worded slot still finds his earlier answers.
                let c = chip(&ev.chip_id);
                let need = c.as_ref().and_then(|c| c.needs.as_ref());
                r.slot = match need {
                    Some(n) => Some(chips::canon_slot(n.kind, ev.slot.as_deref().unwrap_or(&n.slot), &n.question)),
                    None => ev.slot.clone(),
                };
                r.answer = ev.answer.clone().map(|a| a.chars().take(200).collect());
                db.chip_event_add(&r).map_err(ce)?;
            }
            AiReplyEventKind::Other | AiReplyEventKind::RepliedPlain | AiReplyEventKind::Discarded => {
                let kind = match ev.kind {
                    AiReplyEventKind::Other => "other",
                    AiReplyEventKind::RepliedPlain => "repliedPlain",
                    _ => "discarded",
                };
                let mut r = ctx_row(kind);
                r.chip_id = ev.chip_id.clone();
                db.chip_event_add(&r).map_err(ce)?;
            }
            AiReplyEventKind::Sent => {
                let draft_text = ev.draft_text.clone().unwrap_or_default();
                let sent_text = ev.sent_text.clone().unwrap_or_default();
                let c = chip(&ev.chip_id);
                let intent = c.as_ref().map(|c| chips::intent_id(c.intent).to_string());
                let ratio = learn::learn_from_sent(
                    &db,
                    &ev.account_id,
                    stored.as_ref().and_then(|s| s.counterpart.as_deref()),
                    intent.as_deref(),
                    &draft_text,
                    &sent_text,
                    now,
                );
                let mut r = ctx_row("sent");
                r.chip_id = ev.chip_id.clone();
                r.intent = intent;
                r.draft_text = Some(draft_text.chars().take(4_000).collect());
                r.sent_text = Some(sent_text.chars().take(4_000).collect());
                r.edit_ratio = Some(ratio);
                r.ms_pick_to_send = ev.ms_pick_to_send.map(|m| m as i64);
                db.chip_event_add(&r).map_err(ce)?;
                learn::adapt_threshold(&db);
                // His own reply: prepared drafts for the thread die.
                let _ = db.ai_cache_delete_prefix(&ev.thread_id, CACHE_REPLY);
                let _ = db.chip_events_strip_text(now - learn::RETAIN_DAYS * 86_400);
            }
        }
        Ok(())
    }

    /// A background chips call failed: its place in the day's allowance comes back.
    fn refund_auto_chips(&self, key: &str) {
        let Ok(db) = self.appdb() else { return };
        let used: u32 = db.reply_state_get(key).ok().flatten().and_then(|v| v.parse().ok()).unwrap_or(0);
        if used > 0 {
            let _ = db.reply_state_set(key, &(used - 1).to_string());
        }
    }

    /// A chips call for the thread failed: local chips may stand in for a while (§6.7, §18).
    pub fn note_chips_failed(&self, thread_id: &str) {
        if let Ok(db) = self.appdb() {
            let now = crate::appdb::now_unix();
            let _ = db.reply_state_prune_before(CHIPS_FAILED, now - CHIPS_FAILED_TTL);
            let _ = db.reply_state_set(&format!("{CHIPS_FAILED}{thread_id}"), &now.to_string());
        }
    }

    /// `ai_reply_keep`: remember (or with None forget) the composer draft a chip wrote.
    pub fn reply_keep(&self, thread_id: &str, version: &str, chip_id: &str, draft_id: Option<&str>) -> CmdResult<()> {
        let db = self.appdb()?;
        let k = format!("kept:{thread_id}:{chip_id}");
        // Kept drafts of an older version of this thread are dead links: dropped on write.
        for (key, v) in db.reply_state_prefix(&format!("kept:{thread_id}:")).unwrap_or_default() {
            if serde_json::from_str::<(String, String)>(&v).is_ok_and(|(ver, _)| ver != version) {
                let _ = db.reply_state_delete_prefix(&key);
            }
        }
        let r = match draft_id {
            Some(id) => db.reply_state_set(&k, &serde_json::to_string(&(version, id)).unwrap_or_default()),
            None => db.reply_state_delete_prefix(&k).map(|_| ()),
        };
        r.map_err(|e| err("internal", format!("chips: {e}")))
    }

    /// `ai_reply_local` (§6.7): offline / no-key fallback. Up to 2 chips from his own past replies
    /// to this counterpart when ≥ 2 of them fall in one intent cluster; never network.
    pub fn reply_local(&self, thread_id: &str, mail: &dyn MailSource) -> CmdResult<Option<AiChipSet>> {
        let Some(t) = mail.thread(thread_id).map_err(CmdError::from)? else { return Ok(None) };
        if !self.chips_settings().enabled || !self.account_enabled(&t.account_id)? {
            return Ok(None);
        }
        let db = self.appdb()?;
        // Offline fallback only (§6.7): no key for the provider, or this thread's chips call
        // failed recently (provider down, offline, unusable reply). The UI asks whenever a card
        // shows without chips; with a working provider the answer is None.
        let no_key = self.key(self.provider()?)?.is_none();
        let failed = db
            .reply_state_get(&format!("{CHIPS_FAILED}{thread_id}"))
            .ok()
            .flatten()
            .and_then(|v| v.parse::<i64>().ok())
            .is_some_and(|at| crate::appdb::now_unix() - at < CHIPS_FAILED_TTL);
        if !no_key && !failed {
            return Ok(None);
        }
        let owner = self.owner(mail);
        let f = self.facts_of(&t, &owner);
        if !(f.owner_role == facts::HeaderRole::To || f.named_owner) || f.sent_last {
            return Ok(None);
        }
        let Some(cp) = f.counterpart.as_ref().map(|p| p.email.to_ascii_lowercase()) else { return Ok(None) };
        let pairs = db.reply_pairs_with(&f.account_id, Some(&cp), None, 40).unwrap_or_default();
        let mut by: BTreeMap<&'static str, Vec<&crate::appdb::ReplyPair>> = BTreeMap::new();
        for p in &pairs {
            by.entry(intent::family(&p.intent)).or_default().push(p);
        }
        let mut clusters: Vec<(&'static str, Vec<&crate::appdb::ReplyPair>)> = by.into_iter().filter(|(_, v)| v.len() >= 2).collect();
        clusters.sort_by_key(|c| std::cmp::Reverse(c.1.len()));
        let card = db.contact_card_get(&f.account_id, &cp).ok().flatten();
        let mut out: Vec<AiChip> = Vec::new();
        for (fam, v) in clusters.into_iter().take(2) {
            let newest = v[0];
            let mut body = newest.out_text.clone();
            // Adapt the greeting from the card.
            if let Some(g) = card.as_ref().and_then(|c| c.greeting.as_deref())
                && let Some(first) = body.lines().next().filter(|l| l.trim_end().ends_with(',') && l.split_whitespace().count() <= 4)
            {
                body = format!("{g}{}", &body[first.len()..]);
            }
            let words: String =
                newest.out_text.lines().find(|l| !(l.trim_end().ends_with(',') && l.split_whitespace().count() <= 4)).unwrap_or(&newest.out_text).to_string();
            let label = chips::clip_words(&chips::clean_text(&words), chips::LABEL_MAX);
            if label.is_empty() || chips::is_generic(&label) {
                continue;
            }
            let intent = chips::parse_intent(fam);
            out.push(AiChip {
                id: chips::chip_id(intent, &label, &[]),
                label,
                intent,
                p: v.len() as f64 / pairs.len().max(1) as f64,
                mode: AiChipMode::Reply,
                to: vec![AiChipPerson {
                    email: cp.clone(),
                    name: f.counterpart.as_ref().and_then(|p| p.name.clone()).unwrap_or_default(),
                    external: facts::is_external(&cp, &f.org_domains),
                }],
                cc: vec![],
                gist: "From your earlier reply".into(),
                why: Some(format!("you replied like this {} times", v.len())),
                answers: vec![],
                needs: None,
                combine: false,
                risk: AiChipRisk::Low,
                prepared: Some(AiPreparedDraft {
                    body,
                    verify: AiVerify { state: AiVerifyState::Unchecked, facts_checked: 0, flags: vec![], fixed: 0, sources: vec![], cost_usd: None },
                    answer: None,
                    model: "local".into(),
                    provider: self.provider().unwrap_or_default(),
                    created_at: newest.sent_at,
                }),
                draft_id: None,
            });
        }
        if out.is_empty() {
            return Ok(None);
        }
        Ok(Some(AiChipSet {
            thread_id: t.id.clone(),
            account_id: t.account_id.clone(),
            version: f.version.clone(),
            source: AiChipSource::Local,
            current: true,
            newer_messages: 0,
            quiet: None,
            language: self.local_language(&db, &f),
            asks: vec![],
            chips: out,
            risk_note: None,
            provider: None,
            model: None,
            created_at: crate::appdb::now_unix(),
            cost_usd: None,
        }))
    }

    // ---------------------------------------------------------------- Settings

    /// `ai_reply_memory_status`.
    pub fn reply_memory_status(&self, mail: &dyn MailSource) -> CmdResult<AiReplyMemoryStatus> {
        let db = self.appdb()?;
        let cfg = self.chips_settings();
        let c = db.reply_memory_counts().map_err(|e| err("internal", e.to_string()))?;
        let accounts: Vec<String> = mail.account_ids().into_iter().filter(|a| self.account_enabled(a).unwrap_or(false)).collect();
        let built = memory::built_at(&db, &accounts);
        let shown = db.chip_events(&["shown"], 0, 5_000).unwrap_or_default();
        let picked = db.chip_events(&["picked"], 0, 5_000).unwrap_or_default();
        let sets: HashSet<(String, String)> = shown.iter().map(|e| (e.thread_id.clone(), e.version.clone())).collect();
        let top1 = picked.iter().filter(|e| e.rank == Some(1)).count();
        let sent = db.chip_events(&["sent"], 0, 5_000).unwrap_or_default();
        let unedited = sent.iter().filter(|e| e.edit_ratio.is_some_and(|r| r < 0.15)).count();
        let prepared = db.chip_events(&["prepared"], 0, 5_000).unwrap_or_default();
        let used = picked.iter().filter(|e| e.prepared_hit == Some(true)).count();
        let spend = db.ai_spend(0, 0, crate::appdb::now_unix()).ok();
        let reply_cost: Option<f64> = spend
            .as_ref()
            .map(|s| s.by_feature.iter().filter(|r| matches!(r.key.as_str(), "chips" | "reply-draft" | "reply-prepare" | "verify")).map(|r| r.cost_usd).sum());
        Ok(AiReplyMemoryStatus {
            state: if !cfg.enabled {
                AiMemoryState::Off
            } else if built.is_some() {
                AiMemoryState::Ready
            } else {
                AiMemoryState::Building
            },
            pairs: c.pairs,
            contacts: c.contacts,
            facts: c.facts,
            events: c.events,
            built_at: built,
            top1_pick_rate: (!sets.is_empty()).then(|| top1 as f64 / sets.len() as f64),
            sent_unedited: (!sent.is_empty()).then(|| unedited as f64 / sent.len() as f64),
            cost_per_sent_usd: reply_cost.filter(|_| !sent.is_empty()).map(|c| c / sent.len() as f64),
            prepared_used: used as u32,
            prepared_unused: prepared.len().saturating_sub(used) as u32,
            avoided: learn::avoided(&db).into_iter().filter_map(|l| Some(AiLearnedPhrase { id: l.id, phrase: l.draft_span? })).collect(),
            proposed_notes: learn::proposed_notes(&db).into_iter().filter_map(|l| Some(AiLearnedNote { id: l.id, note: l.draft_span? })).collect(),
        })
    }

    pub fn reply_memory_rebuild(&self) -> CmdResult<()> {
        self.appdb()?.reply_memory_clear().map_err(|e| err("internal", e.to_string()))
    }

    pub fn reply_memory_forget(&self) -> CmdResult<()> {
        let db = self.appdb()?;
        db.reply_forget_learned().map_err(|e| err("internal", e.to_string()))?;
        // Cards again from his replies alone (greetings and sign-offs he corrected were lessons).
        for (acct, addr, name) in db.contact_card_all().unwrap_or_default() {
            memory::cards::rebuild(&db, &acct, &addr, name.as_deref());
        }
        Ok(())
    }

    /// `ai_reply_lesson_set`: remove an avoided phrase; accept a proposed note (appended to the
    /// account's writing-style profile).
    pub fn reply_lesson_set(&self, id: i64, state: AiLessonState) -> CmdResult<()> {
        let db = self.appdb()?;
        let l = db.edit_lesson_get(id).map_err(|e| err("internal", e.to_string()))?.ok_or_else(|| err("not-found", "That item is gone."))?;
        let s = match state {
            AiLessonState::Active => "active",
            AiLessonState::Removed => "removed",
            AiLessonState::Accepted => "accepted",
        };
        if state == AiLessonState::Accepted && l.kind == "note" {
            let note = l.draft_span.clone().unwrap_or_default();
            let cur = self.style_get(&l.account_id)?;
            if !cur.contains(&note) {
                let next = if cur.trim().is_empty() { format!("- {note}") } else { format!("{}\n- {note}", cur.trim_end()) };
                self.style_set(&l.account_id, &next)?;
            }
        }
        db.edit_lesson_set_state(id, s).map_err(|e| err("internal", e.to_string()))?;
        Ok(())
    }
}
