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
/// `CLOSE_STDIN=1` it closes stdin at once (the handshake write fails).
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
  if [ "$CLOSE_STDIN" = "1" ]; then exec 0<&-; exec sleep 30; fi
  while IFS= read -r line; do
    case "$line" in *wake-workers*) echo "$SECRETS_LINE";; esac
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
