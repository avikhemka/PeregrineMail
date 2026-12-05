//! Learning (docs/answer-chips.md §10), local only and only with `ai.chips.learn` on.
//!
//! * Priors: Beta-smoothed pick rates of each intent family, backing off from the counterpart to
//!   the domain to (thread kind, header role) to everything; before there are enough picks, his
//!   own reply history with the counterpart (reply pairs) stands in, weighted lower.
//! * Calibration: isotonic regression (pool-adjacent-violators) of the blended score against
//!   picked / not picked over the last 500 shown chips; identity below 50.
//! * The prepare threshold adapts to how often prepared drafts are used (0.45–0.8).
//! * From each sent chip draft: edit ratio, sentence-level lessons, deleted phrases (avoided at
//!   3 deletions and kept in none), greeting / sign-off corrections (the card's after 2), the
//!   length bias, and style notes proposed (never applied) after 3 sightings.

use std::collections::HashMap;

use super::chips::Learned;
use super::claims;
use super::intent::family;
use crate::appdb::{AppDb, ChipEventRow, EditLesson};

pub const CAL_WINDOW: usize = 500;
pub const CAL_MIN: usize = 50;
pub const CAL_REFIT_EVERY: u32 = 25;
pub const PREPARE_DEFAULT: f64 = 0.55;
pub const PREPARE_MIN: f64 = 0.45;
pub const PREPARE_MAX: f64 = 0.8;
pub const PREPARE_SAMPLES: usize = 40;
pub const BANNED_AT: u32 = 3;
pub const CARD_FIX_AT: u32 = 2;
pub const NOTE_AT: u32 = 3;
pub const LESSON_EDIT_RATIO: f64 = 0.08;
pub const RETAIN_DAYS: i64 = 90;
const PRIOR_MIN_N: f64 = 3.0;

pub const K_CAL: &str = "learn:calibration";
pub const K_CAL_AT: &str = "learn:calibration:events";
pub const K_PREPARE: &str = "learn:prepare";

/// Pool-adjacent-violators: a monotone step table `(score from, p)` fitted to (score, 0/1).
pub fn fit_isotonic(mut samples: Vec<(f64, f64)>) -> Vec<(f64, f64)> {
    samples.retain(|(s, _)| s.is_finite());
    samples.sort_by(|a, b| a.0.total_cmp(&b.0));
    // Blocks: (start score, sum, weight).
    let mut blocks: Vec<(f64, f64, f64)> = Vec::new();
    for (s, y) in samples {
        blocks.push((s, y, 1.0));
        while blocks.len() >= 2 {
            let n = blocks.len();
            let (a, b) = (blocks[n - 2], blocks[n - 1]);
            if a.1 / a.2 > b.1 / b.2 {
                blocks.pop();
                blocks[n - 2] = (a.0, a.1 + b.1, a.2 + b.2);
            } else {
                break;
            }
        }
    }
    blocks.into_iter().map(|(s, sum, w)| (s, sum / w)).collect()
}

/// The calibration table (identity below [`CAL_MIN`] samples), refitted every
/// [`CAL_REFIT_EVERY`] new shown/picked events and cached in `reply_state`.
pub fn calibration(db: &AppDb) -> Vec<(f64, f64)> {
    let events = db.chip_events(&["shown", "picked"], 0, CAL_WINDOW * 3).unwrap_or_default();
    let count = events.len() as u32;
    let cached_at: u32 = db.reply_state_get(K_CAL_AT).ok().flatten().and_then(|s| s.parse().ok()).unwrap_or(u32::MAX);
    if cached_at != u32::MAX
        && count < cached_at + CAL_REFIT_EVERY
        && count >= cached_at
        && let Some(t) = db.reply_state_get(K_CAL).ok().flatten().and_then(|s| serde_json::from_str::<Vec<(f64, f64)>>(&s).ok())
    {
        return t;
    }
    let table = fit_from_events(&events);
    let _ = db.reply_state_set(K_CAL, &serde_json::to_string(&table).unwrap_or_else(|_| "[]".into()));
    let _ = db.reply_state_set(K_CAL_AT, &count.to_string());
    table
}

