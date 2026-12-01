//! The three read paths the M1 UI needs: sidebar, thread list, thread view.
//!
//! ## Thread list strategy
//!
//! A view (unified role or single mailbox) is resolved to a *plan* (category ids, starred,
//! drafts, all). The first request for a view at a given `PRAGMA data_version` builds an
//! **order snapshot**: the full ordered list of `(threadId, sortTs)` for that view, read from
//! covering indexes only (`ThreadListCategoryIndex` / `ThreadListCategorySentIndex`, or the
//! `(value, id)` index for small categories). Every page is then a slice of the snapshot plus
//! primary-key lookups for just the visible rows, so deep offsets cost the same as offset 0
//! and `total` is exact and free. The snapshot is rebuilt when the engine commits anything
//! (data_version changes). See docs/m1-design.md "W3 notes" for the measurements.

use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use std::sync::Arc;

use anyhow::Result;
use rusqlite::types::{Value, ValueRef};
use rusqlite::{Connection, Row, params};
use serde::Deserialize;

use super::Db;
use super::sanitize;
use crate::types::{FileRef, Mailbox, MessageView, Participant, ThreadDetail, ThreadPage, ThreadRow, View};

pub const MAX_PAGE: u32 = 1000;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum ViewKey {
    Role(String),
    Mailbox(String),
    /// Split snapshots are cached by the split source, never in `Db::snapshots`.
    Split(String),
}

