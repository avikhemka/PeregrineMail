//! Server-side search fallback (PRD SRC-4): mail the local index can't find yet, e.g. during
//! the first sync or outside the body window. Contract: docs/m1-design.md "Server search".
//!
//! The pinned engine already has a server search: the `search-remote` stdin packet runs IMAP
//! SEARCH (Gmail: `X-GM-RAW`) on a connection of its own and answers with `ProcessSearchResult`
//! lines of *local* thread ids (engine-protocol §3.2, §4.3). So nothing here talks to a
//! server, holds a token or writes the mail DB:
//!
//! * `plan_gmail` / `plan_imap` translate the parsed local query into the request for each
//!   account: Google gets Gmail search syntax (`gmailRaw`), Microsoft 365 an IMAP criteria tree
//!   plus the folders an `in:` names. A query a dialect can't express faithfully (e.g.
//!   `has:attachment` over IMAP) is not sent to that account rather than sent broadened.
//! * The request asks the engine to download the bodies of the newest `FETCH_LIMIT` matches
//!   (`fetchLimit`; they are then indexed, so those threads turn into ordinary local results)
//!   and, with patch 0007, to store the headers of up to `INGEST_LIMIT` matches it has no row
//!   for yet (`ingestLimit`; first sync). Either way the result rows are real local threads:
//!   opening one is the normal thread view, its bodies come through `need-bodies`.
//! * [`RemoteSearches`] holds the one current server search (the newest query wins; the engine
//!   also supersedes its own in-flight search). `SearchService::page` appends its threads that
//!   the local query does not match after the local results, flagged `server: true`.

use std::collections::{BTreeMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};

use anyhow::Result;
use parking_lot::Mutex;
use rusqlite::Connection;
use serde::Serialize;
use serde_json::{Value, json};

use super::ast::{DateCmp, DateSpec, Mailbox, Node, Query, Role, Term, TextField};
use super::compile::Ctx;
use super::dates;
#[cfg(test)]
use super::dates::Tz;
use crate::engine::delta::SearchResult;
use crate::engine::protocol::{OutPacket, SEARCH_TERM_MAX_BYTES, SearchRemote};
use crate::types::Provider;

/// Threads per account the engine reports (newest first).
pub const RESULT_LIMIT: u32 = 200;
/// Bodies the engine downloads per search (newest matches first). Each is a full message
/// fetch, so this stays small; the rest load when opened.
pub const FETCH_LIMIT: u32 = 20;
/// Headers of not-yet-synced matches the engine stores per search (patch 0007).
pub const INGEST_LIMIT: u32 = 100;

/// A folder of one account (the engine's `Folder` table; Gmail labels are not folders).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FolderInfo {
    pub id: String,
    pub path: String,
    pub role: String,
}

/// Folders of `account_id`, read-only.
pub fn load_folders(conn: &Connection, account_id: &str) -> rusqlite::Result<Vec<FolderInfo>> {
    let mut stmt = conn.prepare_cached("SELECT id, path, role FROM Folder WHERE accountId = ?1")?;
    let rows = stmt.query_map([account_id], |r| {
        Ok(FolderInfo {
            id: r.get(0)?,
            path: r.get::<_, Option<String>>(1)?.unwrap_or_default(),
            role: r.get::<_, Option<String>>(2)?.unwrap_or_default(),
        })
    })?;
    rows.collect()
}

/// What one account's engine is asked.
#[derive(Debug, Clone, PartialEq)]
pub struct Plan {
    pub criteria: Option<Value>,
    pub gmail_raw: Option<String>,
    pub folder_ids: Option<Vec<String>>,
}

/// Why a query is not sent to an account.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Unsupported {
    Empty,
    Operator(&'static str),
    NoSuchMailbox(String),
    TooLong,
}

impl Unsupported {
    pub fn message(&self) -> String {
        match self {
            Unsupported::Empty => "Nothing to search for".into(),
            Unsupported::Operator(op) => format!("The server can’t search {op}"),
            Unsupported::NoSuchMailbox(n) => format!("No folder “{n}” on this account"),
            Unsupported::TooLong => "The query is too long for the server".into(),
        }
    }
}

