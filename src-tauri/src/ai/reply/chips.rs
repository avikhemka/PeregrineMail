//! Chips: the wire shape the model returns (§7.3), a tolerant parser, and the deterministic local
//! validation and post-processing of §7.4 (no retries on the hot path; ≤ 3 ms for a 4-chip,
//! 5-ask set). The model proposes; this module decides what is shown: labels cleaned, recipients
//! restricted to addresses that appear in headers / the org list / contacts, asks checked
//! against their quoted message, citations resolved, uncited entities turned into the question
//! or a placeholder, stance diversity enforced, local risk applied, ranked by his own history,
//! ids made stable and the order frozen.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::OnceLock;

use regex::Regex;
use serde::{Deserialize, Deserializer, Serialize};
use sha2::{Digest, Sha256};

use super::claims::{self, ClaimKind, Ctx};
use super::facts::{self, ThreadFacts};
use super::pack::MemItem;
use super::risk::RiskFlags;
use crate::ai::action::Owner;
use crate::types::{
    AiAsk, AiAskAnswer, AiAskKind, AiAskOption, AiChip, AiChipIntent, AiChipMode, AiChipNeed, AiChipPerson, AiChipQuiet, AiChipRisk, AiChipSet, AiChipSource,
    AiNeedKind, AiNeedOption, AiSourceKind, AiSourceRef, AiStance,
};

pub const MAX_CHIPS: usize = 4;
pub const MAX_ASKS: usize = 5;
pub const MAX_OPTIONS: usize = 4;
pub const LABEL_MAX: usize = 32;
pub const QUESTION_MAX: usize = 60;
pub const QUIET_P: f64 = 0.6;

// ------------------------------------------------------------------ wire (model output)

fn lenient_f64<'de, D: Deserializer<'de>>(d: D) -> Result<f64, D::Error> {
    let v = serde_json::Value::deserialize(d)?;
    Ok(match v {
        serde_json::Value::Number(n) => n.as_f64().unwrap_or(0.0),
        serde_json::Value::String(s) => s.trim().trim_end_matches('%').parse::<f64>().map(|x| if x > 1.0 { x / 100.0 } else { x }).unwrap_or(0.0),
        _ => 0.0,
    })
}

fn lenient_string<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    let v = serde_json::Value::deserialize(d)?;
    Ok(match v {
        serde_json::Value::String(s) => s,
        serde_json::Value::Null => String::new(),
        other => other.to_string(),
    })
}

fn lenient_strings<'de, D: Deserializer<'de>>(d: D) -> Result<Vec<String>, D::Error> {
    let v = serde_json::Value::deserialize(d)?;
    Ok(match v {
        serde_json::Value::Array(a) => a.into_iter().filter_map(|x| x.as_str().map(String::from)).collect(),
        serde_json::Value::String(s) if !s.trim().is_empty() => vec![s],
        _ => Vec::new(),
    })
}

/// `needs` may come as null, an object, or (a model that ignores "exactly one") an array: the
/// first wins (§7.4 step 6: "two questions → one").
fn lenient_needs<'de, D: Deserializer<'de>>(d: D) -> Result<Option<WireNeeds>, D::Error> {
    let v = serde_json::Value::deserialize(d)?;
    let first = match v {
        serde_json::Value::Array(a) => a.into_iter().next(),
        serde_json::Value::Object(_) => Some(v),
        _ => None,
    };
    Ok(first.and_then(|x| serde_json::from_value(x).ok()))
}

#[derive(Debug, Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct WireNoReply {
    #[serde(deserialize_with = "lenient_f64")]
    pub p: f64,
    #[serde(deserialize_with = "lenient_string")]
    pub why: String,
}

#[derive(Debug, Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct WireOption {
    #[serde(deserialize_with = "lenient_string")]
    pub id: String,
    #[serde(deserialize_with = "lenient_string")]
    pub label: String,
    #[serde(deserialize_with = "lenient_string")]
    pub stance: String,
}

#[derive(Debug, Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct WireAsk {
    #[serde(deserialize_with = "lenient_string")]
    pub id: String,
    #[serde(deserialize_with = "lenient_string")]
    pub from: String,
    #[serde(deserialize_with = "lenient_string")]
    pub quote: String,
    #[serde(deserialize_with = "lenient_string")]
    pub kind: String,
    #[serde(deserialize_with = "lenient_string")]
    pub msg: String,
    pub due: Option<String>,
    pub options: Vec<WireOption>,
    #[serde(deserialize_with = "lenient_string")]
    pub predicted: String,
}

#[derive(Debug, Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct WireAnswer {
    #[serde(deserialize_with = "lenient_string")]
    pub ask: String,
    #[serde(deserialize_with = "lenient_string")]
    pub option: String,
}

#[derive(Debug, Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct WirePoint {
    #[serde(deserialize_with = "lenient_string")]
    pub text: String,
    #[serde(deserialize_with = "lenient_strings")]
    pub cites: Vec<String>,
}

#[derive(Debug, Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct WireBrief {
    #[serde(deserialize_with = "lenient_string")]
    pub stance: String,
    pub points: Vec<WirePoint>,
    #[serde(deserialize_with = "lenient_strings")]
    pub commitments: Vec<String>,
}

#[derive(Debug, Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct WireNeedOpt {
    #[serde(deserialize_with = "lenient_string")]
    pub value: String,
    #[serde(deserialize_with = "lenient_string")]
    pub cite: String,
}

#[derive(Debug, Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct WireNeeds {
    #[serde(deserialize_with = "lenient_string")]
    pub question: String,
    #[serde(deserialize_with = "lenient_string")]
    pub kind: String,
    #[serde(deserialize_with = "lenient_string")]
    pub slot: String,
    pub options: Vec<WireNeedOpt>,
}

#[derive(Debug, Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct WireChip {
    #[serde(deserialize_with = "lenient_string")]
    pub label: String,
    #[serde(deserialize_with = "lenient_string")]
    pub intent: String,
    #[serde(deserialize_with = "lenient_f64")]
    pub p: f64,
    #[serde(deserialize_with = "lenient_string")]
    pub mode: String,
    #[serde(deserialize_with = "lenient_strings")]
    pub to: Vec<String>,
    #[serde(deserialize_with = "lenient_strings")]
    pub add_cc: Vec<String>,
    #[serde(deserialize_with = "lenient_strings")]
    pub drop_cc: Vec<String>,
    pub answers: Vec<WireAnswer>,
    pub brief: WireBrief,
    #[serde(deserialize_with = "lenient_needs")]
    pub needs: Option<WireNeeds>,
    #[serde(deserialize_with = "lenient_string")]
    pub risk: String,
}

/// Heads-first reply shape (docs/ai-speed-and-cost.md §2.3): what he looks at, first in the
/// reply, so a chip can be painted as soon as its ~40 tokens have arrived.
#[derive(Debug, Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct WireHead {
    #[serde(deserialize_with = "lenient_string")]
    pub label: String,
    #[serde(deserialize_with = "lenient_string")]
    pub intent: String,
    #[serde(deserialize_with = "lenient_f64")]
    pub p: f64,
    #[serde(deserialize_with = "lenient_string")]
    pub mode: String,
    /// The kind of the one question this chip will ask ("none" when it asks nothing).
    #[serde(deserialize_with = "lenient_string")]
    pub needs_kind: String,
}

/// The plan of `heads[i]`, last in the reply.
#[derive(Debug, Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct WirePlan {
    #[serde(deserialize_with = "lenient_strings")]
    pub to: Vec<String>,
    #[serde(deserialize_with = "lenient_strings")]
    pub add_cc: Vec<String>,
    #[serde(deserialize_with = "lenient_strings")]
    pub drop_cc: Vec<String>,
    pub answers: Vec<WireAnswer>,
    pub brief: WireBrief,
    #[serde(deserialize_with = "lenient_needs")]
    pub needs: Option<WireNeeds>,
    #[serde(deserialize_with = "lenient_string")]
    pub risk: String,
}

impl WireChip {
    /// `heads[i]` joined with `plans[i]` (a missing plan: the head alone).
    pub fn join(h: &WireHead, p: Option<&WirePlan>) -> Self {
        let p = p.cloned().unwrap_or_default();
        WireChip {
            label: h.label.clone(),
            intent: h.intent.clone(),
            p: h.p,
            mode: h.mode.clone(),
            to: p.to,
            add_cc: p.add_cc,
            drop_cc: p.drop_cc,
            answers: p.answers,
            brief: p.brief,
            needs: p.needs,
            risk: p.risk,
        }
    }
}

/// The chips call's reply. The current shape is heads-first (`heads`, `language`, `no_reply`,
/// `asks`, `plans`); sets recorded in the older one-array shape (`chips`) still parse. After
/// [`parse`], `chips` always holds the joined chips.
#[derive(Debug, Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct WireSet {
    /// How many asks are open (written before the heads so the model counts them before it
    /// picks the chips; not used locally, any JSON value is accepted).
    pub n_asks: serde_json::Value,
    pub heads: Vec<WireHead>,
    #[serde(deserialize_with = "lenient_string")]
    pub language: String,
    pub no_reply: WireNoReply,
    pub asks: Vec<WireAsk>,
    pub plans: Vec<WirePlan>,
    pub chips: Vec<WireChip>,
}

