//! B4: launch in one call. `bootstrap` returns everything the first frame needs (accounts,
//! mailboxes, settings, splits, the start view and its page 0), so the UI mounts once with
//! real rows: no splash, no skeleton, no inbox-then-split double fetch.
//!
//! The mail-DB part (mailboxes, splits, start view page 0) is prepared on the startup warm
//! thread (`start`, at the end of `setup`) while the webview loads; the first `bootstrap`
//! call takes it (waiting for it if needed). Later calls, and a call that finds the
//! prepared data already taken, read fresh. Contract: docs/m1-design.md "Launch (B4)".
//!
//! Page 0 never waits on split membership (the slow part, 100-600 ms on a big inbox): the
//! start view comes from the split definitions (app DB only) and its page 0 from the B1 inbox
//! head. The counted split list is read after it; the reply waits at most `COUNTS_WAIT` for
//! it, else carries the definitions with zero counts (the UI's catch-up refresh fills them).

use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::{Condvar, Mutex};
use serde::Serialize;
use tauri::State;

use crate::db::queries::ThreadPages;
use crate::db::Db;
use crate::settings::{Settings, SettingsSnapshot};
use crate::splits::{SplitEngine, SplitSummary};
use crate::state::AppState;
use crate::types::{AccountSummary, CmdError, CmdResult, Mailbox, View};

/// The list's page size (src/features/threads/useThreadPages.ts PAGE_SIZE).
pub const FIRST_PAGE: u32 = 100;
/// Process start (set first thing in `run`), for the launch log lines.
pub static STARTED: std::sync::OnceLock<Instant> = std::sync::OnceLock::new();

fn since_start_ms() -> f64 {
    STARTED.get().map(|t| t.elapsed().as_secs_f64() * 1e3).unwrap_or(0.0)
}

/// How long the first call waits for the warm thread before reading itself.
const WAIT: Duration = Duration::from_secs(3);
/// How long the first call waits for the split counts once page 0 is ready.
const COUNTS_WAIT: Duration = Duration::from_millis(120);

/// The mail-DB half of the reply.
#[derive(Debug, Clone)]
pub struct Prepared {
    pub mailboxes: Option<Vec<Mailbox>>,
    /// The split definitions without counts (`SplitEngine::defs`).
    pub splits: Option<Vec<SplitSummary>>,
    pub start_view: View,
    pub page: Option<ThreadPages>,
    pub ms: f64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Bootstrap {
    pub accounts: Vec<AccountSummary>,
    /// None when they could not be read (the UI fetches them itself).
    pub mailboxes: Option<Vec<Mailbox>>,
    pub settings: Option<SettingsSnapshot>,
    pub splits: Option<Vec<SplitSummary>>,
    /// What the UI shows first: the first split when splits are on, else the inbox.
    pub start_view: View,
    /// Page 0 of `start_view` (`limit` rows), as `threads_pages` returns it. None without
    /// accounts or when the mail DB is not ready.
    pub page: Option<ThreadPages>,
    pub limit: u32,
    /// B10: the UI logs keypress → paint and thread-open timings to the core log
    /// (`PEREGRINE_DEBUG_TIMINGS=1`, set by scripts/debug-app.sh).
    pub debug_timings: bool,
    /// How long the mail-DB part took to read (ms), for the log.
    pub prepared_ms: f64,
}

enum Slot<T> {
    Pending,
    Ready(T),
    Taken,
}

/// The prepared data, handed from the warm thread to the first `bootstrap` call: page 0
/// first, then the counted split list.
pub struct Boot {
    slot: Mutex<(Slot<Box<Prepared>>, Slot<Option<Vec<SplitSummary>>>)>,
    cv: Condvar,
}

impl Default for Boot {
    fn default() -> Self {
        Boot { slot: Mutex::new((Slot::Pending, Slot::Pending)), cv: Condvar::new() }
    }
}

impl Boot {
    pub fn put(&self, p: Prepared) {
        let mut s = self.slot.lock();
        if matches!(s.0, Slot::Pending) {
            s.0 = Slot::Ready(Box::new(p));
        }
        self.cv.notify_all();
    }

    /// The counted split list (None when it could not be read).
    pub fn put_counts(&self, list: Option<Vec<SplitSummary>>) {
        let mut s = self.slot.lock();
        if matches!(s.1, Slot::Pending) {
            s.1 = Slot::Ready(list);
        }
        self.cv.notify_all();
    }

