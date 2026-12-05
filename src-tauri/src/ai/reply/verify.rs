//! Verification (docs/answer-chips.md §8): V1, the local claim check (deterministic, ≤ 5 ms for a
//! 600-word draft), the handling of the model judge's issues (V2) and the repair decision (R).
//!
//! V1 extracts every claim of the clean draft (amounts, percentages, dates, times, document ids,
//! addresses, links, phones, account strings, known names, first-person promises) and checks
//! each against the sources its sentence cites, then every other allowed source (thread,
//! memory items that were sent, his answer). A different value beside the same noun is a
//! contradiction (fixed to the source's value); no source at all is unsupported (fixed to a
//! placeholder; an address / link / phone / account string can never be kept); a promise the
//! brief did not choose is flagged with no fix. Then the whole-draft checks: missed asks,
//! language, greeting, banned phrases, tone and length, remaining placeholders.

use std::collections::HashSet;
use std::sync::OnceLock;

use regex::Regex;
use serde::Deserialize;

use super::chips::Brief;
use super::claims::{self, Claim, ClaimKind, Ctx};
use super::draft::Marker;
use super::facts::ThreadFacts;
use super::pack::MemItem;
use crate::appdb::ContactCard;
use crate::types::{AiEdit, AiFlag, AiFlagKind, AiFlagSeverity, AiSourceKind, AiSourceRef};

pub const NOTE_MAX: usize = 120;

pub struct VerifyCtx<'a> {
    pub facts: &'a ThreadFacts,
    pub memory: &'a [MemItem],
    /// His typed answer to the chip's question, when given.
    pub answer: Option<&'a str>,
    pub brief: &'a Brief,
    /// The language the email should be in ("English", "Nepali", …).
    pub language: &'a str,
    /// The main recipient's first name.
    pub recipient_first: Option<String>,
    /// The main recipient's strong contact card.
    pub card: Option<&'a ContactCard>,
    pub banned: &'a [String],
    /// Known person names (roster, cards, contacts).
    pub names: Vec<String>,
    pub today: i64,
}

struct Source<'a> {
    id: String,
    text: &'a str,
    label: String,
    claims: Vec<Claim>,
}

/// V1's result.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct V1 {
    pub flags: Vec<AiFlag>,
    pub edits: Vec<AiEdit>,
    pub facts_checked: u32,
    /// Claims V1 could not settle (for the judge's `<claims>`).
    pub unresolved: Vec<String>,
    /// Sources used (for `AiVerify.sources`).
    pub cited: Vec<String>,
}

impl V1 {
    /// High flags without a deterministic fix (the judge looks at these).
    pub fn high_unfixed(&self) -> usize {
        self.flags.iter().filter(|f| f.severity == AiFlagSeverity::High && f.fix.is_none()).count()
    }

    pub fn high(&self) -> usize {
        self.flags.iter().filter(|f| f.severity == AiFlagSeverity::High).count()
    }
}

fn norm_ws(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase()
}

fn clip(s: &str, n: usize) -> String {
    if s.chars().count() <= n { s.to_string() } else { format!("{}…", s.chars().take(n - 1).collect::<String>()) }
}

fn placeholder_re() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| Regex::new(r"\[[^\[\]\n]{1,40}\]").expect("regex"))
}

/// UTF-16 offset of byte `b` in `s`.
fn u16_at(s: &str, b: usize) -> u32 {
    claims::utf16_len(&s[..b.min(s.len())])
}

/// Content words (≥ 4 letters) of `s`.
fn content_words(s: &str) -> HashSet<String> {
    s.split(|c: char| !c.is_alphanumeric()).filter(|w| w.chars().count() >= 4).map(str::to_lowercase).collect()
}

fn overlap(a: &str, b: &str) -> f64 {
    let (x, y) = (content_words(a), content_words(b));
    if x.is_empty() {
        return 0.0;
    }
    x.intersection(&y).count() as f64 / x.len() as f64
}

/// Which sentence each marker belongs to: the sentence containing it, or, when it stands at the
/// start of a sentence (after the previous one's period), the previous sentence.
fn sentence_cites(body: &str, sents: &[(usize, usize)], markers: &[Marker]) -> Vec<Vec<String>> {
    let mut out = vec![Vec::new(); sents.len()];
    for m in markers {
        let mut idx = None;
        for (i, (s, e)) in sents.iter().enumerate() {
            if m.at >= *s && m.at <= *e {
                idx = Some(i);
                if m.at == *s && i > 0 && body[sents[i - 1].1..m.at].trim().is_empty() {
                    idx = Some(i - 1);
                }
                break;
            }
            if m.at < *s {
                idx = Some(i.saturating_sub(1));
                break;
            }
        }
        let i = idx.unwrap_or(sents.len().saturating_sub(1));
        if let Some(v) = out.get_mut(i) {
            v.extend(m.ids.iter().cloned());
        }
    }
    out
}

