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
//! * Search during sync (B9): a keystroke (a first page with new query text) after an engine
//!   commit is served from the previous search base while the new one is built on a
//!   background thread (`set_background_db`), but only while that base is recent: it was
//!   the current one less than `STALE_WINDOW` ago (search in use during sync). Otherwise the
//!   keystroke waits for the current base, like the first query of a session after a while.
//!   Paging and refreshes of a query answered that way use the same base, so pages agree;
//!   when the background base lands the `on_base_ready` callback fires (the app emits
//!   `search:base`) and the UI re-runs the query on screen. Everything else (AI retrieval,
//!   the warm-up call) waits for the current base. Base builds are single-flight.
//! * Recent searches live in the app DB settings (`search.recent`, newest first, ≤ 20).
//! * Server search (SRC-4, `remote.rs`): while a server search for the same query text has
//!   results, the threads it matched that the local query does not are appended after the
//!   local hits (newest first, `server: true`); `total` counts both.

use std::collections::VecDeque;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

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
/// B9: a keystroke may be answered from the previous base only when that base was the
/// current one this recently (typing during sync); an older base waits for the rebuild.
const STALE_WINDOW: std::time::Duration = std::time::Duration::from_secs(5);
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

/// The search base and FTS map, shared with the background builder.
#[derive(Default)]
struct Bases {
    base: Mutex<Option<Arc<Base>>>,
    fts: Mutex<Option<Arc<FtsMap>>>,
    /// Held while a base is built (single-flight).
    build: Mutex<()>,
    /// A background build is queued or running.
    background: AtomicBool,
    /// The base version last known to be current, and when.
    fresh: Mutex<Option<(i64, std::time::Instant)>>,
    /// A keystroke was answered from an older base since the last background build finished.
    stale_served: AtomicBool,
    /// The query answered from an older base and that base: its pages and refreshes read it
    /// too until the background base lands.
    pinned: Mutex<Option<(String, Arc<Base>)>>,
    /// Called after a background build when a stale answer is on screen (the app emits
    /// `search:base` so the UI re-runs the query).
    on_ready: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
}

impl Bases {
    /// The base at `version`, when it is the cached one (`version` is the DB's current
    /// version: the base is noted as fresh).
    fn current(&self, version: i64) -> Option<Arc<Base>> {
        let b = self.base.lock().as_ref().filter(|b| b.version == version).cloned();
        if b.is_some() {
            *self.fresh.lock() = Some((version, std::time::Instant::now()));
        }
        b
    }

    /// The cached base, when it was current less than `STALE_WINDOW` ago.
    fn recent(&self) -> Option<Arc<Base>> {
        let prev = self.base.lock().clone()?;
        let fresh = *self.fresh.lock();
        match fresh {
            Some((v, at)) if v == prev.version && at.elapsed() < STALE_WINDOW => Some(prev),
            _ => None,
        }
    }

    /// The base at `version`, building it (once, however many callers) when needed.
    fn get(&self, db: &Db, version: i64) -> Result<Option<Arc<Base>>> {
        if let Some(b) = self.current(version) {
            return Ok(Some(b));
        }
        let _building = crate::db::build_lock(&self.build, self.background.load(Ordering::SeqCst));
        if let Some(b) = self.current(version) {
            return Ok(Some(b));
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
        let mut cur = self.base.lock();
        if cur.as_ref().is_none_or(|c| c.version <= version) {
            *cur = Some(b.clone());
            *self.fresh.lock() = Some((version, std::time::Instant::now()));
        }
        Ok(Some(b))
    }

    /// Build the base for the DB's current version on a background thread (one at a time).
    fn build_in_background(self: &Arc<Self>, db: Arc<Db>) {
        if self.background.swap(true, Ordering::SeqCst) {
            return;
        }
        let me = self.clone();
        let spawned = std::thread::Builder::new().name("search-base".into()).spawn(move || {
            crate::db::background_priority();
            loop {
                match db.data_version() {
                    Ok(Some(v)) => {
                        if let Err(e) = me.get(&db, v) {
                            log::warn!("search: background base build: {e:#}");
                        }
                    }
                    Ok(None) => {}
                    Err(e) => log::warn!("search: background base build: {e:#}"),
                }
                // A stale answer is on screen: release its pin and have the UI ask again.
                if me.stale_served.swap(false, Ordering::SeqCst) {
                    *me.pinned.lock() = None;
                    let cb = me.on_ready.lock().clone();
                    if let Some(cb) = cb {
                        cb();
                    }
                }
                me.background.store(false, Ordering::SeqCst);
                // A stale answer that came in after the swap saw this build running and did
                // not start one: run again for it (unless another caller just did).
                if !me.stale_served.load(Ordering::SeqCst) || me.background.swap(true, Ordering::SeqCst) {
                    break;
                }
            }
        });
        if let Err(e) = spawned {
            log::warn!("search: background base build: spawn: {e}");
            self.background.store(false, Ordering::SeqCst);
        }
    }
}

pub struct SearchService {
    appdb: Option<Arc<AppDb>>,
    bases: Arc<Bases>,
    /// The mail DB for background base builds (B9). Unset: every build is inline.
    background_db: Mutex<Option<Arc<Db>>>,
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
            bases: Arc::new(Bases::default()),
            background_db: Mutex::new(None),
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

