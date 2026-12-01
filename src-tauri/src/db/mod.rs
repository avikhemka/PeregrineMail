//! Read-only queries over the engine's edgehill.db, and HTML sanitising. Owner: W3.
//!
//! * Connections are opened lazily (the DB does not exist until the first `--mode migrate`)
//!   with `SQLITE_OPEN_READ_ONLY`, `PRAGMA query_only=1` and a busy timeout, kept in a small
//!   pool and used from `spawn_blocking`. Every statement goes through `prepare_cached`.
//! * While the DB is missing or not yet migrated (`user_version != 17`) every query returns
//!   empty results instead of an error.
//! * Thread lists are served from per-view "order snapshots" (see `queries.rs`), validated
//!   against `PRAGMA data_version` read on a dedicated watcher connection.

pub mod commands;
mod css;
pub mod queries;
pub mod sanitize;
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
    /// Serves `View::Split` snapshots (the `splits` module). Unset: split views are empty.
    split_source: Mutex<Option<Arc<dyn SplitSource>>>,
}

/// Something that can produce the ordered snapshot of one inbox split at a data_version.
/// Implementations cache per version and may call back into `Db` (e.g. `snapshot_for`).
pub trait SplitSource: Send + Sync {
    fn split_snapshot(&self, db: &Db, split_id: &str, version: i64) -> Result<Option<Arc<queries::Snapshot>>>;
}

impl Db {
    /// Opening is lazy: the DB may not exist until the first migrate.
    pub fn new(path: PathBuf) -> Self {
        Self {
            path,
            pool: Mutex::new(Vec::new()),
            watcher: Mutex::new(None),
            snapshots: Mutex::new(HashMap::new()),
            split_source: Mutex::new(None),
        }
    }

    pub fn set_split_source(&self, src: Arc<dyn SplitSource>) {
        *self.split_source.lock() = Some(src);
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
        match conn.query_row("PRAGMA data_version", [], |r| r.get(0)) {
            Ok(v) => Ok(Some(v)),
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

    fn snapshot_put(&self, key: ViewKey, snap: Arc<queries::Snapshot>) {
        let mut m = self.snapshots.lock();
        if m.len() >= SNAPSHOT_MAX && !m.contains_key(&key) {
            // Evict the stalest (lowest version, then arbitrary).
            if let Some(k) = m.iter().min_by_key(|(_, s)| s.version).map(|(k, _)| k.clone()) {
                m.remove(&k);
            }
        }
        m.insert(key, snap);
    }
}
