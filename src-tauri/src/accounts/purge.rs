//! ACC-6: removing an account deletes its local data. The flow (`remove_account`):
//!
//! 1. stop its engine and wait for the process to exit (a send already on the wire gets up
//!    to a minute to finish first);
//! 2. list its attachment directories on disk (File rows in the read-only mail DB, read
//!    before the reset deletes them) and which threads with AI cache rows are its own. If
//!    that fails the removal stops here, nothing deleted;
//! 3. `--mode reset`: the engine deletes the account's mail-DB rows. On failure nothing else
//!    is touched and the record and token stay, so the removal can be retried;
//! 4. app DB: `Compose::forget_account` drops its drafts, outbox rows (every state), snoozes,
//!    follow-ups, undo history, identities and their From rules (`AppDb::delete_account`),
//!    plus staged attachment copies and send bookkeeping; the AI cache rows of its threads
//!    (summaries, one-line summaries and AI categories: text derived from its mail; the
//!    threads are listed in step 2, `ai_cache` has no account column); the workflow and
//!    settings owners then drop their own per-account entries (`AccountDataOwner`);
//! 5. files: the attachment files from step 2 and the engine logs `mailsync-<id>.log` with
//!    their rotations;
//! 6. Keychain item and `accounts.json` record (`AccountStore::remove`);
//!    then the derived cache files that mix every account's data (`cache_files`);
//! 7. `mail:changed` + `account:state stopped` (`Supervisor::announce_removed`).
//!
//! Nothing here touches the server.

use std::path::{Path, PathBuf};

use rusqlite::Connection;
use serde::Serialize;

use crate::appdb::AccountPurge;
use crate::compose::Compose;
use crate::db::Db;
use crate::engine::Supervisor;
use crate::types::{CmdError, CmdResult};

use super::AccountStore;

/// Something else that keeps per-account state (workflow bookkeeping, settings). Called after
/// the app-DB rows are gone.
pub trait AccountDataOwner: Send + Sync {
    fn account_removed(&self, account_id: &str);
}

/// What a removal deleted (logged; returned to tests).
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemovalReport {
    pub app_db: AccountPurge,
    pub attachment_files: usize,
    pub log_files: usize,
    /// AI cache rows (summaries, one-line summaries, AI categories) of the account's threads.
    pub ai_cache: usize,
}

