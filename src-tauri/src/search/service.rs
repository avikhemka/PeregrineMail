//! `search_threads` / recent searches (PRD SRC-1..3, SRC-5).
//!
//! * Results are base positions from [`eval::evaluate`], cached per (query, data_version), so
//!   paging and the live refresh after `mail:changed` (same query) are a slice + hydrate.
//! * Latest wins: every first-page call (offset 0, i.e. a keystroke) with a query text
//!   different from the previous one bumps a generation; the evaluation of an older query
//!   notices between steps and its running SQLite statement is interrupted
//!   (`InterruptHandle`), returning error code `superseded`. Later pages never bump it: paging
//!   through older results must not cancel the query being typed.
//! * Rows come from `db::queries::hydrate`, so they are identical to `threads_page` rows
//!   (`lastMessageAt` = the thread's last received date).
//! * Recent searches live in the app DB settings (`search.recent`, newest first, ≤ 20).
//! * Server search (SRC-4, `remote.rs`): while a server search for the same query text has
//!   results, the threads it matched that the local query does not are appended after the
//!   local hits (newest first, `server: true`); `total` counts both.

use std::collections::VecDeque;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use anyhow::Result;
use parking_lot::Mutex;
use rusqlite::InterruptHandle;

use super::compile::Ctx;
use super::eval::{self, Base, EvalError, FtsMap};
use super::parse;
use super::remote::RemoteSearches;
use crate::appdb::AppDb;
use crate::db::Db;
use crate::db::queries::{PageKeys, hydrate, MAX_PAGE};
use crate::types::ThreadPage;

const RESULT_CACHE: usize = 8;
pub const RECENT_KEY: &str = "search.recent";
pub const RECENT_MAX: usize = 20;
/// Longer queries are not worth remembering (and the parser caps input at 1024 anyway).
const RECENT_MAX_LEN: usize = 300;

#[derive(Debug)]
pub enum SearchError {
    Superseded,
    Other(anyhow::Error),
}

impl From<anyhow::Error> for SearchError {
    fn from(e: anyhow::Error) -> Self {
        SearchError::Other(e)
    }
}

struct Cached {
    query: String,
    version: i64,
    hits: Arc<Vec<u32>>,
}

pub struct SearchService {
    appdb: Option<Arc<AppDb>>,
    base: Mutex<Option<Arc<Base>>>,
    fts: Mutex<Option<Arc<FtsMap>>>,
    results: Mutex<VecDeque<Cached>>,
    generation: AtomicU64,
    /// Query text of the newest generation.
    latest: Mutex<String>,
    /// Interrupt handles of evaluations in flight, by generation.
    running: Mutex<Vec<(u64, InterruptHandle)>>,
    /// The current server search (SRC-4).
    pub remote: RemoteSearches,
    /// Server-only positions for (query, data version, remote rev).
    server_only: Mutex<Option<(String, i64, u64, Arc<Vec<u32>>)>>,
}

impl SearchService {
    pub fn new(appdb: Option<Arc<AppDb>>) -> Self {
        Self {
            appdb,
            base: Mutex::new(None),
            fts: Mutex::new(None),
            results: Mutex::new(VecDeque::new()),
            generation: AtomicU64::new(0),
            latest: Mutex::new(String::new()),
            running: Mutex::new(Vec::new()),
            remote: RemoteSearches::default(),
            server_only: Mutex::new(None),
        }
    }

    /// Base positions of the server search's threads for `query` that the local hits don't
    /// contain, newest first. Empty without a server search for this exact text.
    fn server_only(&self, query: &str, base: &Base, hits: &[u32]) -> Arc<Vec<u32>> {
        let Some((rev, ids)) = self.remote.ids_for(query) else { return Arc::new(Vec::new()) };
        if let Some((q, v, r, cached)) = self.server_only.lock().as_ref()
            && q == query
            && *v == base.version
            && *r == rev
        {
            return cached.clone();
        }
        // Threads the server named that this base doesn't have yet (a commit in flight) wait
        // for the next version.
        let mut want: std::collections::HashSet<u32> = ids.iter().filter_map(|id| base.position(id)).collect();
        if !want.is_empty() {
            for p in hits {
                want.remove(p);
            }
        }
        let mut out: Vec<u32> = want.into_iter().collect();
        out.sort_by(|a, b| base.ts(*b).cmp(&base.ts(*a)).then(a.cmp(b)));
        let out = Arc::new(out);
        *self.server_only.lock() = Some((query.to_string(), base.version, rev, out.clone()));
        out
    }

