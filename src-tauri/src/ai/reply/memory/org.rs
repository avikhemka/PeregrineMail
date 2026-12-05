//! Who handles what (§6.4), from his own mailbox: (a) his forwards and hand-offs to people in
//! his organisation ("Sita, please process") → person ↔ the thread's terms and kind, weight 1;
//! (b) colleagues on his organisation's domains who gave the substantive answer on threads he
//! was on → person ↔ terms, weight 0.5. Weights decay with a 120-day half-life (applied when
//! an edge is added and when it is read).

use super::super::facts::{ThreadFacts, is_external};
use crate::appdb::AppDb;

pub const HALF_LIFE_SECS: f64 = 120.0 * 86_400.0;
const HANDOFF: &[&str] = &[
    "please process",
    "please handle",
    "please take care",
    "please check",
    "can you handle",
    "please look into",
    "please do the needful",
    "please action",
    "over to you",
    "please coordinate",
];

/// (person, weight, date, source message id) edges `f` adds.
pub fn edges(f: &ThreadFacts) -> Vec<(String, f64, i64, String)> {
    let mut out: Vec<(String, f64, i64, String)> = Vec::new();
    if f.org_domains.is_empty() {
        return out;
    }
    let owner_on = f.msgs.iter().any(|m| m.from_owner);
    for m in &f.msgs {
        if m.from_owner {
            let l = m.text.to_lowercase();
            let fwd = super::pairs::is_forward(&f.subject, &m.text);
            let short_ask = m.text.split_whitespace().count() <= 60 && HANDOFF.iter().any(|h| l.contains(h));
            if fwd || short_ask {
                for p in &m.to {
                    let e = p.email.to_ascii_lowercase();
                    if !is_external(&e, &f.org_domains) {
                        out.push((e, 1.0, m.date, m.id.clone()));
                    }
                }
            }
        } else if owner_on && let Some(p) = &m.from {
            let e = p.email.to_ascii_lowercase();
            if !is_external(&e, &f.org_domains) && m.text.split_whitespace().count() >= 30 {
                out.push((e, 0.5, m.date, m.id.clone()));
            }
        }
    }
    out
}

/// Add `f`'s edges to the map (terms: the thread's terms plus its kind). Each source message is
/// counted once: a thread is indexed again whenever it grows, and its earlier hand-offs must
/// not add their weight again (`reply_state` `idx:<account>:org:<message id>`, purged with the
/// account and by Rebuild).
pub fn index(db: &AppDb, f: &ThreadFacts) -> usize {
    let e = edges(f);
    if e.is_empty() {
        return 0;
    }
    let mut terms = f.terms();
    terms.push(f.kind.to_string());
    let mut n = 0;
    for (person, w, at, msg) in &e {
        let k = format!("idx:{}:org:{msg}:{person}", f.account_id);
        if db.reply_state_get(&k).ok().flatten().is_some() {
            continue;
        }
        if db.org_edge_add(&f.account_id, person, &terms, *w, *at, HALF_LIFE_SECS).is_ok() {
            let _ = db.reply_state_set(&k, "1");
            n += 1;
        }
    }
    n
}