impl WireSet {
    fn joined(mut self) -> Self {
        if self.chips.is_empty() && !self.heads.is_empty() {
            self.chips = self.heads.iter().enumerate().map(|(i, h)| WireChip::join(h, self.plans.get(i))).collect();
        }
        self
    }
}

fn trailing_commas() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| Regex::new(r",(\s*[}\]])").expect("regex"))
}

/// Parse the chips call's reply. On failure one tolerant pass: code fences stripped, the
/// outermost `{…}` taken, trailing commas removed. Still failing (truncated, not JSON) → `Err`.
pub fn parse(text: &str) -> Result<WireSet, String> {
    let t = text.trim();
    if let Ok(v) = serde_json::from_str::<WireSet>(t) {
        return Ok(v.joined());
    }
    let unfenced = t.trim_start_matches("```json").trim_start_matches("```JSON").trim_start_matches("```").trim_end_matches("```").trim();
    let body = match (unfenced.find('{'), unfenced.rfind('}')) {
        (Some(a), Some(b)) if b > a => &unfenced[a..=b],
        _ => return Err("no JSON object".into()),
    };
    let fixed = trailing_commas().replace_all(body, "$1");
    serde_json::from_str::<WireSet>(&fixed).map(WireSet::joined).map_err(|e| format!("invalid JSON at line {} column {}", e.line(), e.column()))
}

// ------------------------------------------------------------------ stored shape

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct BriefPoint {
    pub text: String,
    pub cites: Vec<String>,
    /// No source states it: the draft writes a placeholder.
    #[serde(default)]
    pub placeholder: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct BriefAnswer {
    pub ask: String,
    pub option: String,
    /// The ask's quote and who asked, for the draft prompt.
    pub quote: String,
    pub from: String,
    pub option_label: String,
    pub stance: String,
}

/// A chip's reply brief (§1: "the chip is the plan"), stored with the set, never sent to the UI.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct Brief {
    pub stance: String,
    pub points: Vec<BriefPoint>,
    pub commitments: Vec<String>,
    pub answers: Vec<BriefAnswer>,
    /// Lite chips: no plan yet; the draft call plans (§5.2).
    #[serde(default)]
    pub lite: bool,
    /// Asks he left out in "answer each" (their quotes): the email says nothing about them, and
    /// neither V1 nor the judge may ask for them.
    #[serde(default)]
    pub left_out: Vec<String>,
}

/// Counters for the eval (§7.4 step 7) and logs (no mail content).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct Diag {
    pub dropped_generic: u32,
    pub dropped_duplicate: u32,
    pub dropped_no_recipient: u32,
    pub dropped_risk: u32,
    pub removed_addresses: u32,
    pub dropped_asks: u32,
    pub removed_cites: u32,
    pub placeholders: u32,
    pub questions_dropped: u32,
    pub options_dropped: u32,
    pub all_yes: bool,
    pub synthesised_answer_all: bool,
    pub injected_verify: bool,
}

/// What `ai_cache` kind `chips` holds (§11.1): the set as shown plus everything the draft and
/// the "what was sent" view need.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StoredChipSet {
    pub set: AiChipSet,
    /// By chip id.
    pub briefs: BTreeMap<String, Brief>,
    /// The thread messages and memory items the chips call carried.
    pub sources: Vec<AiSourceRef>,
    /// Memory items' full text as sent (citations resolve against it later).
    #[serde(default)]
    pub memory: Vec<MemItem>,
    pub no_reply_p: f64,
    #[serde(default)]
    pub counterpart: Option<String>,
    #[serde(default)]
    pub thread_kind: String,
    #[serde(default)]
    pub header_role: String,
    #[serde(default)]
    pub diag: Diag,
    /// Blended scores before calibration, by chip id (calibration samples).
    #[serde(default)]
    pub scores: BTreeMap<String, f64>,
    /// The `<thread>` and `<memory>` blocks the chips call sent: the draft reuses them byte for
    /// byte so the provider's cached prefix is read, not written again.
    #[serde(default)]
    pub thread_text: String,
    #[serde(default)]
    pub memory_text: String,
    /// Phrases he avoids (prompt + V1).
    #[serde(default)]
    pub banned: Vec<String>,
    #[serde(default)]
    pub owner_first: String,
    #[serde(default)]
    pub from_name: String,
}

// ------------------------------------------------------------------ learned inputs

/// What his history says, precomputed for one thread (§10.2); validation stays pure.
#[derive(Debug, Clone, Default)]
pub struct Learned {
    /// Intent family → (prior pick rate, observations).
    pub prior: HashMap<String, (f64, u32)>,
    /// Prior that he sends nothing in this context, and its observations.
    pub no_reply_prior: Option<(f64, u32)>,
    /// Isotonic step table (score → calibrated p); empty = identity.
    pub calibration: Vec<(f64, f64)>,
    /// His earlier answers for a slot: (slot, value, note).
    pub answers: Vec<(String, String, String)>,
    /// Why-lines by intent family ("you approved 6 of 7 like this from Ravi").
    pub why: HashMap<String, String>,
    /// Why-lines for a hand-off by delegate address ("Sita handled 14 of these").
    pub delegate_why: HashMap<String, String>,
}

/// Apply a step table (monotone); identity when empty.
pub fn calibrate(table: &[(f64, f64)], x: f64) -> f64 {
    if table.is_empty() {
        return x.clamp(0.0, 1.0);
    }
    let mut out = table[0].1;
    for (s, p) in table {
        if x >= *s {
            out = *p;
        } else {
            break;
        }
    }
    out.clamp(0.0, 1.0)
}

pub struct ValidateCtx<'a> {
    pub facts: &'a ThreadFacts,
    pub memory: &'a [MemItem],
    /// Addresses in the `<org>` lines that were sent.
    pub org_people: &'a [(String, String)],
    /// Addresses he has a contact card for.
    pub contacts: &'a HashSet<String>,
    pub owner: &'a Owner,
    pub risk: &'a RiskFlags,
    pub learned: &'a Learned,
    pub source: AiChipSource,
}

// ------------------------------------------------------------------ helpers

const GENERIC: &[&str] = &[
    "yes",
    "no",
    "ok",
    "okay",
    "thanks",
    "thank you",
    "sounds good",
    "sure",
    "got it",
    "noted",
    "great",
    "perfect",
    "fine",
    "agreed",
    "हो",
    "होइन",
    "हाँ",
    "नहीं",
    "धन्यवाद",
    "ठीक छ",
    "ठीक है",
    "thik cha",
    "theek hai",
    "haan",
    "ha",
    "nahi",
    "hoina",
    "dhanyabad",
    "shukriya",
    "sí",
    "si",
    "oui",
    "non",
    "ja",
    "nein",
    "danke",
    "gracias",
    "merci",
];

fn url_md() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| Regex::new(r"(?i)\b(?:https?://|www\.)\S+|\[([^\]]*)\]\([^)]*\)").expect("regex"))
}

/// One line of display text: tags neutralised, links and markdown gone, whitespace collapsed.
pub fn clean_text(s: &str) -> String {
    let s = crate::ai::prompts::neutralize(s, crate::ai::prompts::REPLY_TAGS);
    let s = url_md().replace_all(&s, "$1");
    let s: String = s.chars().map(|c| if matches!(c, '*' | '_' | '`' | '#' | '<' | '>' | '\n' | '\r' | '\t') { ' ' } else { c }).collect();
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Clip to `max` characters at a word boundary (a word longer than that is cut).
pub fn clip_words(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        return s.to_string();
    }
    let cut: String = s.chars().take(max).collect();
    let next_is_space = s.chars().nth(max).is_some_and(char::is_whitespace);
    let out = if next_is_space {
        cut
    } else {
        match cut.rfind(char::is_whitespace) {
            Some(i) if i > 0 => cut[..i].to_string(),
            _ => cut,
        }
    };
    out.trim_end_matches([',', ';', ':', '-', ' ']).to_string()
}

