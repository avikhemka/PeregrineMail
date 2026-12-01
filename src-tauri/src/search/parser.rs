//! Recursive-descent parser. Total: any input yields a `Query` (possibly empty); malformed
//! pieces (unbalanced parens, dangling `OR`, half-typed operators) are skipped, not errors,
//! because the query is re-parsed on every keystroke.
//!
//! ```text
//! query   := clause*                         implicit AND (an explicit `AND` is ignored)
//! clause  := unary ( "OR" unary )*           OR binds tighter than implicit AND (Gmail)
//! unary   := ( "-" | "NOT" )* primary        odd count negates
//! primary := "(" query ")"                   unclosed group is closed at end of input
//!          | FIELD ":" value                 from: to: subject: in: label: is: has:
//!          | PHRASE | WORD                   before: after: older_than: newer_than:
//! value   := WORD-REST | PHRASE (glued to the colon) | MONTH YEAR (dates only)
//! ```
//! `OR`, `AND` and `NOT` are operators only in upper case; `or` is a search word.

use super::ast::*;
use super::dates;
use super::lexer::{lex, TokKind, Token};

/// Maximum group nesting. FTS5's own parser overflows around 40 levels; deeper `(` are
/// ignored (their contents are still searched).
pub const MAX_DEPTH: usize = 12;
/// Leaf terms beyond this are ignored.
pub const MAX_TERMS: usize = 48;

pub fn parse(input: &str) -> Query {
    let mut p = Parser { toks: lex(input), pos: 0, depth: 0, terms: 0 };
    let mut clauses = Vec::new();
    while p.pos < p.toks.len() {
        if matches!(p.peek(), Some(TokKind::RParen)) {
            p.pos += 1; // stray ')'
            continue;
        }
        clauses.extend(p.parse_seq());
    }
    Query { root: and_of(clauses) }
}

struct Parser {
    toks: Vec<Token>,
    pos: usize,
    depth: usize,
    terms: usize,
}

fn is_kw(kind: Option<&TokKind>, kw: &str) -> bool {
    matches!(kind, Some(TokKind::Word(w)) if w == kw)
}

fn has_alnum(s: &str) -> bool {
    s.chars().any(char::is_alphanumeric)
}

impl Parser {
    fn peek(&self) -> Option<&TokKind> {
        self.toks.get(self.pos).map(|t| &t.kind)
    }

    /// Clauses until end of input or a `)` (not consumed). Always makes progress or stops.
    fn parse_seq(&mut self) -> Vec<Node> {
        let mut out = Vec::new();
        loop {
            match self.peek() {
                None | Some(TokKind::RParen) => break,
                k if is_kw(k, "AND") || is_kw(k, "OR") => {
                    self.pos += 1; // operator with no left operand
                }
                _ => {
                    if let Some(n) = self.parse_or() {
                        out.push(n);
                    }
                }
            }
        }
        out
    }

    fn parse_or(&mut self) -> Option<Node> {
        let mut alts = Vec::new();
        alts.extend(self.parse_unary());
        while is_kw(self.peek(), "OR") {
            self.pos += 1;
            match self.peek() {
                None | Some(TokKind::RParen) => break,
                k if is_kw(k, "OR") || is_kw(k, "AND") => continue,
                _ => alts.extend(self.parse_unary()),
            }
        }
        or_of(alts)
    }

    fn parse_unary(&mut self) -> Option<Node> {
        let mut negations = 0usize;
        loop {
            match self.peek() {
                Some(TokKind::Minus) => {
                    negations += 1;
                    self.pos += 1;
                }
                // `NOT` is an operator only when something follows it.
                k if is_kw(k, "NOT") && self.pos + 1 < self.toks.len() => {
                    negations += 1;
                    self.pos += 1;
                }
                _ => break,
            }
        }
        let node = self.parse_primary()?;
        Some(if negations % 2 == 1 { Node::Not(Box::new(node)) } else { node })
    }

