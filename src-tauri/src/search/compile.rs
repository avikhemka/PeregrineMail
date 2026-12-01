//! AST → one parameterised SQL statement returning `Thread.id`s, newest first.
//!
//! Strategy (after Mailspring's `LocalSearchQueryBackend`):
//! - Every subtree made only of text terms (with `-term` allowed inside an AND that also has
//!   a positive text term) is condensed into ONE FTS5 MATCH expression, bound as a single
//!   parameter: `T.id IN (SELECT content_id FROM ThreadSearch WHERE ThreadSearch MATCH ?n)`.
//!   So `alice invoice` is one FTS query, not two.
//! - Operator terms compile to predicates on indexed `Thread` columns or to a
//!   `ThreadCategory` subquery, with no FTS at all (`is:unread in:inbox`).
//! - User text only ever reaches SQL as a bound parameter. Inside the MATCH string every
//!   term is an FTS5 quoted string with `"` doubled, so FTS5 syntax characters
//!   (`*`, `:`, `^`, `(`, `NEAR`, `AND`, ...) are literal text.
//! - Unless the query names Trash, Spam or `in:all`/`in:anywhere`, threads that exist only
//!   in Spam/Trash are excluded (`T.inAllMail = 1`), as Gmail does.

use rusqlite::types::Value;

use super::ast::*;
use super::dates::{self, Tz};

#[derive(Debug, Clone, Copy)]
pub struct Ctx {
    /// Unix seconds used for relative dates (`7d`, `today`, `dec`).
    pub now: i64,
    pub tz: Tz,
}

