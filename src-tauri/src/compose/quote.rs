//! Quoted text for replies and forwards (Mailspring `DraftFactory.createDraftForReply/Forward`).
//!
//! The quoted original is cleaned with a compose-specific ammonia policy, not the thread
//! view's `db::sanitize`: that one blanks remote images and adds read-view classes, which
//! would go out to recipients. Here scripts, forms, frames, `<style>` sheets, event handlers
//! and `javascript:` URLs go; inline `style` attributes and remote images stay (the recipient's
//! client decides about loading them). `cid:` images are dropped as Mailspring does (the parts
//! are not carried on a reply).

use std::sync::LazyLock;

use regex::Regex;

use crate::db::sanitize::escape_html;
use crate::types::Participant;

use super::load::SourceMessage;
use super::reply::contact_string;

/// Marker the signature code (`identity::apply_signature`) inserts before.
pub const QUOTE_ATTR: &str = "data-peregrine-quote";

static CID_IMG: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?is)<img\b[^>]*\bsrc\s*=\s*["']?\s*cid:[^>]*>"#).unwrap());

thread_local! {
    static POLICY: ammonia::Builder<'static> = {
        let mut b = ammonia::Builder::default();
        b.add_generic_attributes(["style", "align", "valign", "width", "height", "bgcolor", "dir"])
            .add_tag_attributes("img", ["src", "alt", "width", "height"])
            .add_tag_attributes("font", ["color", "face", "size"])
            .add_tags(["font", "center"])
            // Forwarded body images (`cid:` parts); a reply strips them before cleaning.
            .add_url_schemes(["cid"])
            .link_rel(Some("noopener noreferrer"));
        b
    };
}

pub fn escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    escape_html(s, &mut out);
    out
}

/// Clean an original body (HTML, or text when `plaintext`) for quoting.
pub fn clean_for_quote(body: &str, plaintext: bool) -> String {
    clean(body, plaintext, false)
}

/// `keep_cid`: a forward keeps its body images (`cid:` parts travel with it, §3.5 step 2);
/// a reply drops them (the parts are not carried).
fn clean(body: &str, plaintext: bool, keep_cid: bool) -> String {
    if plaintext {
        return body.lines().map(escape).collect::<Vec<_>>().join("<br>");
    }
    if keep_cid {
        return POLICY.with(|p| p.clean(body).to_string());
    }
    let without_cid = CID_IMG.replace_all(body, "");
    POLICY.with(|p| p.clean(&without_cid).to_string())
}

/// The quoted body for `m`: its body when downloaded, else its snippet.
fn original_html(m: &SourceMessage, keep_cid: bool) -> String {
    match &m.body {
        Some(b) => clean(b, m.plaintext, keep_cid),
        None => escape(&m.snippet),
    }
}

const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/// "Mar 4 2026, at 3:07 pm" in the process's local time zone (Mailspring `formattedDate`).
pub fn format_date(ts: i64) -> String {
    // SAFETY: localtime_r writes into our zeroed `tm`; a null return is handled.
    let tm = unsafe {
        let t: libc::time_t = ts as libc::time_t;
        let mut tm: libc::tm = std::mem::zeroed();
        if libc::localtime_r(&t, &mut tm).is_null() {
            return String::new();
        }
        tm
    };
    let h12 = match tm.tm_hour % 12 {
        0 => 12,
        h => h,
    };
    format!(
        "{} {} {}, at {}:{:02} {}",
        MONTHS[(tm.tm_mon.clamp(0, 11)) as usize],
        tm.tm_mday,
        tm.tm_year + 1900,
        h12,
        tm.tm_min,
        if tm.tm_hour < 12 { "am" } else { "pm" }
    )
}

pub fn attribution_line(m: &SourceMessage) -> String {
    let who = m
        .from
        .first()
        .map(contact_string)
        .unwrap_or_else(|| "Unknown".into());
    format!("On {}, {who} wrote:", format_date(m.date))
}

/// An empty first line for the user's text, then the attribution and the quoted original, in
/// Gmail's own shape (`div.gmail_quote > div.gmail_attr + blockquote.gmail_quote`): every
/// client that folds quoted history (Gmail, Peregrine's reader, Apple Mail) then folds the
/// "On … wrote:" line with it instead of leaving it under the signature.
pub fn reply_body(m: &SourceMessage) -> String {
    format!(
        "<div><br></div><div class=\"gmail_quote gmail_quote_container\" {QUOTE_ATTR}=\"reply\">\
         <div dir=\"ltr\" class=\"gmail_attr\">{}<br></div>\
         <blockquote class=\"gmail_quote\" style=\"margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex\">{}</blockquote></div>",
        escape(&attribution_line(m)),
        original_html(m, false)
    )
}

fn list(ps: &[Participant]) -> String {
    escape(&ps.iter().map(contact_string).collect::<Vec<_>>().join(", "))
}

/// Forwarded-message header block (From, Subject, Date, To, Cc) and the original, after an
/// empty first line for the owner's text.
pub fn forward_body(m: &SourceMessage) -> String {
    format!("<div><br></div>{}", forward_block(m))
}

/// The forward's quote block alone (`<div … data-peregrine-quote="forward">…</div>`).
pub fn forward_block(m: &SourceMessage) -> String {
    let mut fields = Vec::new();
    if !m.from.is_empty() {
        fields.push(format!("From: {}", list(&m.from)));
    }
    fields.push(format!("Subject: {}", escape(&m.subject)));
    fields.push(format!("Date: {}", escape(&format_date(m.date))));
    if !m.to.is_empty() {
        fields.push(format!("To: {}", list(&m.to)));
    }
    if !m.cc.is_empty() {
        fields.push(format!("Cc: {}", list(&m.cc)));
    }
    format!(
        "<div class=\"gmail_quote\" {QUOTE_ATTR}=\"forward\">---------- Forwarded message ---------<br>{}<br><br>{}</div>",
        fields.join("<br>"),
        original_html(m, true)
    )
}

static TAG: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?is)<[^>]*>").unwrap());
static DIV: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)<(/?)div\b[^>]*>").unwrap());

/// `[start, end)` of the first balanced `<div … data-peregrine-quote="<kind>">…</div>` in
/// `html` (the editor keeps the attribute; quotes are double or single).
pub fn quote_block_range(html: &str, kind: &str) -> Option<std::ops::Range<usize>> {
    let start = DIV.find_iter(html).find(|m| {
        let t = m.as_str();
        !t.starts_with("</")
            && (t.contains(&format!("{QUOTE_ATTR}=\"{kind}\"")) || t.contains(&format!("{QUOTE_ATTR}='{kind}'")))
    })?;
    let mut depth = 0usize;
    for m in DIV.captures_iter(&html[start.start()..]) {
        let whole = m.get(0).expect("match");
        if m[1].is_empty() {
            depth += 1;
        } else {
            depth -= 1;
            if depth == 0 {
                return Some(start.start()..start.start() + whole.end());
            }
        }
    }
    None
}

/// The words of an HTML fragment, for "has this been edited?" checks: tags out, the common
/// entities decoded, white space collapsed (the editor re-serialises markup, not words).
pub fn visible_text(html: &str) -> String {
    let t = TAG.replace_all(html, " ");
    let t = t
        .replace("&nbsp;", " ")
        .replace('\u{a0}', " ")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&#x27;", "'")
        .replace("&amp;", "&");
    t.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Body of a new message: an empty line (the signature is added after).
pub fn new_body() -> String {
    "<div><br></div>".into()
}
