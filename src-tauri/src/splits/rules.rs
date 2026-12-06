//! The split rule model (PRD SPL-2), its compilation against the feature store, and evaluation.
//!
//! Stored as JSON in appdb `splits.rules_json`. One externally tagged object per node:
//!
//! ```json
//! {"all": [{"addressedToMe": true}, {"not": {"mailingList": true}}]}
//! {"any": [{"from": ["boss@acme.com", "acme.com"]}, {"mailbox": ["<label or folder id>"]}]}
//! {"internal": "sender"}
//! {"aiCategory": ["receipts"]}        // SPL-6: set by the automatic AI queue (ai::auto)
//! ```
//!
//! Address lists take full addresses (`a@b.com`) or domains (`b.com` / `@b.com`); a domain also
//! matches its subdomains. Matching is case-insensitive. `{"all": []}` is true, `{"any": []}`
//! false.

use std::collections::{HashMap, HashSet};
use std::hash::BuildHasherDefault;

use serde::{Deserialize, Serialize};

use super::features::{Feat, Fx, Store};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub enum Rule {
    All(Vec<Rule>),
    Any(Vec<Rule>),
    Not(Box<Rule>),
    /// Engine account id in the list.
    Account(Vec<String>),
    /// Some sender (other than the user) matches an address or domain.
    From(Vec<String>),
    /// Some To/Cc recipient (other than the user) matches an address or domain.
    To(Vec<String>),
    /// Someone else sent a message with one of the user's addresses in To (not only Cc/Bcc).
    AddressedToMe(bool),
    /// The thread is in one of these Folder/Label ids.
    Mailbox(Vec<String>),
    HasAttachment(bool),
    /// List-Unsubscribe / List-Id seen on a message, or the bulk-sender heuristic (see
    /// docs/m1-design.md "Splits").
    MailingList(bool),
    /// Sender (or, with `any`, sender or recipient) domain is a configured internal domain.
    Internal(InternalScope),
    /// SPL-6: the background classifier put the thread in one of these AI categories (ids from
    /// the `ai.categories` setting). A split whose rule uses this anywhere never takes a
    /// thread that is not classified yet (see [`Rule::uses_ai`]).
    AiCategory(Vec<String>),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum InternalScope {
    Sender,
    Any,
}

impl Rule {
    pub fn from_json(v: &serde_json::Value) -> Result<Rule, serde_json::Error> {
        Rule::deserialize(v)
    }

    /// Whether an `aiCategory` condition appears anywhere (also under `not`).
    pub fn uses_ai(&self) -> bool {
        match self {
            Rule::All(v) | Rule::Any(v) => v.iter().any(Rule::uses_ai),
            Rule::Not(r) => r.uses_ai(),
            Rule::AiCategory(_) => true,
            _ => false,
        }
    }
}

type RowSet = HashSet<i64, BuildHasherDefault<Fx>>;

/// SPL-6: the AI category of each classified thread (`"none"` when no category fit), pushed by
/// the automatic AI queue (`ai::auto`). `gen` changes with every update, so split membership
/// re-evaluates (no mail-DB work) when classifications arrive.
#[derive(Debug, Default, Clone, PartialEq)]
pub struct AiLabels {
    pub generation: u64,
    pub by_thread: HashMap<String, String>,
}

impl AiLabels {
    /// Rowids of every classified thread the store knows.
    pub(crate) fn classified(&self, store: &Store) -> RowSet {
        self.by_thread.keys().filter_map(|t| store.rowid_of(t)).collect()
    }
}

/// Lowercased, trimmed, `@` stripped from a leading domain form.
#[derive(Debug, Clone)]
pub(crate) enum AddrPat {
    Exact(String),
    Domain(String),
}

pub(crate) fn addr_pats(list: &[String]) -> Vec<AddrPat> {
    list.iter()
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty())
        .map(|s| match s.strip_prefix('@') {
            Some(d) => AddrPat::Domain(d.to_string()),
            None if s.contains('@') => AddrPat::Exact(s),
            None => AddrPat::Domain(s),
        })
        .collect()
}

/// `domain` equals `pat` or is a subdomain of it.
pub(crate) fn domain_matches(domain: &str, pat: &str) -> bool {
    domain == pat
        || (domain.len() > pat.len()
            && domain.ends_with(pat)
            && domain.as_bytes()[domain.len() - pat.len() - 1] == b'.')
}

/// A rule bound to one feature store: address/category/account lists become bitsets indexed
/// by interned id, so evaluating a thread is a handful of array reads.
pub enum Compiled {
    Const(bool),
    All(Vec<Compiled>),
    Any(Vec<Compiled>),
    Not(Box<Compiled>),
    Account(Vec<bool>),
    Senders(Vec<bool>),
    Recipients(Vec<bool>),
    SendersOrRecipients(Vec<bool>),
    Direct,
    Mailbox(Vec<bool>),
    Attachment,
    MailingList,
    /// Rowids of the threads classified into one of the condition's categories.
    AiCategory(RowSet),
}

fn bits_for_addrs(store: &Store, pats: &[AddrPat]) -> Vec<bool> {
    (0..store.addr_count())
        .map(|a| {
            let (addr, domain) = store.addr(a as u32);
            pats.iter().any(|p| match p {
                AddrPat::Exact(e) => e == addr,
                AddrPat::Domain(d) => domain_matches(domain, d),
            })
        })
        .collect()
}

pub struct Ctx<'a> {
    pub internal_domains: &'a [String],
    /// SPL-6 classifications (None: nothing classified).
    pub ai: Option<&'a AiLabels>,
}