/// Account ids are hex digests (`engine_json::id_for_account`). Anything else is never used
/// to build a path.
fn safe_id(account_id: &str) -> bool {
    !account_id.is_empty()
        && account_id.len() <= 128
        && account_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// The on-disk directories of the account's attachments, one per File row:
/// `files/<id[0:2]>/<id[2:4]>/<id>/` (the engine writes `<name>` inside it). The whole
/// directory is the file's, so removal does not depend on how the name was made safe.
pub fn attachment_dirs(
    c: &Connection,
    files_root: &Path,
    account_id: &str,
) -> anyhow::Result<Vec<PathBuf>> {
    let ids: Vec<String> = c
        .prepare("SELECT id FROM File WHERE accountId = ?1")?
        .query_map([account_id], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    let mut out = Vec::with_capacity(ids.len());
    for id in ids {
        if let Some(info) = crate::reading::files::lookup(c, &id)?
            && let Some(p) = crate::reading::files::local_path(files_root, &info)
            && let Some(dir) = p.parent()
        {
            out.push(dir.to_path_buf());
        }
    }
    Ok(out)
}

/// Of `thread_ids`, the ones that belong to `account_id` (Thread rows in the mail DB). Used
/// for the AI cache, which is keyed by thread only.
pub fn threads_of_account(c: &Connection, account_id: &str, thread_ids: &[String]) -> anyhow::Result<Vec<String>> {
    let mut st = c.prepare("SELECT 1 FROM Thread WHERE id = ?1 AND accountId = ?2")?;
    let mut out = Vec::new();
    for id in thread_ids {
        if st.exists([id.as_str(), account_id])? {
            out.push(id.clone());
        }
    }
    Ok(out)
}

/// Delete one attachment directory (`files/aa/bb/<id>`, exactly three levels under
/// `files_root`) with what is in it, then its parents while they are empty. Anything else is
/// ignored. Returns whether a directory was deleted.
pub fn remove_dir_under(files_root: &Path, dir: &Path) -> bool {
    let Ok(rel) = dir.strip_prefix(files_root) else {
        return false;
    };
    let parts: Vec<_> = rel.components().collect();
    if parts.len() != 3
        || !parts
            .iter()
            .all(|c| matches!(c, std::path::Component::Normal(_)))
    {
        return false;
    }
    // A symlink in its place is unlinked, never followed.
    let removed = match std::fs::symlink_metadata(dir) {
        Ok(m) if m.is_dir() => std::fs::remove_dir_all(dir).is_ok(),
        Ok(_) => std::fs::remove_file(dir).is_ok(),
        Err(_) => false,
    };
    let mut up = dir.parent();
    while let Some(d) = up {
        if d == files_root || !d.starts_with(files_root) || std::fs::remove_dir(d).is_err() {
            break;
        }
        up = d.parent();
    }
    removed
}

/// Delete the cached preview / open copies (`<cache>/<file id>/`) of the files whose engine
/// directories (`files/xx/yy/<file id>/`) are `dirs`. Returns how many went.
pub fn remove_cached_copies(cache: &Path, dirs: &[PathBuf]) -> usize {
    dirs.iter()
        .filter_map(|d| d.file_name())
        .map(|id| cache.join(id.to_string_lossy().to_lowercase()))
        .filter(|p| p.parent() == Some(cache) && p.is_dir() && std::fs::remove_dir_all(p).is_ok())
        .count()
}

/// Delete `path` (a file under `files_root`) and then its parent directories while they are
/// empty, stopping at `files_root`. Paths outside `files_root` are ignored. Returns whether
/// a file was deleted.
pub fn remove_under(files_root: &Path, path: &Path) -> bool {
    if !path.starts_with(files_root)
        || path == files_root
        || path
            .components()
            .any(|c| c == std::path::Component::ParentDir)
    {
        return false;
    }
    let removed = std::fs::symlink_metadata(path).is_ok_and(|m| !m.is_dir())
        && std::fs::remove_file(path).is_ok();
    let mut dir = path.parent();
    while let Some(d) = dir {
        if d == files_root || !d.starts_with(files_root) {
            break;
        }
        // Fails (and stops) when the directory still has something in it.
        if std::fs::remove_dir(d).is_err() {
            break;
        }
        dir = d.parent();
    }
    removed
}

/// The engine's log for the account and its rotations. spdlog's rotating sink names them
/// `mailsync-<id>.1.log`…; `.log.N` is matched too (engine-protocol §1.5 writes it that way).
pub fn log_paths(engine_dir: &Path, account_id: &str) -> Vec<PathBuf> {
    if !safe_id(account_id) {
        return vec![];
    }
    let mut v = vec![engine_dir.join(format!("mailsync-{account_id}.log"))];
    for n in 1..=9 {
        v.push(engine_dir.join(format!("mailsync-{account_id}.{n}.log")));
        v.push(engine_dir.join(format!("mailsync-{account_id}.log.{n}")));
    }
    v
}

pub fn remove_logs(engine_dir: &Path, account_id: &str) -> usize {
    log_paths(engine_dir, account_id)
        .into_iter()
        .filter(|p| std::fs::remove_file(p).is_ok())
        .count()
}

/// Everything the removal touches.
pub struct Removal<'a> {
    pub accounts: &'a AccountStore,
    pub engine: &'a std::sync::Arc<Supervisor>,
    pub mail: &'a Db,
    pub compose: &'a Compose,
    pub owners: &'a [&'a dyn AccountDataOwner],
    /// The engine's `files/` directory.
    pub files_root: &'a Path,
    /// The engine's `CONFIG_DIR_PATH` (where its logs are).
    pub engine_dir: &'a Path,
    /// Derived cache files holding data of every account; deleted so they are rebuilt.
    pub cache_files: &'a [PathBuf],
    /// The reading side's attachment copies (`<cache>/<file id>/…`, docs/attachments.md
    /// §3.4): the account's go with its files.
    pub attachment_cache: Option<&'a Path>,
}

