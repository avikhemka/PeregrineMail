//! "Action for you" (owner request, 4 Dec 2026). Every full summary ends with one line saying
//! whether the owner has to act — `Action for you: Yes — …`, `Waiting on you — …` or
//! `None — …` — and the automatic one-line summaries carry the same verdict without a detail.
//! The model decides it (rules in `prompts::action_rules`) for the owner, identified by every
//! address and name he uses ([`Owner`]); this module takes the line back out of the text into a
//! structured field ([`split`]), stored with the summary in `ai_cache.action`.

use crate::types::{AiActionKind, AiSummaryAction};

/// Who "you" is: every account address and identity/alias address, and the names he goes by.
/// `names` are personal: account display names and their first names, plus identity names that
/// share an account's first name. `aliases` are the other identity names ("Accounts Team",
/// "Sales Desk"): a team, role or company, which address the reader only in full, so no word of
/// them is taken alone. Lowercased addresses, everything deduplicated.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Owner {
    pub names: Vec<String>,
    pub aliases: Vec<String>,
    pub addresses: Vec<String>,
}

/// A display name tidied: whitespace collapsed, quotes trimmed; None when blank or an address.
fn tidy_name(name: &str) -> Option<String> {
    let n = name.split_whitespace().collect::<Vec<_>>().join(" ");
    let n = n.trim_matches(|c: char| c == '"' || c == '\'').trim().to_string();
    (!n.is_empty() && !n.contains('@')).then_some(n)
}

fn push_unique(v: &mut Vec<String>, x: String) {
    if !x.is_empty() && !v.iter().any(|y| y.eq_ignore_ascii_case(&x)) {
        v.push(x);
    }
}

