//! Mail context for prompts: sanitised body HTML → plain text without quoted history,
//! thread formatting, token estimates and budget-fitting. Voice samples (AI-6): `voice.rs`.

use html5ever::tendril::TendrilSink;
use html5ever::{local_name, ns, parse_fragment, QualName};
use markup5ever_rcdom::{Handle, NodeData, RcDom};

use crate::db::sanitize;
use crate::types::{Participant, ThreadDetail};

/// Token estimate by script (docs/ai-speed-and-cost.md §4.2): about 3 characters a token for
/// Latin text (mail with links and numbers runs well under 4), 1.5 for Devanagari and the other
/// Indic scripts and for anything else outside Latin. Errs high (ceil). The old 4-a-token rule
/// let caps through at up to twice what they said.
pub fn estimate_tokens(s: &str) -> usize {
    let (mut latin, mut wide) = (0usize, 0usize);
    for c in s.chars() {
        if (c as u32) < 0x0250 || c.is_whitespace() || matches!(c as u32, 0x2000..=0x206F) {
            latin += 1;
        } else {
            wide += 1;
        }
    }
    // latin / 3 + wide / 1.5, in sixths.
    (latin * 2 + wide * 4).div_ceil(6)
}

/// About how many characters of `s` make `tokens` tokens (its own mix of scripts).
pub fn chars_for_tokens(s: &str, tokens: usize) -> usize {
    let n = s.chars().count();
    let t = estimate_tokens(s).max(1);
    (tokens.saturating_mul(n) / t).min(n)
}

/// Truncate to at most `max_chars` characters on a char boundary, preferring a word break.
pub fn truncate_chars(s: &str, max_chars: usize) -> (String, bool) {
    if s.chars().count() <= max_chars {
        return (s.to_string(), false);
    }
    let cut: String = s.chars().take(max_chars).collect();
    let cut = match cut.rfind(char::is_whitespace) {
        Some(i) if i > max_chars / 2 => cut[..i].to_string(),
        _ => cut,
    };
    (format!("{} […]", cut.trim_end()), true)
}

const BLOCK: &[&str] = &[
    "p", "div", "tr", "li", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "pre", "hr",
    "table", "ul", "ol", "section", "article", "header", "footer", "dd", "dt",
];

/// Sanitised HTML (from `db::sanitize`) → text. Elements with class `pg-quoted` (quoted
/// history detected by the sanitiser) are dropped, as are `style`/`img`.
pub fn html_to_text(html: &str) -> String {
    to_text(html, false)
}

/// [`html_to_text`] keeping each link's address after its text, `text (https://…)`, when the
/// text is not the address itself (Translate: links must survive the translation).
pub fn html_to_text_links(html: &str) -> String {
    to_text(html, true)
}

fn to_text(html: &str, links: bool) -> String {
    let dom: RcDom = parse_fragment(
        RcDom::default(),
        Default::default(),
        QualName::new(None, ns!(html), local_name!("div")),
        vec![],
        false,
    )
    .one(html);
    let root = dom.document.children.borrow()[0].clone();
    let mut out = String::new();
    walk(&root, false, links, &mut out);
    tidy(&out)
}