/// Lower-cased, punctuation gone, whitespace collapsed (combining marks such as Devanagari
/// vowel signs and virama kept: "धन्यवाद" stays itself).
fn norm_label(s: &str) -> String {
    s.to_lowercase()
        .chars()
        .map(|c| if c.is_ascii_punctuation() || matches!(c, '…' | '।' | '“' | '”' | '‘' | '’' | '¡' | '¿' | '–' | '—') { ' ' } else { c })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

pub fn is_generic(label: &str) -> bool {
    let n = norm_label(label);
    n.is_empty() || GENERIC.contains(&n.as_str())
}

fn norm_ws(s: &str) -> String {
    s.replace(['\u{2018}', '\u{2019}'], "'").replace(['\u{201C}', '\u{201D}'], "\"").split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase()
}

pub fn parse_intent(s: &str) -> AiChipIntent {
    use AiChipIntent::*;
    match s.trim().to_ascii_lowercase().replace('-', "_").as_str() {
        "approve" => Approve,
        "approve_if" | "approveif" => ApproveIf,
        "decline" => Decline,
        "confirm" => Confirm,
        "provide" => Provide,
        "schedule" => Schedule,
        "propose_time" | "proposetime" => ProposeTime,
        "ack" => Ack,
        "delegate" => Delegate,
        "ask" => Ask,
        "defer" => Defer,
        "negotiate" => Negotiate,
        "verify_first" | "verifyfirst" => VerifyFirst,
        "answer_all" | "answerall" => AnswerAll,
        _ => Other,
    }
}

/// The wire (snake_case) form of an intent: prompts, events, priors.
pub fn intent_id(i: AiChipIntent) -> &'static str {
    use AiChipIntent::*;
    match i {
        Approve => "approve",
        ApproveIf => "approve_if",
        Decline => "decline",
        Confirm => "confirm",
        Provide => "provide",
        Schedule => "schedule",
        ProposeTime => "propose_time",
        Ack => "ack",
        Delegate => "delegate",
        Ask => "ask",
        Defer => "defer",
        Negotiate => "negotiate",
        VerifyFirst => "verify_first",
        AnswerAll => "answer_all",
        Other => "other",
    }
}

fn parse_mode(s: &str, intent: AiChipIntent) -> AiChipMode {
    match s.trim().to_ascii_lowercase().replace('-', "_").as_str() {
        "reply_all" | "replyall" => AiChipMode::ReplyAll,
        "forward" => AiChipMode::Forward,
        "reply" => AiChipMode::Reply,
        _ if intent == AiChipIntent::Delegate => AiChipMode::Forward,
        _ => AiChipMode::Reply,
    }
}

fn parse_risk(s: &str) -> AiChipRisk {
    match s.trim().to_ascii_lowercase().as_str() {
        "high" => AiChipRisk::High,
        "med" | "medium" => AiChipRisk::Med,
        _ => AiChipRisk::Low,
    }
}

fn parse_stance(s: &str) -> Option<AiStance> {
    Some(match s.trim().to_ascii_lowercase().as_str() {
        "yes" => AiStance::Yes,
        "no" => AiStance::No,
        "partial" => AiStance::Partial,
        "defer" => AiStance::Defer,
        "delegate" => AiStance::Delegate,
        "value" => AiStance::Value,
        _ => return None,
    })
}

fn parse_ask_kind(s: &str) -> AiAskKind {
    match s.trim().to_ascii_lowercase().as_str() {
        "approval" => AiAskKind::Approval,
        "request" => AiAskKind::Request,
        "meeting" => AiAskKind::Meeting,
        "payment" => AiAskKind::Payment,
        "info" => AiAskKind::Info,
        "document" => AiAskKind::Document,
        _ => AiAskKind::Question,
    }
}

fn parse_need_kind(s: &str) -> AiNeedKind {
    match s.trim().to_ascii_lowercase().as_str() {
        "amount" => AiNeedKind::Amount,
        "date" => AiNeedKind::Date,
        "time" => AiNeedKind::Time,
        "person" => AiNeedKind::Person,
        "choice" => AiNeedKind::Choice,
        _ => AiNeedKind::Text,
    }
}

/// Intents that decline, hold or set a condition.
pub fn dissents(i: AiChipIntent) -> bool {
    matches!(
        i,
        AiChipIntent::Decline
            | AiChipIntent::Defer
            | AiChipIntent::ApproveIf
            | AiChipIntent::Negotiate
            | AiChipIntent::VerifyFirst
            | AiChipIntent::ProposeTime
            | AiChipIntent::Ask
    )
}

/// Word stems (and Nepali / Hindi forms) of approving or paying (§6.6): matched on a chip's
/// label, its stance and its commitments, whatever intent the model gave it.
const PAY_STEMS: &[&str] = &["pay", "paid", "releas", "transfer", "remit", "approv", "process", "settl", "confirm", "wire", "disburs", "sanction"];
const PAY_FORMS: &[&str] = &[
    "भुक्तानी",
    "भुगतान",
    "तिर्",
    "स्वीकृत",
    "मंजूर",
    "मञ्जुर",
    "पठाउ",
    "bhuktani",
    "bhugtan",
    "tirchu",
    "tirnu",
    "manjur",
    "swikrit",
    "pathau",
];

/// Does `text` approve or pay (a verb stem as a word start, or a Nepali / Hindi form)?
pub fn says_pay(text: &str) -> bool {
    let l = text.to_lowercase();
    l.split(|c: char| !c.is_alphanumeric()).any(|w| !w.is_empty() && PAY_STEMS.iter().any(|s| w.starts_with(s))) || PAY_FORMS.iter().any(|f| l.contains(f))
}

/// A label that holds back ("Hold payment", "Don't pay yet", "Verify before paying").
fn holds_back(label: &str) -> bool {
    const NO: &[&str] = &["hold", "don't", "dont", "decline", "not", "never", "verify", "query", "wait", "check", "defer", "delay", "pause", "stop", "reject", "refuse", "question", "ask", "confirm"];
    let l = label.trim().to_lowercase().replace('’', "'");
    let first = l.split(|c: char| c.is_whitespace() || c == ',').next().unwrap_or("");
    NO.contains(&first) && !(first == "confirm" && !l.contains("before")) || l.contains("before pay") || l.contains("not pay") || l.contains("n't pay")
}

/// Chips that approve or pay: removed when bank details changed, never first on a look-alike.
/// Decided locally (§6.6: "the model never sets these"): the intent, any answer that says yes /
/// partial to a payment or approval ask, or a label / stance / commitment that approves or pays,
/// whatever intent the model (or the mail steering it) chose.
pub fn approves_or_pays(c: &AiChip, brief: Option<&Brief>, asks: &[AiAsk]) -> bool {
    if matches!(c.intent, AiChipIntent::VerifyFirst) {
        return false;
    }
    if matches!(c.intent, AiChipIntent::Approve | AiChipIntent::ApproveIf | AiChipIntent::Confirm) || (c.intent == AiChipIntent::AnswerAll && c.combine) {
        return true;
    }
    let yes_to_money = c.answers.iter().any(|x| {
        asks.iter().find(|a| a.id == x.ask).is_some_and(|a| {
            matches!(a.kind, AiAskKind::Payment | AiAskKind::Approval)
                && a.options.iter().find(|o| o.id == x.option).is_some_and(|o| matches!(o.stance, AiStance::Yes | AiStance::Partial))
        })
    });
    if yes_to_money || says_pay(&c.label) && !holds_back(&c.label) {
        return true;
    }
    brief.is_some_and(|b| (says_pay(&b.stance) && !dissents(c.intent)) || b.commitments.iter().any(|x| says_pay(x)))
}

/// `base32(sha256(intent | normalised label | sorted answers))[..8]` (RFC 4648 alphabet,
/// lower-cased): stable across re-renders so prepared and kept drafts stay attached.
pub fn chip_id(intent: AiChipIntent, label: &str, answers: &[AiAskAnswer]) -> String {
    let mut a: Vec<String> = answers.iter().map(|x| format!("{}={}", x.ask, x.option)).collect();
    a.sort();
    let h = Sha256::digest(format!("{}|{}|{}", intent_id(intent), norm_label(label), a.join(",")).as_bytes());
    const ALPHA: &[u8; 32] = b"abcdefghijklmnopqrstuvwxyz234567";
    let mut out = String::with_capacity(8);
    let (mut buf, mut bits) = (0u32, 0u32);
    for b in h.iter() {
        buf = (buf << 8) | u32::from(*b);
        bits += 8;
        while bits >= 5 && out.len() < 8 {
            bits -= 5;
            out.push(ALPHA[((buf >> bits) & 31) as usize] as char);
        }
        if out.len() >= 8 {
            break;
        }
    }
    out
}

/// A source id (`t3`, `m2`) that resolves, with its text.
fn source_text<'a>(id: &str, f: &'a ThreadFacts, memory: &'a [MemItem]) -> Option<&'a str> {
    let id = id.trim().to_ascii_lowercase();
    if id.starts_with('t') {
        f.msg(&id).map(|m| m.text.as_str())
    } else if id.starts_with('m') {
        memory.iter().find(|m| m.id == id).map(|m| m.text.as_str())
    } else {
        None
    }
}

fn source_note(id: &str, f: &ThreadFacts, memory: &[MemItem]) -> String {
    if let Some(m) = f.msg(id) {
        return m.label();
    }
    memory.iter().find(|m| m.id == id).map(|m| m.label.clone()).unwrap_or_default()
}

/// Is `value` stated by `source` (text containment after normalisation, or an entity that agrees
/// with one of `source_claims`)?
pub fn stated_in(value: &str, source: &str, source_claims: &[claims::Claim], reference: i64) -> bool {
    let v = norm_ws(value);
    if v.is_empty() {
        return false;
    }
    if norm_ws(source).contains(&v) {
        return true;
    }
    let vc = claims::extract(value, &Ctx { reference, names: Vec::new() });
    if vc.is_empty() {
        return false;
    }
    vc.iter().filter(|c| c.kind != ClaimKind::Promise).all(|c| source_claims.iter().any(|s| s.agrees(c)))
}

