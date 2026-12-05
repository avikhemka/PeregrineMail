//! His fact ledger (§6.2): deterministic extraction from his sent mail only: amounts, percentages,
//! dates (resolved against the message date), document ids and times, each with the noun beside
//! it and its sentence (≤ 200 characters).

use super::super::claims::{self, ClaimKind, Ctx};
use super::super::facts::ThreadFacts;
use crate::appdb::ReplyFact;

pub const SENTENCE_MAX: usize = 200;

pub fn extract(f: &ThreadFacts) -> Vec<ReplyFact> {
    let mut out = Vec::new();
    for m in f.msgs.iter().filter(|m| m.from_owner) {
        let counterpart = m.to.first().map(|p| p.email.trim().to_ascii_lowercase()).unwrap_or_default();
        let sents = claims::sentences(&m.text);
        for c in claims::extract(&m.text, &Ctx { reference: m.date, names: Vec::new() }) {
            if !matches!(c.kind, ClaimKind::Amount | ClaimKind::Percent | ClaimKind::Date | ClaimKind::Time | ClaimKind::DocId) {
                continue;
            }
            let sentence = sents.iter().find(|(s, e)| c.start >= *s && c.start < *e).map(|(s, e)| &m.text[*s..*e]).unwrap_or(&c.text);
            out.push(ReplyFact {
                id: 0,
                account_id: f.account_id.clone(),
                msg_id: m.id.clone(),
                counterpart: counterpart.clone(),
                kind: c.kind.id().into(),
                noun: c.noun.clone(),
                value: c.text.clone(),
                norm: c.norms.last().cloned().unwrap_or_default(),
                sentence: sentence.chars().take(SENTENCE_MAX).collect(),
                stated_at: m.date,
            });
        }
    }
    out
}
