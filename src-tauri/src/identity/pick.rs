//! From-address selection: replies (CMP-3), new mail (CMP-4), mismatch (CMP-10),
//! switcher order (CMP-2).

use serde::{Deserialize, Serialize};

use super::address::{AddressOptions, domain_matches, domain_of, normalize_address};
use super::{Identity, Participant, ThreadMessage};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RecipientField {
    To,
    Cc,
    Bcc,
    DeliveredTo,
}

/// Why an identity was chosen. Shown to the user ("Replying as x because the
/// message was sent to x") and used by tests.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Reason {
    /// CMP-3: the latest message addressed to the user was sent to this address.
    #[serde(rename_all = "camelCase")]
    AddressedTo {
        message_id: String,
        field: RecipientField,
        /// The recipient address as written on the message.
        matched: String,
        /// Matched only after dropping a `+tag` (requires `fold_plus_tags`).
        via_plus_tag: bool,
    },
    /// CMP-3 fallback: no message in the thread is addressed to the user, but
    /// the user sent from this address (e.g. a thread of the user's own sends).
    #[serde(rename_all = "camelCase")]
    SentFrom { message_id: String },
    /// Fallback: the default identity of the account that holds the thread.
    #[serde(rename_all = "camelCase")]
    ThreadAccount { account_id: String },
    /// CMP-4: every recipient's domain maps to this identity.
    #[serde(rename_all = "camelCase")]
    DomainRule {
        rule_index: usize,
        domains: Vec<String>,
    },
    /// CMP-4: at least one recipient matches no rule, so the default identity.
    #[serde(rename_all = "camelCase")]
    ExternalRecipients { external: Vec<String> },
    /// CMP-4: recipients map to different identities, so the default identity.
    #[serde(rename_all = "camelCase")]
    ConflictingRules { recipients: Vec<String> },
    /// CMP-4: a rule matched but its identity is not configured.
    #[serde(rename_all = "camelCase")]
    RuleIdentityMissing { identity_email: String },
    /// CMP-4: nothing typed yet.
    NoRecipients,
    /// No better signal: the identity flagged `is_default`.
    DefaultIdentity,
    /// No default flagged: the first identity given.
    FirstIdentity,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Choice {
    pub identity: Identity,
    pub reason: Reason,
}

/// Maps recipient domains to the identity that should send to them.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DomainRule {
    /// Bare domains; subdomains match too (`msinp.com` covers `hr.msinp.com`).
    pub domains: Vec<String>,
    /// Email of the identity to use. Matched against identities case-insensitively.
    pub identity_email: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct DomainRules {
    pub rules: Vec<DomainRule>,
}

impl DomainRules {
    pub fn new(rules: Vec<DomainRule>) -> Self {
        Self { rules }
    }