type R<T> = std::result::Result<T, Unsupported>;

fn instant(when: DateSpec, ctx: &Ctx) -> i64 {
    dates::resolve(when, ctx.now, ctx.tz)
}

fn mentions_spam_trash_all(n: &Node) -> bool {
    match n {
        Node::And(c) | Node::Or(c) => c.iter().any(mentions_spam_trash_all),
        Node::Not(x) => mentions_spam_trash_all(x),
        Node::Term(Term::In(Mailbox::Role(r))) => matches!(r, Role::Trash | Role::Spam | Role::All),
        Node::Term(_) => false,
    }
}

// ── Gmail (X-GM-RAW) ──

/// A Gmail search word or phrase: bare when it can't be read as anything else, else quoted.
fn gmail_word(t: &str) -> String {
    let bare = !t.is_empty()
        && !t.starts_with('-')
        && !matches!(t, "OR" | "AND" | "AROUND")
        && t.chars().all(|c| c.is_alphanumeric() || matches!(c, '@' | '.' | '_' | '+' | '-' | '\''));
    if bare {
        t.to_string()
    } else {
        format!("\"{}\"", t.replace('"', " ").trim())
    }
}

fn gmail_node(n: &Node, ctx: &Ctx) -> R<String> {
    Ok(match n {
        // An Or child brings its own parentheses.
        Node::And(c) => c.iter().map(|x| gmail_node(x, ctx)).collect::<R<Vec<_>>>()?.join(" "),
        Node::Or(c) => {
            let parts = c
                .iter()
                .map(|x| match x {
                    Node::And(_) => gmail_node(x, ctx).map(|s| format!("({s})")),
                    _ => gmail_node(x, ctx),
                })
                .collect::<R<Vec<_>>>()?;
            format!("({})", parts.join(" OR "))
        }
        Node::Not(x) => match x.as_ref() {
            Node::And(_) => format!("-({})", gmail_node(x, ctx)?),
            _ => format!("-{}", gmail_node(x, ctx)?),
        },
        Node::Term(t) => match t {
            Term::Text { field: None, text, .. } => gmail_word(text),
            Term::Text { field: Some(f), text, .. } => {
                let op = match f {
                    TextField::From => "from",
                    TextField::To => "to",
                    TextField::Subject => "subject",
                };
                format!("{op}:{}", gmail_word(text))
            }
            Term::HasAttachment => "has:attachment".into(),
            Term::Unread(true) => "is:unread".into(),
            Term::Unread(false) => "is:read".into(),
            Term::Starred(true) => "is:starred".into(),
            Term::Starred(false) => "-is:starred".into(),
            // Gmail reads epoch seconds in after:/before:, exactly the local comparison.
            Term::Date { cmp: DateCmp::After, when } => format!("after:{}", instant(*when, ctx)),
            Term::Date { cmp: DateCmp::Before, when } => format!("before:{}", instant(*when, ctx)),
            Term::In(Mailbox::Role(r)) => match r {
                Role::Inbox => "in:inbox".into(),
                Role::Sent => "in:sent".into(),
                Role::Drafts => "in:drafts".into(),
                Role::Trash => "in:trash".into(),
                Role::Spam => "in:spam".into(),
                Role::Starred => "is:starred".into(),
                Role::Important => "is:important".into(),
                Role::All => "in:anywhere".into(),
                Role::Archive => return Err(Unsupported::Operator("in:archive")),
                Role::Snoozed => return Err(Unsupported::Operator("in:snoozed")),
            },
            // Gmail writes spaces and slashes in label names as hyphens in search.
            Term::In(Mailbox::Name(n)) => format!("label:{}", gmail_word(&n.replace([' ', '/'], "-"))),
        },
    })
}

