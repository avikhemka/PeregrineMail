//! Thread facts (docs/answer-chips.md §6.5): one deterministic pass over a `ThreadDetail` per
//! thread version (≤ 8 ms on a heavy thread; cached by the caller). It numbers the messages
//! (`t1`…, the ids prompts and citations use), works out his header role and the roster
//! (inside / outside his organisation, who wrote), extracts entities with the shared
//! extractor, finds request sentences aimed at him (a heuristic prior only), lists attachments
//! (metadata only) and guesses the thread kind. It serves the prompts' thread block, the
//! verifier's allow-list, the risk checks and the priors' features.

use std::collections::{BTreeSet, HashSet};

use super::claims::{self, Claim, Ctx};
use crate::ai::action::Owner;
use crate::ai::context;
use crate::types::{FileRef, Participant, ThreadDetail};

/// Free-mail domains: never an "organisation" domain.
const PUBLIC_DOMAINS: &[&str] = &[
    "gmail.com",
    "googlemail.com",
    "outlook.com",
    "hotmail.com",
    "live.com",
    "msn.com",
    "yahoo.com",
    "yahoo.co.in",
    "icloud.com",
    "me.com",
    "mac.com",
    "aol.com",
    "proton.me",
    "protonmail.com",
    "gmx.com",
    "zoho.com",
    "rediffmail.com",
    "yandex.com",
    "mail.com",
];

#[derive(Debug, Clone)]
pub struct Msg {
    /// 1-based: `t<n>`.
    pub n: usize,
    pub id: String,
    pub from: Option<Participant>,
    pub to: Vec<Participant>,
    pub cc: Vec<Participant>,
    pub date: i64,
    /// Clean plain text (quoted history gone).
    pub text: String,
    pub from_owner: bool,
    pub files: Vec<FileRef>,
}

impl Msg {
    pub fn tid(&self) -> String {
        format!("t{}", self.n)
    }

