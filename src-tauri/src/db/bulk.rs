//! ACT-4 bulk actions without shipping the selection to the UI.
//!
//! ⌘A in a view of any size used to round-trip every row of the view (`thread_refs`, 10–28 MB
//! of JSON at 31k–100k threads) so the UI could build one engine task per 500 threads. Here
//! the selection stays in Rust:
//!
//! * `bulk_select(view, skip)` reads the view's order snapshot once and keeps, per thread, what
//!   an action and its undo need (account, unread, starred, folder/label ids). The UI gets a
//!   handle and per-account counts (a few hundred bytes).
//! * `bulk_queue(handle, skip, templates)` expands task templates (a task without its target
//!   key) into tasks of at most `MAX_TASK_TARGETS` threads and queues them on the engines. A
//!   template's filter picks the threads by their state at selection time, which is how undo
//!   restores exactly what each thread had (prior flags, labels it had or lacked).
//!   Chunk `k` of template `id` gets the task id `id.k`; the UI maps Task deltas back by that
//!   suffix. In filters, a template id means all of its threads, a chunk id that chunk's.
//! * `bulk_rows(handle, skip)` returns light rows for the rare actions that are not engine
//!   tasks (snooze, mute).
//!
//! Selections live in a small LRU (undo needs a selection for as long as the action is in the
//! undo history, which is 20 actions deep), bounded by count and by total rows; selections
//! never acted on go first, and the UI drops an unused one (`bulk_drop`) when it ends.

use std::collections::{HashMap, HashSet, VecDeque};
use std::rc::Rc;
use std::sync::{Arc, OnceLock};

use anyhow::Result;
use parking_lot::Mutex;
use rusqlite::types::Value as Sql;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::State;

use super::queries::PageKeys;
use super::Db;
use crate::state::AppState;
use crate::types::{CmdError, CmdResult, TaskQueueResult, ThreadRow, View};

/// Most threads in one engine task (same as the UI's MAX_TASK_TARGETS): no stdin line to the
/// engine is megabytes long.
pub const MAX_TASK_TARGETS: usize = 500;
/// Selections kept (LRU). Undo history is 20 deep; a few more for selections never used.
const KEEP: usize = 32;
/// Rows kept over all selections (~100–125 B each: about 50–60 MB at most). Past it the oldest
/// selections go, the ones never acted on first; the newest always stays.
const KEEP_ROWS: usize = 500_000;

/// One thread of a selection, as it was when the selection was made.
struct Prior {
    id: String,
    account: u16,
    unread: bool,
    starred: bool,
    /// Sort timestamp in the view (the row's lastMessageAt in the list).
    ts: i64,
    /// Indexes into `Selection::cats`.
    cats: Vec<u32>,
}

pub struct Selection {
    accounts: Vec<String>,
    cats: Vec<String>,
    rows: Vec<Prior>,
    /// Task id (template id and every chunk id) → row indexes it targeted.
    tasks: HashMap<String, Vec<u32>>,
    /// Folder / label ids are read on first use (the first bulk_queue, before any task of the
    /// selection reaches the engine), so ⌘A answers sooner.
    cats_loaded: bool,
    db: Option<Arc<Db>>,
}