    /// Index of the first rule covering the address's domain.
    fn rule_for(&self, email: &str) -> Option<usize> {
        let domain = domain_of(email)?;
        self.rules
            .iter()
            .position(|r| r.domains.iter().any(|d| domain_matches(&domain, d)))
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MismatchWarning {
    pub chosen_email: String,
    pub thread_email: String,
    /// The evidence for `thread_email` (`AddressedTo` or `SentFrom`).
    pub thread_reason: Reason,
}

// ---- helpers -------------------------------------------------------------

fn norm(addr: &str, opts: AddressOptions) -> String {
    normalize_address(addr, opts)
}

/// Find the identity for an address. Exact (normalised) match first; with
/// `fold_plus_tags` also a tag-stripped match, flagged `via_plus`. Ties between
/// identities with the same address prefer `prefer_account`, then the default.
fn match_identity<'a>(
    addr: &str,
    identities: &'a [Identity],
    opts: AddressOptions,
    prefer_account: Option<&str>,
) -> Option<(&'a Identity, bool)> {
    let strict = AddressOptions {
        fold_plus_tags: false,
        ..opts
    };
    let mut passes = vec![(strict, false)];
    if opts.fold_plus_tags {
        passes.push((opts, true));
    }
    for (o, via_plus) in passes {
        let target = norm(addr, o);
        if target.is_empty() || !target.contains('@') {
            return None;
        }
        let best = identities
            .iter()
            .filter(|i| norm(&i.email, o) == target)
            .min_by_key(|i| (Some(i.account_id.as_str()) != prefer_account, !i.is_default));
        if let Some(i) = best {
            return Some((i, via_plus));
        }
    }
    None
}

fn is_from_user(m: &ThreadMessage, identities: &[Identity], opts: AddressOptions) -> bool {
    m.from
        .iter()
        .any(|p| match_identity(&p.email, identities, opts, None).is_some())
}

/// Non-draft messages, latest first. Equal dates keep input order reversed
/// (callers pass threads oldest-first, as the engine stores them).
fn latest_first(messages: &[ThreadMessage]) -> Vec<&ThreadMessage> {
    let mut v: Vec<(usize, &ThreadMessage)> = messages
        .iter()
        .enumerate()
        .filter(|(_, m)| !m.draft)
        .collect();
    v.sort_by(|(ia, a), (ib, b)| b.date.cmp(&a.date).then(ib.cmp(ia)));
    v.into_iter().map(|(_, m)| m).collect()
}

/// The identity a single message was addressed to, if any.
fn addressed_identity<'a>(
    m: &ThreadMessage,
    identities: &'a [Identity],
    opts: AddressOptions,
) -> Option<(&'a Identity, Reason)> {
    let fields = [
        (
            RecipientField::To,
            m.to.iter().map(|p| p.email.as_str()).collect::<Vec<_>>(),
        ),
        (
            RecipientField::Cc,
            m.cc.iter().map(|p| p.email.as_str()).collect(),
        ),
        (
            RecipientField::Bcc,
            m.bcc.iter().map(|p| p.email.as_str()).collect(),
        ),
        (
            RecipientField::DeliveredTo,
            m.delivered_to.iter().map(|s| s.as_str()).collect(),
        ),
    ];
    let mut best: Option<((bool, bool, usize), &Identity, Reason)> = None;
    let mut pos = 0usize;
    for (field, addrs) in fields {
        for addr in addrs {
            pos += 1;
            let Some((ident, via_plus)) =
                match_identity(addr, identities, opts, Some(&m.account_id))
            else {
                continue;
            };
            // Prefer exact over tag-stripped, then the identity of the mailbox
            // this copy was delivered to, then To before Cc before Bcc.
            let key = (via_plus, ident.account_id != m.account_id, pos);
            if best.as_ref().is_none_or(|(k, _, _)| key < *k) {
                let reason = Reason::AddressedTo {
                    message_id: m.id.clone(),
                    field,
                    matched: addr.to_string(),
                    via_plus_tag: via_plus,
                };
                best = Some((key, ident, reason));
            }
        }
    }
    best.map(|(_, i, r)| (i, r))
}

/// Evidence-based thread address: latest message addressed to the user, else
/// the latest From the user sent in the thread.
fn thread_evidence<'a>(
    messages: &[ThreadMessage],
    identities: &'a [Identity],
    opts: AddressOptions,
) -> Option<(&'a Identity, Reason)> {
    let ordered = latest_first(messages);
    for m in &ordered {
        if is_from_user(m, identities, opts) {
            continue; // the user's own sends are not "addressed to the user"
        }
        if let Some(hit) = addressed_identity(m, identities, opts) {
            return Some(hit);
        }
    }
    for m in &ordered {
        for p in &m.from {
            if let Some((i, _)) = match_identity(&p.email, identities, opts, Some(&m.account_id)) {
                return Some((
                    i,
                    Reason::SentFrom {
                        message_id: m.id.clone(),
                    },
                ));
            }
        }
    }
    None
}

fn default_choice(identities: &[Identity]) -> Option<Choice> {
    if let Some(i) = identities.iter().find(|i| i.is_default) {
        return Some(Choice {
            identity: i.clone(),
            reason: Reason::DefaultIdentity,
        });
    }
    identities.first().map(|i| Choice {
        identity: i.clone(),
        reason: Reason::FirstIdentity,
    })
}

fn default_with(identities: &[Identity], reason: Reason) -> Option<Choice> {
    default_choice(identities).map(|c| Choice { reason, ..c })
}

// ---- public API ----------------------------------------------------------

