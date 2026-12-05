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
use serde::{Deserialize, Serialize};

use super::Db;
use super::sanitize;
use crate::types::{FileRef, Mailbox, MessageView, Participant, ThreadDetail, ThreadPage, ThreadRow, View};

pub const MAX_PAGE: u32 = 1000;

/// The Think later pile as a view (`View::Role { role: "thinklater" }`, docs/focus-mode.md §5):
/// its threads that are still in an inbox, newest first.
pub const THINK_LATER_ROLE: &str = "thinklater";

pub fn is_think_later(view: &View) -> bool {
    matches!(view, View::Role { role } if role == THINK_LATER_ROLE)
}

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

    /// Sort timestamp of row `i`.
    pub fn ts_at(&self, i: usize) -> Option<i64> {
        self.ts.get(i).copied()
    }

    /// An id-mode snapshot of `rows` (id, sort time), in that order.
    pub fn from_rows<'a>(version: i64, rows: impl IntoIterator<Item = (&'a str, i64)>) -> Snapshot {
        let mut out = Snapshot { version, ..Default::default() };
        for (id, ts) in rows {
            out.arena.push_str(id);
            out.ends.push(out.arena.len() as u32);
            out.ts.push(ts);
        }
        out
    }

    /// Think later: the same order without the `hidden` threads (id-mode only; a snapshot that
    /// holds none of them is returned as it is).
    pub fn without(self, hidden: &HashSet<String>) -> Snapshot {
        if !self.rowids.is_empty() || hidden.is_empty() || !self.ids().any(|id| hidden.contains(id)) {
            return self;
        }
        let keep = (0..self.len()).filter(|&i| !hidden.contains(self.id(i))).map(|i| (self.id(i), self.ts[i]));
        Snapshot::from_rows(self.version, keep)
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
        self.with_pins_and(pins, inject, &[])
    }

    /// `with_pins` for a prefix of the view (the first-page fast path): `outside` are the
    /// pinned threads that are in the view but past the prefix, with their own sort time,
    /// newest first. They sit after every prefix row in the full order, so appending them
    /// before the stable sort reproduces the full snapshot's order for the first
    /// `prefix len - pins` rows.
    pub fn with_pins_and(self, pins: &HashMap<String, super::InboxPin>, inject: bool, outside: &[(String, i64)]) -> Snapshot {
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
        for (id, own) in outside {
            if let Some(p) = pins.get(id)
                && seen.insert(id.as_str())
            {
                rows.push((p.sort_ts.max(*own), id.as_str()));
            }
        }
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

    /// Keep the first `n` rows.
    pub fn truncate(&mut self, n: usize) {
        if n >= self.len() {
            return;
        }
        if self.rowids.is_empty() {
            let end = if n == 0 { 0 } else { self.ends[n - 1] as usize };
            self.arena.truncate(end);
            self.ends.truncate(n);
        } else {
            self.rowids.truncate(n);
        }
        self.ts.truncate(n);
    }

    /// Ids of every row (id-mode snapshots).
    fn ids(&self) -> impl Iterator<Item = &str> {
        (0..self.ends.len()).map(|i| self.id(i))
    }
}

/// Rows of an order query, deduped like the snapshot, stopping after `max` rows. Every
/// keep/drop decision depends only on earlier rows, so a capped read is an exact prefix of
/// the uncapped one. Returns whether the query ran to its end.
fn read_ids(stmt: &mut rusqlite::CachedStatement<'_>, params: impl rusqlite::Params, dedupe: bool, max: usize) -> Result<(Snapshot, bool)> {
    let mut snap = Snapshot::default();
    let mut rows = stmt.query(params)?;
    while let Some(r) = rows.next()? {
        if snap.len() >= max {
            return Ok((snap, false));
        }
        let ValueRef::Text(id) = r.get_ref(0)? else { continue };
        let id = std::str::from_utf8(id)?;
        snap.push_id(id, ts(r, 1)?, dedupe);
    }
    Ok((snap, true))
}

