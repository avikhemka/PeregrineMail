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
    /// Where an address / link / phone / account string may come from (§17.1): his own words
    /// only. None for thread bodies; a past reply's own half (never what the other side wrote
    /// to him); the whole text for his facts and his answer.
    contact: Option<(&'a str, Vec<Claim>)>,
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

/// Word stems of `s` (≥ 4 letters; the first five letters of longer words), so "approve",
/// "approved" and "approval" meet.
fn stems(s: &str) -> HashSet<String> {
    s.split(|c: char| !c.is_alphanumeric()).filter(|w| w.chars().count() >= 4).map(|w| w.to_lowercase().chars().take(5).collect()).collect()
}

/// Is the detected language `d` the one asked for (`want` as the model or the card names it:
/// "English", "en", "Nepali", "Nepali (romanised)", "Hinglish")? None: a name this check does
/// not know, so it is not judged.
pub fn language_matches(want: &str, d: &crate::ai::lang::Detected) -> Option<bool> {
    let w = want.trim().to_lowercase();
    if w.is_empty() || w == "en" || w.contains("eng") {
        return Some(d.english);
    }
    if w.contains("nep") || w == "ne" {
        return Some(d.code.contains("nep"));
    }
    if w.contains("hin") || w == "hi" {
        return Some(d.code.contains("hin"));
    }
    if d.name.eq_ignore_ascii_case(want.trim()) {
        return Some(true);
    }
    None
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

/// A sentence that works a figure out of another ("half now", "the balance", "per unit", "20%
/// advance"): its number is not a slip of the source's, so it is never auto-fixed to it.
fn derived(sentence: &str) -> bool {
    const CUES: &[&str] = &[
        "half", "rest", "remaining", "balance", "each", "per", "advance", "partial", "part", "instalment", "installment", "split", "deposit", "first",
        "second", "remainder", "share", "%", "percent", "minus", "less", "plus", "after",
    ];
    let l = sentence.to_lowercase();
    CUES.iter().any(|c| if *c == "%" { l.contains('%') } else { l.split(|ch: char| !ch.is_alphanumeric()).any(|w| w == *c) })
}

/// The source's value written the way the draft wrote its own: the draft's currency prefix and
/// suffix around the source's figure ("₹2,60,000" fixed from "Rs 2,40,000" is "₹2,40,000").
pub fn in_notation(draft: &str, source: &str) -> String {
    let num = |t: &str| -> Option<(usize, usize)> {
        let a = t.find(|c: char| c.is_ascii_digit())?;
        let b = t.rfind(|c: char| c.is_ascii_digit())? + 1;
        Some((a, b))
    };
    let (Some((da, db)), Some((sa, sb))) = (num(draft), num(source)) else { return source.to_string() };
    let unit = |t: &str| t.chars().any(|c| c.is_alphabetic());
    // Only when both are plain figures (no "L" / "lakh" on one side and not the other).
    if unit(&draft[db..]) != unit(&source[sb..]) || unit(&source[sb..]) && draft[db..].trim() != source[sb..].trim() {
        return source.to_string();
    }
    format!("{}{}{}", &draft[..da], &source[sa..sb], &draft[db..])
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
        sources.push(Source { id: m.tid(), text: ht.as_str(), label: m.label(), claims, contact: None });
    }
    for it in ctx.memory {
        let ctxm = Ctx { reference: it.date.max(1), names: ctx.names.clone() };
        let claims = claims::extract(&it.text, &ctxm);
        let contact = match (it.kind, it.reply.as_deref()) {
            (AiSourceKind::PastReply, Some(r)) => Some((r, claims::extract(r, &ctxm))),
            (AiSourceKind::PastReply, None) => None,
            _ => Some((it.text.as_str(), claims.clone())),
        };
        sources.push(Source { id: it.id.clone(), text: it.text.as_str(), label: it.label.clone(), claims, contact });
    }
    if let Some(a) = ctx.answer.filter(|a| !a.trim().is_empty()) {
        let claims = claims::extract(a, &cx);
        sources.push(Source { id: "ans".into(), text: a, label: "your answer".into(), contact: Some((a, claims.clone())), claims });
    }
    let supports = |s: &Source<'_>, c: &Claim| -> bool {
        // An address, link, phone or account string counts only from the headers, his own
        // past mail or his answer: never because a mail body says it, nor because someone
        // else wrote it in a mail he once answered (§17.1).
        if c.kind.contact_like() {
            if c.kind == ClaimKind::Email && f.header_addrs.contains(&c.text.to_ascii_lowercase()) {
                return true;
            }
            return s.contact.as_ref().is_some_and(|(t, cl)| cl.iter().any(|x| x.agrees(c)) || norm_ws(t).contains(&norm_ws(&c.text)));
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
            // 3. Same kind and noun, different value: a contradiction with a fix. The sources
            // the sentence cites are looked at first, then the newest message first (a revised
            // figure supersedes the old one); when sources disagree on the noun's value nothing
            // is fixed automatically. A sentence that cites a message holding exactly one value
            // of that kind is read the same way ("Approved for ₹4,20,000 [t1]" against t1's only
            // amount), but only for a claim with no noun that is the sentence's only one of its
            // kind: a derived figure ("half now, ₹1,20,000") is not a slip of the source's.
            let same_kind =
                |y: &Claim| y.kind == c.kind || matches!((y.kind, c.kind), (ClaimKind::Amount, ClaimKind::Number) | (ClaimKind::Number, ClaimKind::Amount));
            if !c.kind.contact_like() {
                let order: Vec<&Source<'_>> = {
                    let mut v: Vec<&Source<'_>> = sources.iter().filter(|x| sc.contains(&x.id)).collect();
                    let mut rest: Vec<&Source<'_>> = sources.iter().filter(|x| !sc.contains(&x.id) && x.id.starts_with('t')).collect();
                    rest.sort_by_key(|x| std::cmp::Reverse(x.id[1..].parse::<usize>().unwrap_or(0)));
                    v.extend(rest);
                    v.extend(sources.iter().filter(|x| !sc.contains(&x.id) && !x.id.starts_with('t')));
                    v
                };
                let by_noun: Vec<(&Source<'_>, &Claim)> = match c.noun.as_ref() {
                    Some(noun) => order.iter().filter_map(|x| x.claims.iter().find(|y| y.noun.as_ref() == Some(noun) && same_kind(y)).map(|y| (*x, y))).collect(),
                    None => Vec::new(),
                };
                let found = if !by_noun.is_empty() {
                    Some(by_noun)
                } else if c.noun.is_none() {
                    let cands: Vec<(&Source<'_>, &Claim)> =
                        sources.iter().filter(|x| sc.contains(&x.id)).flat_map(|x| x.claims.iter().filter(|y| same_kind(y)).map(move |y| (x, y))).collect();
                    let alone = claims::extract(sentence, &cx).iter().filter(|y| same_kind(y)).count() == 1 && !derived(sentence);
                    match (cands.len(), alone) {
                        (1, true) => Some(cands),
                        (1, false) => {
                            let (x, y) = cands[0];
                            flag(&mut out, AiFlagKind::Unsupported, AiFlagSeverity::High, &c.text, at, None, format!("No source for {} ({} says {})", clip(&c.text, 40), x.label, y.text), Some(x.id.clone()));
                            out.unresolved.push(format!("{}: {}", c.kind.id(), c.text));
                            continue;
                        }
                        _ => None,
                    }
                } else {
                    None
                };
                if let Some(hits) = found {
                    let (x, y) = hits[0];
                    let disagree = hits.iter().any(|(_, z)| !z.agrees(y));
                    if disagree {
                        let vals: Vec<String> = hits.iter().map(|(s2, z)| format!("{} ({})", z.text, s2.label)).collect::<Vec<_>>();
                        flag(&mut out, AiFlagKind::Contradicted, AiFlagSeverity::High, &c.text, at, None, format!("Sources differ: {}", vals.join(" · ")), Some(x.id.clone()));
                    } else {
                        flag(
                            &mut out,
                            AiFlagKind::Contradicted,
                            AiFlagSeverity::High,
                            &c.text,
                            at,
                            Some(in_notation(&c.text, &y.text)),
                            format!("{} says {} · {}", if x.id.starts_with('t') { "Thread" } else { "Your mail" }, y.text, x.label),
                            Some(x.id.clone()),
                        );
                    }
                    continue;
                }
            }
            // 4. Unsupported: a placeholder (always, for addresses / links / phones / accounts).
            let ph = c.kind.placeholder(c.noun.as_deref());
            let note =
                if c.kind.contact_like() { format!("{} not in the thread or your mail", c.kind.id()) } else { format!("No source for {}", clip(&c.text, 60)) };
            flag(&mut out, AiFlagKind::Unsupported, AiFlagSeverity::High, &c.text, at, Some(ph), note, None);
            out.unresolved.push(format!("{}: {}", c.kind.id(), c.text));
        }
    }
    // Missed asks: every ask the brief answers has a matching sentence. Matched on the quote's
    // document ids and figures, then on word stems ("approve" / "approved"); skipped when the
    // draft is in another language than the ask (the words cannot match). A candidate only:
    // the judge settles it (§8.1).
    let body_lang = crate::ai::lang::detect_plain(body);
    let body_claims = claims::extract(body, &cx);
    let body_stems = stems(body);
    for a in &ctx.brief.answers {
        let q_claims: Vec<Claim> = claims::extract(&a.quote, &cx).into_iter().filter(|x| matches!(x.kind, ClaimKind::DocId | ClaimKind::Amount | ClaimKind::Number | ClaimKind::Date | ClaimKind::Time)).collect();
        if q_claims.iter().any(|q| body_claims.iter().any(|b| b.agrees(q))) {
            continue;
        }
        let other_lang = match (crate::ai::lang::detect_plain(&a.quote), &body_lang) {
            (Some(q), Some(d)) => q.english != d.english || (!q.english && q.code != d.code && !(q.code.contains("nep") && d.code.contains("nep")) && !(q.code.contains("hin") && d.code.contains("hin"))),
            _ => false,
        };
        if other_lang {
            continue;
        }
        let want = stems(&format!("{} {}", a.option_label, a.quote));
        if !want.is_empty() && want.intersection(&body_stems).count() == 0 {
            flag(&mut out, AiFlagKind::MissedAsk, AiFlagSeverity::High, "", 0, None, format!("Doesn't answer: '{}'", clip(&a.quote, 80)), None);
            out.unresolved.push(format!("missed ask: {}", a.quote));
        }
    }
    // Language: the brief's language, compared by family ("Nepali (romanised)" is Nepali); a
    // language name this check does not know is not judged.
    if let Some(d) = &body_lang {
        let want = ctx.language.trim();
        if let Some(false) = language_matches(want, d) {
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

/// V1's missed-ask and language flags are candidates (§8.1: "goes to the judge"): once the judge
/// has read the draft and reported no missed ask (no wrong language), they are dropped; without
/// a judge they stand.
pub fn settle(v1_flags: Vec<AiFlag>, judge: &[AiFlag], judged: bool) -> Vec<AiFlag> {
    if !judged {
        return v1_flags;
    }
    let judge_missed = judge.iter().any(|f| f.kind == AiFlagKind::MissedAsk);
    let judge_lang = judge.iter().any(|f| f.kind == AiFlagKind::Language);
    v1_flags.into_iter().filter(|f| !(f.kind == AiFlagKind::MissedAsk && !judge_missed || f.kind == AiFlagKind::Language && !judge_lang)).collect()
}

/// A judge "missed ask" about an ask he left out in "answer each" is dropped: by its words when
/// it names one (closer to a left-out ask than to every kept one), and when it names none, as
/// soon as anything was left out and V1 found every kept ask answered.
pub fn drop_left_out(flags: &mut Vec<AiFlag>, brief: &Brief, v1: &V1) {
    if brief.left_out.is_empty() && !brief.answers.is_empty() {
        return;
    }
    let v1_missed = v1.flags.iter().any(|f| f.kind == AiFlagKind::MissedAsk);
    flags.retain(|f| {
        if f.kind != AiFlagKind::MissedAsk {
            return true;
        }
        if brief.answers.is_empty() {
            return false;
        }
        let words = stems(&format!("{} {}", f.text, f.fix.clone().unwrap_or_default()));
        if words.is_empty() {
            return v1_missed;
        }
        let score = |q: &str| words.intersection(&stems(q)).count();
        let out = brief.left_out.iter().map(|q| score(q)).max().unwrap_or(0);
        let kept = brief.answers.iter().map(|a| score(&a.quote)).max().unwrap_or(0);
        !(out > kept)
    });
}

/// §7.7: repair runs (once) when the judge returned a high issue with no fix that is not a
/// missing fact, more than 3 high issues, or a missed ask.
pub fn needs_repair(flags: &[AiFlag]) -> bool {
    let high: Vec<&AiFlag> = flags.iter().filter(|f| f.severity == AiFlagSeverity::High).collect();
    high.len() > 3 || flags.iter().any(|f| f.kind == AiFlagKind::MissedAsk) || high.iter().any(|f| f.fix.is_none() && f.kind != AiFlagKind::Unsupported)
}

#[cfg(test)]
mod tests;