    /// The counted split list, once: waits up to `wait`. None when not ready in time (the
    /// reply then carries the definitions), failed, or already taken.
    pub fn take_counts(&self, wait: Duration) -> Option<Vec<SplitSummary>> {
        let deadline = Instant::now() + wait;
        let mut s = self.slot.lock();
        while matches!(s.1, Slot::Pending) {
            if self.cv.wait_until(&mut s, deadline).timed_out() {
                break;
            }
        }
        match std::mem::replace(&mut s.1, Slot::Taken) {
            Slot::Ready(l) => l,
            _ => None,
        }
    }

    /// The prepared data, once: waits up to `wait` while it is being prepared. None when it
    /// was already taken, or not ready in time (the caller reads fresh).
    pub fn take(&self, wait: Duration) -> Option<Prepared> {
        let deadline = Instant::now() + wait;
        let mut s = self.slot.lock();
        while matches!(s.0, Slot::Pending) {
            if self.cv.wait_until(&mut s, deadline).timed_out() {
                break;
            }
        }
        match std::mem::replace(&mut s.0, Slot::Taken) {
            Slot::Ready(p) => Some(*p),
            Slot::Pending => {
                // Too slow: let the warm thread's late result go unused.
                None
            }
            Slot::Taken => None,
        }
    }
}

/// Splits are on when there is at least one besides Other (src/features/splits/useSplits.ts
/// `splitsEnabled`); then the inbox is shown as its first split (SPL-1).
pub fn start_view(splits: Option<&[SplitSummary]>) -> View {
    match splits {
        Some(list) if list.iter().any(|s| s.id != "other") => View::Split { id: list[0].id.clone() },
        _ => View::Role { role: "inbox".into() },
    }
}

/// Read the mail-DB half that page 0 needs: mailboxes, split definitions (no membership),
/// the start view and its page 0. Every step is best effort: a failure leaves that part out
/// and the UI fetches it the normal way.
pub fn prepare(db: &Arc<Db>, splits: &SplitEngine, me: &[String]) -> Prepared {
    let t0 = Instant::now();
    let ms = |t: Instant| t.elapsed().as_secs_f64() * 1e3;
    let mailboxes = db.mailboxes_list().map_err(|e| log::warn!("bootstrap: mailboxes: {e:#}")).ok();
    let t_mb = ms(t0);
    let t1 = Instant::now();
    let split_list = splits.defs().map_err(|e| log::warn!("bootstrap: splits: {e:#}")).ok();
    let t_sp = ms(t1);
    let start_view = start_view(split_list.as_deref());
    let t2 = Instant::now();
    let page = if me.is_empty() {
        None
    } else {
        match db.threads_pages(&start_view, &[0], FIRST_PAGE, me, None) {
            Ok(p) => {
                if let Some(at) = p.build_at {
                    db.build_in_background(start_view.clone(), at);
                }
                Some(p)
            }
            Err(e) => {
                log::warn!("bootstrap: first page: {e:#}");
                None
            }
        }
    };
    log::info!("bootstrap: read mailboxes {t_mb:.1} ms, split defs {t_sp:.1} ms, page 0 {:.1} ms", ms(t2));
    Prepared { mailboxes, splits: split_list, start_view, page, ms: ms(t0) }
}

/// Set once the launch read (page 0, then the split counts) is done.
static LAUNCH_READ: (Mutex<bool>, Condvar) = (Mutex::new(false), Condvar::new());

fn launch_read_done() {
    *LAUNCH_READ.0.lock() = true;
    LAUNCH_READ.1.notify_all();
}

/// Blocks until the launch read is done (at most `max`). Other launch-time split work (the
/// Dock badge count) waits for it: a full membership build running at the same time makes
/// page 0's B1 head read give up and wait for that build instead.
pub fn wait_for_launch_read(max: Duration) {
    let deadline = Instant::now() + max;
    let mut done = LAUNCH_READ.0.lock();
    while !*done {
        if LAUNCH_READ.1.wait_until(&mut done, deadline).timed_out() {
            break;
        }
    }
}

/// The counted split list (builds membership: the slow part).
pub fn counts(db: &Db, splits: &SplitEngine) -> Option<Vec<SplitSummary>> {
    let t = Instant::now();
    let list = splits.list(db).map_err(|e| log::warn!("bootstrap: split counts: {e:#}")).ok();
    log::info!("bootstrap: split counts {:.1} ms, {:.0} ms after start", t.elapsed().as_secs_f64() * 1e3, since_start_ms());
    list
}

/// Prepare on the warm thread, then run the rest of the warm (db::warm), then `after` (work
/// that should not compete with the first frame, such as the READ-3 trust set). Started at
/// the end of `setup`, after the split and pin sources are set.
pub fn start(boot: Arc<Boot>, db: Arc<Db>, splits: Arc<SplitEngine>, me: Vec<String>, after: impl FnOnce() + Send + 'static) {
    let spawned = std::thread::Builder::new().name("warm".into()).spawn(move || {
        let p = prepare(&db, &splits, &me);
        log::info!("bootstrap: prepared in {:.1} ms, {:.0} ms after start", p.ms, since_start_ms());
        boot.put(p);
        boot.put_counts(counts(&db, &splits));
        launch_read_done();
        if let Err(e) = crate::db::warm::run(&db, &splits, &me) {
            log::warn!("warm: {e:#}");
        }
        after();
    });
    if let Err(e) = spawned {
        log::warn!("warm: spawn: {e}");
        launch_read_done();
    }
}

pub fn debug_timings() -> bool {
    std::env::var("PEREGRINE_DEBUG_TIMINGS").map(|v| v == "1").unwrap_or(false)
}

#[tauri::command]
pub async fn bootstrap(
    state: State<'_, AppState>,
    boot: State<'_, Arc<Boot>>,
    settings: State<'_, Arc<Settings>>,
    splits: State<'_, Arc<SplitEngine>>,
) -> CmdResult<Bootstrap> {
    let accounts: Vec<AccountSummary> = state
        .accounts
        .list()
        .into_iter()
        .map(|r| {
            let (s, detail) = state.engine.state_of(&r.id);
            r.summary(s, detail)
        })
        .collect();
    let me: Vec<String> = accounts.iter().map(|a| a.email.clone()).collect();
    let (db, boot, settings, splits) =
        (state.db.clone(), boot.inner().clone(), settings.inner().clone(), splits.inner().clone());
    let out = tauri::async_runtime::spawn_blocking(move || {
        let t = Instant::now();
        let (mut prepared, counted, warm) = match boot.take(WAIT) {
            Some(p) => {
                let c = boot.take_counts(COUNTS_WAIT);
                (p, c, true)
            }
            None => {
                let p = prepare(&db, &splits, &me);
                let c = counts(&db, &splits);
                (p, c, false)
            }
        };
        let counted_ok = counted.is_some();
        if counted.is_some() {
            prepared.splits = counted;
        }
        log::info!(
            "bootstrap: served in {:.1} ms, {:.0} ms after start ({}; read {:.1} ms; split counts {})",
            t.elapsed().as_secs_f64() * 1e3,
            since_start_ms(),
            if warm { "prepared at launch" } else { "read now" },
            prepared.ms,
            if counted_ok { "included" } else { "not ready, definitions only" }
        );
        let snapshot = settings.snapshot().map_err(|e| log::warn!("bootstrap: settings: {e}")).ok();
        // settings_get_all keeps settings.json current on load; do the same, off the reply path.
        std::thread::spawn(move || {
            let _ = settings.export();
        });
        let page = if me.is_empty() { None } else { prepared.page };
        Bootstrap {
            accounts,
            mailboxes: prepared.mailboxes,
            settings: snapshot,
            splits: prepared.splits,
            start_view: prepared.start_view,
            page,
            limit: FIRST_PAGE,
            debug_timings: debug_timings(),
            prepared_ms: prepared.ms,
        }
    })
    .await
    .map_err(|e| CmdError::new("internal", e.to_string()))?;
    if out.page.is_some() {
        crate::db::commands::note_first_page();
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn split(id: &str) -> SplitSummary {
        SplitSummary { id: id.into(), name: id.into(), unread: 0, total: 0, rules: None, error: None }
    }

    #[test]
    fn start_view_is_the_first_split_only_when_splits_are_on() {
        assert!(matches!(start_view(None), View::Role { ref role } if role == "inbox"));
        assert!(matches!(start_view(Some(&[])), View::Role { ref role } if role == "inbox"));
        assert!(matches!(start_view(Some(&[split("other")])), View::Role { ref role } if role == "inbox"));
        let v = start_view(Some(&[split("vip"), split("other")]));
        assert!(matches!(v, View::Split { ref id } if id == "vip"));
    }

    fn prepared(tag: &str) -> Prepared {
        Prepared { mailboxes: None, splits: None, start_view: View::Role { role: tag.into() }, page: None, ms: 0.0 }
    }

    #[test]
    fn prepared_data_is_handed_over_once() {
        let b = Boot::default();
        b.put(prepared("a"));
        b.put(prepared("b")); // a late second result never replaces the first
        let p = b.take(Duration::from_millis(1)).expect("ready");
        assert!(matches!(p.start_view, View::Role { ref role } if role == "a"));
        assert!(b.take(Duration::from_millis(1)).is_none(), "second call reads fresh");
    }

    #[test]
    fn take_waits_for_the_warm_thread_and_gives_up_after_the_deadline() {
        let b = Arc::new(Boot::default());
        let b2 = b.clone();
        let t = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(30));
            b2.put(prepared("late"));
        });
        assert!(b.take(Duration::from_secs(2)).is_some());
        t.join().unwrap();