impl Removal<'_> {
    /// Run the whole removal (see the module docs). `reset_json` is the account JSON for
    /// `--mode reset` (`launch::reset_account_json`).
    pub async fn run(
        &self,
        account_id: &str,
        reset_json: &serde_json::Value,
    ) -> CmdResult<RemovalReport> {
        if self.accounts.get(account_id).is_none() {
            return Err(CmdError::new(
                "not-found",
                format!("no account {account_id}"),
            ));
        }
        // No engine may start for it from here on (e.g. a restart for a settings change that
        // was holding for a send): the reset must run with the sync process stopped.
        if !self.engine.begin_removal(account_id) {
            return Err(CmdError::new(
                "busy",
                "This account is already being removed.",
            ));
        }
        let was_running = self.engine.is_running(account_id);
        let mut deleting = false;
        let r = self.purge(account_id, reset_json, &mut deleting).await;
        if r.is_err() {
            self.engine.end_removal(account_id);
            self.accounts.end_purge(account_id);
            // Nothing was deleted (the listing or the reset failed): the account goes on as
            // before, so its sync resumes. After the reset its mail rows are gone and the
            // engine stays stopped until the removal is retried.
            if !deleting && was_running {
                self.engine.start_account(account_id);
            }
        }
        r
    }

    /// Threads of the account that have AI cache rows (read before the reset).
    fn ai_cache_threads(&self, account_id: &str) -> anyhow::Result<Vec<String>> {
        let cached = self.compose.appdb.ai_cache_thread_ids()?;
        if cached.is_empty() {
            return Ok(cached);
        }
        Ok(self
            .mail
            .with_conn(|c| threads_of_account(c, account_id, &cached))?
            .unwrap_or_default())
    }

    async fn purge(
        &self,
        account_id: &str,
        reset_json: &serde_json::Value,
        deleting: &mut bool,
    ) -> CmdResult<RemovalReport> {
        self.engine.stop_account_for_removal(account_id).await;
        // After the reset the File rows are gone and the files could no longer be told from
        // another account's, so a failed listing stops the removal while it can be retried.
        let attachments = self
            .mail
            .with_conn(|c| attachment_dirs(c, self.files_root, account_id))
            .map_err(|e| {
                log::error!("account_remove {account_id}: listing attachment files: {e:#}");
                CmdError::new(
                    "mail-db",
                    format!("Could not list the account's attachment files: {e:#}. Nothing was removed; try again."),
                )
            })?
            .unwrap_or_default();
        // The same goes for the AI cache: its rows name threads only, and after the reset
        // nothing says whose a thread was.
        let ai_threads = self.ai_cache_threads(account_id).map_err(|e| {
            log::error!("account_remove {account_id}: listing AI cache rows: {e:#}");
            CmdError::new(
                "mail-db",
                format!("Could not list the account's cached AI summaries: {e:#}. Nothing was removed; try again."),
            )
        })?;
        if let Err(e) = self.engine.reset_account(reset_json).await {
            log::error!("account_remove {account_id}: {e:#}");
            return Err(CmdError::new("reset-failed", format!("{e:#}")));
        }
        *deleting = true;
        // From now on compose / workflow no longer see the account (no identity re-seeding,
        // no sends), although its record stays until the Keychain item is gone.
        self.accounts.begin_purge(account_id);
        // Synchronous file and DB work: keep it off the async workers' hot path.
        let (app_db, attachment_files, log_files, ai_cache) =
            tokio::task::block_in_place(|| -> CmdResult<_> {
                let app_db = self.compose.forget_account(account_id).map_err(|e| {
                    CmdError::new(
                        "app-db",
                        format!(
                            "Could not delete the account's local data: {e}. Try removing it again."
                        ),
                    )
                })?;
                // Summaries and categories of its mail. The automatic AI queue no longer sees
                // the account (`begin_purge`), so nothing is written back.
                let ai_cache = self.compose.appdb.ai_cache_delete_threads(&ai_threads).map_err(|e| {
                    CmdError::new(
                        "app-db",
                        format!("Could not delete the account's cached AI summaries: {e}. Try removing it again."),
                    )
                })?;
                for o in self.owners {
                    o.account_removed(account_id);
                }
                let attachment_files = attachments
                    .iter()
                    .filter(|d| remove_dir_under(self.files_root, d))
                    .count();
                if let Some(cache) = self.attachment_cache {
                    remove_cached_copies(cache, &attachments);
                }
                let log_files = remove_logs(self.engine_dir, account_id);
                Ok((app_db, attachment_files, log_files, ai_cache))
            })?;
        self.accounts.remove(account_id).map_err(|e| {
            CmdError::new(
                "keychain",
                format!(
                    "Could not delete the account's Keychain item: {e:#}. Try removing it again."
                ),
            )
        })?;
        // Derived caches that hold mail metadata of every account (e.g. the splits feature
        // cache: thread ids and correspondents). They are rebuilt without the account.
        for p in self.cache_files {
            match std::fs::remove_file(p) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => log::warn!("account_remove {account_id}: {}: {e}", p.display()),
            }
        }
        // Tell the UI its rows are gone (sidebar mailboxes, unified thread list) and that it
        // stopped; also forgets its state (and the removal guard).
        self.engine.announce_removed(account_id);
        let report = RemovalReport {
            app_db,
            attachment_files,
            log_files,
            ai_cache,
        };
        log::info!(
            "account {account_id} removed: {} app-DB rows, {} AI cache rows, {} attachment files, {} log files",
            report.app_db.total(),
            report.ai_cache,
            report.attachment_files,
            report.log_files
        );
        Ok(report)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cached_copies_go_by_file_id_and_only_those() {
        let dir = tempfile::tempdir().unwrap();
        let cache = dir.path().join("Attachments");
        for id in ["abcd1gone", "ffee2kept"] {
            std::fs::create_dir_all(cache.join(id)).unwrap();
            std::fs::write(cache.join(id).join("x.pdf"), b"x").unwrap();
        }
        let dirs = [dir.path().join("files/ab/cd/ABCD1gone"), dir.path().join("files/zz/yy/missing")];
        assert_eq!(remove_cached_copies(&cache, &dirs), 1);
        assert!(!cache.join("abcd1gone").exists(), "matched case-insensitively, as the cache names it");
        assert!(cache.join("ffee2kept").exists());
    }

    #[test]
    fn remove_under_stays_inside_the_root_and_prunes_empty_dirs() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("files");
        let a = root.join("ab/cd/abcd1/a.pdf");
        let b = root.join("ab/cd/abcd2/b.pdf");
        for p in [&a, &b] {
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, b"x").unwrap();
        }
        let outside = dir.path().join("outside.txt");
        std::fs::write(&outside, b"x").unwrap();

        assert!(remove_under(&root, &a));
        assert!(!a.parent().unwrap().exists(), "empty <id> dir pruned");
        assert!(
            root.join("ab/cd").exists(),
            "shared parent kept while b is there"
        );
        assert!(remove_under(&root, &b));
        assert!(!root.join("ab").exists());
        assert!(root.exists(), "the root itself stays");
        assert!(!remove_under(&root, &outside));
        assert!(!remove_under(&root, &root.join("../outside.txt")));
        assert!(outside.exists());
        assert!(!remove_under(&root, &root.join("ab/missing")));
    }

    #[test]
    fn remove_dir_under_takes_the_whole_id_dir_and_nothing_else() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("files");
        let a = root.join("ab/cd/abcd1");
        std::fs::create_dir_all(&a).unwrap();
        // The engine's name for the file need not be the one we would compute.
        std::fs::write(a.join("odd name.pdf"), b"x").unwrap();
        std::fs::write(a.join("second"), b"x").unwrap();
        let b = root.join("ab/cd/abcd2");
        std::fs::create_dir_all(&b).unwrap();
        std::fs::write(b.join("b.pdf"), b"x").unwrap();
        let outside = dir.path().join("out/aa/bb");
        std::fs::create_dir_all(&outside).unwrap();

        assert!(remove_dir_under(&root, &a));
        assert!(!a.exists() && b.join("b.pdf").exists());
        for bad in [
            root.clone(),
            root.join("ab"),
            root.join("ab/cd"),
            root.join("ab/cd/abcd2/b.pdf"),
            root.join("ab/../ab/cd/abcd2"),
            outside.clone(),
        ] {
            assert!(!remove_dir_under(&root, &bad), "{}", bad.display());
        }
        assert!(b.join("b.pdf").exists() && outside.exists());
        assert!(!remove_dir_under(&root, &a), "already gone");
        assert!(remove_dir_under(&root, &b));
        assert!(!root.join("ab").exists() && root.exists());
    }

    #[test]
    fn logs_of_that_account_only() {
        let dir = tempfile::tempdir().unwrap();
        let d = dir.path();
        for n in [
            "mailsync-acc1.log",
            "mailsync-acc1.1.log",
            "mailsync-acc1.3.log",
            "mailsync-acc1.log.2",
            "mailsync-acc2.log",
            "edgehill.db",
        ] {
            std::fs::write(d.join(n), b"x").unwrap();
        }
        assert_eq!(remove_logs(d, "acc1"), 4);
        let mut left: Vec<String> = std::fs::read_dir(d)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        left.sort();
        assert_eq!(left, ["edgehill.db", "mailsync-acc2.log"]);
        assert!(log_paths(d, "../x").is_empty());
        assert!(log_paths(d, "").is_empty());
    }
}
