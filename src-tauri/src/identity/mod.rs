//! Sending identities and From-address selection (PRD §5.4 CMP-2/3/4/9/10).
//!
//! Pure logic: no DB, no Tauri, no I/O. Callers build [`Identity`] values from
//! the account store (one per account address plus one per alias) and
//! [`ThreadMessage`] values from engine `Message` rows, then ask:
//!
//! - [`pick_reply_from`]: CMP-3, reply From = the address the message was sent to.
//! - [`pick_new_from`]: CMP-4, new-mail From by recipient-domain rule.
//! - [`from_mismatch_warning`]: CMP-10, warn when From differs from the thread's.
//! - [`apply_signature`] and friends: CMP-9, swap the signature block on switch.
//! - [`switcher_order`]: CMP-2, ordering for the Cmd+Shift+F From switcher.
//!
//! Rules and rationale: docs/m1-design.md, "Identity".
#![allow(dead_code, unused_imports)] // Consumed by the composer in M2.

mod address;
mod pick;
pub(crate) mod signature;
#[cfg(test)]
mod tests;

use serde::{Deserialize, Serialize};

pub use address::{AddressOptions, normalize_address, same_address, split_address};
pub use pick::{
    Choice, DomainRule, DomainRules, MismatchWarning, Reason, RecipientField,
    from_mismatch_warning, pick_new_from, pick_reply_from, switcher_order,
};
pub use signature::{
    SIGNATURE_ATTR, apply_signature, extract_signature_key, remove_signature, signature_block,
};

/// One address the user can send as. An account contributes its primary
/// address and every alias as separate identities sharing `account_id`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Identity {
    pub account_id: String,
    pub email: String,
    pub name: String,
    #[serde(default)]
    pub signature_html: Option<String>,
    /// The global default identity (at most one should be set; the first wins).
    #[serde(default)]
    pub is_default: bool,
}

/// `{name, email}` as in engine `Message.from/to/cc/bcc/replyTo`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct Participant {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub email: String,
}

impl Participant {
    pub fn new(name: &str, email: &str) -> Self {
        Self {
            name: name.into(),
            email: email.into(),
        }
    }
}

/// The subset of an engine `Message` needed to choose an identity.
/// Deserialises straight from engine Message JSON (`aid`, `date` in unix seconds).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ThreadMessage {
    #[serde(default)]
    pub id: String,
    /// Account (mailbox) the copy of this message lives in.
    #[serde(alias = "aid", default)]
    pub account_id: String,
    #[serde(default)]
    pub date: i64,
    #[serde(default)]
    pub from: Vec<Participant>,
    #[serde(default)]
    pub to: Vec<Participant>,
    #[serde(default)]
    pub cc: Vec<Participant>,
    #[serde(default)]
    pub bcc: Vec<Participant>,
    /// `Delivered-To` / `X-Original-To` addresses when the caller has the raw
    /// headers (the engine does not store them; empty is fine).
    #[serde(default)]
    pub delivered_to: Vec<String>,
    /// Unsent drafts are ignored by every rule here.
    #[serde(default)]
    pub draft: bool,
}
