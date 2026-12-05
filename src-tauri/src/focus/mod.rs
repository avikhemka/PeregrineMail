//! Focus mode's queue (docs/focus-mode.md §4, §6): the conversations of one view, ordered by
//! signals taken only from the user's own data, served a page at a time.
//!
//! * Signals per thread: from a person (split feature cache), addressed To the user (same),
//!   waiting on the user (`lastMessageReceivedTimestamp > lastMessageSentTimestamp`), an AI
//!   summary that says "Action for you" (app-DB cache; nothing is requested), someone the user
//!   has written to (READ-3 trust set), unread.
//! * The order of a view is computed in one pass and cached per (view, order) for
//!   `CACHE_SECS`; the first page of a focus session (`skip` empty) always recomputes. Each
//!   call checks the cached order against the view's current snapshot, so a conversation that
//!   left the view (archived elsewhere) is never served.
//! * Local only. No network, no writes.

#[cfg(test)]
mod tests;

use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::Result;
use parking_lot::Mutex;
use rusqlite::Connection;
use rusqlite::types::Value as SqlValue;
use serde::{Deserialize, Serialize};
use tauri::State;

use crate::appdb::AppDb;
use crate::db::Db;
use crate::db::queries::{self, PageKeys, Snapshot};
use crate::reading::trust::TrustSet;
use crate::splits::SplitEngine;
use crate::state::AppState;
use crate::types::{CmdError, CmdResult, ThreadRow, View};

/// A cached order is reused for later pages of a session for this long.
const CACHE_SECS: u64 = 60;
/// Most rows one call returns.
const MAX_LIMIT: usize = 200;

/// Why a conversation is where it is in the queue (shown as chips, so nothing is hidden).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Signals {
    /// Written by a person, not automated mail.
    pub person: bool,
    /// Someone else sent it with one of the user's addresses in To (not only Cc or a list).
    pub direct: bool,
    /// Someone else wrote last: the next move is the user's.
    pub waiting: bool,
    /// A cached AI summary says "Action for you: Yes" or "Waiting on you".
    pub ask: bool,
    /// The user has written to one of its senders before.
    pub known: bool,
    pub unread: bool,
    /// The smart-order score (higher first): person 32, direct 16, waiting 8, ask 4, known 2,
    /// unread 1.
    pub score: u8,
}