    /// B9: let keystrokes after an engine commit be served from the previous base while
    /// `db` builds the new one in the background.
    pub fn set_background_db(&self, db: Arc<Db>) {
        *self.background_db.lock() = Some(db);
    }

    /// B9: called when a base built in the background replaces one a keystroke was answered
    /// from; the app emits `search:base` so the UI re-runs the query on screen.
    pub fn set_on_base_ready(&self, f: Arc<dyn Fn() + Send + Sync>) {
        *self.bases.on_ready.lock() = Some(f);
    }

    /// The base for `query` at `version`:
    /// * `keystroke`: when the current base isn't built yet and the cached one is recent
    ///   (`Bases::recent`), that one at once, pinned for this query, and the new base is built
    ///   in the background;
    /// * otherwise a query answered from a pinned base keeps reading it (paging, refreshes)
    ///   until the background base lands, so its pages agree;
    /// * else the current base (waiting for a build in progress, or building it).
    fn base_for(&self, db: &Db, version: i64, query: Option<&str>, keystroke: bool) -> Result<Option<Arc<Base>>> {
        if let Some(b) = self.bases.current(version) {
            if keystroke {
                *self.bases.pinned.lock() = None;
            }
            return Ok(Some(b));
        }
        if keystroke
            && let Some(q) = query
            && let Some(bg) = self.background_db.lock().clone()
            && let Some(prev) = self.bases.recent()
        {
            *self.bases.pinned.lock() = Some((q.to_string(), prev.clone()));
            self.bases.stale_served.store(true, Ordering::SeqCst);
            self.bases.build_in_background(bg);
            return Ok(Some(prev));
        }
        if !keystroke
            && let Some(q) = query
            && let Some((pq, b)) = self.bases.pinned.lock().clone()
            && pq == q
        {
            return Ok(Some(b));
        }
        let b = self.bases.get(db, version)?;
        if keystroke {
            *self.bases.pinned.lock() = None;
        }
        Ok(b)
    }

    /// Wait for a background base build to finish (tests and benchmarks).
    #[cfg(test)]
    pub fn wait_background(&self) {
        while self.bases.background.load(Ordering::SeqCst) {
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
    }

    /// Matching thread positions for `query` at the DB's current version. Only `interactive`
    /// calls (a first page) start a new generation; others run in the current one, so a newer
    /// keystroke still interrupts them.
    fn hits(&self, db: &Db, query: &str, ctx: &Ctx, interactive: bool) -> Result<Option<(Arc<Base>, Arc<Vec<u32>>)>, SearchError> {
        // A keystroke: a first page whose text differs from the query on screen.
        let keystroke = interactive && *self.latest.lock() != query;
        let generation = if interactive { self.generation_for(query) } else { self.generation.load(Ordering::SeqCst) };
        self.hits_at(db, query, ctx, generation, keystroke)
    }

    fn hits_at(
        &self,
        db: &Db,
        query: &str,
        ctx: &Ctx,
        generation: u64,
        keystroke: bool,
    ) -> Result<Option<(Arc<Base>, Arc<Vec<u32>>)>, SearchError> {
        let Some(version) = db.data_version()? else { return Ok(None) };
        let Some(base) = self.base_for(db, version, Some(query), keystroke)? else { return Ok(None) };
        // Results are cached per base: a stale base's hits are keyed by its own version.
        let version = base.version;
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
                self.base_for(db, version, None, false)?;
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
        let Some(base) = self.base_for(db, version, None, false)? else { return Ok(None) };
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

    /// Hold the base build lock (tests: keeps a background build from finishing).
    #[cfg(test)]
    pub fn hold_build_for_test(&self) -> parking_lot::MutexGuard<'_, ()> {
        self.bases.build.lock()
    }

    /// Forget when the cached base was last current (as if search was last used long ago).
    #[cfg(test)]
    pub fn age_base_for_test(&self) {
        *self.bases.fresh.lock() = None;
    }

    #[cfg(test)]
    pub fn generation_for_test(&self, query: &str) -> u64 {
        self.generation_for(query)
    }

    #[cfg(test)]
    pub fn page_at_generation_for_test(&self, db: &Db, query: &str, generation: u64) -> Result<(), SearchError> {
        self.results.lock().clear();
        self.hits_at(db, query, &Ctx::local_now(), generation, false).map(|_| ())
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
