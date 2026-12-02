//! Read-only queries over the engine's edgehill.db, and HTML sanitising. Owner: W3.
//!
//! * Connections are opened lazily (the DB does not exist until the first `--mode migrate`)
//!   with `SQLITE_OPEN_READ_ONLY`, `PRAGMA query_only=1` and a busy timeout, kept in a small
//!   pool and used from `spawn_blocking`. Every statement goes through `prepare_cached`.
//! * While the DB is missing or not yet migrated (`user_version != 17`) every query returns
//!   empty results instead of an error.
//! * Thread lists are served from per-view "order snapshots" (see `queries.rs`), validated
//!   against `PRAGMA data_version` read on a dedicated watcher connection. A view's first
//!   pages are served from a direct prefix read until its snapshot is built (B1), and
//!   `threads_pages` reads several pages from one snapshot (B3).
//! * `warm` builds the start view's data on a background thread at launch (Q1).

pub mod commands;
mod css;
pub mod queries;
pub mod sanitize;
#[cfg(test)]
mod prefix_tests;
pub mod warm;
#[cfg(test)]
mod tests;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result};
use parking_lot::Mutex;
use rusqlite::{Connection, OpenFlags};

pub use queries::ViewKey;

/// Schema version this module was written against (docs/engine-protocol.md §5.5).
pub const SCHEMA_VERSION: i64 = 17;
const POOL_MAX: usize = 4;
const SNAPSHOT_MAX: usize = 12;

pub struct Db {
    path: PathBuf,
    pool: Mutex<Vec<Connection>>,
    watcher: Mutex<Option<Connection>>,
    snapshots: Mutex<HashMap<ViewKey, Arc<queries::Snapshot>>>,
    /// One build lock per view: concurrent first requests share one snapshot build.
    building: Mutex<HashMap<ViewKey, Arc<Mutex<()>>>>,
    /// Views with a background snapshot build queued or running (`build_in_background`).
    pending: Mutex<std::collections::HashSet<ViewKey>>,
    /// Serves `View::Split` snapshots (the `splits` module). Unset: split views are empty.
    split_source: Mutex<Option<Arc<dyn SplitSource>>>,
    /// Inbox pins (threads returned by snooze / follow-up, the `snooze` module). Unset: none.
    pin_source: Mutex<Option<Arc<dyn PinSource>>>,
    /// Bumped when the pins change; folded into `data_version` so every version-keyed cache
    /// (order snapshots, split membership) rebuilds.
    pin_gen: std::sync::atomic::AtomicI64,
}

/// A thread lifted in the inbox order: it sorts at `max(its own time, sort_ts)`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct InboxPin {
    pub sort_ts: i64,
    /// Also list it in the unified inbox when it is not in any inbox category (a follow-up
    /// on a Microsoft 365 thread that only has the sent copy: nothing to move server-side).
    pub inject: bool,
}

/// Source of inbox pins (SNZ-3 "returns to the top", SNZ-5 resurfacing).
/// Run the calling thread at utility QoS: background rebuilds (snapshots, the search base)
/// yield the performance cores to the keystroke path.
pub(crate) fn background_priority() {
    #[cfg(target_os = "macos")]
    // SAFETY: sets the calling thread's own QoS class; no pointers involved.
    unsafe {
        libc::pthread_set_qos_class_self_np(libc::qos_class_t::QOS_CLASS_UTILITY, 0);
    }
}

pub trait PinSource: Send + Sync {
    fn inbox_pins(&self) -> HashMap<String, InboxPin>;
}

/// Something that can produce the ordered snapshot of one inbox split at a data_version.
/// Implementations cache per version and may call back into `Db` (e.g. `snapshot_for`).
pub trait SplitSource: Send + Sync {
    fn split_snapshot(&self, db: &Db, split_id: &str, version: i64) -> Result<Option<Arc<queries::Snapshot>>>;

    /// A stamp of everything besides `version` that membership depends on (rules, the
    /// user's addresses, AI labels), and the split's snapshot if membership at `version`
    /// with that configuration is already computed.
    fn split_state(&self, _split_id: &str, _version: i64) -> Result<(u64, Option<Arc<queries::Snapshot>>)> {
        Ok((0, None))
    }

    /// B1 for splits: the split's first `need` rows from classifying only the head of the
    /// inbox. `None` when that can't answer (the caller computes full membership).
    fn split_head(&self, _db: &Db, _split_id: &str, _version: i64, _need: usize) -> Result<Option<queries::Prefix>> {
        Ok(None)
    }
}

