//! Supervisor lifecycle tests against a fake `mailsync` (a /bin/sh script). Covers the M1
//! review fixes: migrate retry, one-shot tracking on shutdown, pid cleared on run_once error
//! paths, stale `ProcessAccountSecretsUpdated` after a re-sign-in, restart, removal events.

use std::sync::Arc;
use std::time::Duration;

use parking_lot::Mutex;
use serde_json::json;

use super::*;

const ACCT: &str = "acct-fake";

/// `--mode migrate`: fails while `$CONFIG_DIR_PATH/migrate-fail` exists, sleeps while
/// `migrate-hang` exists (exec, so the pid is the sleeper); counts runs in `migrate-count`.
/// `--mode sync`: reads stdin; prints `$SECRETS_LINE` for each wake-workers packet. With
/// `CLOSE_STDIN=1` it closes stdin at once (the handshake write fails). `search-remote` and
/// `search-remote-cancel` lines are appended to `search-packets`; a search is answered with
/// one finished `ProcessSearchResult` (thread `t:1`) unless its line contains `noanswer`.
/// Every stdin line is appended to `stdin-log`; after a line containing `stall-now` it stops
/// reading stdin and ignores SIGTERM (an engine slow to die: it is killed after TERM_GRACE),
/// after one containing `exit-now` it exits 3 (a crash: restarted after a backoff). At start it prints `startup-lines` (if the
/// file exists) and, with `FG_UP_AFTER=<s>`, a foreground worker-state line that many seconds
/// later. `migrate-slow` makes migrate take 1.5 s, `migrate-sleep` the seconds it holds; `WORKER_STATE_EVENTS` is written to
/// `worker-state-env`. Each `queue-task` line it reads is acknowledged at once with a `local`
/// Task delta, unless the line contains `noack`. If `die-at-start` exists, the next sync
/// process removes it and exits 3 before reading stdin; while `deaf-at-start` exists, sync
/// processes never read stdin (they sleep until killed).
const SCRIPT: &str = r#"#!/bin/sh
d="$CONFIG_DIR_PATH"
case "$2" in
migrate)
  echo x >> "$d/migrate-count"
  if [ -f "$d/migrate-hang" ]; then echo $$ > "$d/migrate-pid"; exec sleep 30; fi
  if [ -f "$d/migrate-slow" ]; then sleep 1.5; fi
  if [ -f "$d/migrate-sleep" ]; then sleep "$(cat "$d/migrate-sleep")"; fi
  if [ -f "$d/migrate-fail" ]; then echo '{"error":"database is locked"}'; exit 1; fi
  echo '{"error":null}'; exit 0;;
reset)
  cat > /dev/null; echo '{"error":null}'; exit 0;;
sync)
  echo "$BODY_SYNC_MAX_AGE_DAYS" >> "$d/body-window"
  echo "$WORKER_STATE_EVENTS" > "$d/worker-state-env"
  if [ -f "$d/startup-lines" ]; then cat "$d/startup-lines"; fi
  if [ -n "$FG_UP_AFTER" ]; then (sleep "$FG_UP_AFTER"; echo '{"type":"worker-state","worker":"foreground","state":"busy"}') & fi
  if [ "$CLOSE_STDIN" = "1" ]; then exec 0<&-; exec sleep 30; fi
  if [ -f "$d/die-at-start" ]; then rm -f "$d/die-at-start"; exit 3; fi
  if [ -f "$d/deaf-at-start" ]; then exec sleep 30; fi
  while IFS= read -r line; do
    # Acknowledged (and SIGTERM ignored, for stall-now) before the line is logged: a test that
    # sees it in stdin-log sees an engine that already took it.
    case "$line" in *stall-now*) trap '' TERM;; esac
    case "$line" in
    *noack*) ;;
    *queue-task*)
      tid=$(echo "$line" | sed 's/.*"id":"\([^"]*\)".*/\1/')
      echo '{"type":"persist","modelClass":"Task","modelJSONs":[{"__cls":"ChangeStarredTask","id":"'"$tid"'","aid":"acct-fake","status":"local"}]}';;
    esac
    echo "$line" >> "$d/stdin-log"
    case "$line" in
    *wake-workers*) echo "$SECRETS_LINE";;
    *stall-now*) exec sleep 30;;
    *exit-now*) exit 3;;
    *search-remote-cancel*) echo "$line" >> "$d/search-packets";;
    *noanswer*) echo "$line" >> "$d/search-packets";;
    *search-remote*)
      echo "$line" >> "$d/search-packets"
      sid=$(echo "$line" | sed 's/.*"searchId":"\([^"]*\)".*/\1/')
      echo '{"type":"persist","modelClass":"ProcessSearchResult","modelJSONs":[{"id":"'"$sid"'","accountId":"acct-fake","done":true,"phase":"done","threadIds":["t:1"],"errors":[],"candidates":1,"fetched":1,"skipped":0}]}';;
    esac
  done
  exit 0;;
esac
exit 2
"#;

#[derive(Default)]
struct Recorder {
    states: Mutex<Vec<AccountStateEvent>>,
    changes: Mutex<Vec<MailChangedEvent>>,
    tasks: Mutex<Vec<TaskUpdateEvent>>,
    sync: Mutex<Vec<SyncStateEvent>>,
    /// Runs before a `task:update` is recorded (a test pausing the emitter mid-way).
    on_task: Mutex<Option<Arc<dyn Fn(&TaskUpdateEvent) + Send + Sync>>>,
}

impl EventSink for Recorder {
    fn account_state(&self, ev: AccountStateEvent) {
        self.states.lock().push(ev);
    }
    fn mail_changed(&self, ev: MailChangedEvent) {
        self.changes.lock().push(ev);
    }
    fn task_update(&self, ev: TaskUpdateEvent) {
        let hook = self.on_task.lock().clone();
        if let Some(hook) = hook {
            hook(&ev);
        }
        self.tasks.lock().push(ev);
    }
    fn sync_state(&self, ev: SyncStateEvent) {
        self.sync.lock().push(ev);
    }
}

struct FakeSource {
    env: Vec<(String, String)>,
    /// Size of padding in the account JSON (large → the handshake fills the pipe).
    pad: usize,
    saved: Mutex<Vec<String>>,
    /// The account was removed: `account_ids` no longer lists it.
    gone: AtomicBool,
}

impl AccountSource for FakeSource {
    fn account_ids(&self) -> Vec<String> {
        if self.gone.load(Ordering::SeqCst) { vec![] } else { vec![ACCT.into()] }
    }
    fn launch_spec(&self, _id: &str) -> Result<LaunchSpec, LaunchError> {
        Ok(LaunchSpec {
            email: "fake@example.invalid".into(),
            account_json: json!({"id": ACCT, "pad": "x".repeat(self.pad)}),
            env: self.env.clone(),
            secrets: vec![],
        })
    }
    fn save_refresh_token(&self, _id: &str, token: &str) -> Result<()> {
        self.saved.lock().push(token.into());
        Ok(())
    }
}

struct Harness {
    _dir: tempfile::TempDir,
    config_dir: PathBuf,
    rec: Arc<Recorder>,
    src: Arc<FakeSource>,
    sup: Arc<Supervisor>,
}

fn harness(env: Vec<(String, String)>, pad: usize) -> Harness {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let bin = dir.path().join("mailsync");
    std::fs::write(&bin, SCRIPT).unwrap();
    std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
    let config_dir = dir.path().join("engine");
    std::fs::create_dir_all(&config_dir).unwrap();
    let cfg = EngineConfig {
        binary: bin,
        config_dir: config_dir.clone(),
        tzdata_dir: dir.path().join("tz"),
        body_window: process::BODY_WINDOW_ALL.into(),
    };
    let rec = Arc::new(Recorder::default());
    let src = Arc::new(FakeSource {
        env,
        pad,
        saved: Mutex::new(vec![]),
        gone: AtomicBool::new(false),
    });
    let sup = Arc::new(Supervisor::with_parts(
        rec.clone(),
        src.clone(),
        cfg,
        config_dir.join("edgehill.db"),
    ));
    Harness {
        _dir: dir,
        config_dir,
        rec,
        src,
        sup,
    }
}

