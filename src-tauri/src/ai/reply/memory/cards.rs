//! Contact cards (§6.3): his register with each person, rebuilt from his replies to them:
//! greeting and sign-off (most frequent, with share), language, median words, formality,
//! reply-all rate, his decision mix on their asks, recent topics. Strong at ≥ 5 replies.

use std::collections::HashMap;

use crate::appdb::{AppDb, ContactCard, ReplyPair};

fn greeting(s: &str) -> Option<String> {
    let l = s.lines().find(|l| !l.trim().is_empty())?.trim();
    (l.split_whitespace().count() <= 4 && (l.ends_with(',') || l.ends_with('!'))).then(|| l.to_string())
}

fn signoff(s: &str) -> Option<String> {
    let lines: Vec<&str> = s.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
    let n = lines.len();
    if n >= 2 && lines[n - 2].ends_with(',') && lines[n - 2].split_whitespace().count() <= 3 && lines[n - 1].split_whitespace().count() <= 3 {
        return Some(format!("{} {}", lines[n - 2], lines[n - 1]));
    }
    let last = lines.last()?;
    (n >= 2 && last.split_whitespace().count() <= 4 && last.contains(',')).then(|| last.to_string())
}

fn mode(v: Vec<String>) -> Option<(String, f64)> {
    let n = v.len();
    if n == 0 {
        return None;
    }
    let mut c: HashMap<String, usize> = HashMap::new();
    for x in v {
        *c.entry(x).or_default() += 1;
    }
    let (k, m) = c.into_iter().max_by(|a, b| a.1.cmp(&b.1).then(b.0.cmp(&a.0)))?;
    Some((k, m as f64 / n as f64))
}

/// 0 = casual, 1 = formal: honorifics and "Dear" up, contractions and very short replies down.
fn formality(pairs: &[ReplyPair]) -> f64 {
    let mut score = 0.5;
    let n = pairs.len().max(1) as f64;
    let hon = pairs.iter().filter(|p| {
        let l = p.out_text.to_lowercase();
        l.starts_with("dear") || l.contains(" ji,") || l.contains("sir") || l.contains("regards")
    });
    score += 0.3 * hon.count() as f64 / n;
    let contr = pairs.iter().filter(|p| ["'ll", "'m", "'re", "n't", "’ll", "n’t"].iter().any(|c| p.out_text.contains(c))).count();
    score -= 0.3 * contr as f64 / n;
    let short = pairs.iter().filter(|p| p.out_words <= 8).count();
    score -= 0.1 * short as f64 / n;
    score.clamp(0.0, 1.0)
}

/// Rebuild the card of `addr` from its newest pairs, keeping the learned length bias and any
/// greeting / sign-off he corrected (lessons win over counts once set by `learn.rs`).
pub fn rebuild(db: &AppDb, account_id: &str, addr: &str, name: Option<&str>) -> Option<ContactCard> {
    let pairs = db.reply_pairs_with(account_id, Some(addr), None, 200).ok()?;
    if pairs.is_empty() {
        return None;
    }
    let old = db.contact_card_get(account_id, addr).ok().flatten();
    let g = mode(pairs.iter().filter_map(|p| greeting(&p.out_text)).collect());
    let s = mode(pairs.iter().filter_map(|p| signoff(&p.out_text)).collect());
    let lang = mode(pairs.iter().filter_map(|p| p.lang.clone()).collect()).map(|x| x.0);
    let mut words: Vec<u32> = pairs.iter().map(|p| p.out_words).collect();
    words.sort_unstable();
    let median = words.get(words.len() / 2).copied();
    let n = pairs.len();
    let mut dec: HashMap<String, f64> = HashMap::new();
    for p in &pairs {
        *dec.entry(super::super::intent::family(&p.intent).to_string()).or_default() += 1.0 / n as f64;
    }
    let corrected = |kind: &str| {
        db.edit_lessons(Some(account_id), Some(kind), 50)
            .ok()
            .and_then(|v| v.into_iter().find(|l| l.counterpart.as_deref() == Some(addr) && l.n >= crate::ai::reply::learn::CARD_FIX_AT))
            .and_then(|l| l.final_span)
    };
    let topics: Vec<String> = {
        let mut t: Vec<String> = Vec::new();
        for p in pairs.iter().take(10) {
            for w in crate::ai::ask::extract_terms(&p.in_text.chars().take(200).collect::<String>()).words.into_iter().take(3) {
                if !t.contains(&w) && w.chars().count() >= 4 {
                    t.push(w);
                }
            }
        }
        t.truncate(8);
        t
    };
    let card = ContactCard {
        account_id: account_id.into(),
        addr: addr.into(),
        name: name.map(String::from).filter(|n| !n.trim().is_empty()).or(old.as_ref().and_then(|o| o.name.clone())),
        domain: super::super::facts::domain_of(addr),
        greeting: corrected("greeting").or(g.as_ref().map(|x| x.0.clone())),
        greeting_share: g.map(|x| x.1),
        signoff: corrected("signoff").or(s.as_ref().map(|x| x.0.clone())),
        signoff_share: s.map(|x| x.1),
        lang,
        median_words: median,
        length_bias: old.as_ref().map(|o| o.length_bias).unwrap_or(1.0),
        formality: Some(formality(&pairs)),
        reply_all_rate: Some(pairs.iter().filter(|p| p.reply_all).count() as f64 / n as f64),
        my_reply_rate: old.as_ref().and_then(|o| o.my_reply_rate),
        usual_cc: None,
        decisions: serde_json::to_string(&dec).ok(),
        topics: serde_json::to_string(&topics).ok(),
        n_replies: n as u32,
        last_at: pairs.iter().map(|p| p.sent_at).max(),
    };
    db.contact_card_put(&card).ok()?;
    Some(card)
}
