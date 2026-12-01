//! Tokenizer. Total over any input: never fails, never panics.

/// Inputs longer than this are truncated (a search box, not a document).
pub const MAX_INPUT_CHARS: usize = 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TokKind {
    LParen,
    RParen,
    /// `-` at the start of a term (`-foo`, `-from:x`, `-"a b"`, `-(a b)`).
    Minus,
    /// A run of characters up to whitespace, `(`, `)` or `"`. May contain `:` (`from:bob`).
    Word(String),
    /// `"..."`. `closed == false` when the input ended inside the quotes.
    Phrase { text: String, closed: bool },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Token {
    pub kind: TokKind,
    /// Whitespace (or start of input) precedes this token.
    pub space_before: bool,
    /// The token ends exactly at the end of the input (no trailing whitespace): the user
    /// is still typing it, so it gets prefix matching.
    pub at_end: bool,
}

fn is_quote(c: char) -> bool {
    // macOS smart-quote substitution produces “ ” in text fields.
    matches!(c, '"' | '\u{201C}' | '\u{201D}')
}

fn is_delim(c: char) -> bool {
    c.is_whitespace() || c == '(' || c == ')' || is_quote(c)
}

pub fn lex(input: &str) -> Vec<Token> {
    let chars: Vec<char> = input.chars().take(MAX_INPUT_CHARS).collect();
    let n = chars.len();
    let mut out = Vec::new();
    let mut i = 0;
    let mut space_before = true;
    while i < n {
        let c = chars[i];
        if c.is_whitespace() {
            space_before = true;
            i += 1;
            continue;
        }
        let kind = if c == '(' {
            i += 1;
            TokKind::LParen
        } else if c == ')' {
            i += 1;
            TokKind::RParen
        } else if is_quote(c) {
            let mut j = i + 1;
            while j < n && !is_quote(chars[j]) {
                j += 1;
            }
            let closed = j < n;
            let text: String = chars[i + 1..j].iter().collect();
            i = if closed { j + 1 } else { j };
            TokKind::Phrase { text, closed }
        } else if c == '-' && i + 1 < n && !chars[i + 1].is_whitespace() && chars[i + 1] != ')' {
            i += 1;
            TokKind::Minus
        } else {
            let start = i;
            while i < n && !is_delim(chars[i]) {
                i += 1;
            }
            TokKind::Word(chars[start..i].iter().collect())
        };
        out.push(Token { kind, space_before, at_end: i >= n });
        space_before = false;
    }
    out
}