/// (score, picked) per shown chip: `shown` rows carry the blended score in `p`; a `picked` row
/// for the same (thread, version, chip) marks it.
pub fn fit_from_events(events: &[ChipEventRow]) -> Vec<(f64, f64)> {
    let picked: std::collections::HashSet<(String, String, String)> =
        events.iter().filter(|e| e.kind == "picked").filter_map(|e| Some((e.thread_id.clone(), e.version.clone(), e.chip_id.clone()?))).collect();
    let samples: Vec<(f64, f64)> = events
        .iter()
        .filter(|e| e.kind == "shown")
        .filter_map(|e| {
            let s = e.p?;
            let hit = e.chip_id.as_ref().is_some_and(|c| picked.contains(&(e.thread_id.clone(), e.version.clone(), c.clone())));
            Some((s, if hit { 1.0 } else { 0.0 }))
        })
        .take(CAL_WINDOW)
        .collect();
    if samples.len() < CAL_MIN {
        return Vec::new();
    }
    fit_isotonic(samples)
}

/// Context of a chip set for priors.
#[derive(Debug, Clone, Default)]
pub struct PriorCtx<'a> {
    pub account_id: &'a str,
    pub counterpart: Option<&'a str>,
    pub domain: Option<&'a str>,
    pub thread_kind: &'a str,
    pub header_role: &'a str,
    /// The counterpart's first name (why-lines).
    pub who: Option<&'a str>,
}

#[derive(Debug, Default, Clone, Copy)]
struct Counts {
    shown: f64,
    picked: f64,
}

/// Pick-rate priors per intent family from events, backing off through the levels; reply pairs
/// with the counterpart stand in before there are enough picks.
pub fn priors(db: &AppDb, cx: &PriorCtx<'_>) -> (HashMap<String, (f64, u32)>, HashMap<String, String>) {
    let events = db.chip_events(&["shown", "picked", "other", "repliedPlain", "discarded"], 0, 4_000).unwrap_or_default();
    let negatives: std::collections::HashSet<(String, String)> =
        events.iter().filter(|e| matches!(e.kind.as_str(), "other" | "repliedPlain" | "discarded")).map(|e| (e.thread_id.clone(), e.version.clone())).collect();
    let picked: std::collections::HashSet<(String, String, String)> =
        events.iter().filter(|e| e.kind == "picked").filter_map(|e| Some((e.thread_id.clone(), e.version.clone(), e.chip_id.clone()?))).collect();
    // levels: 0 counterpart, 1 domain, 2 (kind, role), 3 all.
    let mut lv: [HashMap<String, Counts>; 4] = Default::default();
    for e in events.iter().filter(|e| e.kind == "shown" && e.account_id == cx.account_id) {
        let Some(intent) = &e.intent else { continue };
        let fam = family(intent).to_string();
        let hit = e.chip_id.as_ref().is_some_and(|c| picked.contains(&(e.thread_id.clone(), e.version.clone(), c.clone())));
        let neg = negatives.contains(&(e.thread_id.clone(), e.version.clone()));
        // A negative signal weighs half a non-pick.
        let w = if neg && !hit { 0.5 } else { 1.0 };
        let add = |m: &mut HashMap<String, Counts>| {
            let c = m.entry(fam.clone()).or_default();
            c.shown += w;
            if hit {
                c.picked += 1.0;
            }
        };
        if cx.counterpart.is_some() && e.counterpart.as_deref() == cx.counterpart {
            add(&mut lv[0]);
        }
        if cx.domain.is_some() && e.domain.as_deref() == cx.domain {
            add(&mut lv[1]);
        }
        if e.thread_kind.as_deref() == Some(cx.thread_kind) && e.header_role.as_deref() == Some(cx.header_role) {
            add(&mut lv[2]);
        }
        add(&mut lv[3]);
    }
    let mut out: HashMap<String, (f64, u32)> = HashMap::new();
    for fam in super::intent::INTENTS {
        for level in &lv {
            if let Some(c) = level.get(fam).filter(|c| c.shown >= PRIOR_MIN_N) {
                // Beta(1, 1) smoothing.
                out.insert(fam.to_string(), ((c.picked + 1.0) / (c.shown + 2.0), c.shown.round() as u32));
                break;
            }
        }
    }
    // His reply history with this person: the share of each decision, as a weaker prior.
    let mut why = HashMap::new();
    if let Some(cp) = cx.counterpart {
        let pairs = db.reply_pairs_with(cx.account_id, Some(cp), None, 200).unwrap_or_default();
        let n = pairs.len();
        if n > 0 {
            let mut by: HashMap<&str, usize> = HashMap::new();
            for p in &pairs {
                *by.entry(family(&p.intent)).or_default() += 1;
            }
            for (fam, k) in by {
                out.entry(fam.to_string()).or_insert(((k as f64 + 1.0) / (n as f64 + 2.0), (n / 2) as u32));
                if n >= 3 && k >= 3 {
                    let verb = match fam {
                        "approve" => "approved",
                        "decline" => "declined",
                        "confirm" => "confirmed",
                        "schedule" => "scheduled",
                        "delegate" => "handed off",
                        "defer" => "held",
                        "provide" => "sent what was asked",
                        "ask" => "asked first",
                        "ack" => "acknowledged",
                        _ => continue,
                    };
                    let who = cx.who.map(|w| format!(" from {w}")).unwrap_or_default();
                    why.insert(fam.to_string(), format!("you {verb} {k} of {n} like this{who}"));
                }
            }
        }
    }
    (out, why)
}