impl Db {
    /// Opening is lazy: the DB may not exist until the first migrate.
    pub fn new(path: PathBuf) -> Self {
        Self {
            path,
            pool: Mutex::new(Vec::new()),
            watcher: Mutex::new(None),
            snapshots: Mutex::new(HashMap::new()),
            building: Mutex::new(HashMap::new()),
            pending: Mutex::new(std::collections::HashSet::new()),
            split_source: Mutex::new(None),
            pin_source: Mutex::new(None),
            pin_gen: std::sync::atomic::AtomicI64::new(0),
        }
    }

    pub fn set_split_source(&self, src: Arc<dyn SplitSource>) {
        *self.split_source.lock() = Some(src);
    }

    pub fn set_pin_source(&self, src: Arc<dyn PinSource>) {
        *self.pin_source.lock() = Some(src);
        self.pins_changed();
    }

    /// The pins changed: invalidate version-keyed caches (see `pin_gen`).
    pub fn pins_changed(&self) {
        self.pin_gen.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    }

    fn inbox_pins(&self) -> Option<HashMap<String, InboxPin>> {
        let src = self.pin_source.lock().clone()?;
        Some(src.inbox_pins()).filter(|p| !p.is_empty())
    }

    #[allow(dead_code)]
    pub fn path(&self) -> &Path {
        &self.path
    }

    fn open(&self) -> Result<Option<Connection>> {
        if !self.path.exists() {
            return Ok(None);
        }
        let conn = Connection::open_with_flags(
            &self.path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX | OpenFlags::SQLITE_OPEN_URI,
        )
        .with_context(|| format!("open {}", self.path.display()))?;
        conn.busy_timeout(Duration::from_millis(2000))?;
        conn.execute_batch(
            "PRAGMA query_only=1; PRAGMA cache_size=-32768; PRAGMA mmap_size=268435456; PRAGMA temp_store=MEMORY;",
        )?;
        conn.set_prepared_statement_cache_capacity(64);
        rusqlite::vtab::array::load_module(&conn)?;
        let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        if version != SCHEMA_VERSION {
            if version > 0 {
                log::warn!("edgehill.db user_version {version}, expected {SCHEMA_VERSION}; treating as not ready");
            }
            return Ok(None);
        }
        Ok(Some(conn))
    }

    /// Run `f` with a pooled read-only connection. `Ok(None)` when the DB isn't ready.
    pub fn with_conn<R>(&self, f: impl FnOnce(&Connection) -> Result<R>) -> Result<Option<R>> {
        let conn = match self.pool.lock().pop() {
            Some(c) => c,
            None => match self.open()? {
                Some(c) => c,
                None => return Ok(None),
            },
        };
        let out = f(&conn);
        if out.is_ok() {
            let mut pool = self.pool.lock();
            if pool.len() < POOL_MAX {
                pool.push(conn);
            }
        }
        out.map(Some)
    }

    /// `PRAGMA data_version` on the watcher connection: changes whenever another connection
    /// (the engine) commits. `None` when the DB isn't ready.
    pub fn data_version(&self) -> Result<Option<i64>> {
        let mut w = self.watcher.lock();
        if w.is_none() {
            *w = self.open()?;
        }
        let Some(conn) = w.as_ref() else { return Ok(None) };
        match conn.query_row::<i64, _, _>("PRAGMA data_version", [], |r| r.get(0)) {
            Ok(v) => Ok(Some(v + (self.pin_gen.load(std::sync::atomic::Ordering::SeqCst) << 40))),
            Err(e) => {
                *w = None; // file replaced (account reset / rebuild): reopen next time
                Err(e.into())
            }
        }
    }

    /// Drop every cached thread-order snapshot (tests / benchmarks).
    #[cfg(test)]
    pub fn clear_snapshots(&self) {
        self.snapshots.lock().clear();
    }

    fn snapshot_get(&self, key: &ViewKey, version: i64) -> Option<Arc<queries::Snapshot>> {
        self.snapshots.lock().get(key).filter(|s| s.version == version).cloned()
    }

    fn build_gate(&self, key: &ViewKey) -> Arc<Mutex<()>> {
        self.building.lock().entry(key.clone()).or_default().clone()
    }

    fn snapshot_put(&self, key: ViewKey, snap: Arc<queries::Snapshot>) {
        let mut m = self.snapshots.lock();
        // A late build of an older version never replaces a newer snapshot.
        if m.get(&key).is_some_and(|s| s.version > snap.version) {
            return;
        }
        if m.len() >= SNAPSHOT_MAX && !m.contains_key(&key) {
            // Evict the stalest (lowest version, then arbitrary).
            if let Some(k) = m.iter().min_by_key(|(_, s)| s.version).map(|(k, _)| k.clone()) {
                m.remove(&k);
            }
        }
        m.insert(key, snap);
    }
}