fn first_line(body: &str) -> &str {
    body.lines().find(|l| !l.trim().is_empty()).unwrap_or("").trim()
}

fn looks_like_greeting(l: &str) -> bool {
    let w = l.split_whitespace().count();
    let lower = l.to_lowercase();
    w > 0
        && w <= 5
        && (l.ends_with(',') || l.ends_with('!') || ["hi", "hello", "dear", "hey", "namaste", "नमस्ते", "good morning"].iter().any(|g| lower.starts_with(g)))
}

/// V1 on the clean `body` with the `markers` the stream filter took out.
pub fn check(body: &str, markers: &[Marker], ctx: &VerifyCtx<'_>) -> V1 {
    let f = ctx.facts;
    let reference = if f.newest_date > 0 { f.newest_date } else { ctx.today };
    let cx = Ctx { reference, names: ctx.names.clone() };
    let mut sources: Vec<Source<'_>> = Vec::new();
    // Thread messages carry their headers' names too.
    let header_text: Vec<String> = f
        .msgs
        .iter()
        .map(|m| {
            let names: Vec<String> = m.from.iter().chain(&m.to).chain(&m.cc).flat_map(|p| [p.name.clone().unwrap_or_default(), p.email.clone()]).collect();
            format!("{}\n{}", names.join(" "), m.text)
        })
        .collect();
    // Thread messages: the entities the thread facts already extracted (one pass per thread).
    for (m, ht) in f.msgs.iter().zip(&header_text) {
        let claims: Vec<Claim> = f.entities.iter().filter(|(n, _)| *n == m.n).map(|(_, c)| c.clone()).collect();
        sources.push(Source { id: m.tid(), text: ht.as_str(), label: m.label(), claims });
    }
    for it in ctx.memory {
        let ctxm = Ctx { reference: it.date.max(1), names: ctx.names.clone() };
        sources.push(Source { id: it.id.clone(), text: it.text.as_str(), label: it.label.clone(), claims: claims::extract(&it.text, &ctxm) });
    }
    if let Some(a) = ctx.answer.filter(|a| !a.trim().is_empty()) {
        sources.push(Source { id: "ans".into(), text: a, label: "your answer".into(), claims: claims::extract(a, &cx) });
    }
    let supports = |s: &Source<'_>, c: &Claim| -> bool {
        // An address, link, phone or account string counts only from the headers, his own
        // past mail or his answer: never because a mail body says it (§17.1).
        if c.kind.contact_like() && s.id.starts_with('t') {
            return c.kind == ClaimKind::Email && f.header_addrs.contains(&c.text.to_ascii_lowercase());
        }
        match c.kind {
            ClaimKind::Name => norm_ws(s.text).contains(&c.text.to_lowercase()),
            _ => s.claims.iter().any(|x| x.agrees(c)) || (c.kind != ClaimKind::Number && norm_ws(s.text).contains(&norm_ws(&c.text))),
        }
    };
    let sents = claims::sentences(body);
    let cites = sentence_cites(body, &sents, markers);
    let mut out = V1::default();
    let mut cited: Vec<String> = Vec::new();
    let mut n = 0u32;
    let mut flag = |out: &mut V1, kind: AiFlagKind, sev: AiFlagSeverity, text: &str, at: usize, fix: Option<String>, note: String, source: Option<String>| {
        n += 1;
        let id = format!("f{n}");
        if let Some(fx) = fix.as_ref().filter(|_| !text.is_empty()) {
            out.edits.push(AiEdit { flag_id: id.clone(), find: text.to_string(), replace: fx.clone() });
        }
        out.flags.push(AiFlag { id, kind, severity: sev, text: text.to_string(), start: u16_at(body, at), fix, note: clip(&note, NOTE_MAX), source });
    };
    let brief_commit = ctx.brief.commitments.join(" ");
    for (si, (s, e)) in sents.iter().enumerate() {
        let sentence = &body[*s..*e];
        let sc = &cites[si];
        for c in claims::extract(sentence, &cx) {
            let at = s + c.start;
            if c.kind == ClaimKind::Promise {
                let covered = overlap(&c.text, &brief_commit) >= 0.5
                    || ctx.answer.is_some_and(|a| overlap(&c.text, a) >= 0.5)
                    || ctx.brief.answers.iter().any(|a| overlap(&c.text, &a.option_label) >= 0.6);
                if !covered {
                    flag(&mut out, AiFlagKind::Commitment, AiFlagSeverity::High, &c.text, at, None, format!("New promise: '{}'", clip(&c.text, 80)), None);
                    out.unresolved.push(format!("promise: {}", c.text));
                } else {
                    out.facts_checked += 1;
                }
                continue;
            }
            // 1. In a cited source. 2. In any allowed source (re-cited silently).
            let hit = sources.iter().filter(|x| sc.contains(&x.id)).find(|x| supports(x, &c)).or_else(|| sources.iter().find(|x| supports(x, &c)));
            if let Some(x) = hit {
                out.facts_checked += 1;
                if !cited.contains(&x.id) {
                    cited.push(x.id.clone());
                }
                continue;
            }
            // 3. Same kind and noun, different value: a contradiction with a fix. A sentence that
            // cites a message holding exactly one value of that kind is read the same way
            // ("Approved for ₹4,20,000 [t1]" against t1's only amount).
            let same_kind =
                |y: &Claim| y.kind == c.kind || matches!((y.kind, c.kind), (ClaimKind::Amount, ClaimKind::Number) | (ClaimKind::Number, ClaimKind::Amount));
            let same_noun = c
                .noun
                .as_ref()
                .and_then(|noun| sources.iter().find_map(|x| x.claims.iter().find(|y| y.noun.as_ref() == Some(noun) && same_kind(y)).map(|y| (x, y))))
                .or_else(|| {
                    let cands: Vec<(&Source<'_>, &Claim)> =
                        sources.iter().filter(|x| sc.contains(&x.id)).flat_map(|x| x.claims.iter().filter(|y| same_kind(y)).map(move |y| (x, y))).collect();
                    (cands.len() == 1).then(|| cands[0])
                });
            if let Some((x, y)) = same_noun.filter(|_| !c.kind.contact_like()) {
                flag(
                    &mut out,
                    AiFlagKind::Contradicted,
                    AiFlagSeverity::High,
                    &c.text,
                    at,
                    Some(y.text.clone()),
                    format!("{} says {} · {}", if x.id.starts_with('t') { "Thread" } else { "Your mail" }, y.text, x.label),
                    Some(x.id.clone()),
                );
                continue;
            }
            // 4. Unsupported: a placeholder (always, for addresses / links / phones / accounts).
            let ph = c.kind.placeholder(c.noun.as_deref());
            let note =
                if c.kind.contact_like() { format!("{} not in the thread or your mail", c.kind.id()) } else { format!("No source for {}", clip(&c.text, 60)) };
            flag(&mut out, AiFlagKind::Unsupported, AiFlagSeverity::High, &c.text, at, Some(ph), note, None);
            out.unresolved.push(format!("{}: {}", c.kind.id(), c.text));
        }
    }
    // Missed asks: every ask the brief answers has a matching sentence.
    for a in &ctx.brief.answers {
        let want = format!("{} {}", a.option_label, a.quote);
        let words = content_words(&want);
        let body_words = content_words(body);
        if !words.is_empty() && words.intersection(&body_words).count() == 0 {
            flag(&mut out, AiFlagKind::MissedAsk, AiFlagSeverity::High, "", 0, None, format!("Doesn't answer: '{}'", clip(&a.quote, 80)), None);
            out.unresolved.push(format!("missed ask: {}", a.quote));
        }
    }
    // Language.
    if let Some(d) = crate::ai::lang::detect_plain(body) {
        let want = ctx.language.trim();
        let ok = if want.is_empty() || want.eq_ignore_ascii_case("english") {
            d.english
        } else {
            d.name.eq_ignore_ascii_case(want)
                || d.code.contains("nep") && want.eq_ignore_ascii_case("nepali")
                || d.code.contains("hin") && want.eq_ignore_ascii_case("hindi")
        };
        if !ok {
            flag(
                &mut out,
                AiFlagKind::Language,
                AiFlagSeverity::High,
                "",
                0,
                None,
                format!("Written in {}, expected {}", d.name, if want.is_empty() { "English" } else { want }),
                None,
            );
        }
    }
    // Greeting names the main recipient.
    let fl = first_line(body);
    let fl_at = body.find(fl).unwrap_or(0);
    if looks_like_greeting(fl) {
        if let Some(r) = ctx.recipient_first.as_deref().filter(|r| !r.is_empty()) {
            let lower = fl.to_lowercase();
            let names_other = ctx.names.iter().any(|n| !n.eq_ignore_ascii_case(r) && lower.contains(&n.to_lowercase()));
            if !lower.contains(&r.to_lowercase()) && names_other {
                let fix = ctx.card.and_then(|c| c.greeting.clone());
                flag(&mut out, AiFlagKind::Recipient, AiFlagSeverity::High, fl, fl_at, fix, format!("The greeting doesn't name {r}"), None);
            }
        }
        if let Some(g) = ctx.card.and_then(|c| c.greeting.as_deref())
            && !fl.eq_ignore_ascii_case(g.trim())
            && !out.flags.iter().any(|x| x.kind == AiFlagKind::Recipient)
        {
            flag(
                &mut out,
                AiFlagKind::Tone,
                AiFlagSeverity::Low,
                fl,
                fl_at,
                Some(g.trim().to_string()),
                format!("You usually open with \"{}\"", clip(g, 40)),
                None,
            );
        }
    }
    // Banned phrases.
    let lower = body.to_lowercase();
    for b in ctx.banned {
        let bl = b.to_lowercase();
        if bl.trim().is_empty() {
            continue;
        }
        if let Some(i) = lower.find(&bl) {
            // Map the lower-case offset back (same length for most scripts; fall back to a search).
            let text = body.get(i..i + b.len()).filter(|t| t.to_lowercase() == bl).map(String::from).unwrap_or_else(|| b.clone());
            flag(&mut out, AiFlagKind::Phrase, AiFlagSeverity::Low, &text, i, Some(String::new()), format!("You usually delete \"{}\"", clip(b, 40)), None);
        }
    }
    // Length against the card.
    if let Some(m) = ctx.card.and_then(|c| c.median_words.map(|w| (w as f64 * c.length_bias).round() as usize)).filter(|m| *m > 0) {
        let words = body.split_whitespace().count();
        if words > m * 2 {
            flag(&mut out, AiFlagKind::Tone, AiFlagSeverity::Low, "", 0, None, format!("{words} words; you usually write about {m}"), None);
        }
    }
    // Remaining placeholders (informational, always listed).
    for m in placeholder_re().find_iter(body) {
        flag(&mut out, AiFlagKind::Placeholder, AiFlagSeverity::Info, m.as_str(), m.start(), None, "Fill this in".into(), None);
    }
    out.cited = cited;
    out
}

