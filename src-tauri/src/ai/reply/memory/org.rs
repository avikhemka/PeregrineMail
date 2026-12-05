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

/// (person, weight) edges `f` adds.
pub fn edges(f: &ThreadFacts) -> Vec<(String, f64, i64)> {
    let mut out: Vec<(String, f64, i64)> = Vec::new();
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
                        out.push((e, 1.0, m.date));
                    }
                }
            }
        } else if owner_on && let Some(p) = &m.from {
            let e = p.email.to_ascii_lowercase();
            if !is_external(&e, &f.org_domains) && m.text.split_whitespace().count() >= 30 {
                out.push((e, 0.5, m.date));
            }
        }
    }
    out
}

/// Add `f`'s edges to the map (terms: the thread's terms plus its kind).
pub fn index(db: &AppDb, f: &ThreadFacts) -> usize {
    let e = edges(f);
    if e.is_empty() {
        return 0;
    }
    let mut terms = f.terms();
    terms.push(f.kind.to_string());
    for (person, w, at) in &e {
        let _ = db.org_edge_add(&f.account_id, person, &terms, *w, *at, HALF_LIFE_SECS);
    }
    e.len()
}