/// Every source's claims once: thread messages from the thread facts, memory items extracted.
fn source_claims(f: &ThreadFacts, memory: &[MemItem]) -> HashMap<String, Vec<claims::Claim>> {
    let mut m: HashMap<String, Vec<claims::Claim>> = HashMap::new();
    for (n, c) in &f.entities {
        m.entry(format!("t{n}")).or_default().push(c.clone());
    }
    for it in memory {
        m.insert(it.id.clone(), claims::extract(&it.text, &Ctx { reference: it.date.max(1), names: Vec::new() }));
    }
    m
}

fn person(email: &str, f: &ThreadFacts, org_people: &[(String, String)]) -> AiChipPerson {
    let e = email.trim().to_ascii_lowercase();
    let name = f
        .roster
        .iter()
        .find(|r| r.email == e)
        .map(|r| r.name.clone())
        .filter(|n| !n.trim().is_empty())
        .or_else(|| org_people.iter().find(|(a, _)| *a == e).map(|(_, n)| n.clone()))
        .unwrap_or_default();
    AiChipPerson { external: facts::is_external(&e, &f.org_domains), email: e, name }
}

fn need_kind_of(k: ClaimKind) -> AiNeedKind {
    match k {
        ClaimKind::Amount | ClaimKind::Number | ClaimKind::Percent => AiNeedKind::Amount,
        ClaimKind::Date => AiNeedKind::Date,
        ClaimKind::Time => AiNeedKind::Time,
        ClaimKind::Name => AiNeedKind::Person,
        _ => AiNeedKind::Text,
    }
}

/// The one question built locally for an ask whose chosen option is a value only he has
/// (answer each, §3.5): the ask's own words, its kind from the ask's kind.
pub fn ask_question(a: &AiAsk) -> AiChipNeed {
    let kind = match a.kind {
        AiAskKind::Meeting => AiNeedKind::Time,
        AiAskKind::Payment | AiAskKind::Approval => AiNeedKind::Amount,
        _ => AiNeedKind::Text,
    };
    let noun = claims::NOUNS.iter().find(|n| has_words(&a.quote, n)).map(|n| n.to_string());
    let slot = noun.unwrap_or_else(|| match kind {
        AiNeedKind::Time => "time".into(),
        AiNeedKind::Amount => "amount".into(),
        _ => "answer".into(),
    });
    let q = clean_text(&a.quote);
    let q = if q.ends_with('?') { q } else { format!("{}?", q.trim_end_matches(['.', '!', ',', ';', ':'])) };
    AiChipNeed { question: clip_words(&q, QUESTION_MAX), kind, slot, options: Vec::new() }
}

/// The ask (thread order) whose chosen option has stance `value`, among `answers` minus `skip`.
fn value_ask<'a>(asks: &'a [AiAsk], answers: &[AiAskAnswer], skip: &[String]) -> Option<&'a AiAsk> {
    asks.iter().find(|a| {
        !skip.contains(&a.id)
            && answers.iter().any(|x| x.ask == a.id && a.options.iter().any(|o| o.id == x.option && o.stance == AiStance::Value))
    })
}

/// The one question a pick asks (§3.4, §3.5). A plain pick: the chip's own. With answer-each
/// choices: the first kept ask (thread order) whose chosen option is a value only he has; the
/// chip's question when it was written for that ask, else one built from the ask; none when no
/// kept option needs a value. The UI derives the same (`questionFor` in pickChip.ts).
pub fn question_for(set: &AiChipSet, chip: &AiChip, answers: Option<&[AiAskAnswer]>, skip: &[String]) -> Option<AiChipNeed> {
    let Some(answers) = answers else { return chip.needs.clone() };
    let target = value_ask(&set.asks, answers, skip)?;
    let chips_own = value_ask(&set.asks, &chip.answers, &[]).map(|a| a.id.as_str());
    match &chip.needs {
        Some(n) if chips_own == Some(target.id.as_str()) => Some(n.clone()),
        _ => Some(ask_question(target)),
    }
}

/// Does `hay` hold `needle` as whole words ("po amount" holds "po"; "deposit" does not)?
pub fn has_words(hay: &str, needle: &str) -> bool {
    let h: Vec<String> = hay.to_lowercase().split(|c: char| !c.is_alphanumeric()).filter(|w| !w.is_empty()).map(String::from).collect();
    let n: Vec<String> = needle.to_lowercase().split(|c: char| !c.is_alphanumeric()).filter(|w| !w.is_empty()).map(String::from).collect();
    !n.is_empty() && h.windows(n.len()).any(|w| w == n.as_slice())
}

fn need_kind_id(k: AiNeedKind) -> &'static str {
    match k {
        AiNeedKind::Text => "text",
        AiNeedKind::Amount => "amount",
        AiNeedKind::Date => "date",
        AiNeedKind::Time => "time",
        AiNeedKind::Person => "person",
        AiNeedKind::Choice => "choice",
    }
}

/// The slot as his answers are remembered and matched (§10.2 answer priors): the model names a
/// slot afresh on every call ("cap", "po cap", "cap amount"), so it is reduced locally to the
/// need's kind and the first known noun of the slot, else of the question ("amount:cap"), else
/// its sorted content words.
pub fn canon_slot(kind: AiNeedKind, slot: &str, question: &str) -> String {
    let noun = [slot, question].iter().find_map(|t| claims::NOUNS.iter().find(|n| has_words(t, n)).copied());
    let key = match noun {
        Some(n) => n.replace(' ', ""),
        None => {
            let mut w: Vec<String> = slot.to_lowercase().split(|c: char| !c.is_alphanumeric()).filter(|w| w.chars().count() >= 3).map(String::from).collect();
            w.sort();
            w.dedup();
            if w.is_empty() { "answer".into() } else { w.join(" ") }
        }
    };
    format!("{}:{key}", need_kind_id(kind))
}

fn claim_fits_need(k: ClaimKind, need: AiNeedKind) -> bool {
    match need {
        AiNeedKind::Amount => matches!(k, ClaimKind::Amount | ClaimKind::Number | ClaimKind::Percent),
        AiNeedKind::Date => k == ClaimKind::Date,
        AiNeedKind::Time => k == ClaimKind::Time,
        _ => false,
    }
}

// ------------------------------------------------------------------ recipients

struct Recips {
    to: Vec<String>,
    cc: Vec<String>,
}

fn resolve_recipients(w: &WireChip, mode: AiChipMode, intent: AiChipIntent, ctx: &ValidateCtx<'_>, diag: &mut Diag) -> Recips {
    let f = ctx.facts;
    let me = |e: &str| ctx.owner.addresses.iter().any(|a| a.eq_ignore_ascii_case(e));
    let allowed = |e: &str| f.header_addrs.contains(e) || ctx.org_people.iter().any(|(a, _)| a == e) || ctx.contacts.contains(e);
    let mut clean = |v: &[String]| -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        for a in v {
            let e = a.trim().trim_matches(['<', '>']).to_ascii_lowercase();
            if e.is_empty() || me(&e) {
                continue;
            }
            if !e.contains('@') || !allowed(&e) {
                diag.removed_addresses += 1;
                continue;
            }
            if !out.contains(&e) {
                out.push(e);
            }
        }
        out
    };
    let to_m = clean(&w.to);
    let add = clean(&w.add_cc);
    let drop = clean(&w.drop_cc);
    let newest = f.msgs.last();
    let sender = f.msgs.iter().rev().find(|m| !m.from_owner).and_then(|m| m.from.as_ref()).map(|p| p.email.to_ascii_lowercase());
    let (mut to, mut cc): (Vec<String>, Vec<String>) = match mode {
        AiChipMode::Forward => (to_m, Vec::new()),
        AiChipMode::Reply => {
            let to = if to_m.is_empty() { sender.into_iter().collect() } else { to_m };
            (to, Vec::new())
        }
        AiChipMode::ReplyAll => {
            let mut to: Vec<String> = Vec::new();
            let mut cc: Vec<String> = Vec::new();
            if let Some(m) = newest {
                if !m.from_owner {
                    to.extend(m.from.iter().map(|p| p.email.to_ascii_lowercase()));
                }
                to.extend(m.to.iter().map(|p| p.email.to_ascii_lowercase()));
                cc.extend(m.cc.iter().map(|p| p.email.to_ascii_lowercase()));
            }
            for e in to_m {
                if !to.contains(&e) {
                    to.push(e);
                }
            }
            (to, cc)
        }
    };
    let _ = intent;
    for e in add {
        if !to.contains(&e) && !cc.contains(&e) {
            cc.push(e);
        }
    }
    cc.retain(|e| !drop.contains(e));
    let mut seen = HashSet::new();
    to.retain(|e| !me(e) && seen.insert(e.clone()));
    cc.retain(|e| !me(e) && seen.insert(e.clone()));
    Recips { to, cc }
}

// ------------------------------------------------------------------ validate

