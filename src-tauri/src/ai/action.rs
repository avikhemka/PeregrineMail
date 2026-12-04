//! "Action for you" (owner request, 4 Dec 2026). Every full summary ends with one line saying
//! whether the owner has to act — `Action for you: Yes — …`, `Waiting on you — …` or
//! `None — …` — and the automatic one-line summaries carry the same verdict without a detail.
//! The model decides it (rules in `prompts::action_rules`) for the owner, identified by every
//! address and name he uses ([`Owner`]); this module takes the line back out of the text into a
//! structured field ([`split`]), stored with the summary in `ai_cache.action`.

use crate::types::{AiActionKind, AiSummaryAction};

/// Who "you" is: every account address and identity/alias address, and the names he goes by
/// (display and identity names, plus their first names). Lowercased addresses, deduplicated.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Owner {
    pub names: Vec<String>,
    pub addresses: Vec<String>,
}

impl Owner {
    /// From (address, name) pairs: accounts first, then identities. Blank parts are skipped;
    /// each full name also adds its first name ("Abhinav Khemka" → "Abhinav").
    pub fn from_pairs<'a>(pairs: impl IntoIterator<Item = (&'a str, &'a str)>) -> Owner {
        let mut o = Owner::default();
        for (email, name) in pairs {
            let e = email.trim().to_ascii_lowercase();
            if e.contains('@') && !o.addresses.contains(&e) {
                o.addresses.push(e);
            }
            let n = name.split_whitespace().collect::<Vec<_>>().join(" ");
            let n = n.trim_matches(|c: char| c == '"' || c == '\'').trim().to_string();
            if n.is_empty() || n.contains('@') {
                continue;
            }
            let first = n.split(' ').next().unwrap_or("").to_string();
            for v in [n, first] {
                if !v.is_empty() && !o.names.iter().any(|x| x.eq_ignore_ascii_case(&v)) {
                    o.names.push(v);
                }
            }
        }
        o
    }
}

const LABEL: &str = "action for you";

/// Markdown and list decoration a model may wrap the line in.
fn unmark(s: &str) -> String {
    let s = s.replace("**", "").replace("__", "").replace('`', "");
    s.trim().trim_start_matches(['-', '*', '•', '#', '>', '_', ' ']).trim().to_string()
}

/// The text after the label ("Action for you:") of a line that starts with it.
fn after_label(line: &str) -> Option<String> {
    let s = unmark(line);
    let head = s.get(..LABEL.len())?;
    if !head.eq_ignore_ascii_case(LABEL) {
        return None;
    }
    let rest = s[LABEL.len()..].trim_start();
    let rest = rest.trim_start_matches(['*', '_']).trim_start();
    let rest = rest.strip_prefix(':').or_else(|| rest.strip_prefix('：')).unwrap_or(rest);
    Some(rest.trim().to_string())
}

/// The verdict at the start of `rest` and the detail after it.
fn verdict(rest: &str) -> Option<(AiActionKind, String)> {
    let s = rest.trim().trim_start_matches(['*', '_', '"', '“', '\'', '[', '(']).trim_start();
    let kinds: [(&str, AiActionKind); 6] = [
        ("waiting on you", AiActionKind::Waiting),
        ("waiting", AiActionKind::Waiting),
        ("yes", AiActionKind::Yes),
        ("none", AiActionKind::None),
        ("no action", AiActionKind::None),
        ("no", AiActionKind::None),
    ];
    for (word, kind) in kinds {
        if !s.get(..word.len()).is_some_and(|h| h.eq_ignore_ascii_case(word)) {
            continue;
        }
        // A whole word: "Yesterday" or "Nobody" is not a verdict.
        let tail = &s[word.len()..];
        if tail.chars().next().is_some_and(|c| c.is_alphanumeric()) {
            continue;
        }
        let detail = tail
            .trim_start_matches(['*', '_', '"', '”', '\'', ']', ')'])
            .trim_start()
            .trim_start_matches(['—', '–', '-', ':', ',', ';', '.', '|'])
            .trim()
            .trim_end_matches(['*', '_'])
            .trim();
        return Some((kind, detail.to_string()));
    }
    None
}

/// Split a summary into its text and its "Action for you" line. The line is the last one that
/// starts with the label (markdown, bullets and extra whitespace allowed); lines after it are
/// the detail running on. Without the line the text comes back whole (trimmed) with `None`;
/// a labelled line whose verdict can't be read is dropped from the text and also gives `None`.
pub fn split(text: &str) -> (String, Option<AiSummaryAction>) {
    let lines: Vec<&str> = text.lines().collect();
    let Some((i, rest)) = lines.iter().enumerate().rev().find_map(|(i, l)| after_label(l).map(|r| (i, r))) else {
        return (text.trim().to_string(), None);
    };
    let mut rest = rest;
    for more in &lines[i + 1..] {
        let m = unmark(more);
        if !m.is_empty() {
            rest.push(' ');
            rest.push_str(&m);
        }
    }
    let body = lines[..i].join("\n").trim().to_string();
    let action = verdict(&rest).map(|(action, detail)| AiSummaryAction { action, detail: detail.split_whitespace().collect::<Vec<_>>().join(" ") });
    (body, action)
}

