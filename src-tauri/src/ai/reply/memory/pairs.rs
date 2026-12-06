//! Reply pairs (§6.1): for each message he sent as a reply, the message it answered (the newest
//! earlier message in the thread not from him) and his reply, both cleaned (quotes and
//! signature gone), incoming ≤ 1,200 characters, reply ≤ 1,000.

use super::super::facts::{ThreadFacts, domain_of};
use super::super::intent;
use crate::appdb::ReplyPair;

pub const IN_MAX: usize = 1_200;
pub const OUT_MAX: usize = 1_000;
/// Newest 24 months.
pub const MAX_AGE_SECS: i64 = 730 * 86_400;

fn cut(s: &str, n: usize) -> String {
    s.chars().take(n).collect::<String>().trim().to_string()
}

/// A reply he sent that forwards (a hand-off) rather than answers.
pub fn is_forward(subject: &str, text: &str) -> bool {
    let l = subject.trim().to_ascii_lowercase();
    l.starts_with("fw:") || l.starts_with("fwd:") || text.to_ascii_lowercase().contains("---------- forwarded message")
}

/// The message a reply at `i` answers when nothing better is known: the newest earlier message
/// not from the owner. Shared with Insights' reply time (docs/insights.md §3 card 4), which adds
/// the In-Reply-To header first and its own rules on top.
pub fn newest_inbound_before(from_owner: &[bool], i: usize) -> Option<usize> {
    (0..i.min(from_owner.len())).rev().find(|&j| !from_owner[j])
}

/// Every reply pair in `f` (his messages that answer an earlier one from someone else) newer
/// than `now - 24 months`.
pub fn extract(f: &ThreadFacts, now: i64) -> Vec<ReplyPair> {
    let mut out = Vec::new();
    for (i, m) in f.msgs.iter().enumerate() {
        if !m.from_owner || m.text.trim().is_empty() || now - m.date > MAX_AGE_SECS {
            continue;
        }
        let owner: Vec<bool> = f.msgs.iter().map(|x| x.from_owner).collect();
        let Some(inc) = newest_inbound_before(&owner, i).map(|j| &f.msgs[j]) else { continue };
        let Some(sender) = inc.from.as_ref() else { continue };
        let counterpart = sender.email.trim().to_ascii_lowercase();
        if counterpart.is_empty() {
            continue;
        }
        let forward = is_forward(&f.subject, &m.text) && !m.to.iter().any(|p| p.email.eq_ignore_ascii_case(&counterpart));
        let out_text = cut(&m.text, OUT_MAX);
        out.push(ReplyPair {
            id: 0,
            account_id: f.account_id.clone(),
            thread_id: f.thread_id.clone(),
            in_msg: inc.id.clone(),
            out_msg: m.id.clone(),
            domain: domain_of(&counterpart),
            counterpart,
            in_text: cut(&inc.text, IN_MAX),
            intent: intent::classify(&out_text, forward).to_string(),
            thread_kind: f.kind.to_string(),
            lang: crate::ai::lang::detect_plain(&out_text).map(|d| d.name),
            out_words: out_text.split_whitespace().count() as u32,
            reply_all: m.to.len() + m.cc.len() > 1,
            latency_secs: Some((m.date - inc.date).max(0)),
            sent_at: m.date,
            out_text,
        });
    }
    out
}
