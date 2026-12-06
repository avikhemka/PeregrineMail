//! App database (`<support>/peregrine.db`): state the app owns, never the engine.
//! See docs/m1-design.md "App DB" and PRD §7.4.
//!
//! One writer connection behind a mutex (every mutation is one IMMEDIATE
//! transaction) plus one read-only connection for queries. WAL with
//! `synchronous=FULL` so a committed outbox transition survives power loss.
//! Pure storage + state logic: nothing here talks to the engine.

#![allow(dead_code)] // wired into commands/scheduler by later milestones

pub(crate) mod activity;
mod ai_cache;
mod ai_usage;
mod drafts;
mod followups;
pub(crate) mod identities;
pub(crate) mod insights;
mod migrations;
mod outbox;
mod purge;
mod reminders;
pub(crate) mod reply;
mod scheduler;
mod settings;
mod signatures;
mod snoozes;
mod splits;
mod undo;

use std::path::{Path, PathBuf};

use parking_lot::Mutex;
use rusqlite::{Connection, OpenFlags, Transaction, TransactionBehavior};

pub use ai_cache::AiCacheEntry;
pub use ai_usage::{AiUsageRow, COST_ESTIMATED, COST_PROVIDER, COST_UNKNOWN};
#[allow(unused_imports)]
pub use drafts::DraftRow;
#[allow(unused_imports)]
pub use followups::{FollowUp, FollowUpState, NewFollowUp};
#[allow(unused_imports)]
pub use identities::{FromRule, Identity, NewIdentity, ReplySigChoice, SigChoice};
pub use signatures::{Signature, SOURCE_GMAIL_PREFIX, SOURCE_MANUAL};
#[allow(unused_imports)]
pub use outbox::{AUTO_RETRY_DELAYS, NewOutboxItem, OutboxItem, OutboxState, Remind, SendMode};
#[allow(unused_imports)]
pub use purge::AccountPurge;
#[allow(unused_imports)]
pub use reminders::{RemindOp, RemindPrev, RemindRow, RemindWritten};
pub use reply::{ChipEventRow, ContactCard, EditLesson, ReplyFact, ReplyPair};
#[allow(unused_imports)]
pub use scheduler::{DueItems, THINK_LATER_KEY};
#[allow(unused_imports)]
pub use snoozes::{NewSnooze, Snooze, SnoozeState};
#[allow(unused_imports)]
pub use splits::Split;
#[allow(unused_imports)]
pub use undo::{UndoEntry, UNDO_CAPACITY};