/// §7.4 on one parsed reply. Returns the stored set (never fails: an unusable reply gives an
/// empty, `quiet`-or-not set and the caller shows `error` only for a parse failure).
pub fn validate(w: &WireSet, ctx: &ValidateCtx<'_>, now: i64) -> StoredChipSet {
    let f = ctx.facts;
    let mut diag = Diag::default();
    let reference = f.newest_date.max(1);

    // Step 4: asks.
    let mut asks: Vec<AiAsk> = Vec::new();
    let mut dropped_asks: HashSet<String> = HashSet::new();
    for a in &w.asks {
        if asks.len() >= MAX_ASKS {
            dropped_asks.insert(a.id.clone());
            continue;
        }
        let Some(m) = f.msg(&a.msg.trim().to_ascii_lowercase()) else {
            dropped_asks.insert(a.id.clone());
            continue;
        };
        let quote = clip_words(&clean_text(&a.quote), 100);
        if quote.is_empty() || !norm_ws(&m.text).contains(&norm_ws(&a.quote.chars().take(100).collect::<String>()).trim_end_matches('…').to_string()) {
            dropped_asks.insert(a.id.clone());
            continue;
        }
        let mut options: Vec<AiAskOption> = a
            .options
            .iter()
            .filter_map(|o| {
                Some(AiAskOption { id: o.id.trim().to_string(), label: clip_words(&clean_text(&o.label), LABEL_MAX), stance: parse_stance(&o.stance)? })
            })
            .filter(|o| !o.id.is_empty() && !o.label.is_empty())
            .collect();
        options.truncate(MAX_OPTIONS);
        if options.len() < 2 {
            dropped_asks.insert(a.id.clone());
            continue;
        }
        // `predicted` must be one of its options; a model that names none gets its first.
        let predicted = if options.iter().any(|o| o.id == a.predicted) { a.predicted.clone() } else { options[0].id.clone() };
        let id = if a.id.trim().is_empty() { format!("a{}", asks.len() + 1) } else { a.id.trim().to_string() };
        asks.push(AiAsk {
            id,
            from: clip_words(&clean_text(&a.from), 60),
            quote,
            kind: parse_ask_kind(&a.kind),
            message_id: m.id.clone(),
            due: a.due.as_deref().map(clean_text).filter(|d| !d.is_empty()),
            options,
            predicted,
        });
    }
    diag.dropped_asks = dropped_asks.len() as u32;
    let ask_by_id: HashMap<String, &AiAsk> = asks.iter().map(|a| (a.id.clone(), a)).collect();

    struct Pre {
        chip: AiChip,
        brief: Brief,
        model_p: f64,
        score: f64,
    }
    let src_claims = source_claims(f, ctx.memory);
    // Sources' normalised text, made on first use (a heavy thread's bodies are long).
    let norm_src: std::cell::RefCell<HashMap<String, String>> = Default::default();
    let no_claims: Vec<claims::Claim> = Vec::new();
    let mut pre: Vec<Pre> = Vec::new();
    let mut seen_labels: HashSet<String> = HashSet::new();
    for wc in &w.chips {
        // Step 2: labels.
        let label = clip_words(&clean_text(&wc.label), LABEL_MAX);
        if is_generic(&label) {
            diag.dropped_generic += 1;
            continue;
        }
        if !seen_labels.insert(norm_label(&label)) {
            diag.dropped_duplicate += 1;
            continue;
        }
        let intent = parse_intent(&wc.intent);
        let mode = parse_mode(&wc.mode, intent);
        // Step 3: recipients.
        let r = resolve_recipients(wc, mode, intent, ctx, &mut diag);
        if r.to.is_empty() {
            diag.dropped_no_recipient += 1;
            continue;
        }
        // Answers to dropped or unknown asks go.
        let answers: Vec<AiAskAnswer> = wc
            .answers
            .iter()
            .filter(|x| !dropped_asks.contains(&x.ask))
            .filter_map(|x| {
                let a = ask_by_id.get(x.ask.trim())?;
                a.options.iter().any(|o| o.id == x.option.trim()).then(|| AiAskAnswer { ask: a.id.clone(), option: x.option.trim().to_string() })
            })
            .collect();
        // Step 5: briefs. An entity the cited sources lack is looked for in every source (a
        // wrong or missing cite is corrected, never turned into a question about something the
        // thread already says); only an entity no source has becomes the question or a
        // placeholder.
        let mut points: Vec<BriefPoint> = Vec::new();
        let mut moved: Option<(ClaimKind, Option<String>, String)> = None;
        for pt in &wc.brief.points {
            let text = clean_text(&pt.text);
            if text.is_empty() {
                continue;
            }
            let before = pt.cites.len();
            let mut cites: Vec<String> = pt.cites.iter().map(|c| c.trim().to_ascii_lowercase()).filter(|c| source_text(c, f, ctx.memory).is_some()).collect();
            diag.removed_cites += (before - cites.len()) as u32;
            let ents: Vec<claims::Claim> =
                claims::extract(&text, &Ctx { reference, names: Vec::new() }).into_iter().filter(|c| c.kind != ClaimKind::Promise).collect();
            let has = |id: &str, e: &claims::Claim| {
                src_claims.get(id).is_some_and(|sc| sc.iter().any(|c| c.agrees(e))) || {
                    let mut cache = norm_src.borrow_mut();
                    let n = cache.entry(id.to_string()).or_insert_with(|| source_text(id, f, ctx.memory).map(norm_ws).unwrap_or_default());
                    n.contains(&norm_ws(&e.text))
                }
            };
            let mut unsupported: Option<&claims::Claim> = None;
            for e in &ents {
                if cites.iter().any(|c| has(c, e)) {
                    continue;
                }
                // Newest source first: a revised figure is the one meant.
                let mut ids: Vec<&String> = src_claims.keys().collect();
                ids.sort_by_key(|id| std::cmp::Reverse((id.starts_with('t'), id[1..].parse::<usize>().unwrap_or(0))));
                match ids.into_iter().find(|id| has(id, e)) {
                    Some(id) => {
                        if !cites.contains(id) {
                            cites.push(id.clone());
                        }
                    }
                    None => {
                        unsupported.get_or_insert(e);
                    }
                }
            }
            match unsupported {
                Some(e) => {
                    diag.placeholders += 1;
                    if wc.needs.is_none() && moved.is_none() {
                        // The question names the point, so he knows which figure is meant.
                        let q = format!("{}?", clip_words(&text.replace(&e.text, "…"), QUESTION_MAX - 1).trim_end_matches(['.', '?', '!']));
                        moved = Some((e.kind, e.noun.clone(), q));
                    }
                    points.push(BriefPoint { text, cites, placeholder: true });
                }
                None => points.push(BriefPoint { text, cites, placeholder: false }),
            }
        }
        // Step 6: needs.
        let mut needs: Option<AiChipNeed> = None;
        if let Some(n) = &wc.needs {
            let kind = parse_need_kind(&n.kind);
            let slot = clean_text(&n.slot).to_lowercase().chars().filter(|c| c.is_alphanumeric() || *c == ' ').collect::<String>().trim().to_string();
            let slot = if slot.is_empty() { "answer".to_string() } else { clip_words(&slot, 24) };
            let question = clip_words(&clean_text(&n.question), QUESTION_MAX);
            // A value he sets himself (a cap, a counter-offer, another time, a partial answer):
            // the thread's figure is someone else's proposal, a suggestion at most.
            let own_value = matches!(intent, AiChipIntent::ApproveIf | AiChipIntent::Negotiate | AiChipIntent::ProposeTime | AiChipIntent::Decline)
                || answers.iter().any(|x| {
                    ask_by_id.get(&x.ask).and_then(|a| a.options.iter().find(|o| o.id == x.option)).is_some_and(|o| matches!(o.stance, AiStance::Value | AiStance::Partial))
                });
            // Already answered in the thread: the newest entity of the same type beside a noun
            // the slot names (whole words).
            let in_thread = f.entities.iter().rev().find(|(_, c)| claim_fits_need(c.kind, kind) && c.noun.as_deref().is_some_and(|x| has_words(&slot, x)));
            match in_thread {
                Some((mn, c)) if !own_value => {
                    diag.questions_dropped += 1;
                    points.push(BriefPoint { text: format!("{slot}: {}", c.text), cites: vec![format!("t{mn}")], placeholder: false });
                }
                _ if !question.is_empty() => {
                    let mut options: Vec<AiNeedOption> = Vec::new();
                    for o in &n.options {
                        let cite = o.cite.trim().to_ascii_lowercase();
                        let value = clean_text(&o.value);
                        match source_text(&cite, f, ctx.memory) {
                            Some(src) if !value.is_empty() && stated_in(&value, src, src_claims.get(&cite).unwrap_or(&no_claims), reference) => {
                                if !options.iter().any(|x| norm_ws(&x.value) == norm_ws(&value)) {
                                    options.push(AiNeedOption { value: clip_words(&value, 40), note: source_note(&cite, f, ctx.memory), prepared_for: false });
                                }
                            }
                            _ => diag.options_dropped += 1,
                        }
                    }
                    // The thread's figure, offered (never adopted) for a value he sets.
                    if let Some((mn, c)) = in_thread
                        && !options.iter().any(|x| stated_in(&x.value, &c.text, std::slice::from_ref(c), reference))
                    {
                        options.push(AiNeedOption { value: clip_words(&c.text, 40), note: source_note(&format!("t{mn}"), f, ctx.memory), prepared_for: false });
                    }
                    let canon = canon_slot(kind, &slot, &question);
                    for (s, v, note) in &ctx.learned.answers {
                        if *s == canon && !options.iter().any(|x| norm_ws(&x.value) == norm_ws(v)) {
                            options.push(AiNeedOption { value: clip_words(v, 40), note: note.clone(), prepared_for: false });
                        }
                    }
                    options.truncate(3);
                    needs = Some(AiChipNeed { question, kind, slot, options });
                }
                _ => {}
            }
        } else if let Some((k, noun, q)) = moved {
            let slot = noun.clone().unwrap_or_else(|| k.id().to_string());
            needs = Some(AiChipNeed { question: clip_words(&q, QUESTION_MAX), kind: need_kind_of(k), slot, options: Vec::new() });
        }
        let model_risk = parse_risk(&wc.risk);
        let brief_answers: Vec<BriefAnswer> = answers
            .iter()
            .filter_map(|x| {
                let a = ask_by_id.get(&x.ask)?;
                let o = a.options.iter().find(|o| o.id == x.option)?;
                Some(BriefAnswer {
                    ask: a.id.clone(),
                    option: o.id.clone(),
                    quote: a.quote.clone(),
                    from: a.from.clone(),
                    option_label: o.label.clone(),
                    stance: format!("{:?}", o.stance).to_lowercase(),
                })
            })
            .collect();
        let commitments: Vec<String> = wc.brief.commitments.iter().map(|c| clean_text(c)).filter(|c| !c.is_empty()).take(6).collect();
        let stance = clip_words(&clean_text(&wc.brief.stance), 200);
        let to: Vec<AiChipPerson> = r.to.iter().map(|e| person(e, f, ctx.org_people)).collect();
        let cc: Vec<AiChipPerson> = r.cc.iter().map(|e| person(e, f, ctx.org_people)).collect();
        let chip = AiChip {
            id: chip_id(intent, &label, &answers),
            label,
            intent,
            p: 0.0,
            mode,
            to,
            cc,
            gist: if stance.is_empty() { String::new() } else { clip_words(&stance, 160) },
            why: None,
            answers,
            needs,
            combine: false,
            risk: model_risk,
            prepared: None,
            draft_id: None,
        };
        pre.push(Pre { chip, brief: Brief { stance, points, commitments, answers: brief_answers, ..Default::default() }, model_p: wc.p.clamp(0.0, 1.0), score: 0.0 });
    }
    pre.truncate(MAX_CHIPS);

    // Step 7: diversity. Same intent and same answers → keep the higher p.
    let mut i = 0;
    while i < pre.len() {
        let dup = (0..pre.len()).find(|&j| {
            j != i && pre[j].chip.intent == pre[i].chip.intent && pre[j].chip.answers == pre[i].chip.answers && pre[j].chip.intent != AiChipIntent::Other
        });
        match dup {
            Some(j) => {
                let lose = if pre[i].model_p >= pre[j].model_p { j } else { i };
                pre.remove(lose);
                diag.dropped_duplicate += 1;
                i = 0;
            }
            None => i += 1,
        }
    }
    let all_yes_answers = |c: &AiChip| {
        c.intent == AiChipIntent::AnswerAll
            && c.answers
                .iter()
                .all(|x| ask_by_id.get(&x.ask).and_then(|a| a.options.iter().find(|o| o.id == x.option)).is_some_and(|o| o.stance == AiStance::Yes))
    };
    let agreeing = |c: &AiChip| matches!(c.intent, AiChipIntent::Approve | AiChipIntent::Confirm) || all_yes_answers(c);
    if pre.iter().any(|p| agreeing(&p.chip)) && !pre.iter().any(|p| dissents(p.chip.intent)) {
        diag.all_yes = true;
        let agree_n = pre.iter().filter(|p| agreeing(&p.chip)).count();
        if agree_n >= 2
            && let Some((k, _)) = pre.iter().enumerate().filter(|(_, p)| agreeing(&p.chip)).min_by(|a, b| a.1.model_p.total_cmp(&b.1.model_p))
        {
            pre.remove(k);
        }
    }

    // Step 9: multi-ask: an answer-all chip, synthesised locally when the model gave none.
    if asks.len() >= 2 && !pre.iter().any(|p| p.chip.intent == AiChipIntent::AnswerAll) {
        let answers: Vec<AiAskAnswer> = asks.iter().map(|a| AiAskAnswer { ask: a.id.clone(), option: a.predicted.clone() }).collect();
        let brief_answers: Vec<BriefAnswer> = asks
            .iter()
            .filter_map(|a| {
                let o = a.options.iter().find(|o| o.id == a.predicted)?;
                Some(BriefAnswer {
                    ask: a.id.clone(),
                    option: o.id.clone(),
                    quote: a.quote.clone(),
                    from: a.from.clone(),
                    option_label: o.label.clone(),
                    stance: format!("{:?}", o.stance).to_lowercase(),
                })
            })
            .collect();
        let label = format!("Answer all {}", asks.len());
        let askers: HashSet<&str> = asks.iter().map(|a| a.from.as_str()).collect();
        let mode = if askers.len() > 1 { AiChipMode::ReplyAll } else { AiChipMode::Reply };
        let r = resolve_recipients(&WireChip::default(), mode, AiChipIntent::AnswerAll, ctx, &mut diag);
        if !r.to.is_empty() {
            let top_p = pre.iter().map(|p| p.model_p).fold(0.0, f64::max);
            let gist = brief_answers.iter().map(|b| format!("{}: {}", clip_words(&b.quote, 30), b.option_label)).collect::<Vec<_>>().join("; ");
            pre.insert(
                0,
                Pre {
                    chip: AiChip {
                        id: chip_id(AiChipIntent::AnswerAll, &label, &answers),
                        label,
                        intent: AiChipIntent::AnswerAll,
                        p: 0.0,
                        mode,
                        to: r.to.iter().map(|e| person(e, f, ctx.org_people)).collect(),
                        cc: r.cc.iter().map(|e| person(e, f, ctx.org_people)).collect(),
                        gist: clip_words(&gist, 160),
                        why: None,
                        needs: value_ask(&asks, &answers, &[]).map(ask_question),
                        answers,
                        combine: true,
                        risk: AiChipRisk::Low,
                        prepared: None,
                        draft_id: None,
                    },
                    brief: Brief {
                        stance: "Answers each open request with the usual choice.".into(),
                        points: Vec::new(),
                        commitments: Vec::new(),
                        answers: brief_answers,
                        ..Default::default()
                    },
                    model_p: top_p.max(0.3),
                    score: 0.0,
                },
            );
            diag.synthesised_answer_all = true;
            pre.truncate(MAX_CHIPS);
        }
    }
    for p in pre.iter_mut() {
        p.chip.combine = p.chip.intent == AiChipIntent::AnswerAll && asks.len() >= 2;
    }

    // Step 8: local risk.
    let risk = ctx.risk;
    if risk.bank_change {
        let before = pre.len();
        // Only chips that hold back stay (plus the local verify chip below): nothing that
        // approves or pays, however the model labelled it.
        pre.retain(|p| dissents(p.chip.intent) && !approves_or_pays(&p.chip, Some(&p.brief), &asks));
        diag.dropped_risk += (before - pre.len()) as u32;
    }
    let needs_verify = risk.bank_change || risk.lookalike.is_some() || risk.new_sender_money;
    if needs_verify && !pre.iter().any(|p| p.chip.intent == AiChipIntent::VerifyFirst) {
        let r = resolve_recipients(&WireChip::default(), AiChipMode::Reply, AiChipIntent::VerifyFirst, ctx, &mut diag);
        if !r.to.is_empty() {
            let label = "Verify by phone first".to_string();
            pre.insert(
                0,
                Pre {
                    chip: AiChip {
                        id: chip_id(AiChipIntent::VerifyFirst, &label, &[]),
                        label,
                        intent: AiChipIntent::VerifyFirst,
                        p: 0.0,
                        mode: AiChipMode::Reply,
                        to: r.to.iter().map(|e| person(e, f, ctx.org_people)).collect(),
                        cc: Vec::new(),
                        gist: "Holds any payment until the change is confirmed by phone on a known number.".into(),
                        why: None,
                        answers: Vec::new(),
                        needs: None,
                        combine: false,
                        risk: AiChipRisk::High,
                        prepared: None,
                        draft_id: None,
                    },
                    brief: Brief {
                        stance: "Say nothing will be paid or changed until the request is confirmed by phone on a number already on record.".into(),
                        points: Vec::new(),
                        // The email is this promise: chosen, so V1 does not flag it as a new one.
                        commitments: vec!["confirm the change by phone on a number already on record before any payment or change".into()],
                        ..Default::default()
                    },
                    model_p: 1.0,
                    score: 0.0,
                },
            );
            diag.injected_verify = true;
            pre.truncate(MAX_CHIPS);
        }
    }
    for p in pre.iter_mut() {
        let mut local = AiChipRisk::Low;
        if risk.large_audience || p.chip.to.iter().chain(&p.chip.cc).any(|x| x.external) && p.chip.mode == AiChipMode::ReplyAll {
            local = local.max(AiChipRisk::Med);
        }
        if risk.new_sender_money || risk.bank_change || risk.lookalike.is_some() {
            local = AiChipRisk::High;
        }
        p.chip.risk = p.chip.risk.max(local);
    }

    // Step 10: rank by his history, then calibrate.
    let learned = ctx.learned;
    for p in pre.iter_mut() {
        let fam = super::intent::family(intent_id(p.chip.intent));
        let (prior, n) = learned.prior.get(fam).copied().unwrap_or((p.model_p, 0));
        let w = (10.0 / (10.0 + n as f64)).clamp(0.5, 1.0);
        let score = w * p.model_p + (1.0 - w) * prior;
        p.chip.p = calibrate(&learned.calibration, score);
        p.score = score;
        // Step 13: why-line (local).
        p.chip.why = match p.chip.intent {
            AiChipIntent::Delegate => p.chip.to.first().and_then(|x| learned.delegate_why.get(&x.email).cloned()),
            _ => learned.why.get(fam).cloned(),
        };
    }
    // Stable: sort by p, ties keep the model's order.
    pre.sort_by(|a, b| b.chip.p.total_cmp(&a.chip.p));
    // Risk reorder of slot 1: the verify chip leads; nothing approving first on a risky thread.
    if needs_verify {
        if let Some(k) = pre.iter().position(|p| p.chip.intent == AiChipIntent::VerifyFirst) {
            let v = pre.remove(k);
            pre.insert(0, v);
        }
        if pre.first().is_some_and(|p| approves_or_pays(&p.chip, Some(&p.brief), &asks))
            && let Some(k) = pre.iter().position(|p| !approves_or_pays(&p.chip, Some(&p.brief), &asks))
        {
            let v = pre.remove(k);
            pre.insert(0, v);
        }
    }

    // Step 11: quiet.
    let model_np = w.no_reply.p.clamp(0.0, 1.0);
    let no_reply_p = match learned.no_reply_prior {
        Some((prior, n)) => {
            let wgt = (10.0 / (10.0 + n as f64)).clamp(0.5, 1.0);
            calibrate(&learned.calibration, wgt * model_np + (1.0 - wgt) * prior)
        }
        None => calibrate(&learned.calibration, model_np),
    };
    // The local gate: only on Cc (or not addressed at all), nothing names him, no request
    // sentence aimed at the reader, and the model returned no chips.
    let cc_only_unnamed = matches!(f.owner_role, facts::HeaderRole::Cc | facts::HeaderRole::None) && !f.named_owner && f.requests.is_empty();
    let quiet = if f.sent_last {
        Some(AiChipQuiet { why: "You replied last.".into(), replied_at: f.last_owner_at })
    } else if no_reply_p >= QUIET_P && !needs_verify {
        Some(AiChipQuiet {
            why: clip_words(&clean_text(&w.no_reply.why), 120).chars().take(120).collect::<String>().trim().to_string().pipe_nonempty("No reply needed."),
            replied_at: None,
        })
    } else if cc_only_unnamed && pre.is_empty() {
        Some(AiChipQuiet { why: "You're only copied.".into(), replied_at: None })
    } else {
        None
    };
    if quiet.is_some() && no_reply_p >= QUIET_P {
        pre.truncate(1);
    }

    let mut briefs = BTreeMap::new();
    let mut scores = BTreeMap::new();
    let chips: Vec<AiChip> = pre
        .into_iter()
        .map(|p| {
            briefs.insert(p.chip.id.clone(), p.brief);
            scores.insert(p.chip.id.clone(), p.score);
            p.chip
        })
        .collect();
    let mut sources: Vec<AiSourceRef> = f
        .msgs
        .iter()
        .map(|m| AiSourceRef {
            id: m.tid(),
            kind: AiSourceKind::Thread,
            label: m.label(),
            snippet: m.text.chars().take(200).collect(),
            thread_id: Some(f.thread_id.clone()),
            message_id: Some(m.id.clone()),
        })
        .collect();
    sources.extend(ctx.memory.iter().map(|m| m.source_ref()));
    let language = clean_text(&w.language);
    StoredChipSet {
        set: AiChipSet {
            thread_id: f.thread_id.clone(),
            account_id: f.account_id.clone(),
            version: f.version.clone(),
            source: ctx.source,
            current: true,
            newer_messages: 0,
            quiet,
            language: if language.is_empty() { "English".into() } else { clip_words(&language, 40) },
            asks,
            chips,
            risk_note: ctx.risk.note(),
            provider: None,
            model: None,
            created_at: now,
            cost_usd: None,
        },
        briefs,
        sources,
        memory: ctx.memory.to_vec(),
        no_reply_p,
        counterpart: f.counterpart.as_ref().map(|p| p.email.to_ascii_lowercase()),
        thread_kind: f.kind.to_string(),
        header_role: f.owner_role.id().to_string(),
        diag,
        scores,
        thread_text: String::new(),
        memory_text: String::new(),
        banned: Vec::new(),
        owner_first: String::new(),
        from_name: String::new(),
    }
}

