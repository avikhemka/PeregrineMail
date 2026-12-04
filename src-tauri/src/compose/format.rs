//! The outgoing body format: what recipients see, the same in Gmail, Apple Mail and Outlook.
//!
//! The composer's lines are `<div>`s (a blank line is `<div><br></div>`, as Gmail writes them);
//! bodies from before 0.2.9 (and text pasted or drafted in some paths) used bare `<p>`. A bare
//! `<p>` gets the recipient's default paragraph margin (about 1em above and below), so "hello",
//! a blank line and "content" arrived as a three-line gap, and the text had no font at all
//! (Arial 13px in Gmail, Helvetica 12px in Apple Mail, Times 12pt in Outlook desktop).
//!
//! At hand-off to the engine (`Compose::hand_to_engine`, so queued and scheduled sends get it
//! too) the user's own part of the body, everything before the signature or the quoted mail, is:
//!  - rewritten `<p>` → `<div>` (an empty one → `<div><br></div>`), trailing blank lines dropped;
//!  - given list and quote-block styles that read the same everywhere;
//!  - wrapped in `<div data-pg-body style="font-family:…;font-size:…px;line-height:1.5">`
//!    (no colour: recipients' dark modes recolour it), with one blank line before the signature
//!    and one between the signature and the quote.
//!
//! The signature and the quote are never touched. Idempotent (`data-pg-body`). The composer
//! (`src/features/composer/bodyFormat.ts`) shows the user's part in the same font and size.

use std::sync::LazyLock;

use regex::Regex;

use crate::identity::signature::{SIGNATURE_ATTR, matching_div_end};

pub const BODY_ATTR: &str = "data-pg-body";
/// Settings (registry): "sans" | "serif" | "mono", and 13–16 px.
pub const FONT_KEY: &str = "compose.font";
pub const SIZE_KEY: &str = "compose.fontSize";
pub const DEFAULT_FONT: &str = "sans";
pub const DEFAULT_SIZE: u32 = 14;
pub const FONTS: &[&str] = &["sans", "serif", "mono"];
pub const SIZES: &[u32] = &[13, 14, 15, 16];

/// Font stacks present on every recipient's machine (no web fonts: they never load in mail).
pub fn font_stack(font: &str) -> &'static str {
    match font {
        "serif" => "Georgia,'Times New Roman',serif",
        "mono" => "Menlo,Consolas,'Courier New',monospace",
        _ => "Arial,Helvetica,sans-serif",
    }
}

pub const LIST_STYLE: &str = "margin:0.4em 0;padding-left:1.8em";
pub const QUOTE_STYLE: &str = "margin:0 0 0 0.8ex;border-left:1px solid #ccc;padding-left:1ex";
const BLANK_LINE: &str = "<div><br></div>";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BodyStyle {
    pub font: &'static str,
    pub size: u32,
}

impl Default for BodyStyle {
    fn default() -> Self {
        BodyStyle { font: DEFAULT_FONT, size: DEFAULT_SIZE }
    }
}

impl BodyStyle {
    pub fn new(font: Option<&str>, size: Option<u32>) -> Self {
        BodyStyle {
            font: font.and_then(|f| FONTS.iter().copied().find(|x| *x == f)).unwrap_or(DEFAULT_FONT),
            size: size.filter(|s| SIZES.contains(s)).unwrap_or(DEFAULT_SIZE),
        }
    }

    pub fn css(&self) -> String {
        format!("font-family:{};font-size:{}px;line-height:1.5", font_stack(self.font), self.size)
    }
}

/// Where the user's own text ends: the signature, or the quoted mail (not the user's own
/// quote blocks, which are plain `<blockquote>`s in their text).
const TAIL_MARKERS: &[&str] = &[
    SIGNATURE_ATTR,
    "data-peregrine-quote",
    "class=\"gmail_quote",
    "id=\"divrplyfwdmsg\"",
    "class=\"moz-cite-prefix",
    "<blockquote type=\"cite\"",
];

fn own_end(lower: &str) -> usize {
    TAIL_MARKERS
        .iter()
        .filter_map(|m| {
            let at = lower.find(m)?;
            if m.starts_with('<') { Some(at) } else { lower[..at].rfind('<') }
        })
        .min()
        .unwrap_or(lower.len())
}

static P_OPEN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)<p\b[^>]*>").unwrap());
static P_CLOSE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)</p\s*>").unwrap());
static EMPTY_DIV: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)<div>(\s|&nbsp;)*</div>").unwrap());
static BARE_LIST: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)<(ul|ol)>").unwrap());
static BARE_QUOTE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)<blockquote>").unwrap());
static TRAILING_BLANK: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:\s|&nbsp;|<br\s*/?>|<div>(?:\s|&nbsp;|<br\s*/?>)*</div>)+$").unwrap()
});

/// The user's part: `<p>` lines become `<div>` lines; bare lists and quote blocks get styles.
pub fn normalize_own(own: &str) -> String {
    let s = P_OPEN.replace_all(own, "<div>");
    let s = P_CLOSE.replace_all(&s, "</div>");
    let s = EMPTY_DIV.replace_all(&s, BLANK_LINE);
    let s = BARE_LIST.replace_all(&s, |c: &regex::Captures| format!("<{} style=\"{LIST_STYLE}\">", &c[1]));
    BARE_QUOTE.replace_all(&s, format!("<blockquote style=\"{QUOTE_STYLE}\">").as_str()).into_owned()
}