    /// Who wrote it, for notes: "Suresh, 3 Dec".
    pub fn label(&self) -> String {
        let who = self.from.as_ref().map(first_name).unwrap_or_else(|| "Someone".into());
        format!("{who}, {}", short_date(self.date))
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct RosterEntry {
    pub email: String,
    pub name: String,
    pub external: bool,
    pub wrote: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HeaderRole {
    From,
    To,
    Cc,
    None,
}

impl HeaderRole {
    pub fn id(self) -> &'static str {
        match self {
            Self::From => "from",
            Self::To => "to",
            Self::Cc => "cc",
            Self::None => "none",
        }
    }
}

#[derive(Debug, Clone)]
pub struct ThreadFacts {
    pub thread_id: String,
    pub account_id: String,
    pub subject: String,
    /// `summary_version` of the thread (newest non-draft message id + count).
    pub version: String,
    pub msgs: Vec<Msg>,
    pub roster: Vec<RosterEntry>,
    /// His role on the newest message.
    pub owner_role: HeaderRole,
    /// The newest message names him.
    pub named_owner: bool,
    /// He wrote the newest non-draft message.
    pub sent_last: bool,
    pub last_owner_at: Option<i64>,
    pub newest_date: i64,
    /// approval | invoice | report | scheduling | info | broadcast | other.
    pub kind: &'static str,
    /// (message number, claim) for every entity in every message.
    pub entities: Vec<(usize, Claim)>,
    /// (message number, sentence) asking something of him.
    pub requests: Vec<(usize, String)>,
    /// Every address in a message header (lower-cased).
    pub header_addrs: HashSet<String>,
    pub org_domains: Vec<String>,
    /// The person a reply goes to: the newest message's sender that is not him.
    pub counterpart: Option<Participant>,
}

/// Lower-cased domain of an address.
pub fn domain_of(addr: &str) -> String {
    addr.rsplit_once('@').map(|(_, d)| d.trim().to_ascii_lowercase()).unwrap_or_default()
}

pub fn first_name(p: &Participant) -> String {
    p.name
        .as_deref()
        .map(str::trim)
        .filter(|n| !n.is_empty() && !n.contains('@'))
        .and_then(|n| n.split_whitespace().next())
        .map(|n| n.trim_matches(|c: char| !c.is_alphanumeric()).to_string())
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| p.email.split('@').next().unwrap_or("").to_string())
}

/// "3 Dec".
pub fn short_date(ts: i64) -> String {
    const M: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    let (_, m, d) = claims::civil(ts.div_euclid(86_400));
    format!("{d} {}", M[(m as usize).saturating_sub(1).min(11)])
}

/// His organisation's domains: his own addresses' domains that are not free-mail providers.
pub fn org_domains(owner: &Owner) -> Vec<String> {
    let mut v: Vec<String> = owner.addresses.iter().map(|a| domain_of(a)).filter(|d| !d.is_empty() && !PUBLIC_DOMAINS.contains(&d.as_str())).collect();
    v.sort();
    v.dedup();
    v
}

pub fn is_external(addr: &str, org: &[String]) -> bool {
    let d = domain_of(addr);
    !org.iter().any(|o| *o == d || d.ends_with(&format!(".{o}")))
}

const KIND_RULES: &[(&str, &[&str])] = &[
    ("invoice", &["invoice", "payment", "pay ", "bill", "remittance", "bank details", "account details", "outstanding", "dues", "inv-", "inv "]),
    ("approval", &["approve", "approval", "sanction", "sign off", "sign-off", "po-", "purchase order", "authorise", "authorize", "go-ahead"]),
    ("scheduling", &["meeting", "call ", "schedule", "slot", "availability", "available", "calendar", "reschedule", "works for you", "invite"]),
    ("report", &["report", "mis ", "summary for", "weekly update", "monthly update", "dashboard", "figures for", "attached the report"]),
    ("info", &["could you share", "can you share", "please share", "please send", "can you provide", "could you provide", "need the", "what is the"]),
];

/// Request patterns aimed at the reader (heuristic prior).
pub(crate) const ASK_MARKERS: &[&str] = &[
    "please",
    "could you",
    "can you",
    "would you",
    "kindly",
    "let me know",
    "your approval",
    "approve",
    "confirm",
    "need your",
    "awaiting your",
    "waiting for your",
    "what do you think",
    "your thoughts",
    "?",
    "कृपया",
    "please advise",
    "do the needful",
];

fn mentions(text: &str, owner: &Owner) -> bool {
    let l = text.to_lowercase();
    owner.names.iter().any(|n| {
        let n = n.to_lowercase();
        !n.is_empty()
            && l.match_indices(&n).any(|(i, _)| {
                let before = l[..i].chars().next_back().is_none_or(|c| !c.is_alphanumeric());
                let after = l[i + n.len()..].chars().next().is_none_or(|c| !c.is_alphanumeric());
                before && after
            })
    })
}

/// Build the facts of `t` for `owner`. `reference` is today (unix seconds).
pub fn build(t: &ThreadDetail, owner: &Owner) -> ThreadFacts {
    let org = org_domains(owner);
    let is_me = |e: &str| owner.addresses.iter().any(|a| a.eq_ignore_ascii_case(e.trim()));
    let mut sorted: Vec<&crate::types::MessageView> = t.messages.iter().filter(|m| !m.draft).collect();
    sorted.sort_by_key(|m| m.date);
    let msgs: Vec<Msg> = sorted
        .iter()
        .enumerate()
        .map(|(i, m)| {
            let text = match &m.body_html {
                Some(h) => crate::ai::voice::clean_sample(&context::html_to_text(h)),
                None => m.snippet.trim().to_string(),
            };
            Msg {
                n: i + 1,
                id: m.id.clone(),
                from: m.from.first().cloned(),
                to: m.to.clone(),
                cc: m.cc.clone(),
                date: m.date,
                text,
                from_owner: m.from.first().is_some_and(|p| is_me(&p.email)),
                files: m.files.iter().filter(|f| f.content_id.is_none()).cloned().collect(),
            }
        })
        .collect();
    let mut header_addrs = HashSet::new();
    let mut roster: Vec<RosterEntry> = Vec::new();
    for m in &msgs {
        let wrote: BTreeSet<String> = m.from.iter().map(|p| p.email.to_ascii_lowercase()).collect();
        for p in m.from.iter().chain(&m.to).chain(&m.cc) {
            let e = p.email.trim().to_ascii_lowercase();
            if e.is_empty() {
                continue;
            }
            header_addrs.insert(e.clone());
            if is_me(&e) {
                continue;
            }
            let w = wrote.contains(&e);
            match roster.iter_mut().find(|r| r.email == e) {
                Some(r) => {
                    r.wrote |= w;
                    if r.name.is_empty() {
                        r.name = p.name.clone().unwrap_or_default();
                    }
                }
                None => roster.push(RosterEntry { email: e.clone(), name: p.name.clone().unwrap_or_default(), external: is_external(&e, &org), wrote: w }),
            }
        }
    }
    let newest = msgs.last();
    let owner_role = match newest {
        Some(m) if m.from_owner => HeaderRole::From,
        Some(m) if m.to.iter().any(|p| is_me(&p.email)) => HeaderRole::To,
        Some(m) if m.cc.iter().any(|p| is_me(&p.email)) => HeaderRole::Cc,
        _ => HeaderRole::None,
    };
    let named_owner = newest.is_some_and(|m| !m.from_owner && mentions(&m.text, owner));
    let sent_last = newest.is_some_and(|m| m.from_owner);
    let last_owner_at = msgs.iter().rev().find(|m| m.from_owner).map(|m| m.date);
    let newest_date = newest.map(|m| m.date).unwrap_or(0);
    let counterpart = msgs.iter().rev().find(|m| !m.from_owner).and_then(|m| m.from.clone());
    // Entities, resolved against each message's own date.
    let names: Vec<String> = roster
        .iter()
        .filter_map(|r| Some(r.name.split_whitespace().next()?.trim_matches(|c: char| !c.is_alphanumeric()).to_string()))
        .filter(|n| n.chars().count() >= 3)
        .collect();
    let mut entities = Vec::new();
    let mut requests = Vec::new();
    for m in &msgs {
        let ctx = Ctx { reference: m.date, names: names.clone() };
        for c in claims::extract(&m.text, &ctx) {
            entities.push((m.n, c));
        }
        // Requests aimed at him: the newest three messages from others.
        let recent = msgs.iter().rev().filter(|x| !x.from_owner).take(3).any(|x| x.n == m.n);
        if recent {
            for (s, e) in claims::sentences(&m.text) {
                let sent = &m.text[s..e];
                let l = sent.to_lowercase();
                if ASK_MARKERS.iter().any(|k| l.contains(k)) && sent.chars().count() <= 400 {
                    requests.push((m.n, sent.to_string()));
                }
            }
        }
    }
    // The kind from the subject and each message's opening (bounded: a long thread stays cheap).
    let head = |s: &str| -> String { s.chars().take(1_500).collect() };
    let all_text: String = format!("{} {}", t.subject, msgs.iter().map(|m| head(&m.text)).collect::<Vec<_>>().join(" ")).to_lowercase();
    let mut kind: &'static str = KIND_RULES.iter().find(|(_, ks)| ks.iter().any(|k| all_text.contains(k))).map(|(k, _)| *k).unwrap_or("other");
    let audience = newest.map(|m| m.to.len() + m.cc.len()).unwrap_or(0);
    if audience > 10 || all_text.contains("unsubscribe") || all_text.contains("newsletter") {
        kind = "broadcast";
    }
    ThreadFacts {
        thread_id: t.id.clone(),
        account_id: t.account_id.clone(),
        subject: t.subject.clone(),
        version: crate::ai::summary_version(t).0,
        msgs,
        roster,
        owner_role,
        named_owner,
        sent_last,
        last_owner_at,
        newest_date,
        kind,
        entities,
        requests,
        header_addrs,
        org_domains: org,
        counterpart,
    }
}

impl ThreadFacts {
    pub fn msg(&self, tid: &str) -> Option<&Msg> {
        let n: usize = tid.strip_prefix('t')?.parse().ok()?;
        self.msgs.get(n.checked_sub(1)?)
    }