trait PipeNonEmpty {
    fn pipe_nonempty(self, or: &str) -> String;
}

impl PipeNonEmpty for String {
    fn pipe_nonempty(self, or: &str) -> String {
        if self.trim().is_empty() { or.to_string() } else { self }
    }
}

// ------------------------------------------------------------------ lite chips (§5.2, §7.6)

#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq)]
#[serde(default)]
pub struct WireLite {
    #[serde(deserialize_with = "lenient_string")]
    pub l: String,
    #[serde(deserialize_with = "lenient_string")]
    pub i: String,
    #[serde(deserialize_with = "lenient_string")]
    pub g: String,
    #[serde(deserialize_with = "lenient_string")]
    pub m: String,
    pub q: bool,
}

/// Parse the `Chips:` JSON array of an automatic line (malformed → none).
pub fn parse_lite(json: &str) -> Vec<WireLite> {
    let t = json.trim();
    let body = match (t.find('['), t.rfind(']')) {
        (Some(a), Some(b)) if b > a => &t[a..=b],
        _ => return Vec::new(),
    };
    let fixed = trailing_commas().replace_all(body, "$1");
    serde_json::from_str::<Vec<WireLite>>(&fixed).unwrap_or_default().into_iter().take(3).collect()
}

/// The one question of a lite chip that needs a fact only he has (`"q": true`): the line
/// carries no question text, so it is built locally from the intent and the label.
fn lite_need(l: &WireLite) -> WireNeeds {
    let intent = parse_intent(&l.i);
    let (kind, slot) = match intent {
        AiChipIntent::ProposeTime | AiChipIntent::Schedule => ("time", "time"),
        AiChipIntent::ApproveIf | AiChipIntent::Negotiate => ("amount", "amount"),
        AiChipIntent::Delegate => ("person", "person"),
        _ => ("text", "answer"),
    };
    let label = clip_words(&clean_text(&l.l), LABEL_MAX).trim_end_matches(['…', '.', ' ']).to_string();
    let q = format!("What should it say for “{label}”?");
    WireNeeds { question: clip_words(&q, QUESTION_MAX), kind: kind.into(), slot: slot.into(), options: Vec::new() }
}