pub fn build_snapshot(conn: &Connection, plan: &Plan) -> Result<Snapshot> {
    Ok(build_prefix(conn, plan, usize::MAX)?.0)
}

/// The first `max` rows of `plan`'s order snapshot (exactly the snapshot's first rows: the
/// same statement, read stops early) and whether that is the whole view.
pub fn build_prefix(conn: &Connection, plan: &Plan, max: usize) -> Result<(Snapshot, bool)> {
    Ok(match plan {
        Plan::Empty => (Snapshot::default(), true),
        Plan::Categories { ids, in_all_mail, dedupe, .. } => {
            let size = category_size(conn, ids)?;
            let rows_total: i64 =
                conn.prepare_cached("SELECT IFNULL(MAX(rowid), 0) FROM ThreadCategory")?.query_row([], |r| r.get(0))?;
            let small = size * SMALL_CATEGORY_DIVISOR < rows_total;
            let mut stmt = conn.prepare_cached(snapshot_sql(plan, small))?;
            read_ids(&mut stmt, params![rarray(ids), *in_all_mail as i64], *dedupe, max)?
        }
        Plan::All => read_ids(&mut conn.prepare_cached(snapshot_sql(plan, false))?, [], true, max)?,
        Plan::Drafts => read_ids(&mut conn.prepare_cached(snapshot_sql(plan, false))?, [], false, max)?,
        Plan::Starred => {
            let mut snap = Snapshot::default();
            let mut stmt = conn.prepare_cached(snapshot_sql(plan, false))?;
            let mut rows = stmt.query([])?;
            let mut done = true;
            while let Some(r) = rows.next()? {
                if snap.len() >= max {
                    done = false;
                    break;
                }
                snap.rowids.push(r.get(0)?);
                snap.ts.push(ts(r, 1)?);
            }
            (snap, done)
        }
    })
}

/// A cheap estimate of a plan's row count, for the fast path's `total` until the snapshot
/// lands and replaces it with the exact count. Exact for starred.
pub fn estimate_total(conn: &Connection, plan: &Plan) -> Result<(u32, bool)> {
    Ok(match plan {
        Plan::Empty => (0, true),
        // ThreadCounts also counts threads that are only in spam/trash (inAllMail = 0).
        Plan::Categories { ids, .. } => (category_size(conn, ids)?.max(0) as u32, false),
        Plan::All => {
            let n: i64 = conn.prepare_cached("SELECT IFNULL(MAX(rowid), 0) FROM Thread")?.query_row([], |r| r.get(0))?;
            (n.max(0) as u32, false)
        }
        Plan::Starred => {
            let n: i64 = conn
                .prepare_cached(
                    "SELECT COUNT(*) FROM Thread INDEXED BY ThreadUnifiedStarredIndex WHERE starred = 1 AND inAllMail = 1",
                )?
                .query_row([], |r| r.get(0))?;
            (n.max(0) as u32, true)
        }
        Plan::Drafts => (0, false),
    })
}

/// Pinned threads (`ids`) that belong to the view of `plan`, with their own sort time,
/// newest first (ties by id). Only category plans carry pins (inbox views).
fn pinned_members(conn: &Connection, plan: &Plan, ids: &[String]) -> Result<Vec<(String, i64)>> {
    let Plan::Categories { ids: cats, sent_order, in_all_mail, .. } = plan else { return Ok(Vec::new()) };
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let sql = if *sent_order {
        "SELECT id, lastMessageSentTimestamp FROM ThreadCategory WHERE id IN rarray(?1) AND value IN rarray(?2) AND inAllMail >= ?3"
    } else {
        "SELECT id, lastMessageReceivedTimestamp FROM ThreadCategory WHERE id IN rarray(?1) AND value IN rarray(?2) AND inAllMail >= ?3"
    };
    let mut stmt = conn.prepare_cached(sql)?;
    let mut rows = stmt.query(params![rarray(ids), rarray(cats), *in_all_mail as i64])?;
    let mut out: Vec<(String, i64)> = Vec::new();
    let mut seen = HashSet::new();
    while let Some(r) = rows.next()? {
        let id: String = r.get(0)?;
        let t = ts(r, 1)?;
        if seen.insert(id.clone()) {
            out.push((id, t));
        }
    }
    out.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    Ok(out)
}