/// Google: the whole query as Gmail search syntax. Without `folderIds` the engine searches All
/// Mail, which leaves Spam and Trash out like the local default; a query naming them (or
/// `in:anywhere`) searches those folders too.
pub fn plan_gmail(q: &Query, ctx: &Ctx, folders: &[FolderInfo]) -> R<Plan> {
    let Some(root) = &q.root else { return Err(Unsupported::Empty) };
    let raw = gmail_node(root, ctx)?;
    if raw.trim().is_empty() {
        return Err(Unsupported::Empty);
    }
    if raw.len() > SEARCH_TERM_MAX_BYTES {
        return Err(Unsupported::TooLong);
    }
    let folder_ids = if mentions_spam_trash_all(root) {
        let ids: Vec<String> = folders
            .iter()
            .filter(|f| matches!(f.role.as_str(), "all" | "trash" | "spam"))
            .map(|f| f.id.clone())
            .collect();
        (!ids.is_empty()).then_some(ids)
    } else {
        None
    };
    Ok(Plan { criteria: None, gmail_raw: Some(raw), folder_ids })
}

// ── IMAP criteria (Microsoft 365 and any non-Gmail server) ──

fn ymd((y, m, d): (i32, u32, u32)) -> String {
    format!("{y:04}-{m:02}-{d:02}")
}

fn imap_date(cmp: DateCmp, when: DateSpec, ctx: &Ctx) -> Value {
    let ts = instant(when, ctx);
    let day = dates::date_of(ts, ctx.tz);
    match cmp {
        // SINCE is whole days: from the day the instant falls in (never narrower than local).
        DateCmp::After => json!(["since", ymd(day)]),
        // BEFORE excludes its day: up to midnight exactly, or including a partial day.
        DateCmp::Before => {
            let midnight = dates::resolve(DateSpec::Day { y: day.0, m: day.1, d: day.2 }, ctx.now, ctx.tz) == ts;
            json!(["before", ymd(if midnight { day } else { dates::next_day(day.0, day.1, day.2) })])
        }
    }
}

fn term_ok(t: &str) -> R<&str> {
    let t = t.trim();
    if t.is_empty() {
        return Err(Unsupported::Empty);
    }
    if t.len() > SEARCH_TERM_MAX_BYTES {
        return Err(Unsupported::TooLong);
    }
    Ok(t)
}

fn imap_node(n: &Node, ctx: &Ctx) -> R<Value> {
    Ok(match n {
        Node::And(c) => {
            let mut v = vec![json!("and")];
            for x in c {
                v.push(imap_node(x, ctx)?);
            }
            Value::Array(v)
        }
        Node::Or(c) => {
            let mut v = vec![json!("or")];
            for x in c {
                v.push(imap_node(x, ctx)?);
            }
            Value::Array(v)
        }
        Node::Not(x) => json!(["not", imap_node(x, ctx)?]),
        Node::Term(t) => match t {
            Term::Text { field: None, text, .. } => json!(["text", term_ok(text)?]),
            Term::Text { field: Some(TextField::From), text, .. } => json!(["from", term_ok(text)?]),
            // The local to: column holds To and Cc.
            Term::Text { field: Some(TextField::To), text, .. } => {
                let t = term_ok(text)?;
                json!(["or", ["to", t], ["cc", t]])
            }
            Term::Text { field: Some(TextField::Subject), text, .. } => json!(["subject", term_ok(text)?]),
            Term::HasAttachment => return Err(Unsupported::Operator("has:attachment")),
            Term::Unread(true) => json!(["unread"]),
            Term::Unread(false) => json!(["read"]),
            Term::Starred(true) | Term::In(Mailbox::Role(Role::Starred)) => json!(["flagged"]),
            Term::Starred(false) => json!(["unflagged"]),
            Term::Date { cmp, when } => imap_date(*cmp, *when, ctx),
            // A mailbox is a folder choice, which only works at the top of the query.
            Term::In(_) => return Err(Unsupported::Operator("in: inside OR or NOT")),
        },
    })
}

