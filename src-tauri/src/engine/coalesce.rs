//! Coalesces model deltas into one `mail:changed` event per account, flushed at most
//! `FLUSH_DELAY` after the first buffered delta (docs/m1-design.md). Also tracks folder sync
//! progress from `Folder.localStatus` for `account:state`: header sync (`busy`, the walk to
//! UID 1) apart from the offline body download (`peregrineBodiesBusy`, patch 0016).

use std::collections::{BTreeSet, HashMap};
use std::time::{Duration, Instant};

use serde_json::Value;

use super::delta::{Delta, DeltaKind};
use crate::types::{MailChangedEvent, SyncProgress};

pub const FLUSH_DELAY: Duration = Duration::from_millis(30);

#[derive(Debug)]
pub struct Coalescer {
    account_id: String,
    classes: BTreeSet<String>,
    threads: BTreeSet<String>,
    messages: BTreeSet<String>,
    first_at: Option<Instant>,
}

impl Coalescer {
    pub fn new(account_id: &str) -> Self {
        Self {
            account_id: account_id.to_string(),
            classes: BTreeSet::new(),
            threads: BTreeSet::new(),
            messages: BTreeSet::new(),
            first_at: None,
        }
    }

    pub fn add(&mut self, d: &Delta, now: Instant) {
        self.classes.insert(d.class.clone());
        self.threads.extend(d.thread_ids());
        self.messages.extend(d.message_ids());
        self.first_at.get_or_insert(now);
    }

    /// When the buffered changes must be flushed (None when empty).
    pub fn deadline(&self) -> Option<Instant> {
        self.first_at.map(|t| t + FLUSH_DELAY)
    }

    pub fn take(&mut self) -> Option<MailChangedEvent> {
        self.first_at.take()?;
        Some(MailChangedEvent {
            account_id: self.account_id.clone(),
            classes: std::mem::take(&mut self.classes).into_iter().collect(),
            thread_ids: std::mem::take(&mut self.threads).into_iter().collect(),
            message_ids: std::mem::take(&mut self.messages).into_iter().collect(),
        })
    }
}

#[derive(Debug, Clone)]
struct FolderInfo {
    name: String,
    role: String,
    status: Option<Value>,
}

/// Initial-sync progress of one folder, 0..1 (port of run_engine.py `folder_progress`).
/// The engine walks UIDs down from `uidnext`; `syncedMinUID <= 1` means fully scanned.
pub fn folder_progress(local_status: &Value) -> Option<f64> {
    let smin = local_status.get("syncedMinUID")?.as_f64()?;
    if smin <= 1.0 {
        return Some(1.0);
    }
    let uidnext = local_status
        .get("uidnext")
        .and_then(Value::as_f64)
        .unwrap_or(0.0);
    if uidnext <= 1.0 {
        return Some(0.0);
    }
    Some((1.0 - (smin - 1.0) / (uidnext - 1.0)).clamp(0.0, 1.0))
}

#[derive(Debug, Default)]
pub struct FolderTracker {
    folders: HashMap<String, FolderInfo>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SyncSummary {
    /// All known folders' headers fully scanned and none busy with header work.
    pub done: bool,
    pub progress: SyncProgress,
    /// Some folder's body prefetch still has work (patch 0016 `peregrineBodiesBusy`): the
    /// offline download, which is not header sync and does not make the account "syncing".
    pub bodies_busy: bool,
}

/// Folder `localStatus` key for body prefetch work (patch 0016).
const LS_BODIES_BUSY: &str = "peregrineBodiesBusy";

impl FolderTracker {
    pub fn update(&mut self, d: &Delta) {
        if d.class != "Folder" {
            return;
        }
        // A folder deleted on the server (or renamed: a new id) is unpersisted; its last
        // localStatus must not keep the account syncing or downloading.
        if d.kind == DeltaKind::Unpersist {
            for m in &d.models {
                if let Some(id) = m.get("id").and_then(Value::as_str) {
                    self.folders.remove(id);
                }
            }
            return;
        }
        for m in &d.models {
            let Some(id) = m.get("id").and_then(Value::as_str) else {
                continue;
            };
            let entry = self
                .folders
                .entry(id.to_string())
                .or_insert_with(|| FolderInfo {
                    name: String::new(),
                    role: String::new(),
                    status: None,
                });
            if let Some(p) = m.get("path").and_then(Value::as_str) {
                entry.name = p.to_string();
            }
            if let Some(r) = m.get("role").and_then(Value::as_str) {
                entry.role = r.to_string();
            }
            if let Some(s) = m.get("localStatus").filter(|s| s.is_object()) {
                entry.status = Some(s.clone());
            }
        }
    }