fn walk(h: &Handle, pre: bool, links: bool, out: &mut String) {
    match &h.data {
        NodeData::Text { contents } => {
            let t = contents.borrow();
            if pre {
                out.push_str(&t);
            } else {
                let words: Vec<&str> = t.split_whitespace().collect();
                let lead = t.starts_with(char::is_whitespace);
                let trail = t.ends_with(char::is_whitespace);
                let at_break = out.is_empty() || out.ends_with([' ', '\n']);
                if (lead || words.is_empty()) && !at_break {
                    out.push(' ');
                }
                out.push_str(&words.join(" "));
                if trail && !words.is_empty() {
                    out.push(' ');
                }
            }
        }
        NodeData::Element { name, attrs, .. } => {
            let tag: &str = &name.local;
            let class = attrs
                .borrow()
                .iter()
                .find(|a| &*a.name.local == "class")
                .map(|a| a.value.to_string())
                .unwrap_or_default();
            let classes: Vec<&str> = class.split_whitespace().collect();
            if classes.contains(&sanitize::QUOTED_CLASS) || matches!(tag, "style" | "script" | "img" | "head" | "title") {
                return;
            }
            let pre = pre || tag == "pre" || classes.contains(&"pg-plaintext");
            let block = BLOCK.contains(&tag);
            if block && !out.is_empty() && !out.ends_with('\n') {
                out.push('\n');
            }
            if tag == "li" {
                out.push_str("- ");
            }
            let start = out.len();
            for c in h.children.borrow().iter() {
                walk(c, pre, links, out);
            }
            if links && tag == "a" {
                let href = attrs.borrow().iter().find(|a| &*a.name.local == "href").map(|a| a.value.to_string()).unwrap_or_default();
                let shown = out[start..].trim().to_string();
                let href_l = href.to_ascii_lowercase();
                if (href_l.starts_with("http://") || href_l.starts_with("https://") || href_l.starts_with("mailto:"))
                    && !shown.is_empty()
                    && shown != href
                    && shown != href.trim_start_matches("mailto:")
                {
                    out.push_str(&format!(" ({href})"));
                }
            }
            if tag == "br" {
                out.push('\n');
            } else if block && !out.ends_with('\n') {
                out.push('\n');
            }
            if matches!(tag, "p" | "h1" | "h2" | "h3" | "table" | "ul" | "ol") {
                out.push('\n');
            }
        }
        _ => {
            for c in h.children.borrow().iter() {
                walk(c, pre, links, out);
            }
        }
    }
}

/// Trim line ends and collapse 3+ newlines into a paragraph break.
fn tidy(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut blank = 0;
    for line in s.lines() {
        let l = line.trim_end();
        if l.is_empty() {
            blank += 1;
            continue;
        }
        if !out.is_empty() {
            out.push_str(if blank > 0 { "\n\n" } else { "\n" });
        }
        blank = 0;
        out.push_str(l);
    }
    out
}

pub fn fmt_participant(p: &Participant) -> String {
    match &p.name {
        Some(n) if !n.trim().is_empty() => format!("{} <{}>", n.trim(), p.email),
        _ => p.email.clone(),
    }
}

fn fmt_list(v: &[Participant]) -> String {
    v.iter().map(fmt_participant).collect::<Vec<_>>().join(", ")
}

/// Unix seconds → `YYYY-MM-DD HH:MM UTC` (no chrono dependency).
pub fn fmt_date(ts: i64) -> String {
    let days = ts.div_euclid(86_400);
    let secs = ts.rem_euclid(86_400);
    // Howard Hinnant's civil_from_days.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!("{y:04}-{m:02}-{d:02} {:02}:{:02} UTC", secs / 3600, (secs % 3600) / 60)
}

/// One message rendered for a prompt.
pub fn render_message(m: &crate::types::MessageView) -> String {
    let body = match &m.body_html {
        Some(h) => html_to_text(h),
        None => m.snippet.trim().to_string(),
    };
    let mut s = format!("From: {}\n", fmt_list(&m.from));
    if !m.to.is_empty() {
        s.push_str(&format!("To: {}\n", fmt_list(&m.to)));
    }
    if !m.cc.is_empty() {
        s.push_str(&format!("Cc: {}\n", fmt_list(&m.cc)));
    }
    s.push_str(&format!("Date: {}\n\n{}", fmt_date(m.date), if body.is_empty() { "(no text)" } else { &body }));
    s
}

#[derive(Debug, Clone, PartialEq)]
pub struct FittedThread {
    pub text: String,
    pub truncated: bool,
    /// Older messages left out to fit the budget.
    pub omitted: usize,
    /// Messages included (whole or cut).
    pub included: usize,
}

