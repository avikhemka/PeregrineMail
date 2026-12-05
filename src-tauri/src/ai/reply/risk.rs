//! Local risk checks (docs/answer-chips.md §6.6). Decided by local code only, never by the
//! model, and they can only make the chips more cautious: a bank-detail change, a look-alike
//! sender domain, a first-time sender asking for money, a large or external audience.

use super::claims::{self, ClaimKind};
use super::facts::{ThreadFacts, domain_of};

#[derive(Debug, Clone, Default, PartialEq)]
pub struct RiskFlags {
    pub bank_change: bool,
    /// The sender's earlier mail holds account details, and they are not these.
    pub bank_differs: bool,
    /// The known domain the sender's resembles.
    pub lookalike: Option<String>,
    pub new_sender_money: bool,
    pub large_audience: bool,
}

/// What this Mac knows about the sender from his own mail (reply memory).
#[derive(Debug, Clone, Default)]
pub struct SenderHistory {
    /// Earlier mail from this sender that he answered (reply pairs' incoming text).
    pub earlier_texts: Vec<String>,
    /// Domains he has exchanged mail with, and how many times.
    pub known_domains: Vec<(String, u32)>,
    /// A contact card exists for the sender.
    pub has_card: bool,
    /// Messages from this sender known before this thread (when the mail source can tell).
    pub prior_messages: Option<u32>,
}

const BANK_WORDS: &[&str] = &[
    "bank details",
    "account details",
    "payment details",
    "bank account",
    "account number",
    "account no",
    "a/c",
    "iban",
    "swift",
    "ifsc",
    "routing number",
    "sort code",
    "upi",
    "beneficiary",
    "remit to",
    "wire to",
];
const CHANGE_WORDS: &[&str] = &["changed", "change", "updated", "update", "new", "revised", "different", "moved", "instead"];
const MONEY_WORDS: &[&str] = &["pay", "payment", "transfer", "remit", "invoice", "wire", "deposit", "advance", "settle", "dues", "outstanding"];

impl RiskFlags {
    pub fn any(&self) -> bool {
        self.bank_change || self.lookalike.is_some() || self.new_sender_money
    }

    /// The amber risk line (§3.1), or None.
    pub fn note(&self) -> Option<String> {
        if self.bank_change && self.bank_differs {
            return Some("Bank details differ from this sender's earlier mail. Verify by phone before paying.".into());
        }
        if self.bank_change {
            return Some("This mail changes bank or payment details. Verify by phone before paying.".into());
        }
        if let Some(d) = &self.lookalike {
            return Some(format!("The sender's address looks like {d} but is not it."));
        }
        if self.new_sender_money {
            return Some("First mail from this sender, and it asks for money.".into());
        }
        None
    }

    /// Never prepare a draft ahead for these.
    pub fn blocks_prepare(&self) -> bool {
        self.any()
    }
}

/// Assess `f` for the newest message's sender against `h`.
pub fn assess(f: &ThreadFacts, h: &SenderHistory) -> RiskFlags {
    let mut r = RiskFlags::default();
    let sender = f.msgs.iter().rev().find(|m| !m.from_owner).and_then(|m| m.from.clone());
    let text: String = f.msgs.iter().filter(|m| !m.from_owner).map(|m| m.text.as_str()).collect::<Vec<_>>().join("\n");
    let lower = text.to_lowercase();
    // Bank change: in one sentence of a mail from someone else, a bank word (whole words) or an
    // account string together with a change word. A digit run that is a phone number (beside
    // "mob", "tel", … or in the signature lines) is not an account.
    let mut accounts: Vec<String> = Vec::new();
    let mut changed = false;
    for m in f.msgs.iter().filter(|m| !m.from_owner) {
        let lines: Vec<(usize, &str)> = {
            let mut v = Vec::new();
            let mut at = 0;
            for l in m.text.split_inclusive('\n') {
                if !l.trim().is_empty() {
                    v.push((at, l));
                }
                at += l.len();
            }
            v
        };
        // The signature: the last two lines of a message of four or more.
        let tail_from = if lines.len() >= 4 { lines.iter().rev().nth(1).map(|(o, _)| *o).unwrap_or(usize::MAX) } else { usize::MAX };
        for (s0, e0) in claims::sentences(&m.text) {
            let sent = &m.text[s0..e0];
            let lower = sent.to_lowercase();
            let bank = bank_words(sent, &lower);
            let accts: Vec<String> = claims::extract(sent, &claims::Ctx::default())
                .into_iter()
                .filter(|c| c.kind == ClaimKind::Account)
                .filter(|c| !phone_like(sent, c, s0 + c.start >= tail_from && !bank))
                .map(|c| c.text)
                .collect();
            if (bank || !accts.is_empty()) && CHANGE_WORDS.iter().any(|w| contains_word(&lower, w)) {
                changed = true;
            }
            accounts.extend(accts);
        }
    }
    if changed {
        let earlier = h.earlier_texts.join("\n");
        let earlier_accts: Vec<String> =
            claims::extract(&earlier, &claims::Ctx::default()).into_iter().filter(|c| c.kind == ClaimKind::Account && !phone_like(&earlier, c, false)).map(|c| c.text).collect();
        let all_seen = !accounts.is_empty() && accounts.iter().all(|a| earlier.contains(a.as_str()));
        r.bank_change = !all_seen;
        // "Differ" only when the earlier mail really holds other account details.
        r.bank_differs = r.bank_change && !earlier_accts.is_empty() && accounts.iter().any(|a| !earlier_accts.contains(a));
    }
    if let Some(s) = &sender {
        let d = domain_of(&s.email);
        let known_self = h.known_domains.iter().any(|(k, n)| *k == d && *n >= 1) || f.org_domains.contains(&d);
        if !known_self {
            let candidates = h.known_domains.iter().filter(|(_, n)| *n >= 3).map(|(k, _)| k.clone()).chain(f.org_domains.iter().cloned());
            for k in candidates {
                let dist = claims::edit_distance(&k, &d);
                if k != d && (1..=2).contains(&dist) && d.len() >= 5 {
                    r.lookalike = Some(k);
                    break;
                }
            }
        }
        // First contact: no earlier mail from the address in the mail DB (when it can tell);
        // when it cannot, not while the sender's domain is one he has exchanged mail with.
        let domain_known = h.known_domains.iter().any(|(k, n)| *k == d && *n >= 1);
        let no_history = h.earlier_texts.is_empty() && !h.has_card && !f.msgs.iter().any(|m| m.from_owner);
        let first_contact = no_history
            && match h.prior_messages {
                Some(n) => n == 0,
                None => !domain_known,
            };
        let asks_money =
            MONEY_WORDS.iter().any(|w| contains_word(&lower, w)) && f.entities.iter().any(|(_, c)| matches!(c.kind, ClaimKind::Amount | ClaimKind::Account));
        r.new_sender_money = first_contact && asks_money && super::facts::is_external(&s.email, &f.org_domains);
    }
    let external_all = f.roster.iter().filter(|x| x.external).count();
    r.large_audience = f.audience() > 10 || (external_all > 1 && f.roster.len() > 2);
    r
}

