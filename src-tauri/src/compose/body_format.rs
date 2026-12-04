//! The body as recipients get it (applied when a send is handed to the engine).
//!
//! Recipients' clients give an unstyled `<p>` about 1em of margin above and below (Gmail web,
//! Apple Mail, Outlook), so bare `<p>` lines show every Enter as a paragraph break and a blank
//! line as a double gap; and a body with no font is shown in each client's own default
//! (Arial 13px, Helvetica 12px, Times New Roman 12pt). The composer edits plain `<div>` lines
//! (src/features/composer/bodyFormat.ts); here the user's own text (everything before the
//! signature / quoted mail) becomes:
//!
//! ```html
//! <div data-pg-body="" style="font-family:…;font-size:14px;line-height:1.4">…lines…</div>
//! <div data-pg-gap=""><br></div>   (one empty line, then the signature)
//! <div data-pg-sigfont="" style="font-family:…;font-size:14px;line-height:1.4">
//!   <div data-peregrine-signature="…">…</div>
//! </div>
//! <div data-pg-gap=""><br></div>   (one empty line, then the quote)
//! <div class="gmail_quote" data-peregrine-quote="reply">…</div>
//! ```
//!
//! Any `<p>` in the user's text (a draft saved before this, a paste) is a `<div>` line again,
//! lists and user-made quotes get inline margins, trailing blank lines go (the gap stands for
//! them). The signature and the quoted mail are carried byte for byte; the signature sits in a
//! wrapper with the message font, because the composer shows it inheriting that font, so its
//! text with no font of its own looks the same to recipients (its own inline styles still win).
//! Idempotent: a body that already has `data-pg-body`, `data-pg-gap` or `data-pg-sigfont` is
//! left alone. The text/plain alternative is made by the engine
//! from this HTML (mailcore `flattenHTML`: a `<div>` is one line, `<div><br></div>` one blank
//! line; a `<p>` without zero margins is a line plus a blank line, which is the other reason
//! no `<p>` goes out).

use std::sync::LazyLock;

use regex::Regex;

/// Setting keys (Settings → Sending → Message font).
pub const FONT_KEY: &str = "compose.font";
pub const FONT_SIZE_KEY: &str = "compose.fontSize";
pub const DEFAULT_FONT: &str = "arial";
pub const DEFAULT_SIZE: i64 = 14;
pub const MIN_SIZE: i64 = 12;
pub const MAX_SIZE: i64 = 20;

/// Font id → CSS stack. Mirrors `BODY_FONTS` in src/features/composer/bodyFormat.ts.
pub const FONTS: &[(&str, &str)] = &[
    ("arial", "Arial, Helvetica, sans-serif"),
    ("helvetica", "Helvetica, Arial, sans-serif"),
    ("system", "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif"),
    ("verdana", "Verdana, Geneva, sans-serif"),
    ("georgia", "Georgia, 'Times New Roman', serif"),
    ("mono", "Menlo, Consolas, 'Courier New', monospace"),
];
pub const LINE_HEIGHT: &str = "1.4";

pub const BODY_ATTR: &str = "data-pg-body";
const GAP_ATTR: &str = "data-pg-gap";
const SIG_FONT_ATTR: &str = "data-pg-sigfont";
const GAP: &str = "<div data-pg-gap=\"\"><br></div>";
/// Indented with margin, not padding: Outlook desktop (Word) ignores padding on ul/ol, and the
/// markers would hang outside the text block; every client honours margin.
const LIST_STYLE: &str = "margin:0 0 0 1.5em;padding:0";
const QUOTE_STYLE: &str = "margin:0 0 0 0.8ex;border-left:1px solid #ccc;padding-left:1ex";

/// The wrapper's inline style for a font id and size (unknown id → Arial; size clamped).
pub fn font_style(font: &str, size: i64) -> String {
    let stack = FONTS.iter().find(|(id, _)| *id == font).unwrap_or(&FONTS[0]).1;
    format!("font-family:{stack};font-size:{}px;line-height:{LINE_HEIGHT}", size.clamp(MIN_SIZE, MAX_SIZE))
}