/// His earlier answers for a slot with this counterpart (newest first): (slot, value, note).
pub fn answer_history(db: &AppDb, counterpart: Option<&str>) -> Vec<(String, String, String)> {
    let Some(cp) = counterpart else { return Vec::new() };
    let mut out: Vec<(String, String, String)> = Vec::new();
    for e in db.chip_events(&["answered"], 0, 500).unwrap_or_default() {
        if e.counterpart.as_deref() != Some(cp) {
            continue;
        }
        if let (Some(slot), Some(v)) = (e.slot, e.answer)
            && !v.trim().is_empty()
            && !out.iter().any(|(s, x, _)| *s == slot && x.eq_ignore_ascii_case(&v))
        {
            out.push((slot, v, "your usual".into()));
        }
    }
    out.truncate(6);
    out
}

/// Everything [`Learned`] needs for one thread.
pub fn learned_for(db: &AppDb, cx: &PriorCtx<'_>, enabled: bool) -> Learned {
    if !enabled {
        return Learned::default();
    }
    let (prior, why) = priors(db, cx);
    let mut delegate_why = HashMap::new();
    // "Sita handled 14 of these": hand-off counts from the org edges for the thread kind.
    for e in db.org_edges_for(cx.account_id, &[cx.thread_kind.to_string()]).unwrap_or_default() {
        if e.n >= 3 {
            let name = db
                .contact_card_get(cx.account_id, &e.person)
                .ok()
                .flatten()
                .and_then(|c| c.name)
                .and_then(|n| n.split_whitespace().next().map(String::from))
                .unwrap_or_else(|| e.person.split('@').next().unwrap_or("").to_string());
            delegate_why.insert(e.person.clone(), format!("{name} handled {} of these", e.n));
        }
    }
    let no_reply_prior =
        cx.counterpart.and_then(|cp| db.contact_card_get(cx.account_id, cp).ok().flatten()).and_then(|c| Some((1.0 - c.my_reply_rate?, c.n_replies / 2)));
    Learned { prior, no_reply_prior, calibration: calibration(db), answers: answer_history(db, cx.counterpart), why, delegate_why }
}

