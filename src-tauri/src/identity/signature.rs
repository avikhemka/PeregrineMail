//! CMP-9: per-identity signatures in an HTML draft body.
//!
//! The signature lives in one wrapper the composer never rewrites by hand:
//! `<div data-peregrine-signature="<identity email>">…</div>`. Switching From
//! swaps the wrapper's contents in place; text outside it is never touched.

use super::Identity;
use super::address::{AddressOptions, normalize_address};

pub const SIGNATURE_ATTR: &str = "data-peregrine-signature";

/// Start of quoted text, in priority of appearance (the earliest one wins).
const QUOTE_MARKERS: &[&str] = &[
    "data-peregrine-quote",
    "class=\"gmail_quote",
    "id=\"divrplyfwdmsg\"",
    "class=\"moz-cite-prefix",
    "<blockquote",
];

fn attr_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('"', "&quot;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

fn signature_key(identity: &Identity) -> String {
    normalize_address(
        &identity.email,
        AddressOptions {
            fold_plus_tags: false,
            fold_consumer_gmail_dots: false,
        },
    )
}

/// The wrapped signature for `identity`, or `None` when it has none.
pub fn signature_block(identity: &Identity) -> Option<String> {
    let html = identity
        .signature_html
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    Some(format!(
        "<div {SIGNATURE_ATTR}=\"{}\">{html}</div>",
        attr_escape(&signature_key(identity))
    ))
}

/// Byte range of the first well-formed signature wrapper in `body`.
fn find_block(body: &str) -> Option<(usize, usize)> {
    let lower = body.to_ascii_lowercase();
    let mut search_from = 0;
    while let Some(rel) = lower[search_from..].find(SIGNATURE_ATTR) {
        let attr_at = search_from + rel;
        search_from = attr_at + SIGNATURE_ATTR.len();
        let Some(start) = lower[..attr_at].rfind('<') else {
            continue;
        };
        // The attribute must sit inside a <div ...> start tag.
        if !lower[start..].starts_with("<div") || lower[start..attr_at].contains('>') {
            continue;
        }
        if let Some(end) = matching_div_end(&lower, start) {
            return Some((start, end));
        }
    }
    None
}

/// End (exclusive) of the `</div>` closing the `<div` at `start`, counting nesting.
pub(crate) fn matching_div_end(lower: &str, start: usize) -> Option<usize> {
    let mut depth = 0usize;
    let mut i = start;
    while i < lower.len() {
        let rest = &lower[i..];
        if rest.starts_with("</div") {
            depth = depth.checked_sub(1)?;
            let close = rest.find('>')?;
            if depth == 0 {
                return Some(i + close + 1);
            }
            i += close + 1;
        } else if rest.starts_with("<div")
            && rest[4..].starts_with(|c: char| c.is_ascii_whitespace() || c == '>' || c == '/')
        {
            depth += 1;
            i += 4;
        } else {
            i += rest[1..].find('<').map_or(rest.len(), |n| n + 1);
        }
    }
    None
}

fn quote_start(body: &str) -> Option<usize> {
    let lower = body.to_ascii_lowercase();
    QUOTE_MARKERS
        .iter()
        .filter_map(|m| {
            let at = lower.find(m)?;
            if m.starts_with('<') {
                Some(at)
            } else {
                lower[..at].rfind('<')
            }
        })
        .min()
}

/// Identity key (normalised email) of the signature currently in `body`.
pub fn extract_signature_key(body: &str) -> Option<String> {
    let (start, end) = find_block(body)?;
    let tag = &body[start..end];
    let lower = tag.to_ascii_lowercase();
    let at = lower.find(SIGNATURE_ATTR)? + SIGNATURE_ATTR.len();
    let rest = tag[at..].trim_start().strip_prefix('=')?.trim_start();
    let quote = rest.chars().next().filter(|c| *c == '"' || *c == '\'')?;
    let value = &rest[1..];
    let close = value.find(quote)?;
    Some(
        value[..close]
            .replace("&quot;", "\"")
            .replace("&lt;", "<")
            .replace("&gt;", ">")
            .replace("&amp;", "&"),
    )
}

/// Remove every signature wrapper. Returns the new body and where the first
/// one was (byte offset in the new body), if any. A wrapper with no matching
/// `</div>` is left alone rather than risk deleting quoted text.
fn strip_blocks(body: &str) -> (String, Option<usize>) {
    let mut out = body.to_string();
    let mut first = None;
    while let Some((s, e)) = find_block(&out) {
        out.replace_range(s..e, "");
        first.get_or_insert(s);
    }
    (out, first)
}

pub fn remove_signature(body: &str) -> String {
    strip_blocks(body).0
}

/// Put `identity`'s signature into `body`, replacing any existing one in place.
/// With no existing block it goes just before the quoted text, else at the end.
/// `None` or an identity without a signature just removes the current one.
pub fn apply_signature(body: &str, identity: Option<&Identity>) -> String {
    let (mut out, existing_at) = strip_blocks(body);
    let Some(block) = identity.and_then(signature_block) else {
        return out;
    };
    let at = existing_at
        .or_else(|| quote_start(&out))
        .unwrap_or(out.len());
    out.insert_str(at, &block);
    out
}