impl Signals {
    pub fn scored(mut self) -> Signals {
        self.score = (self.person as u8) * 32
            + (self.direct as u8) * 16
            + (self.waiting as u8) * 8
            + (self.ask as u8) * 4
            + (self.known as u8) * 2
            + (self.unread as u8);
        self
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Deserialize, Serialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum Order {
    /// Signals first, newest first among equals.
    #[default]
    Smart,
    Newest,
    Oldest,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FocusItem {
    pub row: ThreadRow,
    pub signals: Signals,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FocusQueue {
    /// Conversations of the view not in `skip` (the "left" count).
    pub total: u32,
    pub items: Vec<FocusItem>,
}

#[derive(Debug, Clone)]
pub struct Ranked {
    pub id: String,
    pub ts: i64,
    pub signals: Signals,
}

/// Sort in place (stable): the queue's order.
pub fn rank(rows: &mut [Ranked], order: Order) {
    match order {
        Order::Smart => rows.sort_by(|a, b| b.signals.score.cmp(&a.signals.score).then(b.ts.cmp(&a.ts))),
        Order::Newest => rows.sort_by(|a, b| b.ts.cmp(&a.ts)),
        Order::Oldest => rows.sort_by(|a, b| a.ts.cmp(&b.ts)),
    }
}

fn num(v: rusqlite::types::ValueRef) -> i64 {
    match v {
        rusqlite::types::ValueRef::Integer(i) => i,
        rusqlite::types::ValueRef::Real(f) => f as i64,
        _ => 0,
    }
}

/// (last received, last sent, unread) per id, for threads the feature cache has no row for
/// (the cache carries them for every other thread).
fn thread_times(c: &Connection, ids: &[&str]) -> Result<HashMap<String, (i64, i64, bool)>> {
    let mut by_id = HashMap::new();
    for chunk in ids.chunks(8192) {
        let arr: Rc<Vec<SqlValue>> = Rc::new(chunk.iter().map(|s| SqlValue::Text(s.to_string())).collect());
        let mut st = c.prepare_cached(
            "SELECT id, lastMessageReceivedTimestamp, lastMessageSentTimestamp, unread FROM Thread WHERE id IN rarray(?1)",
        )?;
        let mut rows = st.query([arr])?;
        while let Some(r) = rows.next()? {
            by_id.insert(r.get::<_, String>(0)?, (num(r.get_ref(1)?), num(r.get_ref(2)?), num(r.get_ref(3)?) > 0));
        }
    }
    Ok(by_id)
}

/// What the queue needs from the rest of the core (a seam for tests).
pub struct Sources<'a> {
    pub db: &'a Db,
    pub splits: &'a SplitEngine,
    pub appdb: &'a AppDb,
    pub trust: &'a TrustSet,
    pub me: &'a [String],
}

#[derive(Default)]
pub struct Focus {
    cache: Mutex<Option<(String, Instant, Arc<Vec<Ranked>>)>>,
}

impl Focus {
    /// The order of `snap` with every row's signals.
    pub fn compute(src: &Sources, snap: &Snapshot, order: Order) -> Result<Vec<Ranked>> {
        let ids: Vec<&str> = (0..snap.len()).filter_map(|i| snap.id_at(i)).collect();
        let feats = src.splits.focus_features(src.db, snap)?.unwrap_or_default();
        let no_feat: Vec<&str> = ids.iter().enumerate().filter(|(i, _)| !matches!(feats.get(*i), Some(Some(_)))).map(|(_, id)| *id).collect();
        let by_id = if no_feat.is_empty() { HashMap::new() } else { src.db.with_conn(|c| thread_times(c, &no_feat))?.unwrap_or_default() };
        let asks = src.appdb.ai_cache_asks().unwrap_or_default();
        let mut rows: Vec<Ranked> = Vec::with_capacity(ids.len());
        for (i, id) in ids.iter().enumerate() {
            let f = feats.get(i).cloned().flatten();
            let (lmrt, lmst, unread) = match &f {
                Some(f) => (f.lmrt, f.lmst, f.unread),
                None => by_id.get(*id).copied().unwrap_or((0, 0, false)),
            };
            let known = f
                .as_ref()
                .is_some_and(|f| f.senders.iter().any(|a| src.trust.sent_to.get(a).is_some_and(|&n| n > 0)));
            let signals = Signals {
                person: f.as_ref().is_some_and(|f| f.person),
                direct: f.as_ref().is_some_and(|f| f.direct),
                waiting: lmrt > 0 && lmrt > lmst,
                ask: asks.contains(*id),
                known,
                unread,
                score: 0,
            }
            .scored();
            rows.push(Ranked { id: id.to_string(), ts: snap.ts_at(i).unwrap_or(lmrt), signals });
        }
        rank(&mut rows, order);
        Ok(rows)
    }

    /// One page of the queue of `view`: the first `limit` conversations not in `skip`.
    pub fn queue(&self, src: &Sources, view: &View, skip: &HashSet<String>, limit: usize, order: Order) -> Result<FocusQueue> {
        let empty = FocusQueue { total: 0, items: Vec::new() };
        let Some(version) = src.db.data_version()? else { return Ok(empty) };
        let Some(snap) = src.db.snapshot_for(view, version)? else { return Ok(empty) };
        if snap.len() > 0 && snap.id_at(0).is_none() {
            return Err(anyhow::anyhow!("focus works on Inbox, a split, a mailbox or Think later"));
        }
        let key = format!("{view:?}|{order:?}");
        let cached = {
            let c = self.cache.lock();
            c.as_ref()
                .filter(|(k, at, _)| *k == key && !skip.is_empty() && at.elapsed() < Duration::from_secs(CACHE_SECS))
                .map(|(_, _, v)| v.clone())
        };
        let ranked = match cached {
            Some(v) => v,
            None => {
                let v = Arc::new(Self::compute(src, &snap, order)?);
                *self.cache.lock() = Some((key, Instant::now(), v.clone()));
                v
            }
        };
        let current: HashSet<&str> = (0..snap.len()).filter_map(|i| snap.id_at(i)).collect();
        let mut total = 0u32;
        let mut page: Vec<&Ranked> = Vec::new();
        for r in ranked.iter() {
            if skip.contains(&r.id) || !current.contains(r.id.as_str()) {
                continue;
            }
            total += 1;
            if page.len() < limit.min(MAX_LIMIT) {
                page.push(r);
            }
        }
        let keys: Vec<&str> = page.iter().map(|r| r.id.as_str()).collect();
        let ts: Vec<i64> = page.iter().map(|r| r.ts).collect();
        let rows = src.db.with_conn(|c| queries::hydrate(c, PageKeys::Ids(keys), &ts, src.me))?.unwrap_or_default();
        let by_id: HashMap<&str, &Ranked> = page.iter().map(|r| (r.id.as_str(), *r)).collect();
        let items = rows
            .into_iter()
            .filter_map(|row| by_id.get(row.id.as_str()).map(|r| FocusItem { signals: r.signals, row }))
            .collect();
        Ok(FocusQueue { total, items })
    }
}

/// `focus_queue`: one page of the focus queue of `view` (docs/focus-mode.md §8).
#[tauri::command]
pub async fn focus_queue(
    state: State<'_, AppState>,
    splits: State<'_, Arc<SplitEngine>>,
    reading: State<'_, Arc<crate::reading::Reading>>,
    focus: State<'_, Arc<Focus>>,
    view: View,
    skip: Vec<String>,
    limit: u32,
    order: Option<Order>,
) -> CmdResult<FocusQueue> {
    let db = state.db.clone();
    let me: Vec<String> = state.accounts.list().into_iter().map(|a| a.email).collect();
    let splits = splits.inner().clone();
    let trust = reading.trust_set();
    let focus = focus.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let skip: HashSet<String> = skip.into_iter().collect();
        let src = Sources { db: &db, splits: &splits, appdb: splits.appdb(), trust: &trust, me: &me };
        focus.queue(&src, &view, &skip, limit as usize, order.unwrap_or_default())
    })
    .await
    .map_err(|e| CmdError::new("internal", e.to_string()))?
    .map_err(|e| CmdError::new("invalid", format!("{e:#}")))
}
