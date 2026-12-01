//! Search query AST. Pure data: the parser builds it, the compiler turns it into SQL.
//! Dates stay unresolved here (`DateSpec`) so parsing does not depend on the clock.

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Node {
    /// All children must match. Never empty, never directly nested in another `And`.
    And(Vec<Node>),
    /// Any child may match. Never empty, never directly nested in another `Or`.
    Or(Vec<Node>),
    Not(Box<Node>),
    Term(Term),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Term {
    /// Full-text term. `field: None` searches every ThreadSearch column.
    /// `prefix` makes the last FTS token a prefix match (`"foo"*`).
    Text { field: Option<TextField>, text: String, prefix: bool },
    HasAttachment,
    /// `is:unread` (true) / `is:read` (false).
    Unread(bool),
    /// `is:starred` (true) / `is:unstarred` (false).
    Starred(bool),
    In(Mailbox),
    Date { cmp: DateCmp, when: DateSpec },
}

/// ThreadSearch column a field operator is restricted to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TextField {
    Subject,
    From,
    To,
}

impl TextField {
    pub fn column(self) -> &'static str {
        match self {
            TextField::Subject => "subject",
            TextField::From => "from_",
            TextField::To => "to_",
        }
    }
}

/// Target of `in:`. Well-known names map to engine roles (`Folder.role` / `Label.role`);
/// anything else is a folder or label name.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Mailbox {
    Role(Role),
    Name(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role {
    Inbox,
    Sent,
    Drafts,
    Trash,
    Spam,
    Starred,
    Archive,
    Important,
    Snoozed,
    /// `in:all` / `in:anywhere`: no mailbox constraint, and Spam/Trash are included.
    All,
}

impl Role {
    pub fn from_name(s: &str) -> Option<Role> {
        Some(match s.to_ascii_lowercase().as_str() {
            "inbox" => Role::Inbox,
            "sent" | "sent mail" | "sentmail" => Role::Sent,
            "drafts" | "draft" => Role::Drafts,
            "trash" | "bin" | "deleted" | "deleted items" => Role::Trash,
            "spam" | "junk" | "junk email" => Role::Spam,
            "starred" | "flagged" => Role::Starred,
            "archive" => Role::Archive,
            "important" => Role::Important,
            "snoozed" => Role::Snoozed,
            "all" | "anywhere" | "all mail" | "allmail" => Role::All,
            _ => return None,
        })
    }

    /// The engine's role string (MailUtils.cpp role names).
    pub fn engine_role(self) -> &'static str {
        match self {
            Role::Inbox => "inbox",
            Role::Sent => "sent",
            Role::Drafts => "drafts",
            Role::Trash => "trash",
            Role::Spam => "spam",
            Role::Starred => "starred",
            Role::Archive => "archive",
            Role::Important => "important",
            Role::Snoozed => "snoozed",
            Role::All => "all",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DateCmp {
    /// `lastMessageReceivedTimestamp < start(when)`
    Before,
    /// `lastMessageReceivedTimestamp >= start(when)` (inclusive of the named day/month/year)
    After,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DateSpec {
    Day { y: i32, m: u32, d: u32 },
    Month { y: i32, m: u32 },
    /// Month name without a year: the most recent such month (this year if not in the future).
    MonthOnly { m: u32 },
    Year(i32),
    Today,
    Yesterday,
    /// `7d`, `2w`, `3m`, `1y`, `12h`: that many seconds before now.
    Ago(i64),
}

/// A parsed query. `root == None` means the input constrains nothing (empty, or only
/// half-typed / unknown operators).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Query {
    pub root: Option<Node>,
}

impl Query {
    pub fn is_empty(&self) -> bool {
        self.root.is_none()
    }
}

pub(crate) fn and_of(mut nodes: Vec<Node>) -> Option<Node> {
    match nodes.len() {
        0 => None,
        1 => nodes.pop(),
        _ => {
            let mut flat = Vec::with_capacity(nodes.len());
            for n in nodes {
                match n {
                    Node::And(c) => flat.extend(c),
                    other => flat.push(other),
                }
            }
            Some(Node::And(flat))
        }
    }
}

pub(crate) fn or_of(mut nodes: Vec<Node>) -> Option<Node> {
    match nodes.len() {
        0 => None,
        1 => nodes.pop(),
        _ => {
            let mut flat = Vec::with_capacity(nodes.len());
            for n in nodes {
                match n {
                    Node::Or(c) => flat.extend(c),
                    other => flat.push(other),
                }
            }
            Some(Node::Or(flat))
        }
    }
}