/// Apply edits to `body` (first occurrence of each `find`); returns the new body and how many
/// applied.
pub fn apply_edits(body: &str, edits: &[AiEdit]) -> (String, u32) {
    let mut s = body.to_string();
    let mut n = 0;
    for e in edits {
        if e.find.is_empty() {
            continue;
        }
        if let Some(i) = s.find(&e.find) {
            s.replace_range(i..i + e.find.len(), &e.replace);
            n += 1;
        }
    }
    // A deleted phrase can leave doubled spaces or a space before punctuation.
    let tidy = s.replace("  ", " ").replace(" ,", ",").replace(" .", ".");
    (tidy, n)
}

/// The sources an `AiVerify` lists: the thread messages and memory items it cites, plus the answer.
pub fn source_refs(f: &ThreadFacts, memory: &[MemItem], answer: Option<&str>, used: &[String]) -> Vec<AiSourceRef> {
    let mut out: Vec<AiSourceRef> = Vec::new();
    for m in &f.msgs {
        if used.contains(&m.tid()) {
            out.push(AiSourceRef {
                id: m.tid(),
                kind: AiSourceKind::Thread,
                label: m.label(),
                snippet: m.text.chars().take(200).collect(),
                thread_id: Some(f.thread_id.clone()),
                message_id: Some(m.id.clone()),
            });
        }
    }
    for it in memory {
        if used.contains(&it.id) {
            out.push(it.source_ref());
        }
    }
    if let Some(a) = answer.filter(|a| !a.trim().is_empty() && used.iter().any(|u| u == "ans")) {
        out.push(AiSourceRef {
            id: "ans".into(),
            kind: AiSourceKind::Answer,
            label: "your answer".into(),
            snippet: a.chars().take(200).collect(),
            thread_id: None,
            message_id: None,
        });
    }
    out
}