impl Ctx {
    pub fn local_now() -> Ctx {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);
        Ctx { now, tz: Tz::Local }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Compiled {
    pub sql: String,
    /// Positional parameters for `?1`, `?2`, ...
    pub params: Vec<Value>,
    /// The statement touches ThreadSearch.
    pub uses_fts: bool,
}

pub fn compile(q: &Query, limit: u32, offset: u32, ctx: &Ctx) -> Compiled {
    let mut b = Builder { params: Vec::new(), uses_fts: false, ctx: *ctx };
    let mut wheres = Vec::new();
    if let Some(root) = &q.root {
        wheres.push(b.sql(root));
        if !mentions_hidden_mailboxes(root) {
            wheres.push("T.inAllMail = 1".to_string());
        }
    } else {
        wheres.push("T.inAllMail = 1".to_string());
    }
    let lim = b.bind(Value::Integer(limit as i64));
    let off = b.bind(Value::Integer(offset as i64));
    let sql = format!(
        "SELECT T.id FROM Thread AS T WHERE {} ORDER BY T.lastMessageReceivedTimestamp DESC LIMIT {lim} OFFSET {off}",
        wheres.join(" AND ")
    );
    Compiled { sql, params: b.params, uses_fts: b.uses_fts }
}

/// True when the query asks for Trash, Spam or everything, anywhere in the tree (even under
/// negation: `-in:trash` with the default filter would be redundant, without it correct).
pub(crate) fn mentions_hidden_mailboxes(n: &Node) -> bool {
    match n {
        Node::And(c) | Node::Or(c) => c.iter().any(mentions_hidden_mailboxes),
        Node::Not(c) => mentions_hidden_mailboxes(c),
        Node::Term(Term::In(Mailbox::Role(Role::Trash | Role::Spam | Role::All))) => true,
        Node::Term(_) => false,
    }
}

/// FTS5 string literal: `"` + text with `"` doubled + `"`, plus `*` for a prefix query.
pub fn fts_phrase(text: &str, prefix: bool) -> String {
    let mut s = String::with_capacity(text.len() + 4);
    s.push('"');
    for c in text.chars() {
        if c == '"' {
            s.push('"');
        }
        s.push(c);
    }
    s.push('"');
    // A trailing prefix marker only makes sense after a token character.
    if prefix && text.chars().last().is_some_and(char::is_alphanumeric) {
        s.push('*');
    }
    s
}

/// The FTS5 MATCH expression for `n`, if `n` can be expressed as one.
pub fn fts_expr(n: &Node) -> Option<String> {
    match n {
        Node::Term(Term::Text { field, text, prefix }) => {
            let p = fts_phrase(text, *prefix);
            Some(match field {
                Some(f) => format!("{} : {}", f.column(), p),
                None => p,
            })
        }
        Node::Term(_) => None,
        Node::Or(c) => {
            let parts: Option<Vec<String>> = c.iter().map(fts_expr).collect();
            Some(format!("({})", parts?.join(" OR ")))
        }
        Node::And(c) => {
            let (pos, neg) = split_fts_and(c)?;
            if pos.len() + neg.len() != c.len() {
                return None;
            }
            Some(and_not(&pos, &neg))
        }
        // FTS5 NOT is binary; a lone negation needs SQL `NOT IN`.
        Node::Not(_) => None,
    }
}

/// From AND operands, the positive FTS expressions and the negated ones (`Not(fts)`).
/// `None` when there is no positive FTS operand (FTS5 NOT needs a left side).
pub(crate) fn split_fts_and(c: &[Node]) -> Option<(Vec<String>, Vec<String>)> {
    let mut pos = Vec::new();
    let mut neg = Vec::new();
    for n in c {
        match n {
            Node::Not(inner) => {
                if let Some(e) = fts_expr(inner) {
                    neg.push(e);
                }
            }
            other => {
                if let Some(e) = fts_expr(other) {
                    pos.push(e);
                }
            }
        }
    }
    if pos.is_empty() { None } else { Some((pos, neg)) }
}

pub(crate) fn and_not(pos: &[String], neg: &[String]) -> String {
    let mut s = if pos.len() == 1 { pos[0].clone() } else { format!("({})", pos.join(" AND ")) };
    for n in neg {
        s = format!("({s} NOT {n})");
    }
    s
}

pub(crate) struct Builder {
    pub(crate) params: Vec<Value>,
    uses_fts: bool,
    ctx: Ctx,
}

const ALL_FTS: &str = "T.id IN (SELECT content_id FROM ThreadSearch WHERE ThreadSearch MATCH ";

impl Builder {
    pub(crate) fn new(ctx: Ctx) -> Builder {
        Builder { params: Vec::new(), uses_fts: false, ctx }
    }

    fn bind(&mut self, v: Value) -> String {
        self.params.push(v);
        format!("?{}", self.params.len())
    }

    fn match_sql(&mut self, expr: String) -> String {
        self.uses_fts = true;
        let p = self.bind(Value::Text(expr));
        format!("{ALL_FTS}{p})")
    }

    fn sql(&mut self, n: &Node) -> String {
        if let Some(e) = fts_expr(n) {
            return self.match_sql(e);
        }
        match n {
            Node::And(c) => {
                let mut parts = Vec::new();
                let mut rest: Vec<&Node> = Vec::new();
                if let Some((pos, neg)) = split_fts_and(c) {
                    parts.push(self.match_sql(and_not(&pos, &neg)));
                    for x in c {
                        let condensed = match x {
                            Node::Not(inner) => fts_expr(inner).is_some(),
                            other => fts_expr(other).is_some(),
                        };
                        if !condensed {
                            rest.push(x);
                        }
                    }
                } else {
                    rest.extend(c.iter());
                }
                for x in rest {
                    parts.push(self.sql(x));
                }
                format!("({})", parts.join(" AND "))
            }
            Node::Or(c) => {
                let fts: Vec<String> = c.iter().filter_map(fts_expr).collect();
                let mut parts = Vec::new();
                if !fts.is_empty() {
                    let e = if fts.len() == 1 { fts[0].clone() } else { format!("({})", fts.join(" OR ")) };
                    parts.push(self.match_sql(e));
                }
                for x in c.iter().filter(|x| fts_expr(x).is_none()) {
                    parts.push(self.sql(x));
                }
                format!("({})", parts.join(" OR "))
            }
            Node::Not(inner) => format!("(NOT {})", self.sql(inner)),
            Node::Term(t) => self.term(t),
        }
    }