/// Fit a thread into `budget_tokens`: newest messages win; older ones are dropped first; a
/// single message larger than the remaining budget is cut. Drafts are skipped.
pub fn fit_thread(detail: &ThreadDetail, budget_tokens: usize) -> FittedThread {
    let header = format!("Subject: {}\n", if detail.subject.trim().is_empty() { "(no subject)" } else { detail.subject.trim() });
    let msgs: Vec<String> = detail.messages.iter().filter(|m| !m.draft).map(render_message).collect();
    let sep = "\n\n---\n\n";
    let mut remaining = budget_tokens.saturating_sub(estimate_tokens(&header) + 16);
    let mut kept: Vec<String> = Vec::new();
    let mut truncated = false;
    for m in msgs.iter().rev() {
        let cost = estimate_tokens(m) + estimate_tokens(sep);
        if cost <= remaining {
            remaining -= cost;
            kept.push(m.clone());
        } else {
            // Cut this message if a useful amount fits (always for the newest).
            if kept.is_empty() || remaining > 200 {
                let (cut, _) = truncate_chars(m, chars_for_tokens(m, remaining.saturating_sub(8)));
                kept.push(cut);
            }
            truncated = true;
            break;
        }
    }
    let omitted = msgs.len() - kept.len();
    kept.reverse();
    let mut text = header;
    if omitted > 0 {
        text.push_str(&format!("[{omitted} earlier message(s) omitted]\n"));
    }
    text.push('\n');
    text.push_str(&kept.join(sep));
    let included = kept.len();
    FittedThread { text, truncated: truncated || omitted > 0, omitted, included }
}

// ------------------------------------------------------------------ the automatic line's input

/// `fit_line` limits (docs/ai-speed-and-cost.md §4.1).
pub const LINE_FULL_MESSAGES: usize = 4;
pub const LINE_NEWEST_CHARS: usize = 4_000;
pub const LINE_OTHER_CHARS: usize = 1_800;
pub const LINE_STUB_CHARS: usize = 160;
pub const LINE_MAX_STUBS: usize = 8;
pub const LINE_MAX_CHARS: usize = 8_000;

/// Every `http(s)://host/…` shortened to its host (a long tracking link costs dozens of tokens
/// and says nothing a one-line summary needs).
pub fn shorten_urls(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(i) = rest.find("http") {
        let (head, tail) = rest.split_at(i);
        out.push_str(head);
        let scheme = if tail.starts_with("https://") {
            8
        } else if tail.starts_with("http://") {
            7
        } else {
            out.push_str("http");
            rest = &tail[4..];
            continue;
        };
        let end = tail.find(|c: char| c.is_whitespace() || matches!(c, ')' | ']' | '>' | '"' | '\'')).unwrap_or(tail.len());
        let url = &tail[..end];
        let host = url[scheme..].split(['/', '?', '#']).next().unwrap_or("");
        out.push_str(if host.is_empty() { url } else { host });
        rest = &tail[end..];
    }
    out.push_str(rest);
    out
}

/// `s` cut to `max_chars` keeping its start and its end (an ask often closes a long mail): about
/// two thirds from the start, the rest from the end, a "[…]" line between. Unchanged when short.
pub fn head_tail(s: &str, max_chars: usize) -> (String, bool) {
    let n = s.chars().count();
    if n <= max_chars {
        return (s.to_string(), false);
    }
    let head_n = max_chars * 2 / 3;
    let tail_n = max_chars.saturating_sub(head_n + 5);
    let (head, _) = truncate_chars(s, head_n);
    let head = head.trim_end_matches(" […]").trim_end().to_string();
    let tail: String = s.chars().skip(n - tail_n).collect();
    // Start the tail at a word.
    let tail = match tail.find(char::is_whitespace) {
        Some(i) if i < tail.len() / 3 => tail[i..].trim_start().to_string(),
        _ => tail,
    };
    (format!("{head}\n[…]\n{tail}"), true)
}