const THREADS_BY_ID: &str = "SELECT id, accountId, unread, starred FROM Thread WHERE id IN rarray(?1)";
const THREADS_BY_ROWID: &str = "SELECT rowid, id, accountId, unread, starred FROM Thread WHERE rowid IN rarray(?1)";
const CATS_BY_ID: &str = "SELECT id, value FROM ThreadCategory WHERE id IN rarray(?1)";
/// Keys per query (rarray lookups).
const BATCH: usize = 8192;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AccountCount {
    pub account_id: String,
    pub count: u32,
    pub unread: u32,
    pub starred: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BulkSummary {
    pub handle: String,
    pub total: u32,
    pub accounts: Vec<AccountCount>,
    /// Newest sort timestamp in the selection (0 when empty): rows newer than this arrived
    /// after ⌘A and are not in it.
    pub newest: i64,
}

/// Which threads of the selection a template applies to. Every condition must hold.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct BulkFilter {
    /// Only threads earlier tasks of this selection targeted (template or chunk ids).
    pub tasks: Option<Vec<String>>,
    /// Minus the threads of these tasks (chunks that failed).
    pub except_tasks: Vec<String>,
    /// Prior unread / starred state.
    pub unread: Option<bool>,
    pub starred: Option<bool>,
    /// Folder / label ids the thread had (all of them) / lacked (all of them).
    pub has: Vec<String>,
    pub lacks: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BulkTemplate {
    /// A task payload with `id`, `aid` and no target key; `threadIds` is filled in here.
    pub task: Value,
    #[serde(default)]
    pub filter: BulkFilter,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BulkRejected {
    pub id: String,
    pub error: CmdError,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BulkQueued {
    /// The template's task id.
    pub id: String,
    /// Tasks it became (0 when no thread matched).
    pub parts: u32,
    /// Threads targeted.
    pub count: u32,
    /// B8: some of its tasks are held until the engine is up (see `TaskQueueResult::held`).
    pub held: bool,
    /// Chunks the engine refused (never queued).
    pub rejected: Vec<BulkRejected>,
}

/// Chunk `k` of task `id`.
pub fn chunk_id(id: &str, k: usize) -> String {
    format!("{id}.{k}")
}

impl Selection {
    pub fn empty() -> Selection {
        Selection { accounts: Vec::new(), cats: Vec::new(), rows: Vec::new(), tasks: HashMap::new(), cats_loaded: true, db: None }
    }

    /// Every thread of `view` (in list order) minus `skip` and minus threads newer than
    /// `cutoff` (the top of the list on screen: mail that arrived after it is not selected):
    /// account and flags now, folder / label ids on first use (`ensure_cats`).
    pub fn build(db: &Arc<Db>, view: &View, skip: &HashSet<String>, cutoff: Option<i64>) -> Result<Selection> {
        let mut sel = Selection::empty();
        sel.cats_loaded = false;
        sel.db = Some(db.clone());
        let Some(version) = db.data_version()? else { return Ok(sel) };
        let Some(snap) = db.snapshot_for(view, version)? else { return Ok(sel) };
        let mut acc_ix: HashMap<String, u16> = HashMap::new();
        db.with_conn(|c| {
            sel.rows.reserve(snap.len());
            let mut start = 0;
            while start < snap.len() {
                let end = (start + BATCH).min(snap.len());
                let (keys, ts) = snap.page(start, end);
                for (id, account, unread, starred, ts) in threads_in_order(c, keys, ts)? {
                    if skip.contains(&id) || cutoff.is_some_and(|c| ts > c) {
                        continue;
                    }
                    let n = acc_ix.len() as u16;
                    let account = *acc_ix.entry(account).or_insert_with_key(|a| {
                        sel.accounts.push(a.clone());
                        n
                    });
                    sel.rows.push(Prior { id, account, unread, starred, ts, cats: Vec::new() });
                }
                start = end;
            }
            Ok(())
        })?;
        Ok(sel)
    }

    /// Read every row's folder / label ids (once; a failed read is retried on the next use).
    pub fn ensure_cats(&mut self) -> Result<()> {
        if self.cats_loaded {
            return Ok(());
        }
        let Some(db) = self.db.clone() else {
            self.cats_loaded = true;
            return Ok(());
        };
        let pos: HashMap<&str, usize> = self.rows.iter().enumerate().map(|(i, r)| (r.id.as_str(), i)).collect();
        let mut cat_ix: HashMap<String, u32> = HashMap::new();
        let mut found: Vec<(usize, u32)> = Vec::new();
        let mut cats: Vec<String> = Vec::new();
        let read = db.with_conn(|c| {
            let mut stmt = c.prepare_cached(CATS_BY_ID)?;
            for chunk in self.rows.chunks(BATCH) {
                let arr = Rc::new(chunk.iter().map(|r| Sql::Text(r.id.clone())).collect::<Vec<_>>());
                let mut rs = stmt.query([arr])?;
                while let Some(r) = rs.next()? {
                    let (Some(t), Some(v)) = (r.get::<_, Option<String>>(0)?, r.get::<_, Option<String>>(1)?) else { continue };
                    let Some(&i) = pos.get(t.as_str()) else { continue };
                    let n = cat_ix.len() as u32;
                    let ix = *cat_ix.entry(v).or_insert_with_key(|v| {
                        cats.push(v.clone());
                        n
                    });
                    found.push((i, ix));
                }
            }
            Ok(())
        })?;
        if read.is_none() {
            anyhow::bail!("the mail database is not ready");
        }
        // Only now: a read that failed above left the selection as it was.
        self.cats = cats;
        for r in &mut self.rows {
            r.cats.clear();
        }
        for (i, ix) in found {
            self.rows[i].cats.push(ix);
        }
        self.cats_loaded = true;
        self.db = None;
        Ok(())
    }

    pub fn summary(&self, handle: String) -> BulkSummary {
        let mut accounts: Vec<AccountCount> = self
            .accounts
            .iter()
            .map(|a| AccountCount { account_id: a.clone(), count: 0, unread: 0, starred: 0 })
            .collect();
        for r in &self.rows {
            let a = &mut accounts[r.account as usize];
            a.count += 1;
            a.unread += r.unread as u32;
            a.starred += r.starred as u32;
        }
        let newest = self.rows.iter().map(|r| r.ts).max().unwrap_or(0);
        BulkSummary { handle, total: self.rows.len() as u32, accounts, newest }
    }

    fn cat(&self, id: &str) -> Option<u32> {
        self.cats.iter().position(|c| c == id).map(|i| i as u32)
    }

    /// Row indexes a template applies to, in list order.
    fn matching(&self, account: &str, f: &BulkFilter, skip: &HashSet<String>) -> Vec<u32> {
        let Some(acc) = self.accounts.iter().position(|a| a == account).map(|i| i as u16) else { return Vec::new() };
        // A label the selection never saw: no thread had it (so `has` matches nothing and
        // `lacks` matches everything).
        let has: Option<Vec<u32>> = f.has.iter().map(|id| self.cat(id)).collect();
        let Some(has) = has else { return Vec::new() };
        let lacks: Vec<u32> = f.lacks.iter().filter_map(|id| self.cat(id)).collect();
        let except: HashSet<u32> = f.except_tasks.iter().filter_map(|t| self.tasks.get(t)).flatten().copied().collect();
        let ok = |i: u32| {
            let r = &self.rows[i as usize];
            r.account == acc
                && !except.contains(&i)
                && !skip.contains(&r.id)
                && f.unread.is_none_or(|u| r.unread == u)
                && f.starred.is_none_or(|s| r.starred == s)
                && has.iter().all(|c| r.cats.contains(c))
                && !lacks.iter().any(|c| r.cats.contains(c))
        };
        match &f.tasks {
            None => (0..self.rows.len() as u32).filter(|&i| ok(i)).collect(),
            Some(ts) => {
                let mut seen = HashSet::new();
                let mut out: Vec<u32> = ts
                    .iter()
                    .filter_map(|t| self.tasks.get(t))
                    .flatten()
                    .copied()
                    .filter(|&i| seen.insert(i) && ok(i))
                    .collect();
                out.sort_unstable();
                out
            }
        }
    }

    /// Expand templates into engine tasks (in template order, chunks in list order) and remember
    /// which threads each task targeted. Returns the tasks and, per template, its chunk count
    /// and thread count.
    pub fn expand(&mut self, templates: &[BulkTemplate], skip: &HashSet<String>) -> Result<(Vec<Value>, Vec<(String, u32, u32)>), CmdError> {
        self.ensure_cats()?;
        let mut tasks = Vec::new();
        let mut out = Vec::new();
        for t in templates {
            let Value::Object(obj) = &t.task else { return Err(CmdError::new("invalid", "template task must be an object")) };
            let id = obj.get("id").and_then(Value::as_str).filter(|s| !s.is_empty() && !s.contains('.'));
            let aid = obj.get("aid").and_then(Value::as_str);
            let (Some(id), Some(aid)) = (id, aid) else {
                return Err(CmdError::new("invalid", "template task needs an id (no dots) and an aid"));
            };
            if obj.contains_key("messageIds") {
                return Err(CmdError::new("invalid", "bulk templates are thread-scoped"));
            }
            let rows = self.matching(aid, &t.filter, skip);
            let parts = rows.len().div_ceil(MAX_TASK_TARGETS);
            for (k, chunk) in rows.chunks(MAX_TASK_TARGETS).enumerate() {
                let cid = chunk_id(id, k);
                let mut task = obj.clone();
                task.insert("id".into(), Value::String(cid.clone()));
                task.insert(
                    "threadIds".into(),
                    Value::Array(chunk.iter().map(|&i| Value::String(self.rows[i as usize].id.clone())).collect()),
                );
                tasks.push(Value::Object(task));
                self.tasks.insert(cid, chunk.to_vec());
            }
            self.tasks.insert(id.to_string(), rows.clone());
            out.push((id.to_string(), parts as u32, rows.len() as u32));
        }
        Ok((tasks, out))
    }

    /// Light rows (id, account, flags, category ids) of the selection minus `skip`.
    pub fn rows(&mut self, skip: &HashSet<String>) -> Result<Vec<ThreadRow>> {
        self.ensure_cats()?;
        Ok(self.light(skip))
    }

    fn light(&self, skip: &HashSet<String>) -> Vec<ThreadRow> {
        self.rows
            .iter()
            .filter(|r| !skip.contains(&r.id))
            .map(|r| ThreadRow {
                id: r.id.clone(),
                account_id: self.accounts[r.account as usize].clone(),
                subject: String::new(),
                snippet: String::new(),
                participants: Vec::new(),
                message_count: 0,
                unread: r.unread,
                starred: r.starred,
                has_attachments: false,
                last_message_at: r.ts,
                category_ids: r.cats.iter().map(|&c| self.cats[c as usize].clone()).collect(),
                server: false,
            })
            .collect()
    }

    /// Ids every task of this selection targeted (for `skip_handles` of a later selection).
    fn acted(&self) -> impl Iterator<Item = &str> {
        let mut seen = HashSet::new();
        self.tasks.values().flatten().copied().filter(move |i| seen.insert(*i)).map(|i| self.rows[i as usize].id.as_str())
    }
}

type Light = (String, String, bool, bool, i64);

/// (id, account, unread, starred, sort ts) of `keys`, in key order (threads that have gone are
/// skipped). `ts[i]` is the sort timestamp of `keys[i]`.
fn threads_in_order(c: &Connection, keys: PageKeys<'_>, ts: &[i64]) -> Result<Vec<Light>> {
    let flag = |v: Option<f64>| v.unwrap_or(0.0) > 0.0;
    let at = |i: usize| ts.get(i).copied().unwrap_or(0);
    match keys {
        PageKeys::Ids(ids) => {
            let pos: HashMap<&str, usize> = ids.iter().enumerate().map(|(i, id)| (*id, i)).collect();
            let mut out: Vec<Option<Light>> = vec![None; ids.len()];
            let arr = Rc::new(ids.iter().map(|s| Sql::Text(s.to_string())).collect::<Vec<_>>());
            let mut stmt = c.prepare_cached(THREADS_BY_ID)?;
            let mut rs = stmt.query([arr])?;
            while let Some(r) = rs.next()? {
                let id: String = r.get(0)?;
                if let Some(&i) = pos.get(id.as_str()) {
                    out[i] = Some((id, r.get::<_, Option<String>>(1)?.unwrap_or_default(), flag(r.get(2)?), flag(r.get(3)?), at(i)));
                }
            }
            Ok(out.into_iter().flatten().collect())
        }
        PageKeys::Rowids(rowids) => {
            let pos: HashMap<i64, usize> = rowids.iter().enumerate().map(|(i, id)| (*id, i)).collect();
            let mut out: Vec<Option<Light>> = vec![None; rowids.len()];
            let arr = Rc::new(rowids.iter().map(|r| Sql::Integer(*r)).collect::<Vec<_>>());
            let mut stmt = c.prepare_cached(THREADS_BY_ROWID)?;
            let mut rs = stmt.query([arr])?;
            while let Some(r) = rs.next()? {
                if let Some(&i) = pos.get(&r.get::<_, i64>(0)?) {
                    out[i] = Some((r.get(1)?, r.get::<_, Option<String>>(2)?.unwrap_or_default(), flag(r.get(3)?), flag(r.get(4)?), at(i)));
                }
            }
            Ok(out.into_iter().flatten().collect())
        }
    }
}

/// The selections, newest last.
#[derive(Default)]
pub struct BulkStore {
    inner: Mutex<(u64, VecDeque<(String, Arc<Mutex<Selection>>)>)>,
}

impl BulkStore {
    pub fn insert(&self, sel: Selection) -> String {
        let mut g = self.inner.lock();
        g.0 += 1;
        let handle = format!("b{}", g.0);
        g.1.push_back((handle.clone(), Arc::new(Mutex::new(sel))));
        // Over budget: drop the oldest selection never acted on, else the oldest; never the new one.
        let size = |q: &VecDeque<(String, Arc<Mutex<Selection>>)>| q.iter().map(|(_, s)| s.lock().rows.len()).sum::<usize>();
        while g.1.len() > 1 && (g.1.len() > KEEP || size(&g.1) > KEEP_ROWS) {
            let last = g.1.len() - 1;
            let i = g.1.iter().take(last).position(|(_, s)| s.lock().tasks.is_empty()).unwrap_or(0);
            g.1.remove(i);
        }
        handle
    }

    /// Forget a selection (⌘A ended without an action).
    pub fn drop_handle(&self, handle: &str) -> bool {
        let mut g = self.inner.lock();
        let Some(i) = g.1.iter().position(|(h, _)| h == handle) else { return false };
        g.1.remove(i);
        true
    }

    #[cfg(test)]
    fn handles(&self) -> Vec<String> {
        self.inner.lock().1.iter().map(|(h, _)| h.clone()).collect()
    }

    pub fn get(&self, handle: &str) -> Option<Arc<Mutex<Selection>>> {
        let mut g = self.inner.lock();
        let i = g.1.iter().position(|(h, _)| h == handle)?;
        // Used: move to the back (most recent).
        let e = g.1.remove(i)?;
        let s = e.1.clone();
        g.1.push_back(e);
        Some(s)
    }

    /// `skip` plus every thread acted on by the selections in `handles`.
    pub fn skip_set(&self, skip: Vec<String>, handles: &[String]) -> HashSet<String> {
        let mut out: HashSet<String> = skip.into_iter().collect();
        for h in handles {
            if let Some(s) = self.get(h) {
                out.extend(s.lock().acted().map(str::to_string));
            }
        }
        out
    }
}

pub fn store() -> &'static BulkStore {
    static S: OnceLock<BulkStore> = OnceLock::new();
    S.get_or_init(BulkStore::default)
}

fn gone(handle: &str) -> CmdError {
    CmdError::new("not-found", format!("selection {handle} expired"))
}

/// Merge engine results back per template.
fn results(per_template: Vec<(String, u32, u32)>, tasks: &[Value], res: Vec<TaskQueueResult>) -> Vec<BulkQueued> {
    let mut rejected: HashMap<String, Vec<BulkRejected>> = HashMap::new();
    let mut held: HashSet<String> = HashSet::new();
    for (t, r) in tasks.iter().zip(res) {
        let cid = t.get("id").and_then(Value::as_str).unwrap_or_default().to_string();
        let base = cid.split('.').next().unwrap_or_default().to_string();
        if r.accepted {
            if r.held {
                held.insert(base);
            }
            continue;
        }
        let error = r.error.unwrap_or_else(|| CmdError::new("engine-not-running", "the mail engine refused it"));
        rejected.entry(base).or_default().push(BulkRejected { id: cid, error });
    }
    per_template
        .into_iter()
        .map(|(id, parts, count)| BulkQueued { rejected: rejected.remove(&id).unwrap_or_default(), held: held.contains(&id), id, parts, count })
        .collect()
}

// ------------------------------------------------------------------ commands

/// ⌘A: remember every thread of `view` (minus `skip` and the threads the pending selections
/// `skipHandles` acted on) and return per-account counts.
#[tauri::command]
pub async fn bulk_select(
    state: State<'_, AppState>,
    view: View,
    skip: Vec<String>,
    skip_handles: Option<Vec<String>>,
    cutoff: Option<i64>,
) -> CmdResult<BulkSummary> {
    let db = state.db.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let skip = store().skip_set(skip, &skip_handles.unwrap_or_default());
        let sel = Selection::build(&db, &view, &skip, cutoff)?;
        let total = sel.rows.len();
        let handle = store().insert(sel);
        let s = store().get(&handle).map(|s| s.lock().summary(handle.clone()));
        debug_assert!(s.as_ref().is_some_and(|s| s.total as usize == total));
        s.ok_or_else(|| gone(&handle))
    })
    .await
    .map_err(|e| CmdError::new("internal", e.to_string()))?
}

