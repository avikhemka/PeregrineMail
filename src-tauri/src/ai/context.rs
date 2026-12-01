//! Mail context for prompts: sanitised body HTML → plain text without quoted history,
//! thread formatting, token estimates and budget-fitting, voice samples (AI-6).

use html5ever::tendril::TendrilSink;
use html5ever::{local_name, ns, parse_fragment, QualName};
use markup5ever_rcdom::{Handle, NodeData, RcDom};
use rusqlite::Connection;

use crate::db::sanitize;
use crate::types::{Participant, ThreadDetail};

/// Rough token estimate (≈4 chars per token for English; errs high for safety via ceil).
pub fn estimate_tokens(s: &str) -> usize {
    s.chars().count().div_ceil(4)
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
    walk(&root, false, &mut out);
    tidy(&out)
}

fn walk(h: &Handle, pre: bool, out: &mut String) {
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
            for c in h.children.borrow().iter() {
                walk(c, pre, out);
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
                walk(c, pre, out);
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
                let (cut, _) = truncate_chars(m, remaining.saturating_sub(8) * 4);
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

/// Up to `n` recent sent messages of `account_id` written by `email` (AI-6), as text with
/// quotes removed, each 40..=`max_chars` chars (longer ones cut). Uses the
/// `(accountId, date DESC)` index and scans at most 300 rows.
pub fn voice_samples(conn: &Connection, account_id: &str, email: &str, n: usize, max_chars: usize) -> anyhow::Result<Vec<String>> {
    #[derive(serde::Deserialize, Default)]
    #[serde(default)]
    struct C {
        email: Option<String>,
    }
    #[derive(serde::Deserialize, Default)]
    #[serde(default)]
    struct M {
        from: Vec<C>,
        plaintext: bool,
    }
    let mut stmt = conn.prepare_cached(
        "SELECT M.data, B.value FROM Message AS M JOIN MessageBody AS B ON B.id = M.id
          WHERE M.accountId = ?1 AND IFNULL(M.draft, 0) = 0 AND B.value IS NOT NULL
          ORDER BY M.date DESC LIMIT 300",
    )?;
    let mut rows = stmt.query([account_id])?;
    let mut out = Vec::new();
    while let Some(r) = rows.next()? {
        let data: Option<String> = r.get(0)?;
        let m: M = data.as_deref().and_then(|d| serde_json::from_str(d).ok()).unwrap_or_default();
        let mine = m.from.first().and_then(|c| c.email.as_deref()).is_some_and(|e| e.eq_ignore_ascii_case(email));
        if !mine {
            continue;
        }
        let body: String = r.get(1)?;
        let text = html_to_text(&sanitize::render_body(&body, m.plaintext).html);
        if text.chars().count() < 40 {
            continue;
        }
        out.push(truncate_chars(&text, max_chars).0);
        if out.len() >= n {
            break;
        }
    }
    Ok(out)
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
        let big = "word ".repeat(2000); // ~2500 tokens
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
    fn voice_samples_filters_to_own_mail() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE Message (id, accountId, data, date, draft, threadId);
             CREATE TABLE MessageBody (id, value, fetchedAt);",
        )
        .unwrap();
        let long = "Thanks for the update, I will review it tomorrow and get back to you.";
        let rows = [
            ("m1", "a", "me@x.com", 10, 0, long),
            ("m2", "a", "other@x.com", 20, 0, long),
            ("m3", "a", "ME@x.com", 30, 1, long),
            ("m4", "a", "me@x.com", 40, 0, "too short"),
            ("m5", "b", "me@x.com", 50, 0, long),
            ("m6", "a", "me@x.com", 60, 0, "<p>Sure, Friday works for me. See you at the office around ten.</p>"),
        ];
        for (id, acct, from, date, draft, body) in rows {
            let data = serde_json::json!({"from":[{"email":from}], "plaintext": !body.starts_with('<')}).to_string();
            conn.execute("INSERT INTO Message VALUES (?1,?2,?3,?4,?5,'t')", rusqlite::params![id, acct, data, date, draft]).unwrap();
            conn.execute("INSERT INTO MessageBody VALUES (?1,?2,0)", rusqlite::params![id, body]).unwrap();
        }
        let s = voice_samples(&conn, "a", "me@x.com", 5, 600).unwrap();
        assert_eq!(s.len(), 2);
        assert!(s[0].starts_with("Sure, Friday"));
        assert_eq!(s[1], long);
        assert_eq!(voice_samples(&conn, "a", "me@x.com", 1, 600).unwrap().len(), 1);
    }
}
