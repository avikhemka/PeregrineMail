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
const SCRIPT: &str = r#"#!/bin/sh
d="$CONFIG_DIR_PATH"
case "$2" in
migrate)
  echo x >> "$d/migrate-count"
  if [ -f "$d/migrate-hang" ]; then echo $$ > "$d/migrate-pid"; exec sleep 30; fi
  if [ -f "$d/migrate-fail" ]; then echo '{"error":"database is locked"}'; exit 1; fi
  echo '{"error":null}'; exit 0;;
reset)
  cat > /dev/null; echo '{"error":null}'; exit 0;;
sync)
  echo "$BODY_SYNC_MAX_AGE_DAYS" >> "$d/body-window"
  if [ "$CLOSE_STDIN" = "1" ]; then exec 0<&-; exec sleep 30; fi
  while IFS= read -r line; do
    case "$line" in
    *wake-workers*) echo "$SECRETS_LINE";;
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
}

impl EventSink for Recorder {
    fn account_state(&self, ev: AccountStateEvent) {
        self.states.lock().push(ev);
    }
    fn mail_changed(&self, ev: MailChangedEvent) {
        self.changes.lock().push(ev);
    }
    fn task_update(&self, _ev: TaskUpdateEvent) {}
}

struct FakeSource {
    env: Vec<(String, String)>,
    /// Size of padding in the account JSON (large → the handshake fills the pipe).
    pad: usize,
    saved: Mutex<Vec<String>>,
}

impl AccountSource for FakeSource {
    fn account_ids(&self) -> Vec<String> {
        vec![ACCT.into()]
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