/// The Think later view: the pile's threads that are in an inbox, newest first.
fn pile_snapshot(conn: &Connection, pile: &[String]) -> Result<Snapshot> {
    if pile.is_empty() {
        return Ok(Snapshot::default());
    }
    let plan = plan_for(conn, &View::Role { role: "inbox".into() })?;
    let rows = pinned_members(conn, &plan, pile)?;
    Ok(Snapshot::from_rows(0, rows.iter().map(|(id, ts)| (id.as_str(), *ts))))
}

/// The first rows of a view, read without building its whole order snapshot (B1).
pub struct Prefix {
    /// Exactly the first `len` rows of the view's order snapshot (pins and dedupe applied).
    pub snap: Snapshot,
    /// `snap` is the whole view (it can serve as the snapshot).
    pub complete: bool,
    /// Row count of the view: exact when `total_exact`, else an estimate.
    pub total: u32,
    pub total_exact: bool,
}

/// The first `need` rows of `view` (the B1 first-page fast path). `None` for views without
/// one (drafts: the query groups every draft anyway; splits: `SplitSource::split_head`).
pub fn view_prefix(
    conn: &Connection,
    view: &View,
    need: usize,
    pins: Option<&HashMap<String, super::InboxPin>>,
    hidden: Option<&HashSet<String>>,
) -> Result<Option<Prefix>> {
    if matches!(view, View::Split { .. }) || is_think_later(view) {
        return Ok(None);
    }
    let plan = plan_for(conn, view)?;
    if matches!(plan, Plan::Drafts) {
        return Ok(None);
    }
    let kind = match (pins, hidden) {
        (None, None) => None,
        _ => inbox_view_kind(conn, view)?,
    };
    let Some(unified) = kind else {
        let (snap, complete) = build_prefix(conn, &plan, need)?;
        let (total, total_exact) = if complete { (snap.len() as u32, true) } else { estimate_total(conn, &plan)? };
        return Ok(Some(Prefix { snap, complete, total, total_exact }));
    };
    // Each pin can lift one row from past the prefix above an unpinned prefix row, so read
    // `pins` more rows; pinned threads further down are looked up by id. Each parked (Think
    // later) thread can be one of the rows read, so read that many more and leave them out.
    let extra = hidden.map_or(0, |h| h.len());
    let (snap, complete) = build_prefix(conn, &plan, need.saturating_add(pins.map_or(0, |p| p.len())).saturating_add(extra))?;
    let (mut out, injected) = match pins {
        Some(pins) => {
            let outside = if complete {
                Vec::new()
            } else {
                let in_prefix: HashSet<&str> = snap.ids().collect();
                let rest: Vec<String> = pins.keys().filter(|id| !in_prefix.contains(id.as_str())).cloned().collect();
                pinned_members(conn, &plan, &rest)?
            };
            let grown = snap.len() + outside.len();
            let out = snap.with_pins_and(pins, unified, &outside);
            let injected = out.len().saturating_sub(grown) as u32;
            (out, injected)
        }
        None => (snap, 0),
    };
    if let Some(h) = hidden {
        out = out.without(h);
    }
    let (total, total_exact) = if complete {
        (out.len() as u32, true)
    } else {
        let (t, e) = estimate_total(conn, &plan)?;
        ((t + injected).saturating_sub(extra as u32).max(out.len() as u32), e)
    };
    if !complete {
        out.truncate(need);
    }
    Ok(Some(Prefix { snap: out, complete, total, total_exact }))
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
#[cfg(test)]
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

/// Requests whose last row is within this many rows of the top are served from a direct
/// prefix read (B1) when the view has no snapshot at the current version yet; the full
/// snapshot is then built off the keypress path.
pub const FAST_MAX: usize = 600;

/// `threads_pages` reply (B3): several pages of one view read from one snapshot.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadPages {
    /// Identity of the data the pages were read from (data_version; for splits also the
    /// split configuration). Opaque: compare for equality only.
    pub version: String,
    pub total: u32,
    /// False while `total` is an estimate (first-page fast path before the snapshot lands).
    pub total_exact: bool,
    /// One page per requested offset, in request order. `None`: unchanged since `since`.
    pub pages: Option<Vec<ThreadPage>>,
    /// Set when the view's snapshot should be built in the background (data_version).
    #[serde(skip)]
    pub build_at: Option<i64>,
}