pub fn compile(rule: &Rule, store: &Store, ctx: &Ctx) -> Compiled {
    let neg = |b: bool, c: Compiled| if b { c } else { Compiled::Not(Box::new(c)) };
    match rule {
        Rule::All(v) if v.is_empty() => Compiled::Const(true),
        Rule::Any(v) if v.is_empty() => Compiled::Const(false),
        Rule::All(v) => Compiled::All(v.iter().map(|r| compile(r, store, ctx)).collect()),
        Rule::Any(v) => Compiled::Any(v.iter().map(|r| compile(r, store, ctx)).collect()),
        Rule::Not(r) => Compiled::Not(Box::new(compile(r, store, ctx))),
        Rule::Account(ids) => Compiled::Account(store.account_bits(ids)),
        Rule::From(l) => Compiled::Senders(bits_for_addrs(store, &addr_pats(l))),
        Rule::To(l) => Compiled::Recipients(bits_for_addrs(store, &addr_pats(l))),
        Rule::AddressedToMe(b) => neg(*b, Compiled::Direct),
        Rule::Mailbox(ids) => Compiled::Mailbox(store.category_bits(ids)),
        Rule::HasAttachment(b) => neg(*b, Compiled::Attachment),
        Rule::MailingList(b) => neg(*b, Compiled::MailingList),
        Rule::Internal(scope) => {
            let bits = bits_for_addrs(store, &addr_pats(ctx.internal_domains));
            match scope {
                InternalScope::Sender => Compiled::Senders(bits),
                InternalScope::Any => Compiled::SendersOrRecipients(bits),
            }
        }
        Rule::AiCategory(ids) => Compiled::AiCategory(match ctx.ai {
            Some(l) => l
                .by_thread
                .iter()
                .filter(|(_, cat)| ids.iter().any(|i| i == *cat))
                .filter_map(|(t, _)| store.rowid_of(t))
                .collect(),
            None => RowSet::default(),
        }),
    }
}

#[inline]
fn any_in(ids: &[u32], bits: &[bool]) -> bool {
    ids.iter().any(|&a| bits.get(a as usize).copied().unwrap_or(false))
}

impl Compiled {
    pub fn eval(&self, f: &Feat, store: &Store) -> bool {
        match self {
            Compiled::Const(b) => *b,
            Compiled::All(v) => v.iter().all(|c| c.eval(f, store)),
            Compiled::Any(v) => v.iter().any(|c| c.eval(f, store)),
            Compiled::Not(c) => !c.eval(f, store),
            Compiled::Account(bits) => bits.get(f.account as usize).copied().unwrap_or(false),
            Compiled::Senders(bits) => any_in(&f.senders, bits),
            Compiled::Recipients(bits) => any_in(&f.rcpts, bits),
            Compiled::SendersOrRecipients(bits) => any_in(&f.senders, bits) || any_in(&f.rcpts, bits),
            Compiled::Direct => f.direct,
            Compiled::Mailbox(bits) => any_in(&f.cats, bits),
            Compiled::Attachment => f.attach,
            Compiled::MailingList => super::features::is_automated(f.list_header, f.list_name, f.senders.iter().any(|&a| store.addr_is_bulk(a))),
            Compiled::AiCategory(rows) => rows.contains(&f.rowid),
        }
    }
}

// ------------------------------------------------------------------ defaults (SPL-5)

pub const DEFAULT_INTERNAL_DOMAINS: [&str; 2] = ["msinp.com", "msi.com.np"];

/// First-run splits, in order. "Other" is implicit and always last.
pub fn default_splits() -> Vec<(&'static str, Rule)> {
    vec![
        (
            "Important",
            Rule::All(vec![Rule::AddressedToMe(true), Rule::Not(Box::new(Rule::MailingList(true)))]),
        ),
        ("Team", Rule::Internal(InternalScope::Sender)),
        ("News", Rule::MailingList(true)),
    ]
}

// ------------------------------------------------------------------ bulk-sender heuristic

const BULK_LOCALS: &[&str] = &[
    "noreply", "no-reply", "no_reply", "donotreply", "do-not-reply", "do_not_reply", "newsletter",
    "newsletters", "news", "digest", "updates", "update", "notifications", "notification", "notify",
    "notices", "alerts", "alert", "mailer", "mailer-daemon", "postmaster", "bounce", "bounces",
    "marketing", "promotions", "promo", "offers", "deals", "announce", "announcements", "list",
    "lists", "community", "info", "hello",
];
const BULK_LOCAL_PARTS: &[&str] = &["noreply", "no-reply", "donotreply", "newsletter", "notification", "mailer-daemon"];
const BULK_SUBDOMAINS: &[&str] = &[
    "news", "newsletter", "newsletters", "email", "em", "e", "mailer", "mailing", "lists", "list",
    "bounce", "campaign", "campaigns", "marketing", "notifications", "notify", "updates", "info",
];

/// Address-level guess that a sender is bulk / list mail, for messages whose List-* headers
/// the engine has not stored (see docs/m1-design.md "Splits"). `addr` is lowercase.
pub fn is_bulk_address(addr: &str) -> bool {
    let Some((local, domain)) = addr.rsplit_once('@') else { return false };
    let base = local.split('+').next().unwrap_or(local);
    if BULK_LOCALS.contains(&base) || BULK_LOCAL_PARTS.iter().any(|p| base.contains(p)) {
        return true;
    }
    // Per-message reply tokens ("reply+a1b2c3d4e5@…"), as in the engine's isAutomatedSender.
    if let Some((_, tok)) = local.split_once('+')
        && tok.len() >= 8
        && tok.bytes().any(|b| b.is_ascii_digit())
    {
        return true;
    }
    let labels: Vec<&str> = domain.split('.').collect();
    labels.len() >= 3 && BULK_SUBDOMAINS.contains(&labels[0])
}