/// CMP-3. Choose the From for a reply in `messages` (one thread, any order of
/// accounts; pass only messages up to the one being replied to when replying
/// to an older message).
///
/// 1. Latest non-draft message **not sent by the user** whose To/Cc/Bcc/
///    Delivered-To names one of `identities` → that identity. Within a message:
///    exact match over `+tag` match, then the identity of the account holding
///    that copy, then To, Cc, Bcc, Delivered-To order.
/// 2. Otherwise the From of the latest message the user sent in the thread.
/// 3. Otherwise the account holding the thread (`thread_account_id`, or the
///    latest message's account): its `is_default` identity, else its first.
/// 4. Otherwise the global default, else the first identity.
///
/// `None` only when `identities` is empty.
pub fn pick_reply_from(
    messages: &[ThreadMessage],
    identities: &[Identity],
    thread_account_id: Option<&str>,
    opts: AddressOptions,
) -> Option<Choice> {
    if let Some((i, reason)) = thread_evidence(messages, identities, opts) {
        return Some(Choice {
            identity: i.clone(),
            reason,
        });
    }
    let account = thread_account_id
        .map(str::to_string)
        .or_else(|| latest_first(messages).first().map(|m| m.account_id.clone()))
        .or_else(|| messages.last().map(|m| m.account_id.clone()));
    if let Some(account) = account.filter(|a| !a.is_empty()) {
        let own: Vec<&Identity> = identities
            .iter()
            .filter(|i| i.account_id == account)
            .collect();
        if let Some(i) = own.iter().find(|i| i.is_default).or(own.first()) {
            return Some(Choice {
                identity: (*i).clone(),
                reason: Reason::ThreadAccount {
                    account_id: account,
                },
            });
        }
    }
    default_choice(identities)
}

/// CMP-4. Choose the From for new mail from its recipients (To + Cc + Bcc).
///
/// A rule's identity is used only when **every** recipient's domain maps to
/// that same identity. Any recipient that matches no rule (external), or
/// recipients that map to different identities, give the default identity.
/// Rationale: docs/m1-design.md, "Identity".
pub fn pick_new_from(
    recipients: &[Participant],
    rules: &DomainRules,
    identities: &[Identity],
    opts: AddressOptions,
) -> Option<Choice> {
    let emails: Vec<&str> = recipients
        .iter()
        .map(|p| p.email.trim())
        .filter(|e| domain_of(e).is_some())
        .collect();
    if emails.is_empty() {
        return default_with(identities, Reason::NoRecipients);
    }
    let external: Vec<String> = emails
        .iter()
        .filter(|e| rules.rule_for(e).is_none())
        .map(|e| e.to_string())
        .collect();
    if !external.is_empty() {
        return default_with(identities, Reason::ExternalRecipients { external });
    }
    let idx: Vec<usize> = emails.iter().filter_map(|e| rules.rule_for(e)).collect();
    let target = |i: usize| norm(&rules.rules[i].identity_email, opts);
    let first = idx[0];
    if idx.iter().any(|&i| target(i) != target(first)) {
        return default_with(
            identities,
            Reason::ConflictingRules {
                recipients: emails.iter().map(|e| e.to_string()).collect(),
            },
        );
    }
    let rule = &rules.rules[first];
    match match_identity(&rule.identity_email, identities, opts, None) {
        Some((i, _)) => Some(Choice {
            identity: i.clone(),
            reason: Reason::DomainRule {
                rule_index: first,
                domains: rule.domains.clone(),
            },
        }),
        None => default_with(
            identities,
            Reason::RuleIdentityMissing {
                identity_email: rule.identity_email.clone(),
            },
        ),
    }
}

/// CMP-10. Warn when `chosen` differs from the address the thread has been
/// using (the same evidence CMP-3 uses: latest message addressed to the user,
/// else the user's latest send). No evidence → no warning, so the CMP-3
/// default never warns; only a manual switch does.
pub fn from_mismatch_warning(
    messages: &[ThreadMessage],
    chosen: &Identity,
    identities: &[Identity],
    opts: AddressOptions,
) -> Option<MismatchWarning> {
    let (thread_ident, reason) = thread_evidence(messages, identities, opts)?;
    if norm(&thread_ident.email, opts) == norm(&chosen.email, opts) {
        return None;
    }
    Some(MismatchWarning {
        chosen_email: chosen.email.clone(),
        thread_email: thread_ident.email.clone(),
        thread_reason: reason,
    })
}

/// CMP-2. Identities for the From switcher: the default first, then input
/// order (accounts and their aliases as configured), duplicates of the same
/// account+address dropped.
pub fn switcher_order(identities: &[Identity], opts: AddressOptions) -> Vec<&Identity> {
    let mut out: Vec<&Identity> = Vec::new();
    let default = identities.iter().position(|i| i.is_default);
    let order = default
        .into_iter()
        .chain((0..identities.len()).filter(|&i| Some(i) != default));
    for idx in order {
        let i = &identities[idx];
        let dup = out
            .iter()
            .any(|o| o.account_id == i.account_id && norm(&o.email, opts) == norm(&i.email, opts));
        if !dup {
            out.push(i);
        }
    }
    out
}