static SIG_OPEN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?i)<div\b[^>]*\bdata-peregrine-signature\b[^>]*>"#).expect("regex"));
static TAIL_MARKERS: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    [
        r#"(?i)<div\b[^>]*\bdata-peregrine-signature\b"#,
        r#"(?i)<[a-z]+\b[^>]*\bdata-peregrine-quote\b"#,
        r#"(?i)<[a-z]+\b[^>]*\bclass="[^"]*\bgmail_quote\b"#,
        r#"(?i)<[a-z]+\b[^>]*\bid="divRplyFwdMsg""#,
        r#"(?i)<[a-z]+\b[^>]*\bclass="[^"]*\bmoz-cite-prefix\b"#,
        r#"(?i)<blockquote\b[^>]*\btype="?cite"#,
    ]
    .iter()
    .map(|r| Regex::new(r).expect("regex"))
    .collect()
});
static P_OPEN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"(?i)<p(\s[^>]*)?>"#).expect("regex"));
static P_CLOSE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"(?i)</p\s*>"#).expect("regex"));
static DIR_ATTR: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"(?i)\sdir="(ltr|rtl|auto)""#).expect("regex"));
static EMPTY_DIV: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"(?i)<div>(\s|&nbsp;)*</div>"#).expect("regex"));
static BARE_LIST: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"(?i)<(ul|ol)>"#).expect("regex"));
static BARE_QUOTE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"(?i)<blockquote>"#).expect("regex"));
static TRAILING_EMPTY: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)(\s|&nbsp;|<br\s*/?>|<div>(\s|&nbsp;)*(<br\s*/?>)?(\s|&nbsp;)*</div>)+$"#).expect("regex")
});
/// Blank lines at the start of what follows the signature (the gap stands for them).
static LEADING_EMPTY: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?i)^(\s|&nbsp;|<br\s*/?>|<div>(\s|&nbsp;)*(<br\s*/?>)?(\s|&nbsp;)*</div>)+"#).expect("regex"));
static TAG: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"<[^>]*>").expect("regex"));
static DIV_TAG: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)<(/?)div\b[^>]*>").expect("regex"));

/// Where the signature / quoted mail starts (the end of the user's own text).
fn tail_start(html: &str) -> usize {
    TAIL_MARKERS.iter().filter_map(|r| r.find(html).map(|m| m.start())).min().unwrap_or(html.len())
}

/// End (exclusive) of the `<div>` opened at `start`, or None if unbalanced.
fn div_end(html: &str, start: usize) -> Option<usize> {
    let mut depth = 0i32;
    for c in DIV_TAG.captures_iter(&html[start..]) {
        depth += if c[1].is_empty() { 1 } else { -1 };
        if depth == 0 {
            let m = c.get(0).expect("match");
            return Some(start + m.end());
        }
    }
    None
}

fn has_content(html: &str) -> bool {
    if html.to_ascii_lowercase().contains("<img") {
        return true;
    }
    let text = TAG.replace_all(html, "");
    !text.replace("&nbsp;", " ").trim_matches(|c: char| c.is_whitespace() || c == '\u{200b}').is_empty()
}

/// The user's own lines: `<p>` → `<div>`, empty lines one line high, inline list / quote
/// margins, trailing blank lines dropped.
fn normalize_own(own: &str) -> String {
    let s = P_OPEN.replace_all(own, |c: &regex::Captures| match c.get(1).and_then(|a| DIR_ATTR.find(a.as_str())) {
        Some(d) => format!("<div{}>", d.as_str()),
        None => "<div>".to_string(),
    });
    let s = P_CLOSE.replace_all(&s, "</div>");
    let s = EMPTY_DIV.replace_all(&s, "<div><br></div>");
    let s = BARE_LIST.replace_all(&s, |c: &regex::Captures| format!("<{} style=\"{LIST_STYLE}\">", &c[1]));
    let s = BARE_QUOTE.replace_all(&s, format!("<blockquote style=\"{QUOTE_STYLE}\">").as_str());
    let s = TRAILING_EMPTY.replace(&s, "");
    s.trim_start().to_string()
}