    /// Generation for `query`: a new one (cancelling older work) when the text changed.
    fn generation_for(&self, query: &str) -> u64 {
        let mut latest = self.latest.lock();
        if *latest == query {
            return self.generation.load(Ordering::SeqCst);
        }
        *latest = query.to_string();
        let g = self.generation.fetch_add(1, Ordering::SeqCst) + 1;
        for (old, h) in self.running.lock().iter() {
            if *old < g {
                h.interrupt();
            }
        }
        g
    }

    fn cached(&self, query: &str, version: i64) -> Option<Arc<Vec<u32>>> {
        self.results.lock().iter().find(|c| c.version == version && c.query == query).map(|c| c.hits.clone())
    }

    fn base_for(&self, db: &Db, version: i64) -> Result<Option<Arc<Base>>> {
        if let Some(b) = self.base.lock().as_ref().filter(|b| b.version == version) {
            return Ok(Some(b.clone()));
        }
        let Some(b) = db.with_conn(|c| {
            // The FTS rowid map survives engine commits that don't touch the index, and is
            // updated incrementally (new rows appended, deleted ones dropped) when they do.
            let cached = self.fts.lock().clone();
            let fts = match cached {
                Some(m) => m.refreshed(c)?,
                None => Arc::new(FtsMap::build(c)?),
            };
            *self.fts.lock() = Some(fts.clone());
            Ok(Base::build(c, version, &fts)?)
        })?
        else {
            return Ok(None);
        };
        let b = Arc::new(b);
        *self.base.lock() = Some(b.clone());
        Ok(Some(b))
    }

    /// Matching thread positions for `query` at the DB's current version. Only `interactive`
    /// calls (a first page) start a new generation; others run in the current one, so a newer
    /// keystroke still interrupts them.
    fn hits(&self, db: &Db, query: &str, ctx: &Ctx, interactive: bool) -> Result<Option<(Arc<Base>, Arc<Vec<u32>>)>, SearchError> {
        let generation = if interactive { self.generation_for(query) } else { self.generation.load(Ordering::SeqCst) };
        self.hits_at(db, query, ctx, generation)
    }

    fn hits_at(
        &self,
        db: &Db,
        query: &str,
        ctx: &Ctx,
        generation: u64,
    ) -> Result<Option<(Arc<Base>, Arc<Vec<u32>>)>, SearchError> {
        let Some(version) = db.data_version()? else { return Ok(None) };
        let Some(base) = self.base_for(db, version)? else { return Ok(None) };
        if let Some(h) = self.cached(query, version) {
            return Ok(Some((base, h)));
        }
        let parsed = parse(query);
        let cancelled = || self.generation.load(Ordering::SeqCst) != generation;
        if cancelled() {
            return Err(SearchError::Superseded);
        }
        let out = db.with_conn(|c| {
            self.running.lock().push((generation, c.get_interrupt_handle()));
            let r = eval::evaluate(c, &base, &parsed, ctx, &cancelled);
            self.running.lock().retain(|(g, _)| *g != generation);
            // An interrupted statement leaves the connection usable: keep it pooled.
            Ok(r)
        })?;
        let hits = match out {
            None => return Ok(None),
            Some(Ok(h)) => Arc::new(h),
            Some(Err(EvalError::Superseded)) => return Err(SearchError::Superseded),
            Some(Err(EvalError::Sql(e))) => return Err(SearchError::Other(e.into())),
        };
        let mut res = self.results.lock();
        if res.len() >= RESULT_CACHE {
            res.pop_back();
        }
        res.push_front(Cached { query: query.to_string(), version, hits: hits.clone() });
        Ok(Some((base, hits)))
    }