/// Expand `templates` over the selection (minus `skip`) and queue the tasks on the engines.
#[tauri::command]
pub async fn bulk_queue(
    state: State<'_, AppState>,
    handle: String,
    skip: Vec<String>,
    templates: Vec<BulkTemplate>,
) -> CmdResult<Vec<BulkQueued>> {
    let sel = store().get(&handle).ok_or_else(|| gone(&handle))?;
    let skip: HashSet<String> = skip.into_iter().collect();
    let engine = state.engine.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let (tasks, per) = sel.lock().expand(&templates, &skip)?;
        let res = if tasks.is_empty() { Vec::new() } else { engine.queue_tasks(tasks.clone()) };
        Ok(results(per, &tasks, res))
    })
    .await
    .map_err(|e| CmdError::new("internal", e.to_string()))?
}

/// Forget a selection that was never acted on (⌘A then Esc, or the view changed).
#[tauri::command]
pub fn bulk_drop(handle: String) -> CmdResult<bool> {
    Ok(store().drop_handle(&handle))
}

/// Light rows of the selection (snooze / mute of everything).
#[tauri::command]
pub async fn bulk_rows(handle: String, skip: Vec<String>) -> CmdResult<Vec<ThreadRow>> {
    let sel = store().get(&handle).ok_or_else(|| gone(&handle))?;
    let skip: HashSet<String> = skip.into_iter().collect();
    tauri::async_runtime::spawn_blocking(move || sel.lock().rows(&skip).map_err(CmdError::from))
        .await
        .map_err(|e| CmdError::new("internal", e.to_string()))?
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;
    use std::time::Instant;

    use serde_json::json;

    use super::*;

    fn repo() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..")
    }

    fn small() -> (TmpDb, Arc<Db>) {
        let dir = std::env::temp_dir().join(format!("peregrine-bulk-test-{}-{}", std::process::id(), {
            use std::sync::atomic::{AtomicU32, Ordering};
            static N: AtomicU32 = AtomicU32::new(0);
            N.fetch_add(1, Ordering::SeqCst)
        }));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("edgehill.db");
        std::fs::copy(repo().join("tests/fixtures/db/small.db"), &path).expect("small fixture missing");
        (TmpDb(dir), Arc::new(Db::new(path)))
    }
    struct TmpDb(PathBuf);
    impl Drop for TmpDb {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn role(r: &str) -> View {
        View::Role { role: r.into() }
    }

    fn ids(task: &Value) -> Vec<String> {
        task["threadIds"].as_array().unwrap().iter().map(|v| v.as_str().unwrap().to_string()).collect()
    }

    fn tpl(id: &str, aid: &str, extra: Value, filter: BulkFilter) -> BulkTemplate {
        let mut task = json!({"__cls": "ChangeUnreadTask", "id": id, "aid": aid, "status": "local", "v": 0, "metadata": [], "source": "peregrine", "unread": false});
        if let Value::Object(e) = extra {
            task.as_object_mut().unwrap().extend(e);
        }
        BulkTemplate { task, filter }
    }

    #[test]
    fn selection_matches_the_view_and_counts_per_account() {
        let (_d, db) = small();
        for r in ["inbox", "all", "starred", "trash"] {
            let refs = db.thread_refs(&role(r)).unwrap();
            let mut sel = Selection::build(&db, &role(r), &HashSet::new(), None).unwrap();
            let s = sel.summary("h".into());
            assert_eq!(s.total, refs.total, "{r}");
            let rows = sel.rows(&HashSet::new()).unwrap();
            assert_eq!(rows.iter().map(|x| &x.id).collect::<Vec<_>>(), refs.rows.iter().map(|x| &x.id).collect::<Vec<_>>(), "{r}: list order");
            for (a, b) in rows.iter().zip(&refs.rows) {
                assert_eq!((&a.account_id, a.unread, a.starred, &a.category_ids), (&b.account_id, b.unread, b.starred, &b.category_ids));
            }
            for a in &s.accounts {
                let mine: Vec<_> = refs.rows.iter().filter(|x| x.account_id == a.account_id).collect();
                assert_eq!(a.count as usize, mine.len());
                assert_eq!(a.unread as usize, mine.iter().filter(|x| x.unread).count());
                assert_eq!(a.starred as usize, mine.iter().filter(|x| x.starred).count());
            }
        }
        // Skipped ids are left out.
        let all = Selection::build(&db, &role("inbox"), &HashSet::new(), None).unwrap();
        let first = all.rows[0].id.clone();
        let less = Selection::build(&db, &role("inbox"), &HashSet::from([first.clone()]), None).unwrap();
        assert_eq!(less.rows.len() + 1, all.rows.len());
        assert!(less.rows.iter().all(|r| r.id != first));
    }

    #[test]
    fn expand_chunks_per_account_and_filters_by_prior_state() {
        let (_d, db) = small();
        let mut sel = Selection::build(&db, &role("all"), &HashSet::new(), None).unwrap();
        let s = sel.summary("h".into());
        let acc = s.accounts.iter().max_by_key(|a| a.count).unwrap().clone();
        let skip: HashSet<String> = HashSet::from([sel.rows.iter().find(|r| sel.accounts[r.account as usize] == acc.account_id).unwrap().id.clone()]);
        let (tasks, per) = sel.expand(&[tpl("T", &acc.account_id, json!({}), BulkFilter::default())], &skip).unwrap();
        let want = acc.count as usize - 1;
        assert_eq!(per, vec![("T".to_string(), want.div_ceil(MAX_TASK_TARGETS) as u32, want as u32)]);
        assert_eq!(tasks.len(), want.div_ceil(MAX_TASK_TARGETS));
        assert_eq!(tasks[0]["id"], "T.0");
        if tasks.len() > 1 {
            assert_eq!(tasks[1]["id"], "T.1");
        }
        let all: Vec<String> = tasks.iter().flat_map(ids).collect();
        assert_eq!(all.len(), want);
        assert!(tasks.iter().all(|t| ids(t).len() <= MAX_TASK_TARGETS && t["aid"] == acc.account_id.as_str() && t["unread"] == false));
        assert!(!all.iter().any(|id| skip.contains(id)));
        // Every task is accepted by the engine allowlist.
        for t in &tasks {
            crate::engine::tasks::task_from_json(t).unwrap();
        }

        // Undo by prior state: only the threads of T that were unread.
        let (back, per) = sel
            .expand(&[tpl("U", &acc.account_id, json!({"unread": true, "isUndo": true}), BulkFilter { tasks: Some(vec!["T".into()]), unread: Some(true), ..Default::default() })], &HashSet::new())
            .unwrap();
        let unread: HashSet<String> = sel.rows.iter().filter(|r| r.unread && all.contains(&r.id)).map(|r| r.id.clone()).collect();
        assert_eq!(per[0].2 as usize, unread.len());
        assert_eq!(back.iter().flat_map(ids).collect::<HashSet<_>>(), unread);

        // except_tasks drops a failed chunk (and only that chunk).
        let (_, per) = sel
            .expand(&[tpl("V", &acc.account_id, json!({}), BulkFilter { tasks: Some(vec!["T".into()]), except_tasks: vec!["T.0".into()], ..Default::default() })], &HashSet::new())
            .unwrap();
        assert_eq!(per[0].2 as usize, want - want.min(MAX_TASK_TARGETS));
        // A chunk id as `tasks` is that chunk only.
        let (_, per) = sel.expand(&[tpl("W", &acc.account_id, json!({}), BulkFilter { tasks: Some(vec!["T.0".into()]), ..Default::default() })], &HashSet::new()).unwrap();
        assert_eq!(per[0].2 as usize, want.min(MAX_TASK_TARGETS));
    }

    #[test]
    fn has_and_lacks_filter_on_categories() {
        let (_d, db) = small();
        let mut sel = Selection::build(&db, &role("all"), &HashSet::new(), None).unwrap();
        let rows = sel.rows(&HashSet::new()).unwrap();
        let r0 = &rows[0];
        let cat = r0.category_ids[0].clone();
        let aid = r0.account_id.clone();
        let mine = rows.iter().filter(|r| r.account_id == aid);
        let with: HashSet<String> = mine.clone().filter(|r| r.category_ids.contains(&cat)).map(|r| r.id.clone()).collect();
        let without: HashSet<String> = mine.filter(|r| !r.category_ids.contains(&cat)).map(|r| r.id.clone()).collect();
        let (t, _) = sel.expand(&[tpl("A", &aid, json!({}), BulkFilter { has: vec![cat.clone()], ..Default::default() })], &HashSet::new()).unwrap();
        assert_eq!(t.iter().flat_map(ids).collect::<HashSet<_>>(), with);
        let (t, _) = sel.expand(&[tpl("B", &aid, json!({}), BulkFilter { lacks: vec![cat.clone()], ..Default::default() })], &HashSet::new()).unwrap();
        assert_eq!(t.iter().flat_map(ids).collect::<HashSet<_>>(), without);
        // A label nobody had: `has` matches nothing, `lacks` everything.
        let (t, _) = sel.expand(&[tpl("C", &aid, json!({}), BulkFilter { has: vec!["nope".into()], ..Default::default() })], &HashSet::new()).unwrap();
        assert!(t.is_empty());
        let (_, per) = sel.expand(&[tpl("D", &aid, json!({}), BulkFilter { lacks: vec!["nope".into()], ..Default::default() })], &HashSet::new()).unwrap();
        assert_eq!(per[0].2 as usize, with.len() + without.len());
        // Bad templates are refused.
        assert!(sel.expand(&[tpl("E.1", &aid, json!({}), BulkFilter::default())], &HashSet::new()).is_err());
        assert!(sel.expand(&[tpl("F", &aid, json!({"messageIds": []}), BulkFilter::default())], &HashSet::new()).is_err());
    }

    #[test]
    fn store_skips_threads_of_pending_selections_and_expires() {
        let (_d, db) = small();
        let st = BulkStore::default();
        let mut sel = Selection::build(&db, &role("inbox"), &HashSet::new(), None).unwrap();
        let n = sel.rows.len();
        let aid = sel.accounts[0].clone();
        let (tasks, _) = sel.expand(&[tpl("T", &aid, json!({}), BulkFilter::default())], &HashSet::new()).unwrap();
        let acted: HashSet<String> = tasks.iter().flat_map(ids).collect();
        let h = st.insert(sel);
        let skip = st.skip_set(vec![], std::slice::from_ref(&h));
        assert_eq!(skip, acted);
        let again = Selection::build(&db, &role("inbox"), &skip, None).unwrap();
        assert_eq!(again.rows.len(), n - acted.len());
        // Selections never acted on go first: h survives a run of unused ones...
        for _ in 0..KEEP {
            st.insert(Selection::empty());
        }
        assert!(st.get(&h).is_some(), "acted-on selection kept while unused ones can go");
        assert_eq!(st.handles().len(), KEEP);
        // ...and expires once KEEP newer selections were acted on.
        for _ in 0..KEEP {
            let mut s = Selection::empty();
            s.tasks.insert("x".into(), Vec::new());
            st.insert(s);
        }
        assert!(st.get(&h).is_none(), "oldest selection expired");
        assert_eq!(st.handles().len(), KEEP);
    }

    #[test]
    fn store_is_bounded_by_rows_and_drops_unused_selections() {
        let st = BulkStore::default();
        let big = |acted: bool| {
            let mut s = Selection::empty();
            s.rows = (0..KEEP_ROWS / 2).map(|i| Prior { id: i.to_string(), account: 0, unread: false, starred: false, ts: 0, cats: Vec::new() }).collect();
            if acted {
                s.tasks.insert("t".into(), Vec::new());
            }
            s
        };
        let used = st.insert(big(true));
        let unused = st.insert(big(false));
        let newest = st.insert(big(false)); // over budget: the unused one goes, not the acted-on one
        assert_eq!(st.handles(), vec![used.clone(), newest.clone()]);
        assert!(st.drop_handle(&newest));
        assert!(!st.drop_handle(&unused));
        assert_eq!(st.handles(), vec![used]);
    }

    #[test]
    fn cutoff_leaves_out_newer_threads_and_rows_carry_timestamps() {
        let (_d, db) = small();
        let refs = db.thread_refs(&role("all")).unwrap();
        let mut sel = Selection::build(&db, &role("all"), &HashSet::new(), None).unwrap();
        let rows = sel.rows(&HashSet::new()).unwrap();
        assert_eq!(rows.iter().map(|r| r.last_message_at).collect::<Vec<_>>(), refs.rows.iter().map(|r| r.last_message_at).collect::<Vec<_>>());
        let newest = refs.rows.iter().map(|r| r.last_message_at).max().unwrap();
        assert_eq!(sel.summary("h".into()).newest, newest);
        let mut ts: Vec<i64> = refs.rows.iter().map(|r| r.last_message_at).collect();
        ts.sort_unstable();
        let cut = ts[ts.len() / 2];
        let older = Selection::build(&db, &role("all"), &HashSet::new(), Some(cut)).unwrap();
        assert_eq!(older.rows.len(), ts.iter().filter(|&&t| t <= cut).count());
        assert!(older.summary("h".into()).newest <= cut);
    }

    #[test]
    fn a_failed_category_read_is_retried() {
        let (dir, db) = small();
        let mut sel = Selection::build(&db, &role("inbox"), &HashSet::new(), None).unwrap();
        sel.db = Some(Arc::new(Db::new(dir.0.join("missing/edgehill.db"))));
        assert!(sel.ensure_cats().is_err());
        assert!(!sel.cats_loaded);
        sel.db = Some(db.clone());
        sel.ensure_cats().unwrap();
        assert!(sel.cats_loaded && sel.db.is_none());
        assert!(sel.rows.iter().any(|r| !r.cats.is_empty()));
    }

    #[test]
    fn results_group_rejections_by_template() {
        let tasks = vec![json!({"id": "A.0"}), json!({"id": "A.1"}), json!({"id": "B.0"})];
        let ok = |id: &str| TaskQueueResult { id: Some(id.into()), account_id: None, accepted: true, error: None, held: false };
        let res = vec![ok("A.0"), TaskQueueResult { id: Some("A.1".into()), account_id: None, accepted: false, error: Some(CmdError::new("engine-not-running", "x")), held: false }, ok("B.0")];
        let out = results(vec![("A".into(), 2, 600), ("B".into(), 1, 3)], &tasks, res);
        assert_eq!(out[0].rejected.len(), 1);
        assert_eq!(out[0].rejected[0].id, "A.1");
        assert!(out[1].rejected.is_empty());
    }

    /// `cargo test --release db::bulk::tests::timing_100k -- --ignored --nocapture` (100k fixture).
    /// Prints the select-all IPC payload (`ipc select_all bytes`) and timings.
    #[test]
    #[ignore]
    fn timing_100k() {
        let path = std::env::var_os("PEREGRINE_FIXTURE_DB").map(PathBuf::from).unwrap_or_else(|| repo().join("build/fixtures/edgehill.db"));
        assert!(path.exists(), "generate {} first", path.display());
        let db = Arc::new(Db::new(path));
        let pct = |mut v: Vec<f64>, p: f64| {
            v.sort_by(|a, b| a.partial_cmp(b).unwrap());
            v[((v.len() - 1) as f64 * p).round() as usize]
        };
        let mut worst_bytes = 0usize;
        for name in ["inbox", "all"] {
            let mut t = Vec::new();
            let mut q = Vec::new();
            let mut bytes = 0;
            let mut rows = 0;
            for i in 0..7 {
                let s = Instant::now();
                let mut sel = Selection::build(&db, &role(name), &HashSet::new(), None).unwrap();
                let st = BulkStore::default();
                rows = sel.rows.len();
                let summary = sel.summary(format!("b{i}"));
                t.push(s.elapsed().as_secs_f64() * 1e3);
                // What crosses the bridge for select all + archive: the summary, the templates
                // (one per account) and the per-template results.
                let templates: Vec<BulkTemplate> =
                    summary.accounts.iter().enumerate().map(|(k, a)| tpl(&format!("T{k}"), &a.account_id, json!({}), BulkFilter::default())).collect();
                let s = Instant::now();
                // First bulk_queue: reads the folder / label ids, then expands.
                let (tasks, per) = sel.expand(&templates, &HashSet::new()).unwrap();
                q.push(s.elapsed().as_secs_f64() * 1e3);
                let res: Vec<TaskQueueResult> = tasks.iter().map(|_| TaskQueueResult { id: None, account_id: None, accepted: true, error: None, held: false }).collect();
                let out = results(per, &tasks, res);
                bytes = serde_json::to_vec(&summary).unwrap().len() + serde_json::to_vec(&templates).unwrap().len() + serde_json::to_vec(&out).unwrap().len();
                let _ = st.insert(sel);
            }
            worst_bytes = worst_bytes.max(bytes);
            println!("bulk_select {name} [{rows} rows]  p50 {:.2} ms  p95 {:.2} ms  (n={})", pct(t.clone(), 0.5), pct(t.clone(), 0.95), t.len());
            println!("bulk_expand {name} [{rows} rows]  p50 {:.2} ms  p95 {:.2} ms  (n={})", pct(q.clone(), 0.5), pct(q.clone(), 0.95), q.len());
            let old = serde_json::to_vec(&db.thread_refs(&role(name)).unwrap()).unwrap().len();
            println!("ipc select_all {name}: {bytes} bytes (thread_refs was {old} bytes)");
        }
        println!("ipc select_all bytes {worst_bytes}");
    }
}