/// The body to send: see the module header. `style` is `font_style(…)`.
pub fn prepare_outgoing(body: &str, style: &str) -> String {
    // Already prepared (a wrapper, or the gaps of a body with no own text).
    if body.contains(BODY_ATTR) || body.contains(GAP_ATTR) || body.contains(SIG_FONT_ATTR) {
        return body.to_string();
    }
    let at = tail_start(body);
    let (own, rest) = body.split_at(at);
    let own = normalize_own(own);
    let style = style.replace('"', "&quot;");
    let mut parts: Vec<String> = Vec::new();
    if has_content(&own) {
        parts.push(format!("<div {BODY_ATTR}=\"\" style=\"{style}\">{own}</div>"));
    }
    let mut rest = rest.trim_start();
    // The signature block, when the tail starts with it, then whatever follows (the quote).
    if let Some(m) = SIG_OPEN.find(rest).filter(|m| m.start() == 0)
        && let Some(end) = div_end(rest, m.start())
    {
        parts.push(format!("<div {SIG_FONT_ATTR}=\"\" style=\"{style}\">{}</div>", &rest[..end]));
        // A blank line already between the signature and the quote is not doubled.
        rest = LEADING_EMPTY.find(&rest[end..]).map_or(&rest[end..], |m| &rest[end + m.end()..]);
    }
    if !rest.is_empty() {
        parts.push(rest.to_string());
    }
    parts.join(GAP)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn style() -> String {
        font_style("arial", 14)
    }
    fn wrap(inner: &str) -> String {
        format!("<div data-pg-body=\"\" style=\"{}\">{inner}</div>", style())
    }
    fn sig_wrap(sig: &str) -> String {
        format!("<div data-pg-sigfont=\"\" style=\"{}\">{sig}</div>", style())
    }

    /// The golden bodies shared with the editor's tests (src/features/composer/bodyFormat.test.ts).
    #[test]
    fn golden_fixtures() {
        let doc: serde_json::Value =
            serde_json::from_str(include_str!("../../../tests/fixtures/compose/body-format.json")).expect("fixture json");
        assert_eq!(doc["style"].as_str(), Some(style().as_str()));
        let cases = doc["cases"].as_array().expect("cases");
        assert!(cases.len() >= 5);
        for c in cases {
            let name = c["name"].as_str().unwrap();
            let out = prepare_outgoing(c["editor"].as_str().unwrap(), &style());
            assert_eq!(out, c["outgoing"].as_str().unwrap(), "{name}");
            assert!(!out[..tail_start(&out)].contains("<p"), "{name}: a <p> in the user's text");
            assert_eq!(prepare_outgoing(&out, &style()), out, "{name}: not idempotent");
        }
    }

    #[test]
    fn style_for_each_font_and_clamped_size() {
        assert_eq!(font_style("arial", 14), "font-family:Arial, Helvetica, sans-serif;font-size:14px;line-height:1.4");
        assert!(font_style("georgia", 16).starts_with("font-family:Georgia, 'Times New Roman', serif;font-size:16px"));
        assert!(font_style("comic", 99).starts_with("font-family:Arial, Helvetica, sans-serif;font-size:20px"));
        assert!(font_style("arial", 2).contains("font-size:12px"));
    }

    #[test]
    fn div_lines_are_wrapped_with_a_gap_before_signature_and_quote() {
        let sig = "<div data-peregrine-signature=\"me@x.com\"><div dir=\"ltr\"><table><tr><td style=\"font-size:15px\">Best Regards,<br><br></td></tr></table></div></div>";
        let quote = "<div class=\"gmail_quote gmail_quote_container\" data-peregrine-quote=\"reply\"><div dir=\"ltr\" class=\"gmail_attr\">On Dec 2 2026, A wrote:<br></div><blockquote class=\"gmail_quote\" style=\"margin:0\"><p>old</p></blockquote></div>";
        let body = format!("<div>hello</div><div><br></div><div>content</div><div><br></div>{sig}{quote}");
        let out = prepare_outgoing(&body, &style());
        assert_eq!(out, format!("{}{GAP}{}{GAP}{quote}", wrap("<div>hello</div><div><br></div><div>content</div>"), sig_wrap(sig)));
        // the signature and the quote are carried byte for byte (their <p> stays)
        assert!(out.contains("<blockquote class=\"gmail_quote\" style=\"margin:0\"><p>old</p></blockquote>"));
        // idempotent
        assert_eq!(prepare_outgoing(&out, &style()), out);
    }

    #[test]
    fn old_p_bodies_become_div_lines() {
        // What Peregrine sent before: bare <p>, a blank line as <p><br></p>, an empty <p></p>.
        let body = "<p>Hi Ana,</p><p><br></p><p>That works.</p><p></p><p dir=\"rtl\" style=\"margin:0\">x</p><p><br></p><div data-peregrine-signature=\"a@b.c\">sig</div>";
        let out = prepare_outgoing(body, &style());
        assert_eq!(
            out,
            format!("{}{GAP}{}", wrap("<div>Hi Ana,</div><div><br></div><div>That works.</div><div><br></div><div dir=\"rtl\">x</div>"), sig_wrap("<div data-peregrine-signature=\"a@b.c\">sig</div>"))
        );
        assert!(!out.contains("<p"));
    }

    #[test]
    fn lists_and_own_quotes_get_inline_margins() {
        let out = prepare_outgoing("<div>Items:</div><ul><li>a</li></ul><ol><li>b</li></ol><blockquote>said</blockquote>", &style());
        assert!(out.contains(&format!("<ul style=\"{LIST_STYLE}\"><li>a</li></ul>")), "{out}");
        assert!(out.contains(&format!("<ol style=\"{LIST_STYLE}\">")), "{out}");
        assert!(out.contains(&format!("<blockquote style=\"{QUOTE_STYLE}\">said</blockquote>")), "{out}");
    }

    #[test]
    fn no_own_text_no_wrapper() {
        // A forward sent with nothing typed: signature, gap, the forwarded message.
        let body = "<div><br></div><div data-peregrine-signature=\"a@b.c\">sig</div><div class=\"gmail_quote\" data-peregrine-quote=\"forward\">fwd</div>";
        assert_eq!(
            prepare_outgoing(body, &style()),
            format!("{}{GAP}<div class=\"gmail_quote\" data-peregrine-quote=\"forward\">fwd</div>", sig_wrap("<div data-peregrine-signature=\"a@b.c\">sig</div>"))
        );
        // No signature, no quote: just the text.
        assert_eq!(prepare_outgoing("<div>only</div>", &style()), wrap("<div>only</div>"));
        // An image alone is content.
        assert!(prepare_outgoing("<div><img src=\"cid:x@peregrine.inline\"></div>", &style()).starts_with("<div data-pg-body"));
    }

    #[test]
    fn signature_gets_the_message_font_and_keeps_its_own() {
        // A plain signature (no font of its own) is shown in the message font in the composer;
        // recipients get the same from the wrapper. Its own inline styles stay byte for byte.
        let sig = "<div data-peregrine-signature=\"a@b.c\"><p>Sam Rivera<br>Northwind</p><span style=\"font-size:11px\">small</span></div>";
        let out = prepare_outgoing(&format!("<div>Hi</div>{sig}"), &font_style("georgia", 16));
        let st = font_style("georgia", 16);
        assert_eq!(out, format!("<div data-pg-body=\"\" style=\"{st}\"><div>Hi</div></div>{GAP}<div data-pg-sigfont=\"\" style=\"{st}\">{sig}</div>"));
        // Idempotent, also when the signature is the only block (no body wrapper, no gap).
        let only = prepare_outgoing(sig, &style());
        assert_eq!(only, sig_wrap(sig));
        assert_eq!(prepare_outgoing(&only, &style()), only);
    }

    #[test]
    fn existing_blank_line_between_signature_and_quote_is_not_doubled() {
        let sig = "<div data-peregrine-signature=\"a@b.c\">sig</div>";
        let quote = "<div class=\"gmail_quote\" data-peregrine-quote=\"reply\">old</div>";
        let out = prepare_outgoing(&format!("<div>hi</div>{sig}<div><br></div>\n<div><br></div>{quote}"), &style());
        assert_eq!(out, format!("{}{GAP}{}{GAP}{quote}", wrap("<div>hi</div>"), sig_wrap(sig)));
        // Typed blank lines before the signature collapse into the one gap too.
        let out = prepare_outgoing(&format!("<div>hi</div><div><br></div><div><br></div>{sig}"), &font_style("mono", 15));
        assert!(out.starts_with("<div data-pg-body=\"\" style=\"font-family:Menlo, Consolas, 'Courier New', monospace;font-size:15px;line-height:1.4\"><div>hi</div></div><div data-pg-gap"), "{out}");
    }

    /// A body as WebKit's composer hands it to draft_send after the e2e "End to end" case
    /// (tests/e2e-shortcuts/cases/compose.mjs): typed lines, an AI insert and a refine kept, a
    /// quick-bar edit, a size / colour / bold, a web paste nested in a line, a list with a
    /// Tab-nested item, a swapped signature with its own <p>.
    #[test]
    fn composer_body_end_to_end() {
        let sig = "<div data-peregrine-signature=\"sam@northwind.dev\"><p>Sam Rivera<br><span style=\"color:#7d838b\">Larkhill &amp; Co</span></p></div>";
        let own = "<div><span style=\"font-size: 16px; color: rgb(26, 115, 232);\"><b>Hello Ana,</b></span></div><div><br></div>\
                   <div>First line here. To give a bit more context.</div><div>Second line here Hi,<br><br>Following up.<br><br>Best,<br>Sam</div>\
                   <div><div>Pasted one</div><div><br></div><div>Pasted two</div></div><div><ul><li>item one</li><ul><li>nested</li></ul></ul></div>";
        let out = prepare_outgoing(&format!("{own}{sig}"), &style());
        let own_out = own.replace("<ul>", &format!("<ul style=\"{LIST_STYLE}\">"));
        assert_eq!(out, format!("{}{GAP}{}", wrap(&own_out), sig_wrap(sig)));
        assert!(!out[..out.find("data-pg-sigfont").unwrap()].contains("<p"), "{out}");
        assert_eq!(prepare_outgoing(&out, &style()), out, "idempotent");
    }

    #[test]
    fn plain_text_lines_and_user_blockquote_stay_own() {
        // A bare text first line (typed into an empty editor) and a user quote (no type=cite)
        let out = prepare_outgoing("hello<div>next</div><blockquote>q</blockquote><div data-peregrine-signature=\"a\">s</div>", &style());
        assert!(out.starts_with(&wrap(&format!("hello<div>next</div><blockquote style=\"{QUOTE_STYLE}\">q</blockquote>"))), "{out}");
    }
}
