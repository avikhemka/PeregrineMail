//! Reply / reply-all / forward headers (Mailspring `Message.participantsForReply(All)`,
//! `Utils.subjectWithPrefix`), with "me" = every configured identity across all accounts.

use std::collections::HashSet;

use crate::identity::{AddressOptions, normalize_address};
use crate::types::Participant;

use super::load::SourceMessage;

/// `Re:` / `Fwd:` prefixing: an existing leading `Re:` or `Fwd:` (any case) is replaced, so
/// replying to "Fwd: x" gives "Re: x" and "Re: Re: x" is never produced.
pub fn subject_with_prefix(subject: &str, prefix: &str) -> String {
    let s = subject.trim_start();
    let lower = s.to_ascii_lowercase();
    for p in ["fwd:", "fw:", "re:"] {
        if lower.starts_with(p) {
            let rest = s[p.len()..].trim_start();
            return if rest.is_empty() { prefix.to_string() } else { format!("{prefix} {rest}") };
        }
    }
    if s.is_empty() { prefix.to_string() } else { format!("{prefix} {s}") }
}

pub struct Me {
    set: HashSet<String>,
    opts: AddressOptions,
}

impl Me {
    pub fn new<'a>(emails: impl IntoIterator<Item = &'a str>, opts: AddressOptions) -> Self {
        Self {
            set: emails.into_iter().map(|e| normalize_address(e, opts)).collect(),
            opts,
        }
    }
    pub fn is_me(&self, p: &Participant) -> bool {
        self.set.contains(&self.norm(&p.email))
    }
    fn norm(&self, e: &str) -> String {
        normalize_address(e, self.opts)
    }
}

fn valid(p: &Participant) -> bool {
    p.email.contains('@')
}

/// Keep the first occurrence of each address (normalised), dropping `exclude`d ones.
fn dedupe(list: Vec<Participant>, me: &Me, seen: &mut HashSet<String>) -> Vec<Participant> {
    list.into_iter()
        .filter(|p| valid(p) && seen.insert(me.norm(&p.email)))
        .collect()
}

/// To/Cc for a reply or reply-all to `m`.
///
/// - Reply-To (when it is not one of the user's addresses) wins over From.
/// - A message the user sent: reply goes to its To (reply-all also keeps its Cc).
/// - Otherwise reply goes to the sender; reply-all Cc's every other To/Cc.
/// - Reply-all never includes any of the user's addresses (all identities, all accounts) or
///   the original sender in Cc; duplicates (normalised) are dropped, To before Cc.
pub fn reply_recipients(m: &SourceMessage, all: bool, me: &Me) -> (Vec<Participant>, Vec<Participant>) {
    let from_me = m.from.first().is_some_and(|p| me.is_me(p));
    let reply_to_ok = m.reply_to.first().is_some_and(|p| valid(p) && !me.is_me(p));
    let froms: HashSet<String> = m.from.iter().map(|p| me.norm(&p.email)).collect();
    let not_me_or_from = |l: &[Participant]| -> Vec<Participant> {
        l.iter()
            .filter(|p| !me.is_me(p) && !froms.contains(&me.norm(&p.email)))
            .cloned()
            .collect()
    };
    let (to, cc): (Vec<Participant>, Vec<Participant>) = if reply_to_ok {
        let cc = if all { not_me_or_from(&[m.to.clone(), m.cc.clone()].concat()) } else { vec![] };
        (m.reply_to.clone(), cc)
    } else if from_me {
        // The user's own message: same recipients. Drop the user's own addresses from To
        // unless that empties it (a note to self).
        let others: Vec<Participant> = m.to.iter().filter(|p| !me.is_me(p)).cloned().collect();
        let to = if others.is_empty() { m.to.clone() } else { others };
        let cc = if all { m.cc.iter().filter(|p| !me.is_me(p)).cloned().collect() } else { vec![] };
        (to, cc)
    } else {
        let cc = if all { not_me_or_from(&[m.to.clone(), m.cc.clone()].concat()) } else { vec![] };
        (m.from.clone(), cc)
    };
    let mut seen = HashSet::new();
    let to = dedupe(to, me, &mut seen);
    let cc = dedupe(cc, me, &mut seen);
    (to, cc)
}

/// "Name <email>" or "email".
pub fn contact_string(p: &Participant) -> String {
    match p.name.as_deref().map(str::trim).filter(|n| !n.is_empty() && *n != p.email) {
        Some(n) => format!("{n} <{}>", p.email),
        None => p.email.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn subjects() {
        assert_eq!(subject_with_prefix("Hello", "Re:"), "Re: Hello");
        assert_eq!(subject_with_prefix("Re: Hello", "Re:"), "Re: Hello");
        assert_eq!(subject_with_prefix("RE:Hello", "Re:"), "Re: Hello");
        assert_eq!(subject_with_prefix("Fwd: Hello", "Re:"), "Re: Hello");
        assert_eq!(subject_with_prefix("FW: Hello", "Fwd:"), "Fwd: Hello");
        assert_eq!(subject_with_prefix("Re: Hello", "Fwd:"), "Fwd: Hello");
        assert_eq!(subject_with_prefix("", "Re:"), "Re:");
        assert_eq!(subject_with_prefix("Report: Q3", "Re:"), "Re: Report: Q3");
    }
}