    /// One page of results, newest first. Empty while the mail DB isn't ready; an empty
    /// (all-whitespace) query matches nothing but warms the base (the UI sends one when the
    /// search bar opens, so the first keystroke doesn't pay for it).
    pub fn page(
        &self,
        db: &Db,
        query: &str,
        offset: u32,
        limit: u32,
        me: &[String],
        ctx: &Ctx,
    ) -> Result<ThreadPage, SearchError> {
        let empty = ThreadPage { total: 0, offset, rows: Vec::new(), server_total: 0 };
        if query.trim().is_empty() {
            if let Some(version) = db.data_version()? {
                self.base_for(db, version)?;
            }
            return Ok(empty);
        }
        let Some((base, hits)) = self.hits(db, query, ctx, offset == 0)? else { return Ok(empty) };
        let server = self.server_only(query, &base, &hits);
        let total = hits.len() + server.len();
        let limit = limit.clamp(1, MAX_PAGE) as usize;
        let start = (offset as usize).min(total);
        let end = (start + limit).min(total);
        // Local hits first, then the server-only threads.
        let local = &hits[start.min(hits.len())..end.min(hits.len())];
        let remote = &server[start.max(hits.len()) - hits.len()..end.max(hits.len()) - hits.len()];
        let fetch = |slice: &[u32]| -> Result<Vec<crate::types::ThreadRow>, SearchError> {
            if slice.is_empty() {
                return Ok(Vec::new());
            }
            let ids: Vec<&str> = slice.iter().map(|&p| base.id(p)).collect();
            let ts: Vec<i64> = slice.iter().map(|&p| base.ts(p)).collect();
            Ok(db.with_conn(|c| hydrate(c, PageKeys::Ids(ids), &ts, me))?.unwrap_or_default())
        };
        let mut rows = fetch(local)?;
        for mut r in fetch(remote)? {
            r.server = true;
            rows.push(r);
        }
        Ok(ThreadPage { total: total as u32, offset, rows, server_total: server.len() as u32 })
    }

    /// Matching thread ids for `query` (newest first, at most `limit`, with each thread's
    /// last-received date) and the total number of matches. For background retrieval (AI-7
    /// "ask your inbox"): it takes no part in the keystroke generations, so it never
    /// supersedes the search being typed and is never superseded by it, and it does not
    /// touch the result cache. `None` while the mail DB isn't ready.
    pub fn thread_ids(&self, db: &Db, query: &str, limit: usize, ctx: &Ctx) -> Result<Option<(usize, Vec<(String, i64)>)>> {
        let Some(version) = db.data_version()? else { return Ok(None) };
        let Some(base) = self.base_for(db, version)? else { return Ok(None) };
        let parsed = parse(query);
        let never = || false;
        let out = db.with_conn(|c| Ok(eval::evaluate(c, &base, &parsed, ctx, &never)))?;
        let hits = match out {
            None => return Ok(None),
            Some(Ok(h)) => h,
            Some(Err(e)) => return Err(anyhow::anyhow!("search: {e}")),
        };
        let ids = hits.iter().take(limit).map(|&p| (base.id(p).to_string(), base.ts(p))).collect();
        Ok(Some((hits.len(), ids)))
    }

    #[cfg(test)]
    pub fn generation_for_test(&self, query: &str) -> u64 {
        self.generation_for(query)
    }

    #[cfg(test)]
    pub fn page_at_generation_for_test(&self, db: &Db, query: &str, generation: u64) -> Result<(), SearchError> {
        self.results.lock().clear();
        self.hits_at(db, query, &Ctx::local_now(), generation).map(|_| ())
    }

    #[cfg(test)]
    pub fn clear_results_for_test(&self) {
        self.results.lock().clear();
    }

    pub fn recent(&self) -> Result<Vec<String>> {
        let Some(app) = &self.appdb else { return Ok(Vec::new()) };
        Ok(app.setting_get::<Vec<String>>(RECENT_KEY)?.unwrap_or_default())
    }

    /// Remember `query` (trimmed) as the newest recent search; returns the new list.
    pub fn recent_add(&self, query: &str) -> Result<Vec<String>> {
        let q = query.trim();
        let mut list = self.recent()?;
        if q.is_empty() || q.chars().count() > RECENT_MAX_LEN {
            return Ok(list);
        }
        list.retain(|x| x != q);
        list.insert(0, q.to_string());
        list.truncate(RECENT_MAX);
        if let Some(app) = &self.appdb {
            app.setting_set(RECENT_KEY, &list)?;
        }
        Ok(list)
    }

    pub fn recent_clear(&self) -> Result<()> {
        if let Some(app) = &self.appdb {
            app.setting_delete(RECENT_KEY)?;
        }
        Ok(())
    }
}