    fn term(&mut self, t: &Term) -> String {
        match t {
            Term::Text { .. } => unreachable!("text terms are handled by fts_expr"),
            Term::HasAttachment => "(T.hasAttachments > 0)".into(),
            // Thread.unread / .starred hold counts of messages.
            Term::Unread(true) => "(T.unread > 0)".into(),
            Term::Unread(false) => "(T.unread = 0)".into(),
            Term::Starred(true) => "(T.starred > 0)".into(),
            Term::Starred(false) => "(T.starred = 0)".into(),
            Term::Date { cmp, when } => {
                let ts = dates::resolve(*when, self.ctx.now, self.ctx.tz);
                let p = self.bind(Value::Integer(ts));
                match cmp {
                    DateCmp::Before => format!("(T.lastMessageReceivedTimestamp < {p})"),
                    DateCmp::After => format!("(T.lastMessageReceivedTimestamp >= {p})"),
                }
            }
            Term::In(Mailbox::Role(Role::All)) => "(1)".into(),
            // Gmail has a Starred label but Microsoft 365 has no starred folder; the
            // thread's own starred count covers both.
            Term::In(Mailbox::Role(Role::Starred)) => "(T.starred > 0)".into(),
            Term::In(Mailbox::Role(Role::Drafts)) => {
                // Locally created Gmail drafts sit in All Mail, not the Drafts label
                // (engine-protocol §5.3), so also match threads holding a draft message.
                let cat = self.category_sql("drafts", "drafts");
                format!("({cat} OR T.id IN (SELECT threadId FROM Message WHERE draft = 1))")
            }
            Term::In(Mailbox::Role(r)) => {
                let role = r.engine_role();
                self.category_sql(role, role)
            }
            Term::In(Mailbox::Name(name)) => self.category_sql(&name.to_lowercase(), name),
        }
    }

    /// Threads in any folder or label (any account) whose role is `role` or whose path is
    /// `name` — exactly, or below Gmail's `[Gmail]/` or an IMAP `INBOX/` / `INBOX.` parent
    /// (the display names the sidebar shows). Case-insensitive.
    fn category_sql(&mut self, role: &str, name: &str) -> String {
        format!("T.id IN ({})", self.category_ids_sql(role, name))
    }

    /// `SELECT TC.id FROM ThreadCategory …` for [`Self::category_sql`]'s rule (also used by
    /// the in-memory evaluator, `eval.rs`).
    pub(crate) fn category_ids_sql(&mut self, role: &str, name: &str) -> String {
        let r = self.bind(Value::Text(role.to_string()));
        let n = self.bind(Value::Text(name.to_string()));
        let esc = like_escape(name);
        let l1 = self.bind(Value::Text(format!("[Gmail]/{esc}")));
        let l2 = self.bind(Value::Text(format!("INBOX/{esc}")));
        let l3 = self.bind(Value::Text(format!("INBOX.{esc}")));
        let m = format!(
            "role = {r} COLLATE NOCASE OR path = {n} COLLATE NOCASE OR path LIKE {l1} ESCAPE '\\' \
             OR path LIKE {l2} ESCAPE '\\' OR path LIKE {l3} ESCAPE '\\'"
        );
        format!(
            "SELECT TC.id FROM ThreadCategory AS TC WHERE TC.value IN \
             (SELECT id FROM Folder WHERE {m} UNION ALL SELECT id FROM Label WHERE {m})"
        )
    }
}

fn like_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        if matches!(c, '\\' | '%' | '_') {
            out.push('\\');
        }
        out.push(c);
    }
    out
}