async fn until(what: &str, secs: u64, f: impl Fn() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(secs);
    while Instant::now() < deadline {
        if f() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("timed out waiting for {what}");
}

fn pid_of(sup: &Supervisor) -> u32 {
    sup.runs
        .lock()
        .get(ACCT)
        .map(|r| r.pid.load(Ordering::SeqCst))
        .unwrap_or(0)
}

fn migrate_count(h: &Harness) -> usize {
    std::fs::read_to_string(h.config_dir.join("migrate-count"))
        .map(|s| s.lines().count())
        .unwrap_or(0)
}

#[tokio::test(flavor = "multi_thread")]
async fn migrate_failure_is_not_cached() {
    let h = harness(vec![], 0);
    std::fs::write(h.config_dir.join("migrate-fail"), "").unwrap();
    let e = h.sup.ensure_migrated().await.unwrap_err();
    assert!(e.contains("database is locked"), "{e}");
    std::fs::remove_file(h.config_dir.join("migrate-fail")).unwrap();
    h.sup.ensure_migrated().await.unwrap();
    h.sup.ensure_migrated().await.unwrap();
    assert_eq!(migrate_count(&h), 2, "retried once, then cached on success");
}

#[tokio::test(flavor = "multi_thread")]
async fn shutdown_kills_a_running_migrate() {
    let h = harness(vec![], 0);
    std::fs::write(h.config_dir.join("migrate-hang"), "").unwrap();
    let sup = h.sup.clone();
    let task = tokio::spawn(async move { sup.ensure_migrated().await });
    until("migrate running", 5, || !h.sup.oneshots.snapshot().is_empty()).await;
    let pid = *h.sup.oneshots.snapshot().iter().next().unwrap();
    let sup = h.sup.clone();
    tokio::task::spawn_blocking(move || sup.shutdown()).await.unwrap();
    let res = tokio::time::timeout(Duration::from_secs(5), task)
        .await
        .expect("migrate future finished")
        .unwrap();
    assert!(res.is_err(), "killed migrate is an error");
    assert!(h.sup.oneshots.snapshot().is_empty());
    let alive = unsafe { libc::kill(pid as i32, 0) } == 0;
    assert!(!alive, "one-shot pid {pid} still alive");
    // No engine starts after shutdown.
    h.sup.start_account(ACCT);
    assert!(!h.sup.is_running(ACCT));
}

#[tokio::test(flavor = "multi_thread")]
async fn pid_is_cleared_when_run_once_fails_after_spawn() {
    // The engine closes stdin at once and the 1 MB handshake can't be written (EPIPE).
    let h = harness(vec![("CLOSE_STDIN".into(), "1".into())], 1 << 20);
    h.sup.start_account(ACCT);
    let rec = h.rec.clone();
    until("could-not-start error", 10, || {
        rec.states.lock().iter().any(|e| {
            e.state == SyncState::Error
                && e.detail.as_deref().is_some_and(|d| d.contains("could not start"))
        })
    })
    .await;
    assert!(h.sup.is_running(ACCT), "in restart backoff");
    assert_eq!(pid_of(&h.sup), 0, "stale pid left after a run_once error");
    h.sup.stop_account_wait(ACCT).await;
    assert!(!h.sup.is_running(ACCT));
}

fn secrets_line(token: &str) -> String {
    json!({"type":"persist","modelClass":"ProcessAccountSecretsUpdated",
           "modelJSONs":[{"id": ACCT, "settings": {"refresh_token": token}}]})
    .to_string()
}

#[tokio::test(flavor = "multi_thread")]
async fn rotation_from_a_pre_sign_in_process_is_ignored_and_restart_respawns() {
    let h = harness(vec![("SECRETS_LINE".into(), secrets_line("ROTATED"))], 0);
    h.sup.start_account(ACCT);
    until("engine running", 10, || pid_of(&h.sup) != 0).await;
    let first = pid_of(&h.sup);

    // Same generation: the rotation is saved.
    h.sup.wake_all();
    until("rotation saved", 5, || h.src.saved.lock().len() == 1).await;

    // Re-sign-in: rotations from the running (old) process are dropped.
    h.sup.credentials_replaced(ACCT);
    h.sup.wake_all();
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(h.src.saved.lock().len(), 1, "stale rotation was saved");

    // restart_account spawns a new process under the new generation.
    assert!(h.sup.is_running(ACCT));
    h.sup.restart_account(ACCT).await;
    until("respawned", 10, || {
        let p = pid_of(&h.sup);
        p != 0 && p != first
    })
    .await;
    h.sup.wake_all();
    until("new rotation saved", 5, || h.src.saved.lock().len() == 2).await;
    h.sup.stop_account_wait(ACCT).await;
}

/// ACC-7: a new `sync.bodyWindowDays` restarts the running engine with the new
/// `BODY_SYNC_MAX_AGE_DAYS`; setting the same value again restarts nothing.
#[tokio::test(flavor = "multi_thread")]
async fn body_window_change_restarts_with_the_new_env() {
    let h = harness(vec![], 0);
    let seen = || -> Vec<String> {
        std::fs::read_to_string(h.config_dir.join("body-window"))
            .unwrap_or_default()
            .lines()
            .map(String::from)
            .collect()
    };
    assert_eq!(h.sup.body_window(), "all");
    h.sup.start_account(ACCT);
    until("engine running", 10, || pid_of(&h.sup) != 0).await;
    until("first spawn", 5, || seen() == ["all"]).await;
    let first = pid_of(&h.sup);

    assert!(h.sup.apply_body_window("all").is_empty(), "unchanged: no restart");
    assert_eq!(h.sup.apply_body_window("30"), vec![ACCT.to_string()]);
    until("respawned with 30", 10, || {
        let p = pid_of(&h.sup);
        p != 0 && p != first && seen() == ["all", "30"]
    })
    .await;
    assert_eq!(h.sup.body_window(), "30");
    h.sup.stop_account_wait(ACCT).await;
    // Not running: only stored, used by the next start.
    assert!(h.sup.apply_body_window("90").is_empty());
    h.sup.start_account(ACCT);
    until("started with 90", 10, || seen().last().map(String::as_str) == Some("90")).await;
    h.sup.stop_account_wait(ACCT).await;
}

/// ACC-6: while an account is being removed nothing starts its engine (a restart that was
/// holding, a sign-in); `forget` (removal done) or `end_removal` (failed) lifts that.
#[tokio::test(flavor = "multi_thread")]
async fn removal_blocks_starts_until_forgotten() {
    let h = harness(vec![], 0);
    h.sup.begin_removal(ACCT);
    h.sup.start_account(ACCT);
    assert!(!h.sup.is_running(ACCT));
    h.sup.end_removal(ACCT);
    h.sup.start_account(ACCT);
    until("engine running", 10, || pid_of(&h.sup) != 0).await;
    h.sup.begin_removal(ACCT);
    h.sup.restart_account(ACCT).await;
    assert!(!h.sup.is_running(ACCT), "restart during removal must not respawn");
    h.sup.forget(ACCT);
    h.sup.start_account(ACCT);
    assert!(h.sup.is_running(ACCT));
    until("engine running again", 10, || pid_of(&h.sup) != 0).await;
    h.sup.stop_account_wait(ACCT).await;
}

#[test]
fn announce_removed_emits_changed_and_stopped() {
    let h = harness(vec![], 0);
    h.sup.set_state(ACCT, SyncState::Idle, None, None);
    h.sup.credentials_replaced(ACCT);
    h.sup.announce_removed(ACCT);
    let changes = h.rec.changes.lock();
    assert_eq!(changes.len(), 1);
    assert_eq!(changes[0].account_id, ACCT);
    assert_eq!(changes[0].classes, ["Thread", "Message", "Folder", "Label"]);
    assert!(changes[0].thread_ids.is_empty() && changes[0].message_ids.is_empty());
    let last = h.rec.states.lock().last().cloned().unwrap();
    assert_eq!((last.account_id.as_str(), last.state), (ACCT, SyncState::Stopped));
    assert!(!h.sup.states.map.lock().contains_key(ACCT));
    assert_eq!(h.sup.cred_generation(ACCT), 0);
}

/// SRC-4 end to end against the fake engine: the request each provider gets on stdin, the
/// result coming back through the listener, and an engine exit ending a search in flight.
#[tokio::test(flavor = "multi_thread")]
async fn server_search_round_trip_for_both_providers() {
    use crate::search::compile::Ctx;
    use crate::search::remote::{FolderInfo, RemoteSearches, RemoteState};
    use crate::types::Provider;

    let h = harness(vec![], 0);
    let reg = Arc::new(RemoteSearches::default());
    let statuses = Arc::new(Mutex::new(Vec::new()));
    {
        let reg = reg.clone();
        let statuses = statuses.clone();
        h.sup.set_search_listener(Arc::new(move |r| {
            if let Some(s) = reg.on_result(r) {
                statuses.lock().push(s);
            }
        }));
    }
    h.sup.start_account(ACCT);
    until("engine running", 10, || pid_of(&h.sup) != 0).await;
    until("stdin open", 5, || h.sup.runs.lock().get(ACCT).is_some_and(|r| r.stdin.lock().is_some())).await;
    let packets = || -> Vec<serde_json::Value> {
        std::fs::read_to_string(h.config_dir.join("search-packets"))
            .unwrap_or_default()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect()
    };
    let folders = |_: &str| vec![FolderInfo { id: "F_inbox".into(), path: "Inbox".into(), role: "inbox".into() }];
    let ctx = Ctx::local_now();

    for (provider, query) in [(Provider::Microsoft, "invoice in:inbox"), (Provider::Google, "invoice in:inbox"), (Provider::Imap, "invoice in:inbox")] {
        let n = statuses.lock().len();
        let st = reg.start(query, &[(ACCT.to_string(), provider)], &folders, h.sup.as_ref(), &ctx).unwrap();
        until("search result", 5, || statuses.lock().len() > n).await;
        let last = statuses.lock().last().cloned().unwrap();
        assert_eq!(last.search_id, st.search_id);
        assert!(last.done);
        assert_eq!((last.accounts[0].state, last.accounts[0].matched), (RemoteState::Done, 1));
        assert_eq!(reg.ids_for(query).unwrap().1, vec!["t:1"]);
        let p = packets().last().cloned().unwrap();
        assert_eq!(p["type"], "search-remote");
        assert_eq!(p["searchId"], json!(st.search_id));
        match provider {
            Provider::Microsoft | Provider::Imap => {
                assert_eq!(p["criteria"], json!(["text", "invoice"]));
                assert_eq!(p["folderIds"], json!(["F_inbox"]));
                assert!(p.get("gmailRaw").is_none());
            }
            Provider::Google => {
                assert_eq!(p["gmailRaw"], "invoice in:inbox");
                assert!(p.get("criteria").is_none() && p.get("folderIds").is_none());
            }
        }
        // A new query each round: the finished search needs no cancel.
        reg.cancel(h.sup.as_ref(), None);
    }
    assert!(packets().iter().all(|p| p["type"] == "search-remote"));

    // A search the engine never answers, then a newer query: the old one is cancelled.
    let first = reg.start("noanswer one", &[(ACCT.to_string(), Provider::Google)], &folders, h.sup.as_ref(), &ctx).unwrap();
    reg.start("noanswer two", &[(ACCT.to_string(), Provider::Google)], &folders, h.sup.as_ref(), &ctx).unwrap();
    until("cancel written", 5, || packets().iter().any(|p| p["type"] == "search-remote-cancel")).await;
    let cancel = packets().into_iter().find(|p| p["type"] == "search-remote-cancel").unwrap();
    assert_eq!(cancel["searchId"], json!(first.search_id));

    // The engine exits with "noanswer two" in flight: that account's search ends.
    let n = statuses.lock().len();
    h.sup.stop_account_wait(ACCT).await;
    until("exit reported", 5, || statuses.lock().len() > n).await;
    let last = statuses.lock().last().cloned().unwrap();
    assert!(last.done);
    assert_eq!(last.accounts[0].state, RemoteState::Failed);
    assert_eq!(last.query, "noanswer two");
}

fn stdin_lines(h: &Harness, needle: &str) -> Vec<String> {
    std::fs::read_to_string(h.config_dir.join("stdin-log"))
        .unwrap_or_default()
        .lines()
        .filter(|l| l.contains(needle))
        .map(String::from)
        .collect()
}

/// Ids of the failed `task:update`s so far (the fake engine's acknowledgements are not).
fn failures(h: &Harness) -> Vec<String> {
    h.rec.tasks.lock().iter().filter(|t| t.error.is_some()).map(|t| t.id.clone()).collect()
}

/// Ids of the acknowledging (`local`, no error) `task:update`s so far.
fn acks(h: &Harness) -> Vec<String> {
    h.rec.tasks.lock().iter().filter(|t| t.error.is_none()).map(|t| t.id.clone()).collect()
}

fn star_task(id: &str, is_undo: bool) -> serde_json::Value {
    let mut t = json!({"__cls":"ChangeStarredTask","id":id,"aid":ACCT,"status":"local","v":0,
                       "metadata":[],"source":"peregrine","messageIds":["m1"],"starred":!is_undo});
    if is_undo {
        t["isUndo"] = json!(true);
    }
    t
}

async fn stdin_open(h: &Harness) {
    until("stdin open", 10, || h.sup.runs.lock().get(ACCT).is_some_and(|r| r.stdin.lock().is_some())).await;
}

/// B8: tasks queued while the engine is still starting (here: a slow migrate) are accepted,
/// held in order and written right after the handshake; a task queued later goes after them,
/// so an undo stays behind what it undoes.
#[tokio::test(flavor = "multi_thread")]
async fn tasks_queued_while_starting_are_held_and_flushed_in_order() {
    let h = harness(vec![], 0);
    std::fs::write(h.config_dir.join("migrate-slow"), "").unwrap();
    h.sup.start_account(ACCT);
    let res = h.sup.queue_tasks(vec![star_task("t-1", false), star_task("t-1-undo", true), star_task("t-2", false)]);
    assert!(res.iter().all(|r| r.accepted && r.error.is_none()), "{:?}", res.iter().map(|r| &r.error).collect::<Vec<_>>());
    assert!(res.iter().all(|r| r.held), "a held task says so (the UI must not time it out)");
    assert_eq!(h.sup.held_tasks(ACCT), 3);
    // A task with no running engine for its account is still rejected at once.
    let other = h.sup.queue_tasks(vec![json!({"__cls":"ChangeStarredTask","id":"x","aid":"other-acct",
        "status":"local","v":0,"metadata":[],"source":"peregrine","messageIds":["m"],"starred":true})]);
    assert_eq!(other[0].error.as_ref().unwrap().code, "engine-not-running");

    until("held tasks written", 10, || stdin_lines(&h, "queue-task").len() == 3).await;
    assert_eq!(h.sup.held_tasks(ACCT), 0);
    let res = h.sup.queue_tasks(vec![star_task("t-3", false)]);
    assert!(res[0].accepted);
    assert!(!res[0].held, "written at once once the engine is up");
    until("later task written", 5, || stdin_lines(&h, "queue-task").len() == 4).await;
    let order: Vec<String> = stdin_lines(&h, "queue-task")
        .iter()
        .map(|l| serde_json::from_str::<serde_json::Value>(l).unwrap()["task"]["id"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(order, ["t-1", "t-1-undo", "t-2", "t-3"]);
    assert!(failures(&h).is_empty(), "no failure events");
    h.sup.stop_account_wait(ACCT).await;
}

/// B8: tasks still held when the run ends for good (here a failed migrate) fail with `engine-not-running`, so the UI
/// rolls their optimistic changes back.
#[tokio::test(flavor = "multi_thread")]
async fn held_tasks_fail_when_the_engine_stops_for_good() {
    let h = harness(vec![], 0);
    // Migrate takes 1.5 s and then fails: the run ends without ever starting the engine.
    std::fs::write(h.config_dir.join("migrate-slow"), "").unwrap();
    std::fs::write(h.config_dir.join("migrate-fail"), "").unwrap();
    h.sup.start_account(ACCT);
    let res = h.sup.queue_tasks(vec![star_task("held-1", false), star_task("held-2", false)]);
    assert!(res.iter().all(|r| r.accepted));
    until("failure events", 10, || h.rec.tasks.lock().len() == 2).await;
    let tasks = h.rec.tasks.lock();
    assert_eq!(tasks.iter().map(|t| t.id.as_str()).collect::<Vec<_>>(), ["held-1", "held-2"]);
    for t in tasks.iter() {
        assert_eq!((t.cls.as_str(), t.status, t.aid.as_str()), ("ChangeStarredTask", crate::types::TaskStatus::Complete, ACCT));
        assert_eq!(t.error.as_ref().unwrap().key.as_deref(), Some("engine-not-running"));
    }
    assert_eq!(h.sup.held_tasks(ACCT), 0);
}

/// Q6: body requests wait for the engine's foreground worker (its first worker-state event),
/// are sent once when it comes up, and go out at once afterwards; nothing is re-sent on a
/// short timer.
#[tokio::test(flavor = "multi_thread")]
async fn need_bodies_wait_for_the_foreground_then_go_at_once() {
    let h = harness(vec![("FG_UP_AFTER".into(), "1".into())], 0);
    h.sup.start_account(ACCT);
    stdin_open(&h).await;
    h.sup.request_bodies(ACCT, vec!["m1".into(), "m1".into()]);
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(stdin_lines(&h, "need-bodies").is_empty(), "sent before the foreground was up");
    until("sent when the foreground came up", 10, || stdin_lines(&h, "need-bodies").len() == 1).await;
    let first: serde_json::Value = serde_json::from_str(&stdin_lines(&h, "need-bodies")[0]).unwrap();
    assert_eq!(first["ids"], json!(["m1"]));
    h.sup.request_bodies(ACCT, vec!["m2".into()]);
    until("sent at once", 5, || stdin_lines(&h, "need-bodies").len() == 2).await;
    tokio::time::sleep(Duration::from_millis(1500)).await;
    assert_eq!(stdin_lines(&h, "need-bodies").len(), 2, "no early re-send");
    assert_eq!(std::fs::read_to_string(h.config_dir.join("worker-state-env")).unwrap().trim(), "1");
    h.sup.stop_account_wait(ACCT).await;
}

/// CONTRACT: `engine:sync-state` follows the process and its worker-state lines, emitted
/// only on change, with `at` in unix ms.
#[tokio::test(flavor = "multi_thread")]
async fn sync_state_events_follow_the_engine() {
    let h = harness(vec![], 0);
    let lines = [
        r#"{"type":"worker-state","worker":"background","state":"running","wake":0}"#,
        r#"{"type":"worker-state","worker":"foreground","state":"busy"}"#,
        r#"{"type":"worker-state","worker":"foreground","state":"idle"}"#,
        r#"{"type":"worker-state","worker":"main","handled":"wake-workers","count":1,"interrupted":true,"wake":0}"#,
        r#"{"type":"worker-state","worker":"background","state":"sleeping","wake":0,"error":false}"#,
        r#"{"type":"persist","modelClass":"ProcessState","modelJSONs":[{"id":"acct-fake","accountId":"acct-fake","connectionError":true}]}"#,
        r#"{"type":"persist","modelClass":"ProcessState","modelJSONs":[{"id":"acct-fake","accountId":"acct-fake","connectionError":false}]}"#,
        r#"{"type":"worker-state","worker":"background","state":"sleeping","wake":1,"error":true}"#,
    ];
    std::fs::write(h.config_dir.join("startup-lines"), lines.join("\n") + "\n").unwrap();
    let before = sync_state::now_ms();
    h.sup.start_account(ACCT);
    until("error state", 10, || h.rec.sync.lock().iter().any(|e| e.state == WireSyncState::Error)).await;
    h.sup.stop_account_wait(ACCT).await;
    until("stopped", 5, || h.rec.sync.lock().last().is_some_and(|e| e.detail.as_deref() == Some("stopped"))).await;
    let got: Vec<(WireSyncState, Option<String>)> =
        h.rec.sync.lock().iter().map(|e| (e.state, e.detail.clone())).collect();
    use WireSyncState::*;
    assert_eq!(
        got,
        vec![
            (Syncing, None),
            (Idle, None),
            (Offline, None),
            (Idle, None),
            (Error, Some(sync_state::DETAIL_WORKER_ERROR.into())),
            (Idle, Some("stopped".into())),
        ]
    );
    let sync = h.rec.sync.lock();
    assert!(sync.iter().all(|e| e.account_id == ACCT && e.at >= before));
    assert!(sync.windows(2).all(|w| w[0].at <= w[1].at));
}

/// CONTRACT (patch 0016): once every folder's headers are current, an engine that is only
/// draining the offline body backlog reads idle on both `engine:sync-state` and
/// `account:state`; `account:state.bodies` carries the download's progress counted from the
/// mail DB, and goes back to null when the backlog ends.
#[tokio::test(flavor = "multi_thread")]
async fn body_backlog_is_idle_with_a_bodies_figure() {
    let done = r#"{"type":"persist","modelClass":"Folder","modelJSONs":[{"id":"f-all","accountId":"acct-fake","path":"[Gmail]/All Mail","role":"all","localStatus":{"uidnext":5,"syncedMinUID":1,"busy":false,"peregrineBodiesBusy":false}}]}"#;
    let h = harness(vec![("SECRETS_LINE".into(), done.into())], 0);
    let c = rusqlite::Connection::open(h.config_dir.join("edgehill.db")).unwrap();
    c.execute_batch(&format!(
        "PRAGMA user_version = {ENGINE_SCHEMA_VERSION};
         CREATE TABLE _State (id TEXT PRIMARY KEY, value TEXT);
         INSERT INTO _State VALUES ('VACUUM_TIME', '{}');
         CREATE TABLE Folder (id VARCHAR(40) PRIMARY KEY, accountId VARCHAR(8), role VARCHAR(255));
         CREATE TABLE Message (id VARCHAR(40) PRIMARY KEY, accountId VARCHAR(8), date DATETIME, draft TINYINT(1));
         CREATE TABLE MessageBody (id VARCHAR(40) PRIMARY KEY, value TEXT, fetchedAt DATETIME);
         CREATE TABLE MessageFolder (rowid INTEGER PRIMARY KEY, accountId VARCHAR(8), messageId VARCHAR(40), folderId VARCHAR(40), remoteUID INTEGER);
         INSERT INTO Folder VALUES ('f-all','{ACCT}','all');
         INSERT INTO Message VALUES ('m1','{ACCT}',1,0),('m2','{ACCT}',2,0),('m3','{ACCT}',3,0),('m4','{ACCT}',4,0);
         INSERT INTO MessageFolder (accountId, messageId, folderId, remoteUID) VALUES
           ('{ACCT}','m1','f-all',1),('{ACCT}','m2','f-all',2),('{ACCT}','m3','f-all',3),('{ACCT}','m4','f-all',4);
         INSERT INTO MessageBody VALUES ('m4','<p>x</p>','2026-01-01');",
        sync_state::now_ms() / 1000
    ))
    .unwrap();
    drop(c);
    let lines = [
        r#"{"type":"worker-state","worker":"background","state":"running","wake":0}"#,
        r#"{"type":"worker-state","worker":"foreground","state":"idle"}"#,
        r#"{"type":"persist","modelClass":"Folder","modelJSONs":[{"id":"f-all","accountId":"acct-fake","path":"[Gmail]/All Mail","role":"all","localStatus":{"uidnext":5,"syncedMinUID":1,"busy":false,"peregrineBodiesBusy":true}}]}"#,
    ];
    std::fs::write(h.config_dir.join("startup-lines"), lines.join("\n") + "\n").unwrap();
    h.sup.start_account(ACCT);
    until("bodies", 10, || h.rec.states.lock().iter().any(|e| e.bodies.is_some())).await;
    {
        let states = h.rec.states.lock();
        let ev = states.iter().find(|e| e.bodies.is_some()).unwrap();
        assert_eq!(ev.state, SyncState::Idle, "headers current: up to date");
        assert_eq!(ev.bodies, Some(BodyProgress::new(1, 4)));
        assert_eq!(ev.bodies.as_ref().unwrap().fraction, 0.25);
    }
    until("idle sync state", 5, || h.rec.sync.lock().last().is_some_and(|e| e.state == WireSyncState::Idle)).await;
    // The background keeps "running" for the backlog: no syncing after the idle.
    tokio::time::sleep(SYNCING_SHOWN_AFTER + Duration::from_millis(300)).await;
    assert_eq!(h.rec.sync.lock().last().unwrap().state, WireSyncState::Idle);
    // The backlog drains (the fake prints SECRETS_LINE on wake-workers).
    h.sup.wake_all();
    until("bodies cleared", 5, || h.rec.states.lock().last().is_some_and(|e| e.bodies.is_none() && e.state == SyncState::Idle)).await;
    h.sup.stop_account_wait(ACCT).await;
}

/// CONTRACT: an engine that exits unexpectedly reports `error` with the exit's detail while
/// it waits to restart.
#[tokio::test(flavor = "multi_thread")]
async fn sync_state_reports_an_unexpected_exit_as_error() {
    let h = harness(vec![("CLOSE_STDIN".into(), "1".into())], 1 << 20);
    h.sup.start_account(ACCT);
    until("error", 10, || {
        h.rec.sync.lock().iter().any(|e| e.state == WireSyncState::Error && e.detail.as_deref().is_some_and(|d| d.contains("could not start")))
    })
    .await;
    h.sup.stop_account_wait(ACCT).await;
}

fn mail_db(h: &Harness, version: i64, vacuum_age_days: Option<i64>) {
    let db = h.config_dir.join("edgehill.db");
    let _ = std::fs::remove_file(&db);
    let c = rusqlite::Connection::open(&db).unwrap();
    c.execute_batch(&format!("PRAGMA user_version = {version}; CREATE TABLE _State (id TEXT PRIMARY KEY, value TEXT);")).unwrap();
    if let Some(days) = vacuum_age_days {
        let at = sync_state::now_ms() / 1000 - days * 86_400;
        c.execute("INSERT INTO _State (id, value) VALUES ('VACUUM_TIME', ?1)", [at.to_string()]).unwrap();
    }
}

/// Q7: `--mode migrate` is skipped when the DB is at the engine's schema and its VACUUM is
/// not due; anything else runs it.
#[tokio::test(flavor = "multi_thread")]
async fn migrate_is_skipped_only_when_there_is_nothing_to_do() {
    let h = harness(vec![], 0);
    let db = h.config_dir.join("edgehill.db");
    assert!(migrate_needed(&db), "no DB");
    mail_db(&h, ENGINE_SCHEMA_VERSION, Some(1));
    assert!(!migrate_needed(&db), "current schema, recent vacuum");
    mail_db(&h, ENGINE_SCHEMA_VERSION - 1, Some(1));
    assert!(migrate_needed(&db), "older schema");
    mail_db(&h, ENGINE_SCHEMA_VERSION + 1, Some(1));
    assert!(migrate_needed(&db), "newer schema");
    mail_db(&h, ENGINE_SCHEMA_VERSION, Some(40));
    assert!(migrate_needed(&db), "vacuum due");
    mail_db(&h, ENGINE_SCHEMA_VERSION, None);
    assert!(migrate_needed(&db), "no vacuum time");
    std::fs::write(&db, b"not a database").unwrap();
    assert!(migrate_needed(&db), "unreadable");

    mail_db(&h, ENGINE_SCHEMA_VERSION, Some(1));
    h.sup.ensure_migrated().await.unwrap();
    assert_eq!(migrate_count(&h), 0, "skipped");
    h.sup.start_account(ACCT);
    until("engine running", 10, || pid_of(&h.sup) != 0).await;
    h.sup.stop_account_wait(ACCT).await;
    assert_eq!(migrate_count(&h), 0);

    let h = harness(vec![], 0);
    mail_db(&h, ENGINE_SCHEMA_VERSION - 1, Some(1));
    h.sup.ensure_migrated().await.unwrap();
    assert_eq!(migrate_count(&h), 1, "ran");
}

fn percentile(v: &mut [f64], p: f64) -> f64 {
    v.sort_by(|a, b| a.partial_cmp(b).unwrap());
    v[((v.len() as f64 - 1.0) * p).round() as usize]
}

fn bench_line(name: &str, mut v: Vec<f64>) {
    let (p50, p95, max) = (percentile(&mut v, 0.5), percentile(&mut v, 0.95), percentile(&mut v, 1.0));
    println!("BENCH {name} p50 {p50:.3} ms p95 {p95:.3} ms max {max:.3} ms (n={})", v.len());
}

/// Engine supervisor timings for `scripts/bench.sh` (bench/budgets.json `engine.*`):
/// - `engine.launch_to_spawn`: `start_account` to the sync process spawned, with the mail DB
///   at the engine's schema (Q7: migrate skipped). `engine.launch_to_spawn_with_migrate` is
///   the same with a migrate that takes 360 ms (the measured real cost), for comparison.
/// - `engine.migrate_check`: `migrate_needed` on the 100k fixture DB (PEREGRINE_BENCH_DB) or
///   a small DB.
/// - `engine.tasks_queue_held`: one `queue_tasks` call while the engine starts (B8 hold).
///
/// `cargo test --release --lib engine::sup_tests::timing_engine -- --ignored --nocapture`
#[tokio::test(flavor = "multi_thread")]
#[ignore = "timing; run by scripts/bench.sh"]
async fn timing_engine() {
    // Q7: launch to spawn, migrate skipped vs run.
    for (name, skip) in [("engine.launch_to_spawn", true), ("engine.launch_to_spawn_with_migrate", false)] {
        let mut v = vec![];
        for _ in 0..5 {
            let h = harness(vec![], 0);
            std::fs::write(h.config_dir.join("migrate-sleep"), "0.36").unwrap();
            if skip {
                mail_db(&h, ENGINE_SCHEMA_VERSION, Some(1));
            }
            let t = Instant::now();
            h.sup.start_account(ACCT);
            while pid_of(&h.sup) == 0 {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
            v.push(t.elapsed().as_secs_f64() * 1000.0);
            h.sup.stop_account_wait(ACCT).await;
        }
        bench_line(name, v);
    }

    // Q7: the check that replaces migrate.
    let small = tempfile::tempdir().unwrap();
    let db = std::env::var("PEREGRINE_BENCH_DB").map(PathBuf::from).unwrap_or_else(|_| {
        let p = small.path().join("edgehill.db");
        let c = rusqlite::Connection::open(&p).unwrap();
        c.execute_batch("PRAGMA user_version = 17; CREATE TABLE _State (id TEXT PRIMARY KEY, value TEXT);").unwrap();
        p
    });
    let mut v = vec![];
    for _ in 0..50 {
        let t = Instant::now();
        let _ = migrate_needed(&db);
        v.push(t.elapsed().as_secs_f64() * 1000.0);
    }
    bench_line("engine.migrate_check", v);

    // B8: queue while starting (held), then the flush after the handshake.
    let h = harness(vec![], 0);
    std::fs::write(h.config_dir.join("migrate-sleep"), "0.5").unwrap();
    h.sup.start_account(ACCT);
    let mut v = vec![];
    for i in 0..200 {
        let task = star_task(&format!("bench-{i}"), i % 2 == 1);
        let t = Instant::now();
        let r = h.sup.queue_tasks(vec![task]);
        v.push(t.elapsed().as_secs_f64() * 1000.0);
        assert!(r[0].accepted);
    }
    assert_eq!(h.sup.held_tasks(ACCT), 200, "all held while migrating");
    bench_line("engine.tasks_queue_held", v);
    until("all written", 10, || stdin_lines(&h, "queue-task").len() == 200).await;
    h.sup.stop_account_wait(ACCT).await;
}

fn queued_ids(h: &Harness) -> Vec<String> {
    stdin_lines(h, "queue-task")
        .iter()
        .map(|l| serde_json::from_str::<serde_json::Value>(l).unwrap()["task"]["id"].as_str().unwrap().to_string())
        .collect()
}

fn restarting(h: &Harness) -> usize {
    h.sup.restarting.lock().get(ACCT).copied().unwrap_or(0)
}

/// B8: during `restart_account` a task is held for the new process, never written to the one
/// being stopped (which reads no more of its stdin, like an engine being killed), and the
/// undo stays behind what it undoes.
#[tokio::test(flavor = "multi_thread")]
async fn tasks_queued_during_a_restart_go_to_the_new_process() {
    let h = harness(vec![], 0);
    h.sup.start_account(ACCT);
    stdin_open(&h).await;
    assert!(h.sup.queue_tasks(vec![star_task("stall-now", false)])[0].accepted);
    until("stall written", 5, || queued_ids(&h) == ["stall-now"]).await;
    let sup = h.sup.clone();
    let restart = tokio::spawn(async move { sup.restart_account(ACCT).await });
    until("restart begun", 5, || restarting(&h) == 1).await;
    let res = h.sup.queue_tasks(vec![star_task("t-1", false), star_task("t-1-undo", true)]);
    assert!(res.iter().all(|r| r.accepted), "{:?}", res.iter().map(|r| &r.error).collect::<Vec<_>>());
    restart.await.unwrap();
    until("held tasks written to the new process", 10, || queued_ids(&h).len() == 3).await;
    assert_eq!(queued_ids(&h), ["stall-now", "t-1", "t-1-undo"]);
    assert!(failures(&h).is_empty(), "no failure events");
    assert_eq!(h.sup.held_tasks(ACCT), 0);
    assert_eq!(restarting(&h), 0);
    h.sup.stop_account_wait(ACCT).await;
}

/// B8: two overlapping restarts (a body window change and a re-sign-in): the first to finish
/// does not end the restart for the second, so tasks queued meanwhile are not failed.
#[tokio::test(flavor = "multi_thread")]
async fn overlapping_restarts_keep_held_tasks() {
    let h = harness(vec![], 0);
    h.sup.start_account(ACCT);
    stdin_open(&h).await;
    assert!(h.sup.queue_tasks(vec![star_task("stall-now", false)])[0].accepted);
    until("stall written", 5, || queued_ids(&h) == ["stall-now"]).await;
    let (a, b) = (h.sup.clone(), h.sup.clone());
    let ra = tokio::spawn(async move { a.restart_account(ACCT).await });
    let rb = tokio::spawn(async move { b.restart_account(ACCT).await });
    until("both restarts begun", 5, || restarting(&h) == 2).await;
    assert!(h.sup.queue_tasks(vec![star_task("t-1", false)])[0].accepted);
    ra.await.unwrap();
    assert!(h.sup.queue_tasks(vec![star_task("t-2", false)])[0].accepted);
    rb.await.unwrap();
    until("tasks written", 10, || queued_ids(&h).len() == 3).await;
    assert_eq!(queued_ids(&h), ["stall-now", "t-1", "t-2"]);
    assert!(failures(&h).is_empty(), "no failure events");
    assert_eq!(restarting(&h), 0);
    h.sup.stop_account_wait(ACCT).await;
}

/// B8: while the engine waits to restart after a crash, tasks are held and written to the
/// next process.
#[tokio::test(flavor = "multi_thread")]
async fn tasks_queued_during_crash_backoff_are_held() {
    let h = harness(vec![], 0);
    h.sup.start_account(ACCT);
    stdin_open(&h).await;
    let first_pid = pid_of(&h.sup);
    assert!(h.sup.queue_tasks(vec![star_task("exit-now", false)])[0].accepted);
    until("process gone", 5, || pid_of(&h.sup) != first_pid).await;
    let res = h.sup.queue_tasks(vec![star_task("t-1", false), star_task("t-1-undo", true)]);
    assert!(res.iter().all(|r| r.accepted));
    until("written to the next process", 15, || queued_ids(&h).len() == 3).await;
    assert_eq!(queued_ids(&h), ["exit-now", "t-1", "t-1-undo"]);
    assert!(failures(&h).is_empty());
    h.sup.stop_account_wait(ACCT).await;
}

/// B8: a task queued while the run ends for good is either rejected, or accepted and then
/// failed with a `task:update`, exactly once; none is left held with no run to write or fail
/// it. Once the run is gone and a task is rejected, every task accepted before has failed.
#[tokio::test(flavor = "multi_thread")]
async fn no_task_is_stranded_when_the_run_ends() {
    let h = harness(vec![], 0);
    std::fs::write(h.config_dir.join("migrate-fail"), "").unwrap();
    let accepted = Arc::new(Mutex::new(Vec::<String>::new()));
    for round in 0..30 {
        h.sup.start_account(ACCT);
        let (sup, acc) = (h.sup.clone(), accepted.clone());
        let queuer = std::thread::spawn(move || {
            let mut i = 0;
            let mut after_end = 0;
            while after_end < 20 {
                if !sup.is_running(ACCT) {
                    after_end += 1;
                }
                let id = format!("r{round}-{i}");
                if sup.queue_tasks(vec![star_task(&id, false)])[0].accepted {
                    acc.lock().push(id);
                }
                i += 1;
            }
        });
        tokio::task::spawn_blocking(move || queuer.join().unwrap()).await.unwrap();
        assert!(!h.sup.is_running(ACCT));
        assert_eq!(h.sup.held_tasks(ACCT), 0, "round {round}: tasks stranded in held");
    }
    let mut failed: HashMap<String, usize> = HashMap::new();
    for t in h.rec.tasks.lock().iter() {
        assert_eq!(t.error.as_ref().and_then(|e| e.key.as_deref()), Some("engine-not-running"), "{}", t.id);
        *failed.entry(t.id.clone()).or_default() += 1;
    }
    let accepted = accepted.lock();
    assert!(!accepted.is_empty());
    for id in accepted.iter() {
        assert_eq!(failed.get(id), Some(&1), "{id} accepted: failed exactly once");
    }
    assert_eq!(failed.len(), accepted.len(), "only accepted tasks fail");
}

/// B8: the run's end takes the held tasks out and fails them as one step under `held`. A
/// task queued meanwhile waits for that step, so by the time it is rejected (no run) the
/// failures of the tasks accepted before it are out. The sink pauses on the first failure
/// (up to 500 ms) while the probe queues: with the failures sent after `held` was released,
/// the probe got in first and saw none of them.
#[tokio::test(flavor = "multi_thread")]
async fn held_failures_are_out_before_the_next_task_is_rejected() {
    use std::sync::mpsc;
    let h = harness(vec![], 0);
    std::fs::write(h.config_dir.join("migrate-fail"), "").unwrap();
    std::fs::write(h.config_dir.join("migrate-sleep"), "1").unwrap();
    let (emitting_tx, emitting_rx) = mpsc::channel::<()>();
    let (observed_tx, observed_rx) = mpsc::channel::<()>();
    let (emitting_tx, observed_rx) = (Mutex::new(Some(emitting_tx)), Mutex::new(observed_rx));
    *h.rec.on_task.lock() = Some(Arc::new(move |_| {
        if let Some(tx) = emitting_tx.lock().take() {
            let _ = tx.send(());
            let _ = observed_rx.lock().recv_timeout(Duration::from_millis(500));
        }
    }));
    h.sup.start_account(ACCT);
    let ids: Vec<String> = (0..5).map(|i| format!("h-{i}")).collect();
    for id in &ids {
        let r = &h.sup.queue_tasks(vec![star_task(id, false)])[0];
        assert!(r.accepted && r.held, "{id}: {:?}", r.error);
    }
    let (sup, rec) = (h.sup.clone(), h.rec.clone());
    let seen = tokio::task::spawn_blocking(move || {
        emitting_rx.recv_timeout(Duration::from_secs(15)).expect("the run ended");
        let r = &sup.queue_tasks(vec![star_task("late", false)])[0];
        assert!(!r.accepted, "no run, no restart: rejected");
        assert_eq!(sup.held_tasks(ACCT), 0);
        let seen: Vec<String> = rec.tasks.lock().iter().map(|t| t.id.clone()).collect();
        let _ = observed_tx.send(());
        seen
    })
    .await
    .unwrap();
    assert_eq!(seen, ids, "failures out before the late task was rejected");
    assert!(!h.sup.is_running(ACCT));
}

/// `engine:sync-state`: worker activity shows as syncing only once it has lasted
/// `SYNCING_SHOWN_AFTER` (a quick foreground busy/idle shows nothing), and `sync_states`
/// returns the last state for a UI that starts listening late.
#[tokio::test(flavor = "multi_thread")]
async fn short_worker_activity_does_not_flash_syncing() {
    let h = harness(vec![("FG_UP_AFTER".into(), "1".into())], 0);
    let lines = [
        r#"{"type":"worker-state","worker":"background","state":"sleeping","wake":0,"error":false}"#,
        r#"{"type":"worker-state","worker":"foreground","state":"busy"}"#,
        r#"{"type":"worker-state","worker":"foreground","state":"idle"}"#,
    ];
    std::fs::write(h.config_dir.join("startup-lines"), lines.join("\n") + "\n").unwrap();
    assert!(h.sup.sync_states().is_empty());
    h.sup.start_account(ACCT);
    // FG_UP_AFTER: a foreground busy 1 s after start that stays busy.
    until("syncing after the long busy", 10, || h.rec.sync.lock().len() == 3).await;
    let got: Vec<(WireSyncState, i64)> = h.rec.sync.lock().iter().map(|e| (e.state, e.at)).collect();
    use WireSyncState::*;
    assert_eq!(got.iter().map(|g| g.0).collect::<Vec<_>>(), [Syncing, Idle, Syncing], "the quick busy/idle shows nothing");
    assert!(got[2].1 - got[1].1 >= 1900, "shown only after it lasted: {got:?}");
    let snap = h.sup.sync_states();
    assert_eq!(snap.len(), 1);
    assert_eq!(&snap[0], h.rec.sync.lock().last().unwrap());
    h.sup.stop_account_wait(ACCT).await;
    until("stopped", 5, || h.sup.sync_states()[0].detail.as_deref() == Some("stopped")).await;
    h.sup.forget(ACCT);
    assert!(h.sup.sync_states().is_empty());
}

/// A body count that started before the backlog ended must not write its figure after the
/// end cleared it: the generation check and the write happen under the state lock.
#[test]
fn stale_body_count_is_dropped_after_the_backlog_ends() {
    use std::sync::atomic::{AtomicU64, Ordering};
    let h = harness(vec![], 0);
    let states = h.sup.states.clone();
    states.set(ACCT, SyncState::Idle, None, None);
    let generation = AtomicU64::new(1);
    let started_at = generation.load(Ordering::SeqCst);

    // A count from this backlog lands while it lasts.
    states.set_bodies_if(ACCT, Some(BodyProgress::new(1, 4)), || generation.load(Ordering::SeqCst) == started_at);
    assert_eq!(states.map.lock()[ACCT].bodies, Some(BodyProgress::new(1, 4)));

    // The backlog ends (BodyWatch::set_busy(false)): bump, then clear.
    generation.fetch_add(1, Ordering::SeqCst);
    states.set_bodies(ACCT, None);
    let events = h.rec.states.lock().len();

    // A count taken before the end finishes now: dropped, no event.
    states.set_bodies_if(ACCT, Some(BodyProgress::new(3, 4)), || generation.load(Ordering::SeqCst) == started_at);
    assert_eq!(states.map.lock()[ACCT].bodies, None);
    assert_eq!(h.rec.states.lock().len(), events);
    assert_eq!(h.rec.states.lock().last().unwrap().bodies, None);
}

/// B8: a task queued while the run's stdin channel is already closed (its process just
/// exited) while earlier tasks are still held: none is dropped. The held ones stay held, in
/// order, with the new one behind them, for the next process or the run's final failure.
#[test]
fn a_closed_stdin_keeps_the_held_tasks() {
    let h = harness(vec![], 0);
    let (tx, rx) = mpsc::unbounded_channel::<String>();
    drop(rx);
    let run = Arc::new(AccountRun {
        id: ACCT.into(),
        stop_tx: watch::channel(false).0,
        done_tx: watch::channel(false).0,
        pid: AtomicU32::new(0),
        stdin: Mutex::new(Some(tx)),
        pending_bodies: Mutex::new(HashSet::new()),
        fg_up: AtomicBool::new(false),
        last_sent: Mutex::new(None),
        remote_tasks: Mutex::new(RemoteTasks::default()),
        unacked: Mutex::new(VecDeque::new()),
    });
    h.sup.runs.lock().insert(ACCT.into(), run);
    for id in ["c-0", "c-1"] {
        let task = task_from_json(&star_task(id, false)).unwrap();
        let packet = OutPacket::QueueTask { task };
        let line = packet.to_line(ACCT).unwrap();
        h.sup.held.lock().entry(ACCT.into()).or_default().push_back(HeldTask::new(&packet, line));
    }
    let r = &h.sup.queue_tasks(vec![star_task("c-2", false)])[0];
    assert!(r.accepted && r.held, "{:?}", r.error);
    let ids: Vec<String> = h.sup.held.lock()[ACCT].iter().map(|t| t.id.clone()).collect();
    assert_eq!(ids, ["c-0", "c-1", "c-2"]);
    h.sup.runs.lock().clear();
    h.sup.forget(ACCT);
    let failed: Vec<String> = h.rec.tasks.lock().iter().map(|t| t.id.clone()).collect();
    assert_eq!(failed, ids, "forget fails what is still held");
}

/// Pauses the recorder on the first failure event (up to 500 ms, until the returned sender
/// says the probe has looked) and signals the returned receiver when it starts.
fn pause_on_first_failure(h: &Harness) -> (std::sync::mpsc::Receiver<()>, std::sync::mpsc::Sender<()>) {
    use std::sync::mpsc;
    let (emitting_tx, emitting_rx) = mpsc::channel::<()>();
    let (observed_tx, observed_rx) = mpsc::channel::<()>();
    let (emitting_tx, observed_rx) = (Mutex::new(Some(emitting_tx)), Mutex::new(observed_rx));
    *h.rec.on_task.lock() = Some(Arc::new(move |ev: &TaskUpdateEvent| {
        if ev.error.is_none() {
            return;
        }
        if let Some(tx) = emitting_tx.lock().take() {
            let _ = tx.send(());
            let _ = observed_rx.lock().recv_timeout(Duration::from_millis(500));
        }
    }));
    (emitting_rx, observed_tx)
}

/// B8: the same ordering when the run ends through `restart_account` (the account was removed
/// while it waited for the old process): the restart's end fails the held tasks under `held`,
/// so a task queued meanwhile is rejected only after all of their failures are out.
#[tokio::test(flavor = "multi_thread")]
async fn held_failures_at_a_restarts_end_are_out_before_the_next_task_is_rejected() {
    let h = harness(vec![], 0);
    let (emitting_rx, observed_tx) = pause_on_first_failure(&h);
    h.sup.start_account(ACCT);
    stdin_open(&h).await;
    // The old process stops reading and ignores SIGTERM: the restart waits TERM_GRACE for it.
    assert!(h.sup.queue_tasks(vec![star_task("stall-now", false)])[0].accepted);
    until("stall written", 5, || queued_ids(&h) == ["stall-now"]).await;
    h.src.gone.store(true, Ordering::SeqCst);
    let sup = h.sup.clone();
    let restart = tokio::spawn(async move { sup.restart_account(ACCT).await });
    until("restart begun", 5, || restarting(&h) == 1).await;
    let ids: Vec<String> = (0..5).map(|i| format!("r-{i}")).collect();
    for id in &ids {
        let r = &h.sup.queue_tasks(vec![star_task(id, false)])[0];
        assert!(r.accepted && r.held, "{id}: {:?}", r.error);
    }
    let (sup, rec) = (h.sup.clone(), h.rec.clone());
    let seen = tokio::task::spawn_blocking(move || {
        emitting_rx.recv_timeout(Duration::from_secs(20)).expect("the restart ended");
        let r = &sup.queue_tasks(vec![star_task("late", false)])[0];
        assert!(!r.accepted, "no run, no restart: rejected");
        assert_eq!(sup.held_tasks(ACCT), 0);
        let seen: Vec<String> = rec.tasks.lock().iter().filter(|t| t.error.is_some()).map(|t| t.id.clone()).collect();
        let _ = observed_tx.send(());
        seen
    })
    .await
    .unwrap();
    restart.await.unwrap();
    assert_eq!(seen, ids, "failures out before the late task was rejected");
    assert_eq!(failures(&h), ids, "each failed once");
    assert!(!h.sup.is_running(ACCT));
    assert_eq!(restarting(&h), 0);
}

/// B8: held tasks written to a process that exits before reading them (it crashed at start)
/// are not lost with its stdin: they are held again, ahead of anything queued since, and
/// written to the next process, in order.
#[tokio::test(flavor = "multi_thread")]
async fn held_tasks_written_to_a_process_that_dies_unread_go_to_the_next() {
    let h = harness(vec![], 0);
    h.sup.start_account(ACCT);
    stdin_open(&h).await;
    let first_pid = pid_of(&h.sup);
    // The next process dies before it reads stdin.
    std::fs::write(h.config_dir.join("die-at-start"), "").unwrap();
    assert!(h.sup.queue_tasks(vec![star_task("exit-now", false)])[0].accepted);
    until("process gone", 5, || pid_of(&h.sup) != first_pid).await;
    let res = h.sup.queue_tasks(vec![star_task("t-1", false), star_task("t-1-undo", true)]);
    assert!(res.iter().all(|r| r.accepted && r.held), "{:?}", res.iter().map(|r| &r.error).collect::<Vec<_>>());
    until("the second process ran", 10, || !h.config_dir.join("die-at-start").exists()).await;
    until("written to the third process", 20, || queued_ids(&h).len() == 3).await;
    assert_eq!(queued_ids(&h), ["exit-now", "t-1", "t-1-undo"]);
    until("acknowledged", 5, || acks(&h).len() == 3).await;
    assert_eq!(acks(&h), ["exit-now", "t-1", "t-1-undo"], "each taken once");
    assert!(failures(&h).is_empty());
    assert_eq!(h.sup.held_tasks(ACCT), 0);
    h.sup.stop_account_wait(ACCT).await;
}

/// B8: tasks written to a process that never takes them fail when the run then ends for good
/// (here: stopped), exactly once; one the mail DB shows the engine saved is the engine's and
/// does not fail.
#[tokio::test(flavor = "multi_thread")]
async fn unread_tasks_fail_when_the_run_ends_unless_the_engine_saved_them() {
    let h = harness(vec![], 0);
    {
        let c = rusqlite::Connection::open(h.config_dir.join("edgehill.db")).unwrap();
        c.execute_batch(
            "CREATE TABLE Task (id VARCHAR(40) PRIMARY KEY, version INTEGER, data BLOB, accountId VARCHAR(8), status VARCHAR(255));
             INSERT INTO Task (id, version, data, accountId, status) VALUES ('u-saved', 1, '{}', 'acct-fake', 'local');",
        )
        .unwrap();
    }
    std::fs::write(h.config_dir.join("migrate-slow"), "").unwrap();
    std::fs::write(h.config_dir.join("deaf-at-start"), "").unwrap();
    h.sup.start_account(ACCT);
    let res = h.sup.queue_tasks(vec![star_task("u-1", false), star_task("u-saved", false), star_task("u-2", false)]);
    assert!(res.iter().all(|r| r.accepted && r.held), "{:?}", res.iter().map(|r| &r.error).collect::<Vec<_>>());
    stdin_open(&h).await;
    assert_eq!(h.sup.held_tasks(ACCT), 0, "flushed to the process");
    h.sup.stop_account_wait(ACCT).await;
    until("failures", 5, || failures(&h).len() == 2).await;
    assert_eq!(failures(&h), ["u-1", "u-2"]);
    for t in h.rec.tasks.lock().iter() {
        assert_eq!(t.error.as_ref().unwrap().key.as_deref(), Some("engine-not-running"));
    }
    assert_eq!(h.sup.held_tasks(ACCT), 0);
    assert!(!h.sup.is_running(ACCT));
}

/// B8: after a bad-packet abort nothing unacknowledged is re-sent (the packet that aborted
/// the engine may be among them); those not in the mail DB fail.
#[tokio::test(flavor = "multi_thread")]
async fn unread_tasks_are_not_resent_after_a_bad_packet_abort() {
    let h = harness(vec![], 0);
    let run = Arc::new(AccountRun {
        id: ACCT.into(),
        stop_tx: watch::channel(false).0,
        done_tx: watch::channel(false).0,
        pid: AtomicU32::new(0),
        stdin: Mutex::new(None),
        pending_bodies: Mutex::new(HashSet::new()),
        fg_up: AtomicBool::new(false),
        last_sent: Mutex::new(None),
        remote_tasks: Mutex::new(RemoteTasks::default()),
        unacked: Mutex::new(VecDeque::new()),
    });
    for id in ["b-0", "b-1"] {
        let task = task_from_json(&star_task(id, false)).unwrap();
        let packet = OutPacket::QueueTask { task };
        let line = packet.to_line(ACCT).unwrap();
        run.unacked.lock().push_back(HeldTask::new(&packet, line));
    }
    h.sup.requeue_unacked(&run, true).await;
    assert_eq!(h.sup.held_tasks(ACCT), 0, "not re-sent");
    assert_eq!(failures(&h), ["b-0", "b-1"]);
    assert!(run.unacked.lock().is_empty());
}