/// The input of the automatic one-line summary and its verdict (§4.1): subject, participants,
/// the newest four messages in full (up to 4,000 characters for the newest, its start and its
/// end; 1,800 for the others), each older one as a stub line (sender, date, first 160
/// characters; the newest eight), quoted history out, a paragraph that a newer message repeats
/// (a signature, a legal footer) left out of the older one, links shortened to their host,
/// 8,000 characters at most. An older message from someone else with an open ask (a question
/// or a request, and the owner has not written since) is kept in full instead of as a stub, so
/// an early unanswered question is not lost; when the cap bites, older full messages become
/// stubs again (plain ones before ones with an open ask), never the newest. `truncated` is set
/// whenever anything was cut or left out. Pure and deterministic: the same thread gives the
/// same bytes. `owner`: his addresses.
pub fn fit_line(detail: &ThreadDetail, owner: &[String]) -> FittedThread {
    let msgs: Vec<&crate::types::MessageView> = detail.messages.iter().filter(|m| !m.draft).collect();
    let mine = |m: &crate::types::MessageView| m.from.iter().any(|p| owner.iter().any(|a| a.eq_ignore_ascii_case(&p.email)));
    let body_of = |m: &crate::types::MessageView| -> String {
        match &m.body_html {
            Some(h) => html_to_text(h),
            None => m.snippet.trim().to_string(),
        }
    };
    let n = msgs.len();
    let full_from = n.saturating_sub(LINE_FULL_MESSAGES);
    // The newest message he wrote: an ask before it counts as answered.
    let last_mine = msgs.iter().rposition(|m| mine(m));
    let open_ask = |i: usize, text: &str| -> bool {
        if mine(msgs[i]) || last_mine.is_some_and(|k| k > i) {
            return false;
        }
        let l = text.to_lowercase();
        text.contains('?') || super::reply::facts::ASK_MARKERS.iter().any(|k| l.contains(k))
    };
    // Repeated paragraphs, walked newest first: the newest message keeps its copy (a reminder
    // that repeats an earlier mail word for word is still read), older ones lose theirs.
    let mut seen_paras: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut bodies: Vec<String> = vec![String::new(); n];
    for i in (0..n).rev() {
        let raw = shorten_urls(&body_of(msgs[i]));
        let mut kept: Vec<&str> = Vec::new();
        for p in raw.split("\n\n") {
            let key: String = p.split_whitespace().collect::<Vec<_>>().join(" ");
            if key.chars().count() >= 40 && !seen_paras.insert(key) {
                continue;
            }
            kept.push(p);
        }
        let body = kept.join("\n\n");
        bodies[i] = if body.trim().is_empty() { "(no text)".to_string() } else { body };
    }
    let stub_of = |i: usize| -> String {
        let one: String = bodies[i].split_whitespace().collect::<Vec<_>>().join(" ");
        let (b, _) = truncate_chars(&one, LINE_STUB_CHARS);
        let who = msgs[i].from.first().map(fmt_participant).unwrap_or_else(|| "(unknown)".into());
        format!("- {who}, {}: {b}", &fmt_date(msgs[i].date)[..10])
    };
    let mut cut_any = false;
    // (index, block, promoted for an open ask)
    let mut full: Vec<(usize, String, bool)> = Vec::new();
    let mut stubs: Vec<usize> = Vec::new();
    for (i, m) in msgs.iter().enumerate() {
        let body = &bodies[i];
        let promoted = i < full_from && open_ask(i, body);
        if i >= full_from || promoted {
            let (b, cut) = if i + 1 == n { head_tail(body, LINE_NEWEST_CHARS) } else { truncate_chars(body, LINE_OTHER_CHARS) };
            cut_any |= cut;
            let mut s = format!("From: {}\n", fmt_list(&m.from));
            if !m.to.is_empty() {
                s.push_str(&format!("To: {}\n", fmt_list(&m.to)));
            }
            if !m.cc.is_empty() {
                s.push_str(&format!("Cc: {}\n", fmt_list(&m.cc)));
            }
            s.push_str(&format!("Date: {}\n\n{b}", fmt_date(m.date)));
            full.push((i, s, promoted));
        } else {
            stubs.push(i);
        }
    }
    let mut people: Vec<String> = Vec::new();
    for m in &msgs {
        for p in m.from.iter().chain(&m.to).chain(&m.cc) {
            let f = fmt_participant(p);
            if !people.contains(&f) {
                people.push(f);
            }
        }
    }
    people.truncate(12);
    let subject = if detail.subject.trim().is_empty() { "(no subject)" } else { detail.subject.trim() };
    let sep = "\n\n---\n\n";
    let head_of = |stubs: &[usize]| -> (String, usize) {
        let mut st = stubs.to_vec();
        st.sort_unstable();
        let dropped = st.len().saturating_sub(LINE_MAX_STUBS);
        let st = &st[dropped..];
        let mut text = format!("Subject: {subject}\nParticipants: {}\n", people.join(", "));
        if dropped > 0 {
            text.push_str(&format!("[{dropped} earlier message(s) omitted]\n"));
        }
        if !st.is_empty() {
            text.push_str("Earlier messages, in brief:\n");
            for &i in st {
                text.push_str(&stub_of(i));
                text.push('\n');
            }
        }
        text.push('\n');
        (text, dropped)
    };
    // Over the cap: an older full message goes back to a stub, plain ones (oldest first)
    // before ones kept for an open ask; the newest is never the one taken out.
    loop {
        let (text, _) = head_of(&stubs);
        let total = text.chars().count() + full.iter().map(|(_, b, _)| b.chars().count() + sep.len()).sum::<usize>();
        if total <= LINE_MAX_CHARS || full.len() <= 1 {
            break;
        }
        let k = full[..full.len() - 1].iter().position(|(_, _, pr)| !pr).unwrap_or(0);
        let (i, _, _) = full.remove(k);
        stubs.push(i);
    }
    let (mut text, _) = head_of(&stubs);
    let body = full.iter().map(|(_, b, _)| b.as_str()).collect::<Vec<_>>().join(sep);
    let room = LINE_MAX_CHARS.saturating_sub(text.chars().count());
    let (body, cut) = truncate_chars(&body, room.max(200));
    text.push_str(&body);
    let included = full.len();
    FittedThread { text, truncated: cut_any || cut || !stubs.is_empty(), omitted: n - included, included }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::MessageView;

    fn msg(id: &str, from: &str, date: i64, html: &str) -> MessageView {
        MessageView {
            id: id.into(),
            account_id: "a".into(),
            from: vec![Participant { name: Some(from.into()), email: format!("{}@x.com", from.to_lowercase()) }],
            to: vec![],
            cc: vec![],
            date,
            unread: false,
            starred: false,
            draft: false,
            snippet: "snip".into(),
            body_html: Some(html.into()),
            has_remote_content: false,
            files: vec![],
            reading: Default::default(),
        }
    }

    #[test]
    fn html_to_text_drops_quotes_and_formats() {
        let html = sanitize::sanitize_html(
            "<p>Hello   <b>Bob</b>,</p><p>Line two<br>Line three</p><ul><li>a</li><li>b</li></ul>\
             <style>p{}</style><blockquote type=\"cite\">old quoted stuff</blockquote>",
        )
        .html;
        let t = html_to_text(&html);
        assert!(t.starts_with("Hello Bob,"), "{t}");
        assert!(t.contains("Line two\nLine three"), "{t}");
        assert!(t.contains("- a\n- b"), "{t}");
        assert!(!t.contains("old quoted"), "{t}");
        assert!(!t.contains("p{}"), "{t}");
    }

    #[test]
    fn plaintext_quotes_removed_whitespace_kept() {
        let html = sanitize::render_body("Sounds good.\n\n  Indented\n\nOn Mon, Bob wrote:\n> old\n> older\n", true).html;
        let t = html_to_text(&html);
        assert_eq!(t, "Sounds good.\n\n  Indented");
    }

    #[test]
    fn dates() {
        assert_eq!(fmt_date(0), "1970-01-01 00:00 UTC");
        assert_eq!(fmt_date(1_700_000_000), "2023-11-14 22:13 UTC");
        assert_eq!(fmt_date(951_782_400), "2000-02-29 00:00 UTC");
    }

    #[test]
    fn truncation_keeps_newest_and_reports() {
        let big = "word ".repeat(2000); // ~3300 tokens
        let detail = ThreadDetail {
            id: "t".into(),
            account_id: "a".into(),
            subject: "Plans".into(),
            messages: vec![
                msg("1", "Ann", 100, &format!("<p>OLDEST {big}</p>")),
                msg("2", "Bob", 200, &format!("<p>MIDDLE {big}</p>")),
                msg("3", "Cy", 300, "<p>NEWEST short</p>"),
            ],
        };
        let all = fit_thread(&detail, 100_000);
        assert!(!all.truncated);
        assert_eq!(all.omitted, 0);
        assert!(all.text.find("OLDEST").unwrap() < all.text.find("NEWEST").unwrap());

        let f = fit_thread(&detail, 1500);
        assert!(f.truncated);
        assert!(f.text.contains("NEWEST"));
        assert!(f.text.contains("MIDDLE"), "partially cut middle message kept");
        assert!(f.text.contains("[…]"));
        assert!(!f.text.contains("OLDEST"));
        assert_eq!(f.omitted, 1);
        assert!(estimate_tokens(&f.text) <= 1500, "{}", estimate_tokens(&f.text));

        // Budget smaller than the newest message alone: newest is still cut in.
        let d2 = ThreadDetail { messages: vec![msg("1", "Ann", 1, &format!("<p>ONLY {big}</p>"))], ..detail.clone() };
        let f = fit_thread(&d2, 300);
        assert!(f.text.contains("ONLY") && f.truncated);
        assert!(estimate_tokens(&f.text) <= 300);
    }

    #[test]
    fn drafts_skipped_and_missing_body_uses_snippet() {
        let mut d = msg("1", "Ann", 1, "");
        d.draft = true;
        let mut nb = msg("2", "Bob", 2, "");
        nb.body_html = None;
        let detail = ThreadDetail { id: "t".into(), account_id: "a".into(), subject: "".into(), messages: vec![d, nb] };
        let f = fit_thread(&detail, 10_000);
        assert!(f.text.contains("(no subject)"));
        assert!(f.text.contains("snip"));
        assert!(!f.text.contains("Ann"));
    }

    #[test]
    fn estimate_counts_latin_at_three_and_devanagari_at_one_and_a_half() {
        assert_eq!(estimate_tokens(""), 0);
        assert_eq!(estimate_tokens("abcdef"), 2);
        assert_eq!(estimate_tokens(&"a".repeat(300)), 100);
        // नमस्ते: 6 code points → 4 tokens.
        assert_eq!(estimate_tokens("नमस्ते"), 4);
        let mixed = format!("{} {}", "a".repeat(30), "क".repeat(30));
        assert_eq!(estimate_tokens(&mixed), (31 * 2 + 30 * 4usize).div_ceil(6));
        assert_eq!(chars_for_tokens(&"a".repeat(300), 10), 30);
        assert_eq!(chars_for_tokens(&"क".repeat(300), 10), 15);
        assert_eq!(chars_for_tokens("abc", 1_000), 3, "never more than it has");
    }

    fn mine(id: &str, date: i64, html: &str) -> MessageView {
        let mut m = msg(id, "Me", date, html);
        m.from[0].email = "me@x.com".into();
        m
    }

    #[test]
    fn fit_line_keeps_the_newest_four_stubs_the_rest_and_promotes_an_open_ask() {
        let owner = vec!["me@x.com".to_string()];
        let mut messages = Vec::new();
        for i in 0..12 {
            let body = match i {
                1 => "<p>Can you confirm the PO-4471 cap by Friday?</p>".to_string(),
                _ => format!("<p>Update number {i}. {}</p>", "Plenty of words here. ".repeat(40)),
            };
            messages.push(msg(&format!("m{i}"), if i % 2 == 0 { "Ann" } else { "Bob" }, 1_000 + i as i64 * 100, &body));
        }
        let t = ThreadDetail { id: "t".into(), account_id: "a".into(), subject: "Plans".into(), messages };
        let f = fit_line(&t, &owner);
        // Newest four in full (with headers), the open ask in message 2 promoted.
        for i in 8..12 {
            assert!(f.text.contains(&format!("Update number {i}.")), "m{i} in full");
        }
        assert!(f.text.contains("Date: ") && f.text.contains("From: Bob <bob@x.com>"));
        assert!(f.text.contains("Can you confirm the PO-4471 cap by Friday?"), "{}", f.text);
        assert_eq!(f.included, 5);
        // The others as stubs: at most eight, one line each.
        let stubs = f.text.lines().filter(|l| l.starts_with("- ")).count();
        assert!(stubs <= LINE_MAX_STUBS && stubs >= 6, "{stubs}");
        assert!(f.text.chars().count() <= LINE_MAX_CHARS);
        assert!(f.truncated);
        // Deterministic.
        assert_eq!(fit_line(&t, &owner), f);
        // He answered after the ask: no longer open, so it is a stub.
        let mut t2 = t.clone();
        t2.messages.insert(3, mine("r", 1_250, "<p>Confirmed: the cap stays.</p>"));
        let f2 = fit_line(&t2, &owner);
        assert!(f2.text.lines().any(|l| l.starts_with("- ") && l.contains("Can you confirm")));
    }

    #[test]
    fn fit_line_drops_repeated_footers_quotes_and_long_links_and_keeps_devanagari() {
        let footer = "This email and any attachments are confidential and intended solely for the addressee.";
        let t = ThreadDetail {
            id: "t".into(),
            account_id: "a".into(),
            subject: "".into(),
            messages: vec![
                msg("1", "Ann", 100, &format!("<p>First.</p><p>{footer}</p>")),
                msg("2", "Ann", 200, &format!("<p>See https://track.example.com/a/b?c=d&utm=1 now.</p><p>{footer}</p><blockquote type=\"cite\">old quoted stuff</blockquote>")),
                msg("3", "Ann", 300, "<p>नमस्ते, कृपया भुगतान की पुष्टि करें।</p>"),
            ],
        };
        let html = |m: &MessageView| m.body_html.clone().map(|h| crate::db::sanitize::sanitize_html(&h).html);
        let t = ThreadDetail { messages: t.messages.iter().map(|m| MessageView { body_html: html(m), ..m.clone() }).collect(), ..t };
        let f = fit_line(&t, &[]);
        assert_eq!(f.text.matches(footer).count(), 1, "the footer once");
        assert!(f.text.contains("See track.example.com now."), "{}", f.text);
        assert!(!f.text.contains("old quoted"));
        assert!(f.text.contains("कृपया भुगतान की पुष्टि करें"));
        assert!(f.text.starts_with("Subject: (no subject)\nParticipants: Ann <ann@x.com>"));
        assert_eq!(shorten_urls("a http://x.org/p b https://y.io c http d"), "a x.org b y.io c http d");
    }

    #[test]
    fn fit_line_keeps_the_end_of_a_long_newest_mail_and_a_verbatim_reminder() {
        // One long mail whose ask is in its closing paragraph.
        let long = format!("<p>{}</p><p>Can you approve the revised PO-4471 total by Friday?</p>", "Background on the order and its history. ".repeat(200));
        let t = ThreadDetail { id: "t".into(), account_id: "a".into(), subject: "PO".into(), messages: vec![msg("1", "Ann", 100, &long)] };
        let f = fit_line(&t, &[]);
        assert!(f.text.contains("approve the revised PO-4471 total by Friday?"), "the closing ask stays");
        assert!(f.text.contains("[…]"));
        assert!(f.truncated, "a cut single mail says so");
        assert!(f.text.chars().count() <= LINE_MAX_CHARS);
        // A reminder that repeats an earlier mail word for word: the newest keeps its text.
        let ask = "Please send the signed agreement for the Kathmandu warehouse lease this week.";
        let t = ThreadDetail {
            id: "t".into(),
            account_id: "a".into(),
            subject: "Lease".into(),
            messages: vec![msg("1", "Ann", 100, &format!("<p>{ask}</p>")), msg("2", "Ann", 200, &format!("<p>{ask}</p>"))],
        };
        let f = fit_line(&t, &[]);
        assert_eq!(f.text.matches(ask).count(), 1);
        let newest = f.text.rsplit("---").next().unwrap();
        assert!(newest.contains(ask) && !newest.contains("(no text)"), "{}", f.text);
        assert!(!f.truncated, "nothing cut");
    }

    #[test]
    fn fit_line_turns_an_open_ask_back_into_a_stub_under_the_cap_not_into_nothing() {
        let owner = vec!["me@x.com".to_string()];
        let big = |i: usize| format!("<p>Update {i}. {}</p>", "Plenty of words in this update. ".repeat(70));
        let mut messages = vec![msg("m0", "Bob", 1_000, "<p>Can you confirm the PO-4471 cap by Friday?</p>")];
        for i in 1..10 {
            messages.push(msg(&format!("m{i}"), "Ann", 1_000 + i as i64 * 100, &big(i)));
        }
        let t = ThreadDetail { id: "t".into(), account_id: "a".into(), subject: "Plans".into(), messages };
        let f = fit_line(&t, &owner);
        assert!(f.text.chars().count() <= LINE_MAX_CHARS);
        assert!(f.text.contains("Can you confirm the PO-4471 cap by Friday?"), "{}", f.text);
        assert!(f.text.contains("Update 9."), "the newest stays");
    }

    /// `line_eval` (ai-speed §4.1), the local, deterministic part: synthetic threads built to
    /// be hard for a trimmed input, each with the gold open ask that must reach the model in
    /// full; the block stays under the cap and is the same bytes every time. The recorded part
    /// (the model's verdict with the old and new fitter) needs the owner's run.
    #[test]
    fn line_eval_local_hard_cases_keep_the_gold_ask() {
        let owner = vec!["me@x.com".to_string()];
        let filler = |n: usize| "Status notes and figures 4471 for the record. ".repeat(n);
        let footer = "<p>This message and any attachments are confidential and intended only for the named recipient.</p>";
        let cases: Vec<(&str, Vec<MessageView>, &str)> = vec![
            (
                "early ask, nine messages",
                (0..9)
                    .map(|i| if i == 1 { msg("m1", "Bob", 1_100, "<p>Could you sign off the Q3 budget of ₹12 lakh?</p>") } else { msg(&format!("m{i}"), "Ann", 1_000 + i as i64 * 100, &format!("<p>{}</p>", filler(30))) })
                    .collect(),
                "sign off the Q3 budget of ₹12 lakh?",
            ),
            (
                "decision reversed late",
                vec![
                    msg("m0", "Bob", 1_000, "<p>We will ship on Monday.</p>"),
                    msg("m1", "Ann", 1_100, &format!("<p>{}</p>", filler(40))),
                    msg("m2", "Bob", 1_200, "<p>Change of plan: can we ship on Thursday instead?</p>"),
                ],
                "can we ship on Thursday instead?",
            ),
            (
                "footer longer than the mail",
                vec![
                    msg("m0", "Ann", 1_000, &format!("<p>Hi.</p>{footer}{footer}")),
                    msg("m1", "Ann", 1_100, &format!("<p>Please confirm receipt of the invoice.</p>{footer}")),
                ],
                "Please confirm receipt of the invoice.",
            ),
            ("devanagari", vec![msg("m0", "Ram", 1_000, &format!("<p>{}</p><p>कृपया भुक्तानी कहिले हुन्छ भन्नुहोस्?</p>", "पृष्ठभूमि विवरण। ".repeat(400)))], "कृपया भुक्तानी कहिले हुन्छ भन्नुहोस्?"),
            (
                "long forwarded chain, ask in the newest's last line",
                (0..14).map(|i| msg(&format!("m{i}"), if i % 2 == 0 { "Ann" } else { "Bob" }, 1_000 + i as i64 * 100, &format!("<p>{}</p>{}", filler(60), if i == 13 { "<p>Can you approve the transfer today?</p>" } else { "" }))).collect(),
                "Can you approve the transfer today?",
            ),
        ];
        for (name, messages, gold) in cases {
            let t = ThreadDetail { id: "t".into(), account_id: "a".into(), subject: name.into(), messages };
            let f = fit_line(&t, &owner);
            assert!(f.text.contains(gold), "{name}: gold ask missing\n{}", f.text);
            assert!(f.text.chars().count() <= LINE_MAX_CHARS, "{name}: over the cap");
            assert_eq!(fit_line(&t, &owner), f, "{name}: not deterministic");
        }
    }

    #[test]
    fn fit_line_caps_a_heavy_thread_and_never_cuts_the_newest_away() {
        let big = "<p>".to_string() + &"Long paragraph text with numbers 12345 and more. ".repeat(400) + "</p>";
        let messages: Vec<MessageView> = (0..20).map(|i| msg(&format!("m{i}"), "Ann", 1_000 + i, &big.replace("Long", &format!("L{i}")))).collect();
        let t = ThreadDetail { id: "t".into(), account_id: "a".into(), subject: "Heavy".into(), messages };
        let f = fit_line(&t, &[]);
        assert!(f.text.chars().count() <= LINE_MAX_CHARS + 16, "{}", f.text.chars().count());
        assert!(f.text.contains("L19 paragraph"), "the newest stays");
        let t0 = std::time::Instant::now();
        for _ in 0..20 {
            let _ = fit_line(&t, &[]);
        }
        eprintln!("fit_line heavy (20 messages, {} KB): {:?} each (debug build)", big.len() * 20 / 1024, t0.elapsed() / 20);
    }
}