/// The prepare threshold now (§10.2): 0.55 by default, adapted to how often prepared drafts are
/// used over the last 40.
pub fn prepare_threshold(db: &AppDb) -> f64 {
    db.reply_state_get(K_PREPARE).ok().flatten().and_then(|s| s.parse::<f64>().ok()).unwrap_or(PREPARE_DEFAULT).clamp(PREPARE_MIN, PREPARE_MAX)
}

/// Re-tune the threshold from the newest [`PREPARE_SAMPLES`] preparations. Returns the new one.
pub fn adapt_threshold(db: &AppDb) -> f64 {
    let cur = prepare_threshold(db);
    let made = db.chip_events(&["prepared"], 0, PREPARE_SAMPLES).unwrap_or_default();
    if made.len() < PREPARE_SAMPLES {
        return cur;
    }
    let since = made.last().map(|e| e.at).unwrap_or(0);
    let used = db.chip_events(&["picked"], since, 10_000).unwrap_or_default().into_iter().filter(|e| e.prepared_hit == Some(true)).count();
    let rate = used as f64 / made.len() as f64;
    let next = if rate < 0.5 {
        (cur + 0.05).min(PREPARE_MAX)
    } else if rate > 0.75 {
        (cur - 0.05).max(PREPARE_MIN)
    } else {
        cur
    };
    if (next - cur).abs() > 1e-9 {
        let _ = db.reply_state_set(K_PREPARE, &format!("{next:.2}"));
    }
    next
}

// ------------------------------------------------------------------ edits

fn words(s: &str) -> Vec<String> {
    s.split_whitespace().map(|w| w.trim_matches(|c: char| !c.is_alphanumeric()).to_lowercase()).filter(|w| !w.is_empty()).collect()
}

/// Word-level edit distance / the longer length (0 = unchanged).
pub fn edit_ratio(draft: &str, sent: &str) -> f64 {
    let (a, b) = (words(draft), words(sent));
    let n = a.len().max(b.len());
    if n == 0 {
        return 0.0;
    }
    // Bounded: very long texts compare their first 800 words.
    let a = &a[..a.len().min(800)];
    let b = &b[..b.len().min(800)];
    let mut prev: Vec<usize> = (0..=b.len()).collect();
    let mut cur = vec![0; b.len() + 1];
    for i in 1..=a.len() {
        cur[0] = i;
        for j in 1..=b.len() {
            cur[j] = (prev[j] + 1).min(cur[j - 1] + 1).min(prev[j - 1] + usize::from(a[i - 1] != b[j - 1]));
        }
        std::mem::swap(&mut prev, &mut cur);
    }
    prev[b.len()] as f64 / n as f64
}

fn content(s: &str) -> std::collections::HashSet<String> {
    words(s).into_iter().filter(|w| w.chars().count() >= 3).collect()
}

/// Sentence-aligned changes: (draft sentence, what it became or "" when deleted).
pub fn sentence_changes(draft: &str, sent: &str) -> Vec<(String, String)> {
    let ds: Vec<&str> = claims::sentences(draft).into_iter().map(|(a, b)| &draft[a..b]).collect();
    let ss: Vec<&str> = claims::sentences(sent).into_iter().map(|(a, b)| &sent[a..b]).collect();
    let mut out = Vec::new();
    for d in ds {
        if ss.iter().any(|s| s.trim() == d.trim()) {
            continue;
        }
        let dc = content(d);
        let best = ss
            .iter()
            .map(|s| {
                let sc = content(s);
                let inter = dc.intersection(&sc).count() as f64;
                (s, if dc.is_empty() { 0.0 } else { inter / dc.len().max(sc.len()) as f64 })
            })
            .max_by(|a, b| a.1.total_cmp(&b.1));
        match best {
            Some((s, r)) if r >= 0.3 => out.push((d.trim().to_string(), s.trim().to_string())),
            _ => out.push((d.trim().to_string(), String::new())),
        }
    }
    out
}

/// The opening phrase of a deleted sentence (2–8 words, up to its first punctuation).
fn phrase_of(s: &str) -> Option<String> {
    let head = s.split([',', '.', '!', '?', ';', '\n']).next()?.trim();
    let n = head.split_whitespace().count();
    (2..=8).contains(&n).then(|| head.to_string())
}