/// The body as it goes to recipients (see the module doc). Idempotent.
pub fn for_send(body: &str, style: BodyStyle) -> String {
    let lower = body.to_ascii_lowercase();
    let end = own_end(&lower);
    // Already formatted (a quoted Peregrine mail further down does not count).
    if lower[..end].contains(BODY_ATTR) {
        return body.to_string();
    }
    let own = normalize_own(&body[..end]);
    let own = TRAILING_BLANK.replace(&own, "");
    let mut out = format!("<div {BODY_ATTR}=\"1\" style=\"{}\">{own}</div>", style.css());
    let rest = &body[end..];
    if rest.trim().is_empty() {
        return out;
    }
    out.push_str(BLANK_LINE);
    // One blank line between the signature and the quote (the quote's attribution would
    // otherwise sit right under the signature's last line).
    let rest_lower = &lower[end..];
    let lead = rest.len() - rest.trim_start().len();
    let sig_end = rest_lower[lead..]
        .starts_with("<div")
        .then(|| {
            let tag_end = rest_lower[lead..].find('>')?;
            rest_lower[lead..lead + tag_end].contains(SIGNATURE_ATTR).then_some(())?;
            matching_div_end(rest_lower, lead)
        })
        .flatten();
    match sig_end {
        Some(e) if !rest[e..].trim().is_empty() && !rest_lower[e..].trim_start().starts_with(BLANK_LINE) => {
            out.push_str(&rest[..e]);
            out.push_str(BLANK_LINE);
            out.push_str(&rest[e..]);
        }
        _ => out.push_str(rest),
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    const SIG: &str = "<div data-peregrine-signature=\"me@x.test\"><div dir=\"ltr\"><table><tr><td>Best Regards,</td></tr></table></div></div>";
    const QUOTE: &str = "<div class=\"gmail_quote gmail_quote_container\" data-peregrine-quote=\"reply\"><div dir=\"ltr\" class=\"gmail_attr\">On … wrote:<br></div><blockquote class=\"gmail_quote\"><p>old</p></blockquote></div>";

    #[test]
    fn paragraphs_become_lines_and_the_own_part_is_wrapped() {
        let body = format!("<p>hello</p><p><br></p><p>content</p><p></p>{SIG}{QUOTE}");
        let out = for_send(&body, BodyStyle::default());
        assert_eq!(
            out,
            format!(
                "<div data-pg-body=\"1\" style=\"font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5\">\
                 <div>hello</div><div><br></div><div>content</div></div><div><br></div>{SIG}<div><br></div>{QUOTE}"
            )
        );
        // The quote keeps its own <p> and the signature is byte-for-byte the same.
        assert!(out.contains("<blockquote class=\"gmail_quote\"><p>old</p></blockquote>"));
        assert_eq!(for_send(&out, BodyStyle::default()), out, "idempotent");
    }

    #[test]
    fn typed_div_lines_keep_their_blank_line() {
        let body = format!("<div>hello</div><div><br></div><div>content</div><div><br></div><div><br></div>{SIG}");
        let out = for_send(&body, BodyStyle::new(Some("serif"), Some(15)));
        assert!(out.starts_with("<div data-pg-body=\"1\" style=\"font-family:Georgia,'Times New Roman',serif;font-size:15px;line-height:1.5\"><div>hello</div><div><br></div><div>content</div></div><div><br></div><div data-peregrine-signature"), "{out}");
        assert!(out.ends_with(SIG), "no quote: nothing after the signature: {out}");
    }

    #[test]
    fn lists_and_own_quote_blocks_get_styles_and_unknown_settings_fall_back() {
        let out = for_send("<div>a</div><ul><li>x</li></ul><ol><li>y</li></ol><blockquote>z</blockquote>", BodyStyle::new(Some("comic"), Some(40)));
        assert!(out.contains(&format!("<ul style=\"{LIST_STYLE}\">")), "{out}");
        assert!(out.contains(&format!("<ol style=\"{LIST_STYLE}\">")), "{out}");
        assert!(out.contains(&format!("<blockquote style=\"{QUOTE_STYLE}\">z</blockquote>")), "{out}");
        assert!(out.contains("font-family:Arial,Helvetica,sans-serif;font-size:14px"), "{out}");
        assert!(!out.contains(BLANK_LINE), "no tail, no spacer: {out}");
    }

    #[test]
    fn forward_and_existing_spacing() {
        let fwd = "<div><br></div><div class=\"gmail_quote\" data-peregrine-quote=\"forward\">---------- Forwarded message ---------<br>x</div>";
        let out = for_send(fwd, BodyStyle::default());
        assert!(out.starts_with("<div data-pg-body=\"1\" style=\"font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5\"></div><div><br></div><div class=\"gmail_quote\""), "{out}");
        // A blank line already between signature and quote is not doubled.
        let body = format!("<div>hi</div>{SIG}<div><br></div>{QUOTE}");
        let out = for_send(&body, BodyStyle::default());
        assert_eq!(out.matches(BLANK_LINE).count(), 2, "{out}");
    }
}