/// The line as a summary writes it: `Action for you: Yes — …` (tests; the UI's mirror is
/// `actionLine` in src/features/ai/summaryAction.ts).
#[cfg(test)]
pub fn line_of(a: &AiSummaryAction) -> String {
    let word = match a.action {
        AiActionKind::Yes => "Yes",
        AiActionKind::Waiting => "Waiting on you",
        AiActionKind::None => "None",
    };
    if a.detail.is_empty() {
        format!("Action for you: {word}")
    } else {
        format!("Action for you: {word} — {}", a.detail)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn act(kind: AiActionKind, detail: &str) -> Option<AiSummaryAction> {
        Some(AiSummaryAction { action: kind, detail: detail.into() })
    }

    #[test]
    fn parses_the_three_forms() {
        let (body, a) = split("Ana asks for the budget.\n- Due Friday.\nAction for you: Yes — Ana asks: \"can you send the budget?\" by Friday");
        assert_eq!(body, "Ana asks for the budget.\n- Due Friday.");
        assert_eq!(a, act(AiActionKind::Yes, "Ana asks: \"can you send the budget?\" by Friday"));
        let (_, a) = split("x\nAction for you: Waiting on you — the vendor has waited on your approval since 2 Dec.");
        assert_eq!(a, act(AiActionKind::Waiting, "the vendor has waited on your approval since 2 Dec."));
        let (_, a) = split("x\nAction for you: None — FYI; Ravi owns it.");
        assert_eq!(a, act(AiActionKind::None, "FYI; Ravi owns it."));
    }

    #[test]
    fn tolerates_markdown_whitespace_and_case() {
        let (body, a) = split("Lead.\n\n  **Action for you:** **Yes** – Bob: “send the deck”  \n\n");
        assert_eq!((body.as_str(), a), ("Lead.", act(AiActionKind::Yes, "Bob: “send the deck”")));
        let (_, a) = split("Lead.\n- **ACTION FOR YOU**: waiting on you: approval of the PO");
        assert_eq!(a, act(AiActionKind::Waiting, "approval of the PO"));
        let (_, a) = split("Lead.\n### Action for you : None");
        assert_eq!(a, act(AiActionKind::None, ""));
        let (_, a) = split("Lead.\n`Action for you: Yes -   Sita asks\nwhether you can join on Monday`");
        assert_eq!(a, act(AiActionKind::Yes, "Sita asks whether you can join on Monday"), "a detail running on to the next line");
        let (_, a) = split("Lead.\nAction for you：Waiting — x");
        assert_eq!(a, act(AiActionKind::Waiting, "x"));
        // Only the last labelled line counts.
        let (body, a) = split("Lead mentions Action for you: Yes inline.\nAction for you: None — FYI");
        assert_eq!((body.as_str(), a), ("Lead mentions Action for you: Yes inline.", act(AiActionKind::None, "FYI")));
    }

    #[test]
    fn missing_or_unreadable_line_is_unknown() {
        assert_eq!(split("Just a summary.\n- point"), ("Just a summary.\n- point".into(), None));
        assert_eq!(split(""), (String::new(), None));
        let (body, a) = split("Lead.\nAction for you: Maybe — unclear");
        assert_eq!((body.as_str(), a), ("Lead.", None), "an unreadable verdict is dropped, not shown as text");
        assert_eq!(split("Lead.\nAction for you: Yesterday's mail").1, None, "a whole word only");
    }

    #[test]
    fn line_round_trips() {
        for a in [act(AiActionKind::Yes, "Ana: “budget?”"), act(AiActionKind::Waiting, "PO approval"), act(AiActionKind::None, "")] {
            let a = a.unwrap();
            assert_eq!(split(&format!("Lead.\n{}", line_of(&a))).1, Some(a));
        }
    }

    #[test]
    fn owner_from_accounts_and_identities() {
        let o = Owner::from_pairs([
            ("Abhinav@Example.com ", "Abhinav Khemka"),
            ("ak@work.example", "Abhinav Khemka"),
            ("abhinav@example.com", ""),
            ("billing@example.com", "\"AK Billing\""),
            ("", "x@y"),
        ]);
        assert_eq!(o.addresses, ["abhinav@example.com", "ak@work.example", "billing@example.com"]);
        assert_eq!(o.names, ["Abhinav Khemka", "Abhinav", "AK Billing", "AK"]);
    }
}