fn greeting_line(s: &str) -> Option<String> {
    let l = s.lines().find(|l| !l.trim().is_empty())?.trim();
    (l.split_whitespace().count() <= 5 && (l.ends_with(',') || l.ends_with('!'))).then(|| l.to_string())
}

fn signoff_line(s: &str) -> Option<String> {
    let lines: Vec<&str> = s.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
    let n = lines.len();
    if n < 2 {
        return None;
    }
    // "Regards,\nAbhi" or "Regards, Abhi".
    let two = format!("{} {}", lines[n - 2], lines[n - 1]);
    if lines[n - 2].ends_with(',') && lines[n - 1].split_whitespace().count() <= 3 {
        return Some(two);
    }
    (lines[n - 1].split_whitespace().count() <= 4 && lines[n - 1].contains(',')).then(|| lines[n - 1].to_string())
}

/// What a `sent` event teaches (§10.2 items 4–8). `draft`: as inserted after repairs; `sent`:
/// his own part of what he sent. Returns the edit ratio.
pub fn learn_from_sent(db: &AppDb, account_id: &str, counterpart: Option<&str>, intent: Option<&str>, draft: &str, sent: &str, now: i64) -> f64 {
    let ratio = edit_ratio(draft, sent);
    let lesson = |kind: &str, d: Option<String>, f: Option<String>, state: &str| EditLesson {
        id: 0,
        at: now,
        account_id: account_id.into(),
        counterpart: counterpart.map(String::from),
        intent: intent.map(String::from),
        kind: kind.into(),
        draft_span: d,
        final_span: f,
        n: 1,
        state: state.into(),
    };
    if ratio > LESSON_EDIT_RATIO {
        let changes = sentence_changes(draft, sent);
        for (d, f) in changes.iter().take(6) {
            let _ = db.edit_lesson_bump(&lesson("span", Some(clip(d, 200)), Some(clip(f, 200)), "active"));
            // Deleted phrases: avoided after 3 deletions, unless he kept it somewhere.
            if f.is_empty()
                && let Some(p) = phrase_of(d)
            {
                let mut cand = lesson("deleted", Some(p.clone()), None, "candidate");
                cand.counterpart = None;
                if let Ok(id) = db.edit_lesson_bump(&cand) {
                    let n = db.edit_lesson_get(id).ok().flatten().map(|l| l.n).unwrap_or(0);
                    let kept = db
                        .chip_events(&["sent"], 0, 500)
                        .unwrap_or_default()
                        .iter()
                        .any(|e| e.sent_text.as_deref().is_some_and(|t| t.to_lowercase().contains(&p.to_lowercase())));
                    let already =
                        db.edit_lessons(Some(account_id), Some("banned"), 200).unwrap_or_default().iter().any(|l| l.draft_span.as_deref() == Some(p.as_str()));
                    if n >= BANNED_AT && !kept && !already {
                        let mut b = lesson("banned", Some(p), None, "active");
                        b.counterpart = None;
                        let _ = db.edit_lesson_bump(&b);
                    }
                }
            }
        }
    }
    // Greeting / sign-off corrections: the card's after 2.
    if let Some(cp) = counterpart {
        for (kind, d, s) in [("greeting", greeting_line(draft), greeting_line(sent)), ("signoff", signoff_line(draft), signoff_line(sent))] {
            if let (Some(d), Some(s)) = (d, s)
                && d != s
                && let Ok(id) = db.edit_lesson_bump(&lesson(kind, Some(d), Some(s.clone()), "active"))
                && db.edit_lesson_get(id).ok().flatten().is_some_and(|l| l.n >= CARD_FIX_AT)
                && let Ok(Some(mut c)) = db.contact_card_get(account_id, cp)
            {
                if kind == "greeting" {
                    c.greeting = Some(s);
                } else {
                    c.signoff = Some(s);
                }
                let _ = db.contact_card_put(&c);
            }
        }
        // Length bias (EMA of sent / draft words).
        let (dw, sw) = (draft.split_whitespace().count(), sent.split_whitespace().count());
        if dw >= 5
            && let Ok(Some(mut c)) = db.contact_card_get(account_id, cp)
        {
            let r = (sw as f64 / dw as f64).clamp(0.3, 3.0);
            c.length_bias = (0.8 * c.length_bias + 0.2 * r).clamp(0.3, 3.0);
            let _ = db.contact_card_put(&c);
        }
    }
    // Style notes proposed (never auto-applied).
    let notes = style_notes(draft, sent);
    for note in notes {
        let mut l = lesson("note", Some(note), None, "proposed");
        l.counterpart = None;
        let _ = db.edit_lesson_bump(&l);
    }
    ratio
}