impl Db {
    /// One page of a view, always from the full order snapshot (exact `total`). Returns an
    /// empty page while the DB isn't ready. The UI uses `threads_pages`.
    pub fn threads_page(&self, view: &View, offset: u32, limit: u32, me: &[String]) -> Result<ThreadPage> {
        let limit = limit.clamp(1, MAX_PAGE) as usize;
        let empty = ThreadPage { total: 0, offset, rows: Vec::new(), server_total: 0 };
        let Some(version) = self.data_version()? else { return Ok(empty) };
        let Some(snap) = self.snapshot_for(view, version)? else { return Ok(empty) };
        Ok(self.pages_of(&snap, &[offset], limit, snap.len() as u32, me)?.pop().unwrap_or(empty))
    }

    /// B3: pages at `offsets` (each `limit` rows) of `view`, all read from one snapshot, so a
    /// refresh never mixes versions. With `since` equal to the current version the reply is
    /// "unchanged" (`pages: None`). B1: when the view has no snapshot yet and every page ends
    /// within `FAST_MAX` rows, the rows come from a prefix read and `build_at` asks the caller
    /// to build the snapshot in the background (`build_in_background`).
    pub fn threads_pages(&self, view: &View, offsets: &[u32], limit: u32, me: &[String], since: Option<&str>) -> Result<ThreadPages> {
        let limit = limit.clamp(1, MAX_PAGE) as usize;
        let empty = |version: String| ThreadPages {
            version,
            total: 0,
            total_exact: true,
            pages: Some(offsets.iter().map(|&o| ThreadPage { total: 0, offset: o, rows: Vec::new(), server_total: 0 }).collect()),
            build_at: None,
        };
        let Some(version) = self.data_version()? else { return Ok(empty("0".into())) };
        let key = ViewKey::from(view);
        let (ver, cached) = match view {
            View::Split { id } => {
                let src = self.split_source.lock().clone();
                match src {
                    Some(src) => {
                        let (stamp, cached) = src.split_state(id, version)?;
                        (format!("{version}.{stamp}"), cached)
                    }
                    None => return Ok(empty(version.to_string())),
                }
            }
            _ => (version.to_string(), self.snapshot_get(&key, version)),
        };
        if let (Some(since), Some(s)) = (since, &cached)
            && since == ver
        {
            return Ok(ThreadPages { version: ver, total: s.len() as u32, total_exact: true, pages: None, build_at: None });
        }
        let need = offsets.iter().map(|&o| o as usize + limit).max().unwrap_or(0);
        let mut build_at = None;
        let (snap, total, total_exact) = match cached {
            Some(s) => {
                let n = s.len() as u32;
                (s, n, true)
            }
            None => {
                let fast = if need <= FAST_MAX { self.fast_prefix(view, version, need)? } else { None };
                match fast {
                    Some(p) => {
                        let mut s = p.snap;
                        s.version = version;
                        let s = Arc::new(s);
                        // An earlier version's exact count is a better provisional total than
                        // the estimate (it is off by this commit's delta, not by spam/trash or
                        // an extrapolation); still reported inexact.
                        let total = match (p.total_exact, self.snapshot_len_any(&key)) {
                            (false, Some(n)) => n.max(s.len() as u32),
                            _ => p.total,
                        };
                        if p.complete && !matches!(view, View::Split { .. }) {
                            self.snapshot_put(key, s.clone());
                        } else {
                            build_at = Some(version);
                        }
                        (s, total, p.total_exact)
                    }
                    None => match self.snapshot_for(view, version)? {
                        Some(s) => {
                            let n = s.len() as u32;
                            (s, n, true)
                        }
                        None => return Ok(empty(ver)),
                    },
                }
            }
        };
        let pages = self.pages_of(&snap, offsets, limit, total, me)?;
        Ok(ThreadPages { version: ver, total, total_exact, pages: Some(pages), build_at })
    }