    /// Consumes at least one token when any remain.
    fn parse_primary(&mut self) -> Option<Node> {
        let tok = self.toks.get(self.pos)?.clone();
        self.pos += 1;
        match tok.kind {
            TokKind::LParen => {
                if self.depth >= MAX_DEPTH {
                    return None; // ignore this '(' and keep reading flat
                }
                self.depth += 1;
                let inner = self.parse_seq();
                self.depth -= 1;
                if matches!(self.peek(), Some(TokKind::RParen)) {
                    self.pos += 1;
                }
                and_of(inner)
            }
            TokKind::RParen | TokKind::Minus => None,
            TokKind::Phrase { text, closed } => {
                self.text(None, text, !closed && tok.at_end)
            }
            TokKind::Word(w) => {
                if let Some((key, val)) = w.split_once(':')
                    && let Some(node) = self.parse_field(key, val, tok.at_end)
                {
                    return node;
                }
                self.text(None, w, tok.at_end)
            }
        }
    }

    fn text(&mut self, field: Option<TextField>, text: String, prefix: bool) -> Option<Node> {
        let text = text.trim().to_string();
        if !has_alnum(&text) {
            return None;
        }
        self.leaf(Term::Text { field, text, prefix })
    }

    fn leaf(&mut self, term: Term) -> Option<Node> {
        if self.terms >= MAX_TERMS {
            return None;
        }
        self.terms += 1;
        Some(Node::Term(term))
    }

    /// `Some(result)` when `key` is a known operator (the result may be `None` for a
    /// half-typed or unknown value, which constrains nothing); `None` when it is not an
    /// operator and the word should be searched as text.
    fn parse_field(&mut self, key: &str, val: &str, at_end: bool) -> Option<Option<Node>> {
        let key = key.to_ascii_lowercase();
        let known = matches!(
            key.as_str(),
            "from" | "to" | "subject" | "in" | "label" | "is" | "has" | "before" | "after"
                | "older_than" | "newer_than" | "older" | "newer"
        );
        if !known {
            return None;
        }
        // Value: rest of the word, or a phrase glued to the colon (`from:"Alice Smith"`).
        let (value, value_at_end, closed) = if val.is_empty() {
            match self.toks.get(self.pos) {
                Some(Token { kind: TokKind::Phrase { text, closed }, space_before: false, at_end }) => {
                    let r = (text.clone(), *at_end, *closed);
                    self.pos += 1;
                    r
                }
                _ => return Some(None), // `from:` with nothing yet
            }
        } else {
            (val.to_string(), at_end, true)
        };
        let still_typing = value_at_end && closed;
        let unclosed_at_end = value_at_end && !closed;
        let lower = value.trim().to_ascii_lowercase();

        let node = match key.as_str() {
            // Address fields always prefix-match: addresses tokenize on `.`/`@` and people
            // type partial names (`from:ali`).
            "from" => self.text(Some(TextField::From), value, true),
            "to" => self.text(Some(TextField::To), value, true),
            "subject" => self.text(Some(TextField::Subject), value, still_typing || unclosed_at_end),
            "has" => match lower.as_str() {
                "attachment" | "attachments" | "file" | "files" => self.leaf(Term::HasAttachment),
                _ => None,
            },
            "is" => match lower.as_str() {
                "unread" => self.leaf(Term::Unread(true)),
                "read" => self.leaf(Term::Unread(false)),
                "starred" | "flagged" => self.leaf(Term::Starred(true)),
                "unstarred" | "unflagged" => self.leaf(Term::Starred(false)),
                _ => None,
            },
            "in" | "label" => {
                let name = value.trim();
                if name.is_empty() {
                    None
                } else {
                    let mb = match Role::from_name(name) {
                        Some(r) => Mailbox::Role(r),
                        None => Mailbox::Name(name.to_string()),
                    };
                    self.leaf(Term::In(mb))
                }
            }
            _ => {
                let cmp = match key.as_str() {
                    "before" | "older_than" | "older" => DateCmp::Before,
                    _ => DateCmp::After,
                };
                let mut v = lower;
                // `after:dec 2026`: a month name followed by a separate year word.
                if dates::month_from_name(&v).is_some()
                    && let Some(Token { kind: TokKind::Word(y), space_before: true, .. }) =
                        self.toks.get(self.pos)
                    && dates::is_year(y)
                {
                    v = format!("{v} {y}");
                    self.pos += 1;
                }
                match dates::parse_date(&v) {
                    Some(when) => self.leaf(Term::Date { cmp, when }),
                    None => None,
                }
            }
        };
        Some(node)
    }
}