impl From<&View> for ViewKey {
    fn from(v: &View) -> Self {
        match v {
            View::Role { role } => ViewKey::Role(role.clone()),
            View::Mailbox { id } => ViewKey::Mailbox(id.clone()),
            View::Split { id } => ViewKey::Split(id.clone()),
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum Plan {
    Empty,
    /// ThreadCategory rows for these category ids.
    Categories { ids: Vec<String>, sent_order: bool, in_all_mail: bool, dedupe: bool },
    /// Every thread with inAllMail = 1, all accounts.
    All,
    /// Thread.starred = 1 AND inAllMail = 1 (see W3 notes on starred counts > 1).
    Starred,
    /// Threads holding a draft message (Message.draft = 1), by draft date.
    Drafts,
}

/// Unix seconds from a DATETIME column the engine binds as a double.
fn ts(row: &Row, idx: usize) -> rusqlite::Result<i64> {
    Ok(match row.get_ref(idx)? {
        ValueRef::Integer(i) => i,
        ValueRef::Real(f) => f as i64,
        ValueRef::Text(t) => std::str::from_utf8(t).ok().and_then(|s| s.parse::<f64>().ok()).unwrap_or(0.0) as i64,
        _ => 0,
    })
}

fn rarray(ids: &[String]) -> Rc<Vec<Value>> {
    Rc::new(ids.iter().map(|s| Value::Text(s.clone())).collect())
}

// ------------------------------------------------------------------ sidebar

const ROLE_ORDER: &[&str] =
    &["inbox", "starred", "snoozed", "sent", "drafts", "all", "archive", "important", "spam", "trash"];

fn role_rank(role: Option<&str>) -> usize {
    role.and_then(|r| ROLE_ORDER.iter().position(|x| *x == r)).unwrap_or(ROLE_ORDER.len())
}

fn role_title(role: &str) -> Option<&'static str> {
    Some(match role {
        "inbox" => "Inbox",
        "starred" => "Starred",
        "snoozed" => "Snoozed",
        "sent" => "Sent",
        "drafts" => "Drafts",
        "all" => "All Mail",
        "archive" => "Archive",
        "important" => "Important",
        "spam" => "Spam",
        "trash" => "Trash",
        _ => return None,
    })
}

pub fn mailboxes_list(conn: &Connection) -> Result<Vec<Mailbox>> {
    let mut stmt = conn.prepare_cached(
        "SELECT F.id, F.accountId, F.path, F.role, 'folder', IFNULL(C.unread, 0), IFNULL(C.total, 0)
           FROM Folder AS F LEFT JOIN ThreadCounts AS C ON C.categoryId = F.id
         UNION ALL
         SELECT L.id, L.accountId, L.path, L.role, 'label', IFNULL(C.unread, 0), IFNULL(C.total, 0)
           FROM Label AS L LEFT JOIN ThreadCounts AS C ON C.categoryId = L.id",
    )?;
    let mut out: Vec<Mailbox> = stmt
        .query_map([], |r| {
            let path: String = r.get::<_, Option<String>>(2)?.unwrap_or_default();
            let role: Option<String> = r.get::<_, Option<String>>(3)?.filter(|s| !s.is_empty());
            let name = role
                .as_deref()
                .and_then(role_title)
                .map(str::to_string)
                .unwrap_or_else(|| path.rsplit('/').next().unwrap_or(&path).to_string());
            Ok(Mailbox {
                id: r.get(0)?,
                account_id: r.get::<_, Option<String>>(1)?.unwrap_or_default(),
                name,
                path,
                role,
                kind: r.get(4)?,
                unread: r.get::<_, i64>(5)?.max(0) as u32,
                total: r.get::<_, i64>(6)?.max(0) as u32,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;
    out.sort_by(|a, b| {
        role_rank(a.role.as_deref())
            .cmp(&role_rank(b.role.as_deref()))
            .then_with(|| a.path.to_lowercase().cmp(&b.path.to_lowercase()))
            .then_with(|| a.account_id.cmp(&b.account_id))
    });
    Ok(out)
}

// ------------------------------------------------------------------ thread list

/// (id, accountId) of every Folder/Label with this role.
fn categories_for_role(conn: &Connection, role: &str) -> Result<Vec<(String, String)>> {
    let mut stmt = conn.prepare_cached(
        "SELECT id, accountId FROM Folder WHERE role = ?1 UNION ALL SELECT id, accountId FROM Label WHERE role = ?1",
    )?;
    let rows = stmt.query_map([role], |r| Ok((r.get(0)?, r.get::<_, Option<String>>(1)?.unwrap_or_default())))?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

fn category_role(conn: &Connection, id: &str) -> Result<Option<String>> {
    let mut stmt = conn.prepare_cached(
        "SELECT IFNULL(role, '') FROM Folder WHERE id = ?1 UNION ALL SELECT IFNULL(role, '') FROM Label WHERE id = ?1",
    )?;
    let mut rows = stmt.query([id])?;
    Ok(match rows.next()? {
        Some(r) => Some(r.get(0)?),
        None => None,
    })
}

pub fn plan_for(conn: &Connection, view: &View) -> Result<Plan> {
    Ok(match view {
        View::Role { role } => match role.as_str() {
            "all" => Plan::All,
            "starred" => Plan::Starred,
            "drafts" => Plan::Drafts,
            other => {
                let cats = categories_for_role(conn, other)?;
                if cats.is_empty() {
                    Plan::Empty
                } else {
                    let accounts: HashSet<&str> = cats.iter().map(|c| c.1.as_str()).collect();
                    Plan::Categories {
                        dedupe: accounts.len() < cats.len(),
                        ids: cats.into_iter().map(|c| c.0).collect(),
                        sent_order: other == "sent",
                        in_all_mail: !matches!(other, "spam" | "trash"),
                    }
                }
            }
        },
        View::Mailbox { id } => match category_role(conn, id)? {
            None => Plan::Empty,
            Some(role) => Plan::Categories {
                ids: vec![id.clone()],
                sent_order: role == "sent",
                in_all_mail: !matches!(role.as_str(), "spam" | "trash"),
                dedupe: false,
            },
        },
        // Split membership comes from the split source (`Db::snapshot_for`), not a plan.
        View::Split { .. } => Plan::Empty,
    })
}

/// Below this fraction of ThreadCategory rows, a category is read through its
/// `(value, id)` index and sorted; above it, the ordered covering index is scanned.
const SMALL_CATEGORY_DIVISOR: i64 = 20;

fn category_size(conn: &Connection, ids: &[String]) -> Result<i64> {
    let mut stmt = conn.prepare_cached("SELECT IFNULL(SUM(total), 0) FROM ThreadCounts WHERE categoryId IN rarray(?1)")?;
    Ok(stmt.query_row([rarray(ids)], |r| r.get(0))?)
}

/// The SQL each plan uses for its order snapshot. Exposed for EXPLAIN QUERY PLAN tests.
///
/// The big-category / all queries order by the timestamp only, so SQLite streams the
/// covering index without a sort; ties keep the index's own (value, …, id) order, which is
/// stable between rebuilds.
pub fn snapshot_sql(plan: &Plan, small: bool) -> &'static str {
    match plan {
        Plan::Empty => "SELECT NULL, 0 WHERE 0",
        Plan::Categories { sent_order: false, .. } if small => {
            "SELECT id, lastMessageReceivedTimestamp FROM ThreadCategory INDEXED BY ThreadCategory_val_id
              WHERE value IN rarray(?1) AND inAllMail >= ?2
              ORDER BY lastMessageReceivedTimestamp DESC, value ASC, id ASC"
        }
        Plan::Categories { sent_order: false, .. } => {
            "SELECT id, lastMessageReceivedTimestamp FROM ThreadCategory INDEXED BY ThreadListCategoryIndex
              WHERE value IN rarray(?1) AND inAllMail >= ?2
              ORDER BY lastMessageReceivedTimestamp DESC"
        }
        Plan::Categories { sent_order: true, .. } if small => {
            "SELECT id, lastMessageSentTimestamp FROM ThreadCategory INDEXED BY ThreadCategory_val_id
              WHERE value IN rarray(?1) AND inAllMail >= ?2
              ORDER BY lastMessageSentTimestamp DESC, value ASC, id ASC"
        }
        Plan::Categories { sent_order: true, .. } => {
            "SELECT id, lastMessageSentTimestamp FROM ThreadCategory INDEXED BY ThreadListCategorySentIndex
              WHERE value IN rarray(?1) AND inAllMail >= ?2
              ORDER BY lastMessageSentTimestamp DESC"
        }
        Plan::All => {
            "SELECT id, lastMessageReceivedTimestamp FROM ThreadCategory INDEXED BY ThreadListCategoryIndex
              WHERE inAllMail = 1
              ORDER BY lastMessageReceivedTimestamp DESC"
        }
        // rowid, not id: the partial index covers (lmrt, rowid), so no table lookups.
        Plan::Starred => {
            "SELECT rowid, lastMessageReceivedTimestamp FROM Thread INDEXED BY ThreadUnifiedStarredIndex
              WHERE starred = 1 AND inAllMail = 1
              ORDER BY lastMessageReceivedTimestamp DESC"
        }
        Plan::Drafts => {
            "SELECT threadId, MAX(date) AS d FROM Message INDEXED BY MessageListUnifiedDraftIndex
              WHERE draft = 1 AND id NOT LIKE 'deleted-%' AND threadId IS NOT NULL
              GROUP BY threadId ORDER BY d DESC, threadId DESC"
        }
    }
}

/// Ordered thread keys of one view. Ids live in one arena string (no per-row allocation).
#[derive(Default)]
pub struct Snapshot {
    pub version: i64,
    arena: String,
    /// End offset of each id in `arena` (Ids mode).
    ends: Vec<u32>,
    /// Thread rowids (Rowids mode, used by the starred view).
    rowids: Vec<i64>,
    ts: Vec<i64>,
}

/// Keys of one page, ready for `hydrate`.
pub enum PageKeys<'a> {
    Ids(Vec<&'a str>),
    Rowids(&'a [i64]),
}

impl Snapshot {
    pub fn len(&self) -> usize {
        self.ts.len()
    }

    fn id(&self, i: usize) -> &str {
        let start = if i == 0 { 0 } else { self.ends[i - 1] as usize };
        &self.arena[start..self.ends[i] as usize]
    }

    fn push_id(&mut self, id: &str, ts: i64, dedupe: bool) {
        if dedupe {
            // Rows of one thread share its timestamp, so duplicates sit in the same run.
            let mut i = self.ts.len();
            while i > 0 && self.ts[i - 1] == ts {
                i -= 1;
                if self.id(i) == id {
                    return;
                }
            }
        }
        self.arena.push_str(id);
        self.ends.push(self.arena.len() as u32);
        self.ts.push(ts);
    }

    pub fn page(&self, start: usize, end: usize) -> (PageKeys<'_>, &[i64]) {
        let keys = if self.rowids.is_empty() && !self.ends.is_empty() {
            PageKeys::Ids((start..end).map(|i| self.id(i)).collect())
        } else {
            PageKeys::Rowids(&self.rowids[start.min(self.rowids.len())..end.min(self.rowids.len())])
        };
        (keys, &self.ts[start..end])
    }

    pub fn empty(version: i64) -> Snapshot {
        Snapshot { version, ..Default::default() }
    }

    /// Thread id at `i` (id-mode snapshots: every view except starred). Used by splits.
    pub fn id_at(&self, i: usize) -> Option<&str> {
        (self.rowids.is_empty() && i < self.ends.len()).then(|| self.id(i))
    }

    /// A new id-mode snapshot holding the rows at `positions` (ascending), in that order.
    pub fn subset(&self, positions: &[u32], version: i64) -> Snapshot {
        let mut out = Snapshot { version, ..Default::default() };
        out.ends.reserve(positions.len());
        out.ts.reserve(positions.len());
        for &p in positions {
            if let Some(id) = self.id_at(p as usize) {
                out.arena.push_str(id);
                out.ends.push(out.arena.len() as u32);
                out.ts.push(self.ts[p as usize]);
            }
        }
        out
    }
}

/// `Some(true)` for the unified inbox, `Some(false)` for one account's inbox mailbox.
fn inbox_view_kind(conn: &Connection, view: &View) -> Result<Option<bool>> {
    Ok(match view {
        View::Role { role } if role == "inbox" => Some(true),
        View::Mailbox { id } if category_role(conn, id)?.as_deref() == Some("inbox") => Some(false),
        _ => None,
    })
}

impl Snapshot {
    /// Inbox order with pins applied: a pinned thread sorts at `max(own, pin)` (stable for
    /// everything else); with `inject`, pins flagged `inject` that are absent are added.
    pub fn with_pins(self, pins: &HashMap<String, super::InboxPin>, inject: bool) -> Snapshot {
        if !self.rowids.is_empty() {
            return self;
        }
        let mut seen: HashSet<&str> = HashSet::new();
        let mut rows: Vec<(i64, &str)> = (0..self.len())
            .map(|i| {
                let id = self.id(i);
                let ts = match pins.get(id) {
                    Some(p) => {
                        seen.insert(id);
                        p.sort_ts.max(self.ts[i])
                    }
                    None => self.ts[i],
                };
                (ts, id)
            })
            .collect();
        if seen.is_empty() && !(inject && pins.values().any(|p| p.inject)) {
            return self;
        }
        if inject {
            for (id, p) in pins {
                if p.inject && !seen.contains(id.as_str()) {
                    rows.push((p.sort_ts, id.as_str()));
                }
            }
        }
        rows.sort_by(|a, b| b.0.cmp(&a.0));
        let mut out = Snapshot { version: self.version, ..Default::default() };
        for (ts, id) in rows {
            out.arena.push_str(id);
            out.ends.push(out.arena.len() as u32);
            out.ts.push(ts);
        }
        out
    }
}

fn read_ids(stmt: &mut rusqlite::CachedStatement<'_>, params: impl rusqlite::Params, dedupe: bool) -> Result<Snapshot> {
    let mut snap = Snapshot::default();
    let mut rows = stmt.query(params)?;
    while let Some(r) = rows.next()? {
        let ValueRef::Text(id) = r.get_ref(0)? else { continue };
        let id = std::str::from_utf8(id)?;
        snap.push_id(id, ts(r, 1)?, dedupe);
    }
    Ok(snap)
}

pub fn build_snapshot(conn: &Connection, plan: &Plan) -> Result<Snapshot> {
    Ok(match plan {
        Plan::Empty => Snapshot::default(),
        Plan::Categories { ids, in_all_mail, dedupe, .. } => {
            let size = category_size(conn, ids)?;
            let rows_total: i64 =
                conn.prepare_cached("SELECT IFNULL(MAX(rowid), 0) FROM ThreadCategory")?.query_row([], |r| r.get(0))?;
            let small = size * SMALL_CATEGORY_DIVISOR < rows_total;
            let mut stmt = conn.prepare_cached(snapshot_sql(plan, small))?;
            read_ids(&mut stmt, params![rarray(ids), *in_all_mail as i64], *dedupe)?
        }
        Plan::All => read_ids(&mut conn.prepare_cached(snapshot_sql(plan, false))?, [], true)?,
        Plan::Drafts => read_ids(&mut conn.prepare_cached(snapshot_sql(plan, false))?, [], false)?,
        Plan::Starred => {
            let mut snap = Snapshot::default();
            let mut stmt = conn.prepare_cached(snapshot_sql(plan, false))?;
            let mut rows = stmt.query([])?;
            while let Some(r) = rows.next()? {
                snap.rowids.push(r.get(0)?);
                snap.ts.push(ts(r, 1)?);
            }
            snap
        }
    })
}

#[derive(Deserialize, Default)]
struct ContactJson {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    email: Option<String>,
}

struct MsgSummary {
    date: i64,
    draft: bool,
    from: Vec<Participant>,
    to: Vec<Participant>,
    snippet: Option<String>,
}

fn is_me(me: &[String], p: &Participant) -> bool {
    me.iter().any(|m| m.eq_ignore_ascii_case(&p.email))
}

/// Up to 3 participants: latest distinct senders first, skipping the user; if the user
/// sent everything, the latest message's recipients; finally the user.
fn pick_participants(msgs: &[MsgSummary], me: &[String]) -> Vec<Participant> {
    let mut out: Vec<Participant> = Vec::new();
    let mut seen = HashSet::new();
    for m in msgs.iter().rev() {
        for p in &m.from {
            if !is_me(me, p) && seen.insert(p.email.to_lowercase()) {
                out.push(p.clone());
            }
        }
        if out.len() >= 3 {
            break;
        }
    }
    if out.is_empty()
        && let Some(m) = msgs.iter().rev().find(|m| !m.draft).or(msgs.last())
    {
        out.extend(m.to.iter().filter(|p| !is_me(me, p)).cloned());
        if out.is_empty() {
            out.extend(m.from.iter().cloned());
        }
    }
    out.truncate(3);
    out
}

fn thread_row(r: &Row) -> rusqlite::Result<ThreadRow> {
    Ok(ThreadRow {
        id: r.get(1)?,
        account_id: r.get::<_, Option<String>>(2)?.unwrap_or_default(),
        subject: r.get::<_, Option<String>>(3)?.unwrap_or_default(),
        snippet: String::new(),
        participants: Vec::new(),
        message_count: 0,
        unread: r.get::<_, Option<f64>>(4)?.unwrap_or(0.0) > 0.0,
        starred: r.get::<_, Option<f64>>(5)?.unwrap_or(0.0) > 0.0,
        has_attachments: r.get::<_, Option<f64>>(6)?.unwrap_or(0.0) > 0.0,
        last_message_at: 0,
        category_ids: Vec::new(),
        server: false,
    })
}

pub const HYDRATE_BY_ID_SQL: &str =
    "SELECT rowid, id, accountId, subject, unread, starred, hasAttachments FROM Thread WHERE id IN rarray(?1)";
pub const HYDRATE_BY_ROWID_SQL: &str =
    "SELECT rowid, id, accountId, subject, unread, starred, hasAttachments FROM Thread WHERE rowid IN rarray(?1)";
/// Folder/label ids per thread (ThreadCategory primary key is (id, value)).
pub const HYDRATE_CATEGORIES_SQL: &str = "SELECT id, value FROM ThreadCategory WHERE id IN rarray(?1)";
pub const HYDRATE_MESSAGES_SQL: &str =
    "SELECT threadId, id, date, draft, json_extract(data, '$.from', '$.to', '$.snippet')
       FROM Message WHERE threadId IN rarray(?1) ORDER BY threadId, date";

/// Thread rows for one page of keys, in key order. `sort_ts[i]` becomes `last_message_at`.
pub fn hydrate(conn: &Connection, keys: PageKeys<'_>, sort_ts: &[i64], me: &[String]) -> Result<Vec<ThreadRow>> {
    // 1. Thread rows by primary key (id) or rowid, put back in snapshot order.
    let ordered = thread_rows_in_order(conn, keys, sort_ts.len())?;
    if ordered.is_empty() {
        return Ok(Vec::new());
    }
    hydrate_rest(conn, ordered, sort_ts, me)
}

/// ACT-4 select all: the rows of a page of keys with only what an action needs (id, account,
/// unread / starred, attachments flag, category ids); no subject, senders or snippet.
pub fn hydrate_refs(conn: &Connection, keys: PageKeys<'_>, sort_ts: &[i64]) -> Result<Vec<ThreadRow>> {
    let ordered = thread_rows_in_order(conn, keys, sort_ts.len())?;
    let mut cats = category_ids(conn, &ordered)?;
    Ok(ordered
        .into_iter()
        .zip(sort_ts)
        .filter_map(|(row, ts)| {
            let mut row = row?;
            row.subject.clear();
            row.category_ids = cats.remove(&row.id).unwrap_or_default();
            row.last_message_at = *ts;
            Some(row)
        })
        .collect())
}

/// Folder / label ids per thread of `rows`.
fn category_ids(conn: &Connection, rows: &[Option<ThreadRow>]) -> Result<HashMap<String, Vec<String>>> {
    let mut cats: HashMap<String, Vec<String>> = HashMap::with_capacity(rows.len());
    let ids: Vec<Value> = rows.iter().flatten().map(|t| Value::Text(t.id.clone())).collect();
    if ids.is_empty() {
        return Ok(cats);
    }
    let mut stmt = conn.prepare_cached(HYDRATE_CATEGORIES_SQL)?;
    let mut rs = stmt.query([Rc::new(ids)])?;
    while let Some(r) = rs.next()? {
        if let (Some(t), Some(v)) = (r.get::<_, Option<String>>(0)?, r.get::<_, Option<String>>(1)?) {
            cats.entry(t).or_default().push(v);
        }
    }
    Ok(cats)
}

/// Thread table rows for `keys`, in key order (None where a thread has gone).
fn thread_rows_in_order(conn: &Connection, keys: PageKeys<'_>, n: usize) -> Result<Vec<Option<ThreadRow>>> {
    let mut ordered: Vec<Option<ThreadRow>> = Vec::with_capacity(n);
    match keys {
        PageKeys::Ids(ids) => {
            if ids.is_empty() {
                return Ok(Vec::new());
            }
            let pos: HashMap<&str, usize> = ids.iter().enumerate().map(|(i, id)| (*id, i)).collect();
            ordered.resize_with(ids.len(), || None);
            let arr = Rc::new(ids.iter().map(|s| Value::Text(s.to_string())).collect::<Vec<_>>());
            let mut stmt = conn.prepare_cached(HYDRATE_BY_ID_SQL)?;
            let mut rows = stmt.query([arr])?;
            while let Some(r) = rows.next()? {
                let row = thread_row(r)?;
                if let Some(&i) = pos.get(row.id.as_str()) {
                    ordered[i] = Some(row);
                }
            }
        }
        PageKeys::Rowids(rowids) => {
            if rowids.is_empty() {
                return Ok(Vec::new());
            }
            let pos: HashMap<i64, usize> = rowids.iter().enumerate().map(|(i, id)| (*id, i)).collect();
            ordered.resize_with(rowids.len(), || None);
            let arr = Rc::new(rowids.iter().map(|r| Value::Integer(*r)).collect::<Vec<_>>());
            let mut stmt = conn.prepare_cached(HYDRATE_BY_ROWID_SQL)?;
            let mut rows = stmt.query([arr])?;
            while let Some(r) = rows.next()? {
                let rowid: i64 = r.get(0)?;
                if let Some(&i) = pos.get(&rowid) {
                    ordered[i] = Some(thread_row(r)?);
                }
            }
        }
    }
    Ok(ordered)
}

fn hydrate_rest(conn: &Connection, ordered: Vec<Option<ThreadRow>>, sort_ts: &[i64], me: &[String]) -> Result<Vec<ThreadRow>> {
    // 2. Message summaries (count, senders, snippet) for those threads.
    let ids: Vec<Value> = ordered.iter().flatten().map(|t| Value::Text(t.id.clone())).collect();
    let mut msgs: HashMap<String, Vec<MsgSummary>> = HashMap::with_capacity(ids.len());
    let mut stmt = conn.prepare_cached(HYDRATE_MESSAGES_SQL)?;
    let mut rows = stmt.query([Rc::new(ids)])?;
    while let Some(r) = rows.next()? {
        if let ValueRef::Text(id) = r.get_ref(1)?
            && id.starts_with(b"deleted-")
        {
            continue;
        }
        let extracted: Option<String> = r.get(4)?;
        let (from, to, snippet): (Vec<ContactJson>, Vec<ContactJson>, Option<String>) =
            extracted.as_deref().and_then(|s| serde_json::from_str(s).ok()).unwrap_or_default();
        msgs.entry(r.get(0)?).or_default().push(MsgSummary {
            date: ts(r, 2)?,
            draft: r.get::<_, Option<i64>>(3)?.unwrap_or(0) != 0,
            from: to_participants(from),
            to: to_participants(to),
            snippet,
        });
    }

    // 3. Category ids (undo restores a thread's exact prior labels).
    let mut cats = category_ids(conn, &ordered)?;

    let mut out = Vec::with_capacity(ordered.len());
    for (row, sort_ts) in ordered.into_iter().zip(sort_ts) {
        let Some(mut row) = row else { continue };
        row.category_ids = cats.remove(&row.id).unwrap_or_default();
        if let Some(ms) = msgs.get(&row.id) {
            row.message_count = ms.len() as u32;
            row.participants = pick_participants(ms, me);
            // Threads have no snippet: use the latest non-draft message that has one.
            row.snippet = ms
                .iter()
                .rev()
                .filter(|m| !m.draft)
                .chain(ms.iter().rev().filter(|m| m.draft))
                .find_map(|m| m.snippet.as_deref().map(str::trim).filter(|s| !s.is_empty()))
                .map(|s| s.split_whitespace().collect::<Vec<_>>().join(" "))
                .unwrap_or_default();
            if *sort_ts == 0 {
                row.last_message_at = ms.iter().map(|m| m.date).max().unwrap_or(0);
            }
        }
        if *sort_ts != 0 {
            row.last_message_at = *sort_ts;
        }
        out.push(row);
    }
    Ok(out)
}

impl Db {
    /// One page of a view. Returns an empty page while the DB isn't ready.
    pub fn threads_page(&self, view: &View, offset: u32, limit: u32, me: &[String]) -> Result<ThreadPage> {
        let limit = limit.clamp(1, MAX_PAGE) as usize;
        let empty = ThreadPage { total: 0, offset, rows: Vec::new(), server_total: 0 };
        let Some(version) = self.data_version()? else { return Ok(empty) };
        let Some(snap) = self.snapshot_for(view, version)? else { return Ok(empty) };
        let start = (offset as usize).min(snap.len());
        let end = (start + limit).min(snap.len());
        let rows = self
            .with_conn(|c| {
                let (keys, ts) = snap.page(start, end);
                hydrate(c, keys, ts, me)
            })?
            .unwrap_or_default();
        Ok(ThreadPage { total: snap.len() as u32, offset, rows, server_total: 0 })
    }

    /// ACT-4 select all: every thread of `view`, in list order, as light rows (`hydrate_refs`),
    /// read from one snapshot. `total` is the view's row count at that snapshot.
    pub fn thread_refs(&self, view: &View) -> Result<ThreadPage> {
        let empty = ThreadPage { total: 0, offset: 0, rows: Vec::new(), server_total: 0 };
        let Some(version) = self.data_version()? else { return Ok(empty) };
        let Some(snap) = self.snapshot_for(view, version)? else { return Ok(empty) };
        let rows = self
            .with_conn(|c| {
                let mut out = Vec::with_capacity(snap.len());
                let mut start = 0;
                while start < snap.len() {
                    let end = (start + MAX_PAGE as usize).min(snap.len());
                    let (keys, ts) = snap.page(start, end);
                    out.extend(hydrate_refs(c, keys, ts)?);
                    start = end;
                }
                Ok(out)
            })?
            .unwrap_or_default();
        Ok(ThreadPage { total: snap.len() as u32, offset: 0, rows, server_total: 0 })
    }

    /// The order snapshot of `view` at `version` (built and cached on first use). Split
    /// views are delegated to the registered split source. `None` while the DB isn't ready.
    pub fn snapshot_for(&self, view: &View, version: i64) -> Result<Option<Arc<Snapshot>>> {
        if let View::Split { id } = view {
            let src = self.split_source.lock().clone();
            return match src {
                Some(src) => src.split_snapshot(self, id, version),
                None => Ok(Some(Arc::new(Snapshot::empty(version)))),
            };
        }
        let key = ViewKey::from(view);
        if let Some(s) = self.snapshot_get(&key, version) {
            return Ok(Some(s));
        }
        let pins = self.inbox_pins();
        let Some(mut snap) = self.with_conn(|c| {
            let snap = build_snapshot(c, &plan_for(c, view)?)?;
            Ok(match (&pins, inbox_view_kind(c, view)?) {
                (Some(p), Some(unified)) => snap.with_pins(p, unified),
                _ => snap,
            })
        })?
        else {
            return Ok(None);
        };
        snap.version = version;
        let s = Arc::new(snap);
        self.snapshot_put(key, s.clone());
        Ok(Some(s))
    }

    pub fn mailboxes_list(&self) -> Result<Vec<Mailbox>> {
        Ok(self.with_conn(mailboxes_list)?.unwrap_or_default())
    }

    pub fn thread_get(&self, thread_id: &str) -> Result<Option<ThreadDetail>> {
        self.thread_get_with(thread_id, &sanitize::RemotePolicy::default())
    }

    /// READ-3: `policy` decides per message whether remote images are kept for the proxy.
    pub fn thread_get_with(&self, thread_id: &str, policy: &sanitize::RemotePolicy) -> Result<Option<ThreadDetail>> {
        Ok(self.with_conn(|c| thread_get_policy(c, thread_id, policy))?.flatten())
    }
}

// ------------------------------------------------------------------ thread view

#[derive(Deserialize, Default)]
#[serde(default)]
struct FileJson {
    id: String,
    filename: Option<String>,
    size: Option<f64>,
    #[serde(rename = "contentType")]
    content_type: Option<String>,
    #[serde(rename = "contentId")]
    content_id: Option<String>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct MessageJson {
    from: Vec<ContactJson>,
    to: Vec<ContactJson>,
    cc: Vec<ContactJson>,
    date: Option<f64>,
    unread: bool,
    starred: bool,
    draft: bool,
    snippet: Option<String>,
    plaintext: bool,
    files: Vec<FileJson>,
    /// List-Unsubscribe / List-Unsubscribe-Post (engine patch 0005).
    #[serde(rename = "hListUnsub")]
    h_list_unsub: Option<String>,
    #[serde(rename = "hListUnsubPost")]
    h_list_unsub_post: Option<String>,
}

fn to_participants(v: Vec<ContactJson>) -> Vec<Participant> {
    v.into_iter()
        .map(|c| Participant { name: c.name.filter(|n| !n.trim().is_empty()), email: c.email.unwrap_or_default() })
        .collect()
}

pub fn thread_get_policy(conn: &Connection, thread_id: &str, policy: &sanitize::RemotePolicy) -> Result<Option<ThreadDetail>> {
    let mut stmt = conn.prepare_cached("SELECT id, accountId, subject FROM Thread WHERE id = ?1")?;
    let head = stmt
        .query_row([thread_id], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?, r.get::<_, Option<String>>(2)?))
        })
        .map(Some)
        .or_else(|e| if e == rusqlite::Error::QueryReturnedNoRows { Ok(None) } else { Err(e) })?;
    let Some((id, account_id, subject)) = head else { return Ok(None) };

    let mut stmt = conn.prepare_cached(
        "SELECT M.id, M.accountId, M.data, M.date, B.value
           FROM Message AS M LEFT JOIN MessageBody AS B ON B.id = M.id
          WHERE M.threadId = ?1 ORDER BY M.date ASC, M.id ASC",
    )?;
    let mut rows = stmt.query([thread_id])?;
    let mut messages = Vec::new();
    while let Some(r) = rows.next()? {
        let mid: String = r.get(0)?;
        if mid.starts_with("deleted-") {
            continue;
        }
        let data: Option<String> = r.get(2)?;
        let m: MessageJson = data.as_deref().and_then(|d| serde_json::from_str(d).ok()).unwrap_or_default();
        let body: Option<String> = r.get(4)?;
        let reason = policy.reason(&mid, m.from.first().and_then(|c| c.email.as_deref()));
        let opts = sanitize::RenderOpts { load_remote: reason.is_some() };
        let rendered = body.as_deref().map(|b| sanitize::render_body_with(b, m.plaintext, opts));
        let unsubscribe = m
            .h_list_unsub
            .as_deref()
            .and_then(|h| crate::reading::unsub::pick(h, m.h_list_unsub_post.as_deref()));
        let reading = crate::types::MessageReading {
            remote_loaded: rendered.as_ref().is_some_and(|s| s.remote_loaded),
            remote_reason: reason.filter(|_| rendered.as_ref().is_some_and(|s| s.remote_loaded)).map(str::to_string),
            trackers_blocked: rendered.as_ref().map_or(0, |s| s.trackers_blocked),
            unsubscribe,
            // READ-7: filled by `reading::Reading::attach_invites` (it reads the .ics from disk).
            invite: None,
        };
        messages.push(MessageView {
            id: mid,
            account_id: r.get::<_, Option<String>>(1)?.unwrap_or_default(),
            from: to_participants(m.from),
            to: to_participants(m.to),
            cc: to_participants(m.cc),
            date: m.date.map(|d| d as i64).unwrap_or(ts(r, 3)?),
            unread: m.unread,
            starred: m.starred,
            draft: m.draft,
            snippet: m.snippet.unwrap_or_default(),
            has_remote_content: rendered.as_ref().is_some_and(|s| s.has_remote_content),
            body_html: rendered.map(|s| s.html),
            files: m
                .files
                .into_iter()
                .map(|f| FileRef {
                    id: f.id,
                    filename: f.filename.unwrap_or_default(),
                    size: f.size.unwrap_or(0.0).max(0.0) as u64,
                    content_type: f.content_type.unwrap_or_else(|| "application/octet-stream".into()),
                    content_id: f.content_id,
                })
                .collect(),
            reading,
        });
    }
    Ok(Some(ThreadDetail {
        id,
        account_id: account_id.unwrap_or_default(),
        subject: subject.unwrap_or_default(),
        messages,
    }))
}