fn folders_for(mb: &Mailbox, folders: &[FolderInfo]) -> R<Vec<String>> {
    let ids: Vec<String> = match mb {
        Mailbox::Role(Role::All) => folders.iter().map(|f| f.id.clone()).collect(),
        Mailbox::Role(r @ (Role::Important | Role::Snoozed)) => {
            return Err(Unsupported::Operator(if *r == Role::Important { "in:important" } else { "in:snoozed" }));
        }
        Mailbox::Role(r) => folders.iter().filter(|f| f.role == r.engine_role()).map(|f| f.id.clone()).collect(),
        Mailbox::Name(n) => {
            let n = n.to_lowercase();
            folders
                .iter()
                .filter(|f| {
                    let p = f.path.to_lowercase();
                    f.role.eq_ignore_ascii_case(&n) || p == n || p.ends_with(&format!("/{n}")) || p.ends_with(&format!(".{n}"))
                })
                .map(|f| f.id.clone())
                .collect()
        }
    };
    if ids.is_empty() {
        let name = match mb {
            Mailbox::Role(r) => r.engine_role().to_string(),
            Mailbox::Name(n) => n.clone(),
        };
        return Err(Unsupported::NoSuchMailbox(name));
    }
    Ok(ids)
}

/// Microsoft 365 (IMAP): the query as a criteria tree; a top-level `in:` picks the folders.
pub fn plan_imap(q: &Query, ctx: &Ctx, folders: &[FolderInfo]) -> R<Plan> {
    let Some(root) = &q.root else { return Err(Unsupported::Empty) };
    let children: Vec<&Node> = match root {
        Node::And(c) => c.iter().collect(),
        n => vec![n],
    };
    let mut scope: Option<Vec<String>> = None;
    let mut rest = Vec::new();
    for c in children {
        match c {
            Node::Term(Term::In(mb)) if *mb != Mailbox::Role(Role::Starred) => {
                let ids = folders_for(mb, folders)?;
                scope = Some(match scope {
                    None => ids,
                    Some(prev) => {
                        let keep: HashSet<&String> = ids.iter().collect();
                        let both: Vec<String> = prev.into_iter().filter(|i| keep.contains(i)).collect();
                        if both.is_empty() {
                            return Err(Unsupported::Empty);
                        }
                        both
                    }
                });
            }
            other => rest.push(imap_node(other, ctx)?),
        }
    }
    let criteria = match rest.len() {
        0 => json!(["all"]),
        1 => rest.pop().unwrap(),
        _ => {
            let mut v = vec![json!("and")];
            v.extend(rest);
            Value::Array(v)
        }
    };
    if criteria == json!(["all"]) && scope.is_none() {
        return Err(Unsupported::Empty);
    }
    Ok(Plan { criteria: Some(criteria), gmail_raw: None, folder_ids: scope })
}

pub fn plan_for(provider: Provider, q: &Query, ctx: &Ctx, folders: &[FolderInfo]) -> R<Plan> {
    match provider {
        Provider::Google => plan_gmail(q, ctx, folders),
        Provider::Microsoft | Provider::Imap => plan_imap(q, ctx, folders),
    }
}

// ── State of the current server search ──

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum RemoteState {
    /// Asking the server.
    Searching,
    /// Matches known; downloading the newest ones.
    Fetching,
    Done,
    Failed,
    /// The query can't be expressed for this account (see `detail`).
    Unsupported,
    /// The account's engine isn't running (offline, signed out, starting).
    NotRunning,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountRemote {
    pub account_id: String,
    pub state: RemoteState,
    pub detail: Option<String>,
    /// Threads the server matched (local and not-yet-local alike).
    pub matched: u32,
    #[serde(skip)]
    ids: Vec<String>,
}

/// Payload of `search_remote_*` and the `search:remote` event.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteStatus {
    pub search_id: String,
    pub query: String,
    /// Bumps on every change (the UI re-reads results when it moves).
    pub rev: u64,
    /// No account is still searching or fetching.
    pub done: bool,
    pub accounts: Vec<AccountRemote>,
}

struct Current {
    search_id: String,
    query: String,
    rev: u64,
    accounts: BTreeMap<String, AccountRemote>,
}