// ------------------------------------------------------------------ judge (V2)

#[derive(Debug, Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct JudgeIssue {
    pub span: String,
    pub kind: String,
    pub severity: String,
    pub fix: Option<String>,
    pub source: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct JudgeOut {
    pub ok: bool,
    pub issues: Vec<JudgeIssue>,
}

/// Parse the judge's reply (one tolerant pass as for chips). None: unreadable ("Not checked").
pub fn parse_judge(text: &str) -> Option<JudgeOut> {
    let t = text.trim();
    if let Ok(v) = serde_json::from_str::<JudgeOut>(t) {
        return Some(v);
    }
    let a = t.find('{')?;
    let b = t.rfind('}')?;
    if b <= a {
        return None;
    }
    let fixed = Regex::new(r",(\s*[}\]])").ok()?.replace_all(&t[a..=b], "$1").to_string();
    serde_json::from_str(&fixed).ok()
}

/// Should the judge run (§8.2)?
pub fn should_judge(v1: &V1, risk_med_or_more: bool, lite: bool, words: usize, ahead: bool) -> bool {
    ahead || lite || risk_med_or_more || words > 120 || v1.high_unfixed() > 0
}

/// Judge issues validated locally: the span must occur in the draft; a fix must pass V1 (a fix
/// that introduces an unsupported entity is discarded and the issue needs the reader). Returns
/// flags (ids continue after `first_id`) and their edits.
pub fn validate_judge(out: &JudgeOut, body: &str, ctx: &VerifyCtx<'_>, first_id: u32) -> (Vec<AiFlag>, Vec<AiEdit>) {
    let mut flags = Vec::new();
    let mut edits = Vec::new();
    let mut n = first_id;
    for i in out.issues.iter().take(6) {
        let span = i.span.trim();
        let missed = i.kind == "missed_ask";
        let at = if span.is_empty() { None } else { body.find(span) };
        if at.is_none() && !missed {
            continue;
        }
        let kind = match i.kind.as_str() {
            "unsupported_fact" => AiFlagKind::Unsupported,
            "wrong_value" => AiFlagKind::Contradicted,
            "missed_ask" => AiFlagKind::MissedAsk,
            "extra_commitment" => AiFlagKind::Commitment,
            "wrong_person" => AiFlagKind::Recipient,
            "wrong_language" => AiFlagKind::Language,
            _ => AiFlagKind::Tone,
        };
        let severity = if i.severity.eq_ignore_ascii_case("high") { AiFlagSeverity::High } else { AiFlagSeverity::Low };
        // A fix may only use text found in the sources.
        let fix = i.fix.clone().filter(|fx| {
            if fx.is_empty() {
                return true;
            }
            let empty = Brief::default();
            let fctx = VerifyCtx {
                facts: ctx.facts,
                memory: ctx.memory,
                answer: ctx.answer,
                brief: &empty,
                language: "",
                recipient_first: None,
                card: None,
                banned: &[],
                names: ctx.names.clone(),
                today: ctx.today,
            };
            let v = check(fx, &[], &fctx);
            !v.flags.iter().any(|f| matches!(f.kind, AiFlagKind::Unsupported | AiFlagKind::Contradicted))
        });
        let source = i.source.clone().filter(|s| ctx.facts.msg(s).is_some() || ctx.memory.iter().any(|m| m.id == *s) || s == "ans");
        n += 1;
        let id = format!("j{n}");
        let text = if missed && at.is_none() { String::new() } else { span.to_string() };
        if let (Some(fx), false) = (&fix, text.is_empty()) {
            edits.push(AiEdit { flag_id: id.clone(), find: text.clone(), replace: fx.clone() });
        }
        flags.push(AiFlag {
            id,
            kind,
            severity,
            start: at.map(|a| u16_at(body, a)).unwrap_or(0),
            text,
            fix,
            note: clip(&format!("Checked: {}", i.kind.replace('_', " ")), NOTE_MAX),
            source,
        });
    }
    (flags, edits)
}

/// §7.7: repair runs (once) when the judge returned a high issue with no fix that is not a
/// missing fact, more than 3 high issues, or a missed ask.
pub fn needs_repair(flags: &[AiFlag]) -> bool {
    let high: Vec<&AiFlag> = flags.iter().filter(|f| f.severity == AiFlagSeverity::High).collect();
    high.len() > 3 || flags.iter().any(|f| f.kind == AiFlagKind::MissedAsk) || high.iter().any(|f| f.fix.is_none() && f.kind != AiFlagKind::Unsupported)
}

#[cfg(test)]
mod tests;