    /// Entities of message `n`.
    #[cfg(test)]
    pub fn entities_of(&self, n: usize) -> impl Iterator<Item = &Claim> {
        self.entities.iter().filter(move |(m, _)| *m == n).map(|(_, c)| c)
    }

    /// Recipients on the newest message (To + Cc) other than him.
    pub fn audience(&self) -> usize {
        self.msgs.last().map(|m| m.to.len() + m.cc.len()).unwrap_or(0)
    }

    /// Terms that describe what the thread is about: subject words and the first paragraph's
    /// distinctive words (who-handles-what, retrieval).
    pub fn terms(&self) -> Vec<String> {
        let first_para = self.msgs.iter().rev().find(|m| !m.from_owner).map(|m| m.text.split("\n\n").next().unwrap_or("").to_string()).unwrap_or_default();
        let q = format!("{} {}", strip_subject_prefix(&self.subject), first_para);
        let mut out: Vec<String> = crate::ai::ask::extract_terms(&q).words.into_iter().filter(|w| !w.contains(' ') && w.chars().count() >= 3).collect();
        out.truncate(12);
        out
    }
}

/// "Re: Fwd: PO approval" → "PO approval".
pub fn strip_subject_prefix(s: &str) -> String {
    let mut t = s.trim();
    loop {
        let l = t.to_ascii_lowercase();
        let cut = ["re:", "fw:", "fwd:", "aw:", "sv:", "re :", "fwd :"].iter().find(|p| l.starts_with(*p)).map(|p| p.len());
        match cut {
            Some(n) => t = t[n..].trim_start(),
            None => return t.to_string(),
        }
    }
}

/// "PDF, 184 KB".
pub fn file_meta(f: &FileRef) -> String {
    let ext = f
        .filename
        .rsplit_once('.')
        .map(|(_, e)| e.to_ascii_uppercase())
        .filter(|e| e.len() <= 5)
        .unwrap_or_else(|| f.content_type.rsplit('/').next().unwrap_or("file").to_ascii_uppercase());
    let size = if f.size >= 1_048_576 { format!("{:.1} MB", f.size as f64 / 1_048_576.0) } else { format!("{} KB", f.size.div_ceil(1024).max(1)) };
    format!("{ext}, {size}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::MessageView;

    pub(crate) fn p(name: &str, email: &str) -> Participant {
        Participant { name: Some(name.into()), email: email.into() }
    }

    pub(crate) fn msg(id: &str, from: Participant, to: Vec<Participant>, cc: Vec<Participant>, date: i64, body: &str) -> MessageView {
        MessageView {
            id: id.into(),
            account_id: "a1".into(),
            from: vec![from],
            to,
            cc,
            date,
            unread: false,
            starred: false,
            draft: false,
            snippet: String::new(),
            body_html: Some(format!("<p>{}</p>", body.replace('\n', "<br>"))),
            has_remote_content: false,
            files: vec![],
            reading: Default::default(),
        }
    }

    fn owner() -> Owner {
        Owner::from_parts([("abhi@peregrine.example", "Abhi Khem")], [])
    }

    #[test]
    fn roles_roster_entities_requests_kind() {
        let me = p("Abhi Khem", "abhi@peregrine.example");
        let ravi = p("Ravi Shah", "ravi@himalagro.example");
        let sita = p("Sita Rai", "sita@peregrine.example");
        let t = ThreadDetail {
            id: "t".into(),
            account_id: "a1".into(),
            subject: "Re: PO-4471 approval".into(),
            messages: vec![
                msg(
                    "m1",
                    ravi.clone(),
                    vec![me.clone()],
                    vec![sita.clone()],
                    1_796_000_000,
                    "Abhi ji, please approve PO-4471 for ₹4,82,000. Delivery by 12 Dec.",
                ),
                msg("m2", sita.clone(), vec![me.clone(), ravi.clone()], vec![], 1_796_100_000, "Rates checked, they match the quote."),
            ],
        };
        let f = build(&t, &owner());
        assert_eq!(f.msgs.len(), 2);
        assert_eq!(f.msgs[0].tid(), "t1");
        assert_eq!(f.owner_role, HeaderRole::To);
        assert!(!f.sent_last);
        assert_eq!(f.kind, "approval");
        assert_eq!(f.roster.len(), 2);
        assert!(f.roster.iter().find(|r| r.email == "ravi@himalagro.example").unwrap().external);
        assert!(!f.roster.iter().find(|r| r.email == "sita@peregrine.example").unwrap().external);
        assert!(f.entities_of(1).any(|c| c.kind == claims::ClaimKind::Amount));
        assert!(f.entities_of(1).any(|c| c.kind == claims::ClaimKind::DocId));
        assert_eq!(f.requests.len(), 1, "{:?}", f.requests);
        assert_eq!(f.counterpart.as_ref().unwrap().email, "sita@peregrine.example");
        assert!(f.header_addrs.contains("abhi@peregrine.example"));
        assert_eq!(org_domains(&owner()), ["peregrine.example"]);
        assert_eq!(f.msg("t2").unwrap().id, "m2");
        assert!(f.msg("t9").is_none() && f.msg("x1").is_none() && f.msg("t0").is_none());
        assert_eq!(strip_subject_prefix("Re: Fwd: RE: PO"), "PO");
        assert!(f.terms().iter().any(|t| t == "approval"), "{:?}", f.terms());
    }

    #[test]
    fn sent_last_and_cc_only() {
        let me = p("Abhi Khem", "abhi@peregrine.example");
        let x = p("Xen", "x@corp.example");
        let t = ThreadDetail {
            id: "t".into(),
            account_id: "a1".into(),
            subject: "Monthly MIS report".into(),
            messages: vec![msg("m1", x.clone(), vec![p("Bo", "bo@corp.example")], vec![me.clone()], 1, "Attached the report for November.")],
        };
        let f = build(&t, &owner());
        assert_eq!(f.owner_role, HeaderRole::Cc);
        assert!(!f.named_owner);
        assert_eq!(f.kind, "report");
        let mut t2 = t.clone();
        t2.messages.push(msg("m2", me.clone(), vec![x], vec![], 2, "Thanks."));
        let f2 = build(&t2, &owner());
        assert!(f2.sent_last && f2.owner_role == HeaderRole::From && f2.last_owner_at == Some(2));
    }
}