impl Current {
    fn status(&self) -> RemoteStatus {
        RemoteStatus {
            search_id: self.search_id.clone(),
            query: self.query.clone(),
            rev: self.rev,
            done: self.accounts.values().all(|a| !matches!(a.state, RemoteState::Searching | RemoteState::Fetching)),
            accounts: self.accounts.values().cloned().collect(),
        }
    }
}

/// Engine error key / text → what the search bar shows.
pub fn error_message(e: &str) -> String {
    match e {
        "engine-exited" => "Stopped before it finished".into(),
        "ErrorAuthentication" | "ErrorGmailIMAPNotEnabled" | "ErrorInvalidAccount" => "Sign in again to search the server".into(),
        "ErrorConnection" | "ErrorTLSNotAvailable" | "ErrorCertificate" => "Can’t reach the server".into(),
        e if e.contains("non-ASCII") => "This server only searches plain (ASCII) text".into(),
        _ => "The server search failed".into(),
    }
}

/// The engine side of a server search (the `Supervisor` in the app, a fake in tests).
pub trait RemoteEngine {
    fn running(&self, account_id: &str) -> bool;
    fn send(&self, account_id: &str, packet: &OutPacket) -> Result<()>;
}

impl RemoteEngine for crate::engine::Supervisor {
    fn running(&self, account_id: &str) -> bool {
        self.is_running(account_id)
    }
    fn send(&self, account_id: &str, packet: &OutPacket) -> Result<()> {
        crate::engine::Supervisor::send(self, account_id, packet)
    }
}

#[derive(Default)]
pub struct RemoteSearches {
    current: Mutex<Option<Current>>,
    /// Serialises `start` / `cancel`, so two calls can't interleave their cancel-then-replace
    /// steps (one search left running and unreferenced).
    ops: Mutex<()>,
    seq: AtomicU64,
    rev: AtomicU64,
}

/// An account whose last attempt can be retried by asking again with the same text.
fn retryable(a: &AccountRemote) -> bool {
    matches!(a.state, RemoteState::Failed | RemoteState::NotRunning)
}

impl RemoteSearches {
    fn next_rev(&self) -> u64 {
        self.rev.fetch_add(1, Ordering::SeqCst) + 1
    }

    /// Starts a server search for `query` on every account (`(id, provider)`), replacing any
    /// other. The same query again returns the current search, unless an account of it failed
    /// or was not running: then it is asked again (retry). `folders` reads an account's
    /// folders from the mail DB.
    pub fn start(
        &self,
        query: &str,
        accounts: &[(String, Provider)],
        folders: &dyn Fn(&str) -> Vec<FolderInfo>,
        engine: &dyn RemoteEngine,
        ctx: &Ctx,
    ) -> Option<RemoteStatus> {
        let _ops = self.ops.lock();
        let q = query.trim();
        if q.is_empty() {
            self.cancel_current(engine, None);
            return None;
        }
        if let Some(c) = self.current.lock().as_ref().filter(|c| c.query == q && !c.accounts.values().any(retryable)) {
            return Some(c.status());
        }
        self.cancel_current(engine, None);
        let parsed = super::parse(q);
        let search_id = format!("pg-search-{}", self.seq.fetch_add(1, Ordering::SeqCst) + 1);
        let mut out = BTreeMap::new();
        let mut to_send = Vec::new();
        for (id, provider) in accounts {
            let mut st = AccountRemote { account_id: id.clone(), state: RemoteState::Searching, detail: None, matched: 0, ids: Vec::new() };
            if !engine.running(id) {
                st.state = RemoteState::NotRunning;
            } else {
                match plan_for(*provider, &parsed, ctx, &folders(id)) {
                    Err(u) => {
                        st.state = RemoteState::Unsupported;
                        st.detail = Some(u.message());
                    }
                    Ok(plan) => to_send.push((
                        id.clone(),
                        OutPacket::SearchRemote(SearchRemote {
                            search_id: search_id.clone(),
                            criteria: plan.criteria,
                            gmail_raw: plan.gmail_raw,
                            folder_ids: plan.folder_ids,
                            limit: RESULT_LIMIT,
                            fetch_limit: FETCH_LIMIT,
                            ingest_limit: INGEST_LIMIT,
                        }),
                    )),
                }
            }
            out.insert(id.clone(), st);
        }
        // Registered before sending, so a fast answer finds its search.
        {
            let mut cur = self.current.lock();
            *cur = Some(Current { search_id: search_id.clone(), query: q.to_string(), rev: self.next_rev(), accounts: out });
        }
        for (id, packet) in to_send {
            if let Err(e) = engine.send(&id, &packet) {
                log::warn!("search-remote to {id} not sent: {e}");
                let mut cur = self.current.lock();
                if let Some(a) = cur.as_mut().and_then(|c| c.accounts.get_mut(&id)) {
                    a.state = RemoteState::NotRunning;
                }
            }
        }
        let mut cur = self.current.lock();
        let c = cur.as_mut()?;
        // Taken under the lock, so revisions only grow (an engine result may be applied
        // between the sends above and here).
        c.rev = self.next_rev();
        Some(c.status())
    }