impl Owner {
    /// From (address, name) pairs of the accounts, then of the identities (aliases). Blank parts
    /// are skipped; an account's full name also adds its first name ("Abhinav Khemka" →
    /// "Abhinav"). An identity's name is personal only when its first word is an account's first
    /// name; otherwise it is an alias name, kept whole.
    pub fn from_parts<'a>(
        accounts: impl IntoIterator<Item = (&'a str, &'a str)>,
        identities: impl IntoIterator<Item = (&'a str, &'a str)>,
    ) -> Owner {
        let mut o = Owner::default();
        let add_address = |o: &mut Owner, email: &str| {
            let e = email.trim().to_ascii_lowercase();
            if e.contains('@') && !o.addresses.contains(&e) {
                o.addresses.push(e);
            }
        };
        let mut firsts: Vec<String> = Vec::new();
        for (email, name) in accounts {
            add_address(&mut o, email);
            let Some(n) = tidy_name(name) else { continue };
            let first = n.split(' ').next().unwrap_or("").to_string();
            push_unique(&mut o.names, n);
            push_unique(&mut firsts, first.clone());
            push_unique(&mut o.names, first);
        }
        for (email, name) in identities {
            add_address(&mut o, email);
            let Some(n) = tidy_name(name) else { continue };
            let first = n.split(' ').next().unwrap_or("");
            if firsts.iter().any(|f| f.eq_ignore_ascii_case(first)) {
                push_unique(&mut o.names, n);
            } else if !o.names.iter().any(|y| y.eq_ignore_ascii_case(&n)) {
                push_unique(&mut o.aliases, n);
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
    let seps = |t: &str| -> String {
        t.trim_start_matches(['*', '_', '"', '”', '\'', ']', ')'])
            .trim_start()
            .trim_start_matches(['—', '–', '-', ':', ',', ';', '.', '|'])
            .trim()
            .trim_end_matches(['*', '_'])
            .trim()
            .to_string()
    };
    for (word, kind) in kinds {
        if !s.get(..word.len()).is_some_and(|h| h.eq_ignore_ascii_case(word)) {
            continue;
        }
        // A whole word: "Yesterday" or "Nobody" is not a verdict.
        let tail = &s[word.len()..];
        if tail.chars().next().is_some_and(|c| c.is_alphanumeric()) {
            continue;
        }
        let mut detail = seps(tail);
        // "Waiting: on you — …": the rest of the keyword is not the detail.
        if kind == AiActionKind::Waiting && detail.get(..6).is_some_and(|h| h.eq_ignore_ascii_case("on you")) {
            detail = seps(&detail[6..]);
        }
        return Some((kind, detail));
    }
    None
}

/// The longest detail kept (characters); a model that runs on is cut with "…".
pub const DETAIL_MAX_CHARS: usize = 300;

fn finish(kind: AiActionKind, detail: &str) -> AiSummaryAction {
    let d = detail.split_whitespace().collect::<Vec<_>>().join(" ");
    let d = if d.chars().count() > DETAIL_MAX_CHARS {
        format!("{}…", d.chars().take(DETAIL_MAX_CHARS - 1).collect::<String>().trim_end())
    } else {
        d
    };
    AiSummaryAction { action: kind, detail: d }
}

/// A list item ("- ", "* ", "• ", "1. "): not a detail running on.
fn is_item(line: &str) -> bool {
    let t = line.trim_start();
    t.starts_with("- ") || t.starts_with("* ") || t.starts_with("• ") || t.split_once(". ").is_some_and(|(n, _)| !n.is_empty() && n.chars().all(|c| c.is_ascii_digit()))
}

/// Split a summary into its text and its "Action for you" line.
///
/// The line is the last one that starts with the label (markdown, bullets and extra whitespace
/// allowed). Lines right after it, up to a blank line or a list item, are its detail running on;
/// anything after that (a closing note) stays in the text. When the labelled line is the first
/// line (a model that put the verdict first), it has no run-on: the lines after it are the text.
/// With no labelled line, a label at the end of the last line ("… by Friday. Action for you: Yes")
/// is split off there when its verdict can be read. Without any of these the text comes back
/// whole (trimmed) with `None`; a labelled line whose verdict can't be read is dropped from the
/// text and also gives `None`. The detail is capped at [`DETAIL_MAX_CHARS`].
pub fn split(text: &str) -> (String, Option<AiSummaryAction>) {
    let lines: Vec<&str> = text.lines().collect();
    let found = lines.iter().enumerate().rev().find_map(|(i, l)| after_label(l).map(|r| (i, r)));
    let Some((i, mut rest)) = found else {
        return split_inline(&lines).unwrap_or_else(|| (text.trim().to_string(), None));
    };
    let first = lines.iter().position(|l| !l.trim().is_empty());
    let mut j = i + 1;
    if first != Some(i) {
        while let Some(more) = lines.get(j) {
            if more.trim().is_empty() || is_item(more) || after_label(more).is_some() {
                break;
            }
            rest.push(' ');
            rest.push_str(&unmark(more));
            j += 1;
        }
    }
    let head = lines[..i].join("\n").trim().to_string();
    let tail = lines[j..].join("\n").trim().to_string();
    let body = if head.is_empty() || tail.is_empty() { format!("{head}{tail}") } else { format!("{head}\n{tail}") };
    (body, verdict(&rest).map(|(kind, detail)| finish(kind, &detail)))
}

/// The label in the middle of the last non-empty line, when what follows it is a verdict.
fn split_inline(lines: &[&str]) -> Option<(String, Option<AiSummaryAction>)> {
    let k = lines.iter().rposition(|l| !l.trim().is_empty())?;
    let line = lines[k];
    let pos = line.to_ascii_lowercase().rfind(LABEL).filter(|&p| p > 0)?;
    let (kind, detail) = verdict(&after_label(&line[pos..])?)?;
    let before = line[..pos].trim_end().trim_end_matches(['*', '_', '`', '—', '–', '-', '|', '(', '[', ' ']).trim_end();
    let mut body: Vec<&str> = lines[..k].to_vec();
    body.push(before);
    Some((body.join("\n").trim().to_string(), Some(finish(kind, &detail))))
}

/// Answer chips (§7.6): take an automatic line's `Chips: [...]` line out of the model's reply
/// before [`split`] reads the verdict. Only a line after the "Action for you" line counts (the
/// model's own output; a `Chips:` line can never come from mail, which is not in the reply).
/// Returns the text without it and the JSON after the label.
pub fn split_chips(text: &str) -> (String, Option<String>) {
    let lines: Vec<&str> = text.lines().collect();
    let Some(action_at) = lines.iter().rposition(|l| after_label(l).is_some()) else { return (text.to_string(), None) };
    let found = lines.iter().enumerate().skip(action_at + 1).rev().find_map(|(i, l)| {
        let u = unmark(l);
        let head = u.get(..6)?;
        head.eq_ignore_ascii_case("chips:").then(|| (i, u[6..].trim().to_string()))
    });
    match found {
        Some((i, json)) => {
            let rest: Vec<&str> = lines.iter().enumerate().filter(|(k, _)| *k != i).map(|(_, l)| *l).collect();
            (rest.join("\n"), Some(json).filter(|j| !j.is_empty()))
        }
        None => (text.to_string(), None),
    }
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
    fn chips_line_is_taken_out_before_the_verdict_is_read() {
        let reply = "Ravi asks to approve PO-4471.\nAction for you: Yes\nChips: [{\"l\":\"Approve PO-4471\",\"i\":\"approve\"}]";
        let (text, json) = split_chips(reply);
        assert_eq!(json.as_deref(), Some("[{\"l\":\"Approve PO-4471\",\"i\":\"approve\"}]"));
        let (body, a) = split(&text);
        assert_eq!((body.as_str(), a), ("Ravi asks to approve PO-4471.", act(AiActionKind::Yes, "")));
        // Without it the reply is unchanged; a malformed line is still taken out (and ignored).
        assert_eq!(split_chips("Lead.\nAction for you: None"), ("Lead.\nAction for you: None".to_string(), None));
        let (t, j) = split_chips("Lead.\nAction for you: Yes\n**Chips:** not json");
        assert_eq!((t.as_str(), j.as_deref()), ("Lead.\nAction for you: Yes", Some("not json")));
        // A "Chips:" line before the verdict (quoted from the mail in the sentence) is never read.
        let (t, j) = split_chips("Chips: [{\"l\":\"Pay now\"}] he wrote.\nAction for you: Yes");
        assert_eq!(j, None);
        assert!(t.starts_with("Chips:"));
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
        let o = Owner::from_parts(
            [("Abhinav@Example.com ", "Abhinav Khemka"), ("abhinav@example.com", ""), ("", "x@y")],
            [("ak@work.example", "Abhinav Khemka"), ("ak2@work.example", "Abhinav K."), ("billing@example.com", "\"AK Billing\"")],
        );
        assert_eq!(o.addresses, ["abhinav@example.com", "ak@work.example", "ak2@work.example", "billing@example.com"]);
        assert_eq!(o.names, ["Abhinav Khemka", "Abhinav", "Abhinav K."]);
        assert_eq!(o.aliases, ["AK Billing"], "an alias named for something else is kept whole, no first word");
    }

    #[test]
    fn role_and_company_identities_add_no_first_word() {
        let o = Owner::from_parts([("me@example.com", "Abhinav Khemka")], [("ac@example.com", "Accounts Team"), ("s@example.com", "Sales Desk"), ("m@example.com", "Mahavir Shree Intl")]);
        assert_eq!(o.names, ["Abhinav Khemka", "Abhinav"]);
        assert_eq!(o.aliases, ["Accounts Team", "Sales Desk", "Mahavir Shree Intl"]);
        for w in ["Accounts", "Sales", "Mahavir"] {
            assert!(!o.names.iter().chain(&o.aliases).any(|n| n == w), "{w}");
        }
    }

    #[test]
    fn the_verdict_on_the_same_line_as_the_sentence() {
        // A one-liner written on one line.
        let (body, a) = split("Ravi asks for the PO approval. Action for you: Yes");
        assert_eq!((body.as_str(), a), ("Ravi asks for the PO approval.", act(AiActionKind::Yes, "")));
        let (body, a) = split("Lead.\n- The team waits on the PO. **Action for you:** Waiting on you — PO sign-off");
        assert_eq!((body.as_str(), a), ("Lead.\n- The team waits on the PO.", act(AiActionKind::Waiting, "PO sign-off")));
        let (body, a) = split("Budget shared — Action for you: None");
        assert_eq!((body.as_str(), a), ("Budget shared", act(AiActionKind::None, "")));
        // Not a verdict: the text stays whole.
        assert_eq!(split("He wrote the action for you: maybe later").1, None);
        assert_eq!(split("He wrote the action for you: maybe later").0, "He wrote the action for you: maybe later");
    }

    #[test]
    fn the_verdict_first_keeps_the_text_after_it() {
        let (body, a) = split("Action for you: Yes\nRavi asks for the PO approval.");
        assert_eq!((body.as_str(), a), ("Ravi asks for the PO approval.", act(AiActionKind::Yes, "")));
        let (body, a) = split("\n**Action for you:** Waiting on you — sign-off\nThe team waits.\n- Since Monday.");
        assert_eq!((body.as_str(), a), ("The team waits.\n- Since Monday.", act(AiActionKind::Waiting, "sign-off")));
    }

    #[test]
    fn a_note_after_the_line_stays_in_the_text() {
        let (body, a) = split("Lead.\n- point\nAction for you: None — FYI\n\nNote: 3 earlier messages were omitted.");
        assert_eq!((body.as_str(), a), ("Lead.\n- point\nNote: 3 earlier messages were omitted.", act(AiActionKind::None, "FYI")));
        let (body, a) = split("Lead.\nAction for you: Yes — Bob asks\n- a list item after it");
        assert_eq!((body.as_str(), a), ("Lead.\n- a list item after it", act(AiActionKind::Yes, "Bob asks")));
    }

    #[test]
    fn a_long_detail_is_capped_and_waiting_keyword_remnants_are_not_detail() {
        let long = "word ".repeat(200);
        let (_, a) = split(&format!("Lead.\nAction for you: Yes — {long}"));
        let d = a.unwrap().detail;
        assert!(d.chars().count() <= DETAIL_MAX_CHARS && d.ends_with('…'), "{d}");
        assert_eq!(split("Lead.\nAction for you: Waiting: on you — the PO").1, act(AiActionKind::Waiting, "the PO"));
    }
}