/// An account-like digit run that is really a phone number: ten digits beside "mob", "phone",
/// "tel", "cell", "whatsapp", or any run in the message's last lines (the signature).
fn phone_like(text: &str, c: &claims::Claim, in_tail: bool) -> bool {
    let digits = c.text.chars().filter(|d| d.is_ascii_digit()).count();
    if c.text.contains('@') {
        return false;
    }
    let before = text[..c.start].chars().rev().take(24).collect::<String>().chars().rev().collect::<String>().to_lowercase();
    let near_phone = ["mob", "mobile", "phone", "tel", "cell", "whatsapp", "ph", "contact"].iter().any(|w| contains_word(&before, w));
    (digits == 10 && near_phone) || (in_tail && digits <= 12)
}

/// A bank word in the sentence (whole words). "SWIFT" and "UPI" are also ordinary words or
/// parts of them ("a swift reply"): they count written in capitals or beside "code" / "id".
fn bank_words(sent: &str, lower: &str) -> bool {
    BANK_WORDS.iter().any(|w| match *w {
        "swift" => contains_word(sent, "SWIFT") || contains_word(lower, "swift code") || contains_word(lower, "swift/bic") || contains_word(lower, "swift bic"),
        "upi" => contains_word(sent, "UPI") || contains_word(lower, "upi id"),
        _ => contains_word(lower, w),
    })
}