    /// Hydrated pages of `snap` (one pooled connection for all of them).
    fn pages_of(&self, snap: &Snapshot, offsets: &[u32], limit: usize, total: u32, me: &[String]) -> Result<Vec<ThreadPage>> {
        let pages = self.with_conn(|c| {
            offsets
                .iter()
                .map(|&offset| {
                    let start = (offset as usize).min(snap.len());
                    let end = (start + limit).min(snap.len());
                    let (keys, ts) = snap.page(start, end);
                    Ok(ThreadPage { total, offset, rows: hydrate(c, keys, ts, me)?, server_total: 0 })
                })
                .collect::<Result<Vec<_>>>()
        })?;
        Ok(pages.unwrap_or_else(|| {
            offsets.iter().map(|&o| ThreadPage { total, offset: o, rows: Vec::new(), server_total: 0 }).collect()
        }))
    }

    /// The first `need` rows of `view` at `version` without building its snapshot (B1).
    /// `None` when the view has no fast path or the DB isn't ready.
    pub fn fast_prefix(&self, view: &View, version: i64, need: usize) -> Result<Option<Prefix>> {
        if let View::Split { id } = view {
            let src = self.split_source.lock().clone();
            return match src {
                Some(src) => src.split_head(self, id, version, need),
                None => Ok(None),
            };
        }
        if is_think_later(view) {
            return Ok(None);
        }
        let pins = self.inbox_pins();
        let hidden = self.inbox_hidden();
        let p = self.with_conn(|c| view_prefix(c, view, need, pins.as_ref(), hidden.as_ref()))?.flatten();
        Ok(p.map(|mut p| {
            p.snap.version = version;
            p
        }))
    }

    /// Build `view`'s snapshot at `version` on a background thread, unless one is already
    /// being built for it or the DB has moved on (a newer request builds its own).
    pub fn build_in_background(self: &Arc<Self>, view: View, version: i64) {
        let key = ViewKey::from(&view);
        if !self.pending.lock().insert(key.clone()) {
            return;
        }
        let db = self.clone();
        let key2 = key.clone();
        let spawned = std::thread::Builder::new().name("snapshot".into()).spawn(move || {
            super::background_priority();
            let current = matches!(db.data_version(), Ok(Some(v)) if v == version);
            if current && let Err(e) = db.snapshot_for(&view, version) {
                log::warn!("background snapshot {key:?}: {e:#}");
            }
            db.pending.lock().remove(&key);
        });
        if let Err(e) = spawned {
            log::warn!("background snapshot: spawn: {e}");
            self.pending.lock().remove(&key2);
        }
    }