        let slow = Boot::default();
        let t0 = Instant::now();
        assert!(slow.take(Duration::from_millis(20)).is_none());
        assert!(t0.elapsed() >= Duration::from_millis(20));
        slow.put(prepared("too late"));
        assert!(slow.take(Duration::from_millis(1)).is_none(), "after a timeout the slot stays taken");
    }

    #[test]
    fn split_counts_are_waited_for_briefly_then_left_out() {
        let b = Boot::default();
        let t0 = Instant::now();
        assert!(b.take_counts(Duration::from_millis(20)).is_none(), "not ready: definitions only");
        assert!(t0.elapsed() >= Duration::from_millis(20));
        b.put_counts(Some(vec![split("late")]));
        assert!(b.take_counts(Duration::from_millis(1)).is_none(), "a late list is not used");

        let b = Arc::new(Boot::default());
        let b2 = b.clone();
        let t = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(10));
            b2.put_counts(Some(vec![split("vip"), split("other")]));
        });
        assert_eq!(b.take_counts(Duration::from_secs(2)).map(|l| l.len()), Some(2));
        t.join().unwrap();
    }

    const ME: [&str; 2] = ["alex@acme-workspace.test", "alex.rivera@contoso-corp.test"];

    /// The prepared page 0 is what `threads_pages` serves for the same view; the split list
    /// it decides the start view from is the definitions, without counts.
    #[test]
    fn prepare_reads_the_start_views_page_0_from_split_definitions() {
        let repo = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..");
        let dir = tempfile::tempdir().unwrap();
        let mail = dir.path().join("edgehill.db");
        std::fs::copy(repo.join("tests/fixtures/db/small.db"), &mail).unwrap();
        let appdb = Arc::new(crate::appdb::AppDb::open(&dir.path().join("peregrine.db")).unwrap());
        let engine = Arc::new(SplitEngine::new(appdb, Box::new(|| ME.iter().map(|s| s.to_string()).collect())));
        let db = Arc::new(Db::new(mail));
        db.set_split_source(engine.clone());
        let me: Vec<String> = ME.iter().map(|s| s.to_string()).collect();

        let p = prepare(&db, &engine, &me);
        let defs = p.splits.clone().expect("split definitions");
        assert!(defs.iter().all(|s| s.unread == 0 && s.total == 0), "definitions carry no counts");
        assert_eq!(defs.last().map(|s| s.id.as_str()), Some(crate::splits::OTHER_ID));
        // Default splits are on, so the start view is the first split.
        assert!(matches!(p.start_view, View::Split { ref id } if *id == defs[0].id));
        let page = p.page.expect("page 0");
        let rows = |pg: &ThreadPages| pg.pages.as_ref().unwrap()[0].rows.iter().map(|r| r.id.clone()).collect::<Vec<_>>();
        assert!(!rows(&page).is_empty());

        let counted = counts(&db, &engine).expect("counted list");
        assert_eq!(counted.iter().map(|s| &s.id).collect::<Vec<_>>(), defs.iter().map(|s| &s.id).collect::<Vec<_>>());
        let direct = db.threads_pages(&p.start_view, &[0], FIRST_PAGE, &me, None).unwrap();
        assert_eq!(rows(&page), rows(&direct), "same rows as threads_pages");

        // No accounts: no page.
        assert!(prepare(&db, &engine, &[]).page.is_none());
    }
}