/// Lite chips into a set (§7.6: steps 2 and 7 only; `p` from the local prior with the model's
/// order as tie-break; mode-derived recipients; risk from §6.6 only). `language` is the set's
/// language worked out locally (the line carries none): the draft is written in it and V1
/// checks against it.
pub fn validate_lite(lite: &[WireLite], ctx: &ValidateCtx<'_>, now: i64, language: &str) -> StoredChipSet {
    let wire = WireSet {
        language: language.to_string(),
        no_reply: WireNoReply::default(),
        asks: Vec::new(),
        chips: lite
            .iter()
            .enumerate()
            .map(|(k, l)| WireChip {
                label: l.l.clone(),
                intent: l.i.clone(),
                p: 0.5 - k as f64 * 0.1,
                mode: l.m.clone(),
                brief: WireBrief { stance: l.g.clone(), ..Default::default() },
                // "Ask, don't guess": a lite chip that needs his fact asks before it drafts.
                needs: l.q.then(|| lite_need(l)),
                risk: "low".into(),
                ..Default::default()
            })
            .collect(),
        ..Default::default()
    };
    let mut s = validate(&wire, ctx, now);
    for b in s.briefs.values_mut() {
        b.lite = true;
        b.points.clear();
    }
    s
}

// ------------------------------------------------------------------ streaming (ai-speed §2.3)

/// Whether heads may be painted before the set is complete: not when a local risk flag is set
/// before the call, since rule 10 ("the first chip verifies, no chip approves") is a whole-set
/// rule (docs/ai-speed-and-cost.md §2.3).
pub fn may_stream(risk: &RiskFlags) -> bool {
    !(risk.bank_change || risk.lookalike.is_some() || risk.new_sender_money)
}