#[derive(Debug, thiserror::Error)]
pub enum AppDbError {
    #[error("sqlite: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("json: {0}")]
    Json(#[from] serde_json::Error),
    #[error("io: {0}")]
    Io(#[from] std::io::Error),
    #[error("{kind} {id} not found")]
    NotFound { kind: &'static str, id: String },
    #[error("illegal {kind} transition for {id}: {from} -> {to}")]
    IllegalTransition {
        kind: &'static str,
        id: String,
        from: String,
        to: String,
    },
    #[error("conflict: {0}")]
    Conflict(String),
    #[error("app db schema version {found} is newer than this build ({supported})")]
    SchemaTooNew { found: i64, supported: i64 },
}

pub type Result<T> = std::result::Result<T, AppDbError>;

pub struct AppDb {
    path: PathBuf,
    writer: Mutex<Connection>,
    reader: Mutex<Connection>,
    /// Called with the key after every committed `setting_set` / `setting_delete`
    /// (M6: the settings module mirrors user settings to `settings.json`).
    setting_hook: parking_lot::RwLock<Option<SettingHook>>,
    /// Bumped after every committed setting or identity write (`config_gen`): lets readers
    /// cache values derived from settings / addresses (READ-3 image policy inputs).
    config_gen: std::sync::atomic::AtomicU64,
    /// The last day (days since 1970) the activity tables were pruned to retention: the prune
    /// rides on the first activity flush of a day, so the summary read stays read-only.
    pub(crate) activity_pruned: std::sync::atomic::AtomicI64,
}

pub type SettingHook = std::sync::Arc<dyn Fn(&str) + Send + Sync>;

pub fn default_path() -> PathBuf {
    crate::paths::support_dir().join("peregrine.db")
}

pub fn now_unix() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

impl AppDb {
    /// Generation of settings + identities: changes after every committed write of either.
    pub fn config_gen(&self) -> u64 {
        self.config_gen.load(std::sync::atomic::Ordering::Acquire)
    }

    pub(crate) fn bump_config_gen(&self) {
        self.config_gen.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
    }

    /// Open `<support>/peregrine.db` and run startup recovery (see [`AppDb::open`]).
    pub fn open_default() -> Result<Self> {
        Self::open(&default_path())
    }

    /// Open (creating if needed), migrate, and run crash recovery: any outbox row
    /// left in `sending` becomes `confirm-pending` with `interrupted = true`
    /// (call this at app start, before any engine is spawned).
    pub fn open(path: &Path) -> Result<Self> {
        let db = Self::open_without_recovery(path)?;
        let recovered = db.outbox_recover_after_restart(now_unix())?;
        if !recovered.is_empty() {
            log::warn!(
                "appdb: {} send(s) interrupted by a previous exit, now confirm-pending",
                recovered.len()
            );
        }
        Ok(db)
    }

    pub(crate) fn open_without_recovery(path: &Path) -> Result<Self> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let mut writer = Connection::open(path)?;
        writer.busy_timeout(std::time::Duration::from_secs(5))?;
        writer.pragma_update(None, "journal_mode", "WAL")?;
        writer.pragma_update(None, "synchronous", "FULL")?;
        writer.pragma_update(None, "foreign_keys", "ON")?;
        migrations::migrate(&mut writer)?;

        let reader = Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        reader.busy_timeout(std::time::Duration::from_secs(5))?;
        reader.pragma_update(None, "query_only", 1)?;

        Ok(Self {
            path: path.to_path_buf(),
            writer: Mutex::new(writer),
            reader: Mutex::new(reader),
            setting_hook: parking_lot::RwLock::new(None),
            config_gen: std::sync::atomic::AtomicU64::new(0),
            activity_pruned: std::sync::atomic::AtomicI64::new(i64::MIN),
        })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn schema_version(&self) -> Result<i64> {
        self.read(|c| Ok(c.query_row("PRAGMA user_version", [], |r| r.get(0))?))
    }

    /// Run `f` in one IMMEDIATE transaction on the writer; commit on `Ok`.
    pub(crate) fn write<T>(&self, f: impl FnOnce(&Transaction) -> Result<T>) -> Result<T> {
        let mut conn = self.writer.lock();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let out = f(&tx)?;
        tx.commit()?;
        Ok(out)
    }

    /// Run `f` on the read-only connection (sees every committed write).
    pub(crate) fn read<T>(&self, f: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
        let conn = self.reader.lock();
        f(&conn)
    }
}

pub(crate) fn new_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

pub(crate) fn to_json<T: serde::Serialize + ?Sized>(v: &T) -> Result<String> {
    Ok(serde_json::to_string(v)?)
}

/// Parse a JSON column inside a row mapper.
pub(crate) fn json_col<T: serde::de::DeserializeOwned>(
    row: &rusqlite::Row,
    idx: &str,
) -> rusqlite::Result<T> {
    let s: String = row.get(idx)?;
    serde_json::from_str(&s).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(e))
    })
}

#[cfg(test)]
pub(crate) mod testutil {
    use super::*;

    pub struct TestDb {
        pub db: AppDb,
        pub dir: tempfile::TempDir,
    }

    pub fn open() -> TestDb {
        let dir = tempfile::tempdir().unwrap();
        let db = AppDb::open(&dir.path().join("peregrine.db")).unwrap();
        TestDb { db, dir }
    }
}