    /// Cancels the current server search (search closed). With `query`, only when the current
    /// search is for that text: a late cancel for text the user has left must not stop the
    /// search that replaced it.
    pub fn cancel(&self, engine: &dyn RemoteEngine, query: Option<&str>) {
        let _ops = self.ops.lock();
        self.cancel_current(engine, query);
    }

    fn cancel_current(&self, engine: &dyn RemoteEngine, query: Option<&str>) {
        let taken = {
            let mut cur = self.current.lock();
            match (cur.as_ref(), query) {
                (Some(c), Some(q)) if c.query != q.trim() => None,
                _ => cur.take(),
            }
        };
        let Some(c) = taken else { return };
        for (id, a) in &c.accounts {
            if matches!(a.state, RemoteState::Searching | RemoteState::Fetching) {
                let _ = engine.send(id, &OutPacket::SearchRemoteCancel { search_id: c.search_id.clone() });
            }
        }
    }

    /// Applies one engine result. Returns the new status when it belonged to the current search.
    /// A result with an empty id is an engine exit: it ends that account's search.
    pub fn on_result(&self, r: SearchResult) -> Option<RemoteStatus> {
        let mut cur = self.current.lock();
        let c = cur.as_mut()?;
        if !r.id.is_empty() && r.id != c.search_id {
            return None;
        }
        let a = c.accounts.get_mut(&r.account_id)?;
        if r.id.is_empty() && !matches!(a.state, RemoteState::Searching | RemoteState::Fetching) {
            return None;
        }
        if let Some(e) = &r.error {
            a.state = RemoteState::Failed;
            a.detail = Some(error_message(e));
        } else {
            // Each result carries the whole list so far.
            a.ids = r.thread_ids;
            a.matched = a.ids.len() as u32;
            a.state = if r.done {
                RemoteState::Done
            } else if r.phase.as_deref() == Some("fetching") {
                RemoteState::Fetching
            } else {
                RemoteState::Searching
            };
            a.detail = if r.done && !r.errors.is_empty() { Some("Some folders couldn’t be searched".into()) } else { None };
        }
        c.rev = self.next_rev();
        Some(c.status())
    }

    pub fn status(&self) -> Option<RemoteStatus> {
        self.current.lock().as_ref().map(Current::status)
    }

    /// The current search's thread ids for `query` (all accounts) and its revision.
    pub fn ids_for(&self, query: &str) -> Option<(u64, Vec<String>)> {
        let cur = self.current.lock();
        let c = cur.as_ref().filter(|c| c.query == query.trim())?;
        let mut seen = HashSet::new();
        let ids = c.accounts.values().flat_map(|a| a.ids.iter()).filter(|i| seen.insert(i.as_str())).cloned().collect();
        Some((c.rev, ids))
    }
}

/// Tz-independent test helper: a `Ctx` at `now` in UTC.
#[cfg(test)]
pub fn utc_ctx(now: i64) -> Ctx {
    Ctx { now, tz: Tz::Utc }
}

#[cfg(test)]
#[path = "remote_tests.rs"]
mod tests;