    pub fn summary(&self) -> Option<SyncSummary> {
        if self.folders.is_empty() {
            return None;
        }
        let mut total = 0.0;
        let mut done = true;
        let mut bodies_busy = false;
        let mut active: Vec<&FolderInfo> = Vec::new();
        for f in self.folders.values() {
            bodies_busy |= f
                .status
                .as_ref()
                .and_then(|s| s.get(LS_BODIES_BUSY)?.as_bool())
                .unwrap_or(false);
            let p = f.status.as_ref().and_then(folder_progress).unwrap_or(0.0);
            let busy = f
                .status
                .as_ref()
                .and_then(|s| s.get("busy")?.as_bool())
                .unwrap_or(false);
            total += p;
            if p < 1.0 || busy {
                done = false;
                active.push(f);
            }
        }
        active.sort_by_key(|f| (f.role != "inbox", f.role != "all", f.name.clone()));
        Some(SyncSummary {
            done,
            progress: SyncProgress {
                folder: active.first().map(|f| f.name.clone()),
                fraction: (total / self.folders.len() as f64) as f32,
            },
            bodies_busy,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::delta::{EngineLine, parse_line, tests::fixture_stdout};

    fn delta(line: &str) -> Delta {
        match parse_line(line) {
            EngineLine::Delta(d) => d,
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn coalesces_until_taken() {
        let t0 = Instant::now();
        let mut c = Coalescer::new("a");
        assert!(c.deadline().is_none());
        assert!(c.take().is_none());
        c.add(&delta(r#"{"type":"persist","modelClass":"Message","modelJSONs":[{"id":"m1","threadId":"t:1"},{"id":"m2","threadId":"t:2"}]}"#), t0);
        c.add(&delta(r#"{"type":"persist","modelClass":"Thread","modelJSONs":[{"id":"t:1"},{"id":"t:3"}]}"#), t0 + Duration::from_millis(10));
        c.add(
            &delta(r#"{"type":"persist","modelClass":"Task","modelJSONs":[{"id":"task"}]}"#),
            t0 + Duration::from_millis(20),
        );
        // Deadline is fixed by the first delta: at most 30 ms of latency.
        assert_eq!(c.deadline(), Some(t0 + FLUSH_DELAY));
        let e = c.take().unwrap();
        assert_eq!(e.account_id, "a");
        assert_eq!(e.classes, vec!["Message", "Task", "Thread"]);
        assert_eq!(e.thread_ids, vec!["t:1", "t:2", "t:3"]);
        assert_eq!(e.message_ids, vec!["m1", "m2"]);
        assert!(c.take().is_none());
        assert!(c.deadline().is_none());
    }

    #[test]
    fn fixture_session_coalesces_to_one_event() {
        let mut c = Coalescer::new("c0ffee-harness");
        let mut tracker = FolderTracker::default();
        let now = Instant::now();
        for l in fixture_stdout("dovecot-basic-session.jsonl") {
            if let EngineLine::Delta(d) = parse_line(&l) {
                tracker.update(&d);
                c.add(&d, now);
            }
        }
        let e = c.take().unwrap();
        // 14 messages in 12 threads (two replies), plus later task-driven updates of the same.
        assert_eq!(e.thread_ids.len(), 12);
        assert!(e.message_ids.len() >= 14);
        let s = tracker.summary().unwrap();
        assert!(s.done, "{s:?}");
        assert_eq!(s.progress.fraction, 1.0);
        assert_eq!(s.progress.folder, None);
    }

    #[test]
    fn progress_math() {
        let v: Value = serde_json::json!({"uidnext": 101, "syncedMinUID": 51});
        assert_eq!(folder_progress(&v), Some(0.5));
        assert_eq!(
            folder_progress(&serde_json::json!({"uidnext": 1, "syncedMinUID": 1})),
            Some(1.0)
        );
        assert_eq!(folder_progress(&serde_json::json!({})), None);
        let mut t = FolderTracker::default();
        t.update(&delta(r#"{"type":"persist","modelClass":"Folder","modelJSONs":[{"id":"a","path":"INBOX","role":"inbox","localStatus":{"uidnext":101,"syncedMinUID":51,"busy":true}},{"id":"b","path":"Sent","role":"sent"}]}"#));
        let s = t.summary().unwrap();
        assert!(!s.done);
        assert_eq!(s.progress.fraction, 0.25);
        assert_eq!(s.progress.folder.as_deref(), Some("INBOX"));
        assert!(!s.bodies_busy);
    }

    #[test]
    fn body_backlog_is_not_header_sync() {
        // Patch 0016: headers current everywhere, All Mail still prefetching bodies.
        let mut t = FolderTracker::default();
        t.update(&delta(r#"{"type":"persist","modelClass":"Folder","modelJSONs":[{"id":"a","path":"[Gmail]/All Mail","role":"all","localStatus":{"uidnext":30825,"syncedMinUID":1,"busy":false,"peregrineBodiesBusy":true}},{"id":"b","path":"[Gmail]/Spam","role":"spam","localStatus":{"uidnext":2465,"syncedMinUID":1,"busy":false}}]}"#));
        let s = t.summary().unwrap();
        assert!(s.done, "{s:?}");
        assert_eq!(s.progress.fraction, 1.0);
        assert!(s.bodies_busy);
        // The backlog drains.
        t.update(&delta(r#"{"type":"persist","modelClass":"Folder","modelJSONs":[{"id":"a","localStatus":{"uidnext":30825,"syncedMinUID":1,"busy":false,"peregrineBodiesBusy":false}}]}"#));
        let s = t.summary().unwrap();
        assert!(s.done && !s.bodies_busy, "{s:?}");
        // Header work (a wake marks every folder busy) is syncing again.
        t.update(&delta(r#"{"type":"persist","modelClass":"Folder","modelJSONs":[{"id":"b","localStatus":{"uidnext":2465,"syncedMinUID":1,"busy":true}}]}"#));
        assert!(!t.summary().unwrap().done);
    }

    #[test]
    fn unpersisted_folder_is_forgotten() {
        // A folder removed mid-backlog must not leave its stale flags behind.
        let mut t = FolderTracker::default();
        t.update(&delta(r#"{"type":"persist","modelClass":"Folder","modelJSONs":[{"id":"a","path":"INBOX","role":"inbox","localStatus":{"uidnext":30,"syncedMinUID":1,"busy":false}},{"id":"b","path":"Old","role":"","localStatus":{"uidnext":20,"syncedMinUID":5,"busy":true,"peregrineBodiesBusy":true}}]}"#));
        let s = t.summary().unwrap();
        assert!(!s.done && s.bodies_busy, "{s:?}");
        t.update(&delta(r#"{"type":"unpersist","modelClass":"Folder","modelJSONs":[{"id":"b"}]}"#));
        let s = t.summary().unwrap();
        assert!(s.done && !s.bodies_busy, "{s:?}");
    }
}