/// Head-level validation of one streamed head (≤ 0.5 ms): label rules (cleaned, clipped, not
/// generic, not a duplicate of a painted one), intent, mode, and the mode's default recipients.
/// The chip has no plan yet: its brief is marked `lite`, so a pick before the plan arrives
/// drafts with `plan: true`. None = not paintable.
pub fn head_chip(h: &WireHead, ctx: &ValidateCtx<'_>, painted: &[AiChip]) -> Option<(AiChip, Brief)> {
    if painted.len() >= MAX_CHIPS {
        return None;
    }
    let label = clip_words(&clean_text(&h.label), LABEL_MAX);
    if label.is_empty() || is_generic(&label) || painted.iter().any(|c| norm_label(&c.label) == norm_label(&label)) {
        return None;
    }
    let intent = parse_intent(&h.intent);
    let mode = parse_mode(&h.mode, intent);
    let mut diag = Diag::default();
    let r = resolve_recipients(&WireChip::default(), mode, intent, ctx, &mut diag);
    if r.to.is_empty() {
        return None;
    }
    let f = ctx.facts;
    let needs = head_need(&h.needs_kind, &label);
    let chip = AiChip {
        id: chip_id(intent, &label, &[]),
        label,
        intent,
        p: h.p.clamp(0.0, 1.0),
        mode,
        to: r.to.iter().map(|e| person(e, f, ctx.org_people)).collect(),
        cc: r.cc.iter().map(|e| person(e, f, ctx.org_people)).collect(),
        gist: String::new(),
        why: None,
        answers: Vec::new(),
        needs,
        combine: false,
        risk: AiChipRisk::Low,
        prepared: None,
        draft_id: None,
    };
    Some((chip, Brief { lite: true, ..Default::default() }))
}

/// A streamed head that says it needs a fact only he has (`needs_kind` other than "none") asks
/// before it drafts, as a lite chip does ("ask, don't guess"): the question is built locally
/// from the kind and the label until the plan brings the model's own.
fn head_need(needs_kind: &str, label: &str) -> Option<AiChipNeed> {
    let k = needs_kind.trim().to_ascii_lowercase();
    if k.is_empty() || k == "none" || k == "null" {
        return None;
    }
    // A choice has no options yet: asked as text.
    let kind = match parse_need_kind(&k) {
        AiNeedKind::Choice => AiNeedKind::Text,
        x => x,
    };
    let slot = if kind == AiNeedKind::Text { "answer" } else { need_kind_id(kind) };
    let l = label.trim_end_matches(['…', '.', ' ']);
    let q = format!("What should it say for “{l}”?");
    Some(AiChipNeed { question: clip_words(&q, QUESTION_MAX), kind, slot: slot.into(), options: Vec::new() })
}

/// A head that agrees, approves or pays (by intent, or by a label that approves or pays and
/// does not hold back). While the reply streams, such a head is painted only once a head that
/// declines, holds or sets a condition has arrived (ai-speed §2.3, rule 10's whole-set check).
pub fn head_agrees(c: &AiChip) -> bool {
    !dissents(c.intent) && (matches!(c.intent, AiChipIntent::Approve | AiChipIntent::Confirm | AiChipIntent::AnswerAll) || says_pay(&c.label) && !holds_back(&c.label))
}

/// The slot keeper (§2.3): a painted chip the final validation dropped because it agrees or pays
/// is replaced by a local "hold" chip to the same people, planned at draft time, so the chips
/// after it keep their digits.
fn hold_chip(pc: &AiChip, taken: &[AiChip]) -> (AiChip, Brief) {
    let label = ["Hold for now", "Not decided yet", "Wait before deciding"]
        .into_iter()
        .find(|l| !taken.iter().any(|c| norm_label(&c.label) == norm_label(l)))
        .unwrap_or("Hold for now")
        .to_string();
    let chip = AiChip {
        id: chip_id(AiChipIntent::Defer, &label, &[]),
        label,
        intent: AiChipIntent::Defer,
        p: 0.0,
        mode: pc.mode,
        to: pc.to.clone(),
        cc: pc.cc.clone(),
        gist: String::new(),
        why: None,
        answers: Vec::new(),
        needs: None,
        combine: false,
        risk: AiChipRisk::Low,
        prepared: None,
        draft_id: None,
    };
    let brief = Brief { lite: true, stance: "Say the reader is not ready to decide yet and will come back on it; promise nothing.".into(), ..Default::default() };
    (chip, brief)
}

/// Slot stability (§2.3): the final validated set keeps every chip already painted in the slot
/// it was painted in. A final chip matching a painted one (same label, else same intent) takes
/// that slot and that chip's id (so a composer opened on it stays valid); a painted chip the
/// validation dropped stays as it was, planned at draft time, unless it agrees, approves or pays
/// (the whole-set safety rules win): then its slot takes another chip of the set (one that holds
/// back first), else a local hold chip when chips follow it, so no later digit moves. Chips not
/// painted are appended up to four. A quiet set is left as validated.
///
/// Returns, for each chip now in the set, its position in the validated order (None: a painted
/// or local chip validation did not produce). [`validated_order`] puts the set back in that
/// order for storing: the painted order is for the open view only, and the learned ranking
/// applies from the next open.
pub fn stabilize(stored: &mut StoredChipSet, painted: &[(AiChip, Brief)]) -> Vec<Option<usize>> {
    if painted.is_empty() || stored.set.quiet.is_some() {
        return (0..stored.set.chips.len()).map(Some).collect();
    }
    let mut rest: Vec<(usize, AiChip)> = std::mem::take(&mut stored.set.chips).into_iter().enumerate().collect();
    let mut slots: Vec<Option<(usize, AiChip)>> = vec![None; painted.len()];
    // Labels first, then intents, so a relabelled chip does not steal another's slot.
    for pass in 0..2 {
        for (i, (pc, _)) in painted.iter().enumerate() {
            if slots[i].is_some() {
                continue;
            }
            let hit = rest.iter().position(|(_, c)| if pass == 0 { norm_label(&c.label) == norm_label(&pc.label) } else { c.intent == pc.intent });
            if let Some(k) = hit {
                let (at, mut c) = rest.remove(k);
                if c.id != pc.id {
                    if let Some(b) = stored.briefs.remove(&c.id) {
                        stored.briefs.insert(pc.id.clone(), b);
                    }
                    if let Some(sc) = stored.scores.remove(&c.id) {
                        stored.scores.insert(pc.id.clone(), sc);
                    }
                    c.id = pc.id.clone();
                }
                c.label = pc.label.clone();
                slots[i] = Some((at, c));
            }
        }
    }
    let asks = stored.set.asks.clone();
    let n = slots.len();
    let mut chips: Vec<AiChip> = Vec::new();
    let mut order: Vec<Option<usize>> = Vec::new();
    for (i, s) in slots.into_iter().enumerate() {
        match s {
            Some((at, c)) => {
                chips.push(c);
                order.push(Some(at));
            }
            None => {
                let (pc, pb) = &painted[i];
                let agrees = matches!(pc.intent, AiChipIntent::Approve | AiChipIntent::Confirm | AiChipIntent::AnswerAll);
                if agrees || approves_or_pays(pc, Some(pb), &asks) {
                    // Its digit is kept: another chip of the set, one that holds back first.
                    if let Some(k) = rest.iter().position(|(_, c)| dissents(c.intent)).or((!rest.is_empty()).then_some(0)) {
                        let (at, c) = rest.remove(k);
                        chips.push(c);
                        order.push(Some(at));
                    } else if i + 1 < n {
                        let (hc, hb) = hold_chip(pc, &chips);
                        stored.briefs.insert(hc.id.clone(), hb);
                        chips.push(hc);
                        order.push(None);
                    }
                    continue;
                }
                stored.briefs.insert(pc.id.clone(), pb.clone());
                chips.push(pc.clone());
                order.push(None);
            }
        }
    }
    for (at, c) in rest {
        if chips.len() >= MAX_CHIPS {
            stored.briefs.remove(&c.id);
            stored.scores.remove(&c.id);
            continue;
        }
        chips.push(c);
        order.push(Some(at));
    }
    stored.set.chips = chips;
    order
}

/// The set as [`stabilize`] left it, back in the validated order (chips validation did not
/// produce last, in their painted order): what is stored, so the next open shows the ranked
/// order.
pub fn validated_order(stored: &mut StoredChipSet, order: &[Option<usize>]) {
    if order.len() != stored.set.chips.len() {
        return;
    }
    let mut v: Vec<(usize, AiChip)> = std::mem::take(&mut stored.set.chips)
        .into_iter()
        .zip(order)
        .enumerate()
        .map(|(i, (c, o))| (o.unwrap_or(usize::MAX / 2 + i), c))
        .collect();
    v.sort_by_key(|(k, _)| *k);
    stored.set.chips = v.into_iter().map(|(_, c)| c).collect();
}

pub mod stream;

#[cfg(test)]
mod tests;