    /// Wait until no background snapshot build is running (tests and benchmarks).
    #[cfg(test)]
    pub fn wait_background(&self) {
        while !self.pending.lock().is_empty() {
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
    }

    /// ACT-4 select all: every thread of `view`, in list order, as light rows (`hydrate_refs`),
    /// read from one snapshot. `total` is the view's row count at that snapshot. No longer a
    /// command (select all uses `bulk_select`); kept for the bulk tests and timings.
    #[cfg(test)]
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
    /// Single-flight per view: a second caller waits for the build in progress and reuses it.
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
        let gate = self.build_gate(&key);
        let background = self.pending.lock().contains(&key);
        let _building = super::build_lock(&gate, background);
        if let Some(s) = self.snapshot_get(&key, version) {
            return Ok(Some(s));
        }
        let pins = self.inbox_pins();
        let hidden = self.inbox_hidden();
        let pile = if is_think_later(view) { Some(self.pile()) } else { None };
        let Some(mut snap) = self.with_conn(|c| {
            if let Some(pile) = &pile {
                return pile_snapshot(c, pile);
            }
            let snap = build_snapshot(c, &plan_for(c, view)?)?;
            let kind = inbox_view_kind(c, view)?;
            let snap = match (&pins, kind) {
                (Some(p), Some(unified)) => snap.with_pins(p, unified),
                _ => snap,
            };
            // Think later: parked threads are left out of every inbox view.
            Ok(match (&hidden, kind) {
                (Some(h), Some(_)) => snap.without(h),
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

    /// Every body, remote images blocked (AI context, tests).
    pub fn thread_get(&self, thread_id: &str) -> Result<Option<ThreadDetail>> {
        self.thread_get_with(thread_id, &sanitize::RemotePolicy::default(), &BodySelect::default())
    }

    /// READ-3: `policy` decides per message whether remote images are kept for the proxy.
    /// B5: `select` picks which bodies are rendered; renders come from the body cache.
    pub fn thread_get_with(
        &self,
        thread_id: &str,
        policy: &sanitize::RemotePolicy,
        select: &BodySelect,
    ) -> Result<Option<ThreadDetail>> {
        Ok(self.with_conn(|c| thread_get_policy(c, thread_id, policy, select, Some(&self.bodies)))?.flatten())
    }

    /// Drop every cached sanitised body (benches).
    #[cfg(test)]
    pub fn clear_body_cache(&self) {
        self.bodies.clear();
    }
}

/// B5: which bodies `thread_get` renders. Default: all of them. `expanded_only`: only the
/// messages the conversation view opens expanded (every unread one and the last one) and
/// those in `expand`; the others come back with `bodyDeferred` instead of HTML.
#[derive(Debug, Clone, Default)]
pub struct BodySelect {
    pub expanded_only: bool,
    pub expand: HashSet<String>,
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
    #[serde(rename = "replyTo")]
    reply_to: Vec<ContactJson>,
    /// Copies: folder id → bits (READ-3 Spam / Trash / Sent placement).
    folders: HashMap<String, serde::de::IgnoredAny>,
    /// Gmail X-GM-LABELS (`\Sent`).
    labels: Vec<String>,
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

pub fn thread_get_policy(
    conn: &Connection,
    thread_id: &str,
    policy: &sanitize::RemotePolicy,
    select: &BodySelect,
    cache: Option<&super::bodies::BodyCache>,
) -> Result<Option<ThreadDetail>> {
    let mut stmt = conn.prepare_cached("SELECT id, accountId, subject FROM Thread WHERE id = ?1")?;
    let head = stmt
        .query_row([thread_id], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?, r.get::<_, Option<String>>(2)?))
        })
        .map(Some)
        .or_else(|e| if e == rusqlite::Error::QueryReturnedNoRows { Ok(None) } else { Err(e) })?;
    let Some((id, account_id, subject)) = head else { return Ok(None) };

    // Headers first; a body is read only for the messages that render one (B5).
    struct Head {
        mid: String,
        account_id: Option<String>,
        m: MessageJson,
        date: i64,
        has_body: bool,
    }
    let mut stmt = conn.prepare_cached(
        "SELECT M.id, M.accountId, M.data, M.date, B.value IS NOT NULL
           FROM Message AS M LEFT JOIN MessageBody AS B ON B.id = M.id
          WHERE M.threadId = ?1 ORDER BY M.date ASC, M.id ASC",
    )?;
    let mut rows = stmt.query([thread_id])?;
    let mut heads = Vec::new();
    while let Some(r) = rows.next()? {
        let mid: String = r.get(0)?;
        if mid.starts_with("deleted-") {
            continue;
        }
        let data: Option<String> = r.get(2)?;
        let m: MessageJson = data.as_deref().and_then(|d| serde_json::from_str(d).ok()).unwrap_or_default();
        let date = m.date.map(|d| d as i64).unwrap_or(ts(r, 3)?);
        heads.push(Head { mid, account_id: r.get(1)?, m, date, has_body: r.get::<_, Option<bool>>(4)?.unwrap_or(false) });
    }
    drop(rows);
    let last = heads.len().saturating_sub(1);
    // READ-3 people-you-know guards: which folders are Spam / Trash / Sent (a small table; only
    // read when the trusted policy is in force).
    let mut junk_boxes: HashSet<String> = HashSet::new();
    let mut sent_boxes: HashSet<String> = HashSet::new();
    if policy.trusted {
        let mut st = conn.prepare_cached("SELECT id, role FROM Folder WHERE role IN ('spam', 'trash', 'sent')")?;
        let mut rows = st.query([])?;
        while let Some(r) = rows.next()? {
            let (id, role): (String, String) = (r.get(0)?, r.get(1)?);
            if role == "sent" { sent_boxes.insert(id) } else { junk_boxes.insert(id) };
        }
    }
    let mut body_stmt = conn.prepare_cached("SELECT value FROM MessageBody WHERE id = ?1")?;
    let mut messages = Vec::with_capacity(heads.len());
    for (i, Head { mid, account_id: msg_account, m, date, has_body }) in heads.into_iter().enumerate() {
        let wanted = !select.expanded_only || m.unread || i == last || select.expand.contains(&mid);
        let body: Option<String> = if has_body && wanted {
            use rusqlite::OptionalExtension;
            body_stmt.query_row([&mid], |r| r.get::<_, Option<String>>(0)).optional()?.flatten()
        } else {
            None
        };
        // READ-3: the decision (hash lookups) picks the render; the body cache key holds its
        // outcome (`RenderOpts::load_remote`), so a policy change never reuses another render.
        let from = m.from.first().and_then(|c| c.email.as_deref());
        let reply_to: Vec<&str> = m.reply_to.iter().filter_map(|c| c.email.as_deref()).collect();
        let placement = crate::reading::trust::Placement {
            reply_to: &reply_to,
            junk: m.folders.keys().any(|f| junk_boxes.contains(f)),
            sent: m.labels.iter().any(|l| l == "\\Sent") || m.folders.keys().any(|f| sent_boxes.contains(f)),
        };
        let reason = policy.reason(&mid, from, &placement);
        let sender_blocked = reason.is_none() && policy.sender_blocked(from);
        let opts = sanitize::RenderOpts { load_remote: reason.is_some() };
        let rendered = body.as_deref().map(|b| match cache {
            Some(c) => c.render(&mid, b, m.plaintext, opts),
            None => Arc::new(sanitize::render_body_with(b, m.plaintext, opts)),
        });
        let unsubscribe = m
            .h_list_unsub
            .as_deref()
            .and_then(|h| crate::reading::unsub::pick(h, m.h_list_unsub_post.as_deref()));
        let reading = crate::types::MessageReading {
            remote_loaded: rendered.as_ref().is_some_and(|s| s.remote_loaded),
            remote_reason: reason.filter(|_| rendered.as_ref().is_some_and(|s| s.remote_loaded)).map(str::to_string),
            remote_sender_blocked: sender_blocked,
            trackers_blocked: rendered.as_ref().map_or(0, |s| s.trackers_blocked),
            unsubscribe,
            // READ-7: filled by `reading::Reading::attach_invites` (it reads the .ics from disk).
            invite: None,
            body_deferred: has_body && !wanted,
        };
        messages.push(MessageView {
            id: mid,
            account_id: msg_account.unwrap_or_default(),
            from: to_participants(m.from),
            to: to_participants(m.to),
            cc: to_participants(m.cc),
            date,
            unread: m.unread,
            starred: m.starred,
            draft: m.draft,
            snippet: m.snippet.unwrap_or_default(),
            has_remote_content: rendered.as_ref().is_some_and(|s| s.has_remote_content),
            body_html: rendered.map(|s| s.html.clone()),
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