/// Patterns a single sent draft shows (counted across drafts; proposed at [`NOTE_AT`]).
pub fn style_notes(draft: &str, sent: &str) -> Vec<String> {
    let mut out = Vec::new();
    let ds: Vec<&str> = claims::sentences(draft).into_iter().map(|(a, b)| &draft[a..b]).collect();
    let body_first = ds.iter().find(|s| greeting_line(s).is_none()).copied();
    if let Some(first) = body_first
        && !sent.contains(first.trim())
        && first.split_whitespace().count() <= 12
    {
        out.push("Skip the opening pleasantry; start with the answer.".into());
    }
    let (dw, sw) = (draft.split_whitespace().count(), sent.split_whitespace().count());
    if dw >= 20 && (sw as f64) < 0.7 * dw as f64 {
        out.push("Keep replies shorter than the drafts have been.".into());
    }
    out
}

fn clip(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

/// Proposed notes seen at least [`NOTE_AT`] times, and avoided phrases (Settings).
pub fn proposed_notes(db: &AppDb) -> Vec<EditLesson> {
    db.edit_lessons(None, Some("note"), 100).unwrap_or_default().into_iter().filter(|l| l.state == "proposed" && l.n >= NOTE_AT).collect()
}

pub fn avoided(db: &AppDb) -> Vec<EditLesson> {
    db.edit_lessons(None, Some("banned"), 200).unwrap_or_default().into_iter().filter(|l| l.state == "active").collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn isotonic_is_monotone_and_identity_below_minimum() {
        let t = fit_isotonic(vec![(0.1, 0.0), (0.2, 1.0), (0.3, 0.0), (0.8, 1.0), (0.9, 1.0)]);
        assert!(t.windows(2).all(|w| w[0].1 <= w[1].1), "{t:?}");
        assert_eq!(super::super::chips::calibrate(&[], 0.42), 0.42, "identity");
        let few: Vec<ChipEventRow> =
            (0..10).map(|i| ChipEventRow { kind: "shown".into(), p: Some(i as f64 / 10.0), chip_id: Some(format!("c{i}")), ..Default::default() }).collect();
        assert!(fit_from_events(&few).is_empty(), "identity until 50 events");
        let mut many: Vec<ChipEventRow> = (0..120)
            .map(|i| ChipEventRow {
                kind: "shown".into(),
                thread_id: format!("t{i}"),
                version: "v".into(),
                p: Some((i % 10) as f64 / 10.0),
                chip_id: Some("c".into()),
                ..Default::default()
            })
            .collect();
        // High scores get picked.
        for i in 0..120 {
            if i % 10 >= 6 {
                many.push(ChipEventRow {
                    kind: "picked".into(),
                    thread_id: format!("t{i}"),
                    version: "v".into(),
                    chip_id: Some("c".into()),
                    ..Default::default()
                });
            }
        }
        let t = fit_from_events(&many);
        assert!(!t.is_empty());
        let cal = |x| super::super::chips::calibrate(&t, x);
        assert!(cal(0.1) < 0.2 && cal(0.9) > 0.8, "{t:?}");
        assert!(t.windows(2).all(|w| w[0].1 <= w[1].1));
    }

    #[test]
    fn priors_back_off_and_threshold_adapts() {
        let tdb = crate::appdb::testutil::open();
        let db = &tdb.db;
        let ev = |kind: &str, t: &str, chip: &str, intent: &str, cp: &str| ChipEventRow {
            at: 1,
            account_id: "a".into(),
            thread_id: t.into(),
            version: "v".into(),
            kind: kind.into(),
            chip_id: Some(chip.into()),
            intent: Some(intent.into()),
            counterpart: Some(cp.into()),
            domain: Some("x.example".into()),
            thread_kind: Some("approval".into()),
            header_role: Some("to".into()),
            ..Default::default()
        };
        for i in 0..6 {
            let t = format!("t{i}");
            db.chip_event_add(&ev("shown", &t, "ap", "approve", "ravi@x.example")).unwrap();
            db.chip_event_add(&ev("shown", &t, "de", "decline", "ravi@x.example")).unwrap();
            db.chip_event_add(&ev("picked", &t, "ap", "approve", "ravi@x.example")).unwrap();
        }
        let cx = PriorCtx {
            account_id: "a",
            counterpart: Some("ravi@x.example"),
            domain: Some("x.example"),
            thread_kind: "approval",
            header_role: "to",
            who: Some("Ravi"),
        };
        let (p, _) = priors(db, &cx);
        assert!(p["approve"].0 > 0.8 && p["decline"].0 < 0.2, "{p:?}");
        assert_eq!(p["approve"].1, 6);
        // Another sender at the same domain backs off to the domain level.
        let cx2 = PriorCtx { counterpart: Some("sita@x.example"), ..cx.clone() };
        assert!(priors(db, &cx2).0["approve"].0 > 0.8);
        // Threshold: 40 preparations, few used → rises, bounded.
        assert_eq!(prepare_threshold(db), PREPARE_DEFAULT);
        for _ in 0..40 {
            db.chip_event_add(&ChipEventRow { at: 2, account_id: "a".into(), kind: "prepared".into(), ..Default::default() }).unwrap();
        }
        assert!((adapt_threshold(db) - 0.60).abs() < 1e-9);
        for _ in 0..10 {
            adapt_threshold(db);
        }
        assert!((prepare_threshold(db) - PREPARE_MAX).abs() < 1e-9, "max 0.8");
    }

    #[test]
    fn banned_phrase_at_three_and_card_correction_at_two() {
        let tdb = crate::appdb::testutil::open();
        let db = &tdb.db;
        db.contact_card_put(&crate::appdb::ContactCard {
            account_id: "a".into(),
            addr: "ravi@x".into(),
            domain: "x".into(),
            greeting: Some("Dear Ravi,".into()),
            length_bias: 1.0,
            n_replies: 6,
            ..Default::default()
        })
        .unwrap();
        let draft = "Dear Ravi,\nI hope this email finds you well. Approved, please process PO-4471 today.\nRegards, Abhi";
        let sent = "Ravi ji,\nApproved, please process PO-4471 today.\nRegards, Abhi";
        for i in 0..3 {
            let r = learn_from_sent(db, "a", Some("ravi@x"), Some("approve"), draft, sent, 100 + i);
            assert!(r > LESSON_EDIT_RATIO);
            let banned = avoided(db);
            assert_eq!(banned.len(), usize::from(i >= 2), "banned only at the third deletion");
            let card = db.contact_card_get("a", "ravi@x").unwrap().unwrap();
            assert_eq!(card.greeting.as_deref(), Some(if i >= 1 { "Ravi ji," } else { "Dear Ravi," }), "card fixed at 2");
        }
        assert_eq!(avoided(db)[0].draft_span.as_deref(), Some("I hope this email finds you well"));
        assert_eq!(proposed_notes(db).len(), 1, "skip the pleasantry, proposed at 3");
        assert!(db.contact_card_get("a", "ravi@x").unwrap().unwrap().length_bias < 1.0);
        assert_eq!(edit_ratio("a b c", "a b c"), 0.0);
    }
}