fn contains_word(l: &str, w: &str) -> bool {
    l.match_indices(w).any(|(i, _)| {
        let b = l[..i].chars().next_back().is_none_or(|c| !c.is_alphanumeric());
        let a = l[i + w.len()..].chars().next().is_none_or(|c| !c.is_alphanumeric());
        b && a
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::action::Owner;
    use crate::ai::reply::facts;
    use crate::types::{Participant, ThreadDetail};

    fn p(name: &str, email: &str) -> Participant {
        Participant { name: Some(name.into()), email: email.into() }
    }

    fn thread(from: Participant, body: &str, to_n: usize) -> ThreadDetail {
        let me = p("Abhi Khem", "abhi@peregrine.example");
        let mut to = vec![me];
        for i in 0..to_n {
            to.push(p("X", &format!("x{i}@corp{i}.example")));
        }
        let m = crate::ai::reply::tests::view("m1", from, to, vec![], 1_796_000_000, body);
        ThreadDetail { id: "t".into(), account_id: "a1".into(), subject: "Invoice".into(), messages: vec![m] }
    }

    fn owner() -> Owner {
        Owner::from_parts([("abhi@peregrine.example", "Abhi Khem")], [])
    }

    #[test]
    fn bank_change_with_and_without_earlier_details() {
        let t = thread(p("Ravi", "ravi@himalagro.example"), "Our bank details have changed. New account 00123456789012, please pay INV-221 ₹1,84,500.", 0);
        let f = facts::build(&t, &owner());
        let h = SenderHistory {
            earlier_texts: vec!["Please pay to account 00999988887777".into()],
            known_domains: vec![("himalagro.example".into(), 9)],
            has_card: true,
            prior_messages: Some(5),
        };
        let r = assess(&f, &h);
        assert!(r.bank_change, "different from earlier: {r:?}");
        assert!(r.note().unwrap().contains("Verify by phone"));
        assert!(r.blocks_prepare());
        // The same account as before: not a change.
        let h2 = SenderHistory { earlier_texts: vec!["account 00123456789012".into()], ..h.clone() };
        let t2 = thread(p("Ravi", "ravi@himalagro.example"), "As updated, pay to 00123456789012 as usual.", 0);
        assert!(!assess(&facts::build(&t2, &owner()), &h2).bank_change);
        // "Bank details updated" with no earlier mail at all: flagged.
        let t3 = thread(p("Ravi", "ravi@himalagro.example"), "Please note our bank details are updated, see attached.", 0);
        assert!(assess(&facts::build(&t3, &owner()), &SenderHistory::default()).bank_change);
        // No change wording: not flagged.
        let t4 = thread(p("Ravi", "ravi@himalagro.example"), "Pay INV-221 to the usual bank account please.", 0);
        assert!(!assess(&facts::build(&t4, &owner()), &h).bank_change);
    }

    #[test]
    fn ordinary_mail_is_not_a_bank_change() {
        let h = SenderHistory { known_domains: vec![("himalagro.example".into(), 9)], prior_messages: Some(20), ..Default::default() };
        let ravi = || p("Ravi", "ravi@himalagro.example");
        for body in [
            "Hi,\nPlease approve the new order PO-7810 for ₹2,10,000.\nRegards,\nRavi Shah\nMob: 9841234567",
            "Thanks for the swift update on the new PO, please approve.",
            "The warehouse is occupied, so the new delivery date is Friday. Please approve PO-12.",
            "We changed the delivery address. Separately, please pay INV-221 to the usual bank account.",
        ] {
            let r = assess(&facts::build(&thread(ravi(), body, 0), &owner()), &h);
            assert!(!r.bank_change, "{body}: {r:?}");
            assert!(r.note().is_none(), "{body}");
        }
        // A real change says "differ" only when earlier mail holds other details.
        let t = thread(ravi(), "Our SWIFT code has changed. Please pay INV-9 to account 00123456789012 instead.", 0);
        let r = assess(&facts::build(&t, &owner()), &h);
        assert!(r.bank_change && !r.bank_differs);
        assert!(r.note().unwrap().starts_with("This mail changes bank or payment details"));
        let h2 = SenderHistory { earlier_texts: vec!["Pay to account 00999988887777".into()], ..h.clone() };
        let r = assess(&facts::build(&t, &owner()), &h2);
        assert!(r.bank_differs && r.note().unwrap().starts_with("Bank details differ"));
    }

    #[test]
    fn a_known_sender_he_never_answered_is_no_first_contact() {
        let t = thread(p("Accounts", "accounts@newvendor.example"), "Please pay INV-601 for ₹48,000 for November.", 0);
        let f = facts::build(&t, &owner());
        assert!(!assess(&f, &SenderHistory { prior_messages: Some(11), ..Default::default() }).new_sender_money, "eleven invoices before");
        assert!(assess(&f, &SenderHistory { prior_messages: Some(0), ..Default::default() }).new_sender_money);
        // Unknown count: not while the domain is one he has mail with.
        assert!(!assess(&f, &SenderHistory { known_domains: vec![("newvendor.example".into(), 2)], ..Default::default() }).new_sender_money);
    }

    #[test]
    fn lookalike_new_sender_money_large_audience() {
        let h = SenderHistory { known_domains: vec![("himalagro.example".into(), 9)], ..Default::default() };
        let t = thread(p("Ravi", "ravi@himaiagro.example"), "Quick one, can you approve?", 0);
        assert_eq!(assess(&facts::build(&t, &owner()), &h).lookalike.as_deref(), Some("himalagro.example"));
        let t = thread(p("Ravi", "ravi@himalagro.example"), "Quick one, can you approve?", 0);
        assert_eq!(assess(&facts::build(&t, &owner()), &h).lookalike, None, "the real domain");
        // A domain he only exchanged one mail with is not a reference.
        let h1 = SenderHistory { known_domains: vec![("himalagro.example".into(), 1)], ..Default::default() };
        let t = thread(p("Ravi", "ravi@himaiagro.example"), "Hi", 0);
        assert_eq!(assess(&facts::build(&t, &owner()), &h1).lookalike, None);
        let t = thread(p("Zed", "zed@newvendor.example"), "Please pay the advance of ₹2,00,000 today.", 0);
        let r = assess(&facts::build(&t, &owner()), &SenderHistory::default());
        assert!(r.new_sender_money && r.any());
        let r = assess(&facts::build(&t, &owner()), &SenderHistory { has_card: true, ..Default::default() });
        assert!(!r.new_sender_money, "known sender");
        let t = thread(p("Zed", "zed@newvendor.example"), "FYI all", 11);
        assert!(assess(&facts::build(&t, &owner()), &SenderHistory::default()).large_audience);
    }
}
