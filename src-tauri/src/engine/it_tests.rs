//! Integration test against the real engine binary (like tools/m0 did): temp config dir,
//! `--mode migrate`, spawn a sync process for a fake account whose servers are unreachable,
//! see it go offline via ProcessState, then shut it down cleanly and `--mode reset` it.
//!
//! Ignored by default. Run with:
//!   cargo test --lib engine::it_tests -- --ignored --nocapture
//! Needs build/engine/mailsync (or PEREGRINE_ENGINE). No network access is attempted beyond
//! 127.0.0.1:9 (closed port).

use std::sync::Arc;
use std::time::Duration;

use parking_lot::Mutex;
use serde_json::json;

use super::*;
use crate::types::TaskStatus;

#[derive(Default)]
struct Recorder {
    states: Mutex<Vec<AccountStateEvent>>,
    changes: Mutex<Vec<MailChangedEvent>>,
    tasks: Mutex<Vec<TaskUpdateEvent>>,
    sync: Mutex<Vec<sync_state::SyncStateEvent>>,
}

impl EventSink for Recorder {
    fn account_state(&self, ev: AccountStateEvent) {
        eprintln!("state: {:?} {:?}", ev.state, ev.detail);
        self.states.lock().push(ev);
    }
    fn mail_changed(&self, ev: MailChangedEvent) {
        self.changes.lock().push(ev);
    }
    fn task_update(&self, ev: TaskUpdateEvent) {
        eprintln!(
            "task: {} {} {:?} err={:?}",
            ev.cls, ev.id, ev.status, ev.error
        );
        self.tasks.lock().push(ev);
    }
    fn sync_state(&self, ev: sync_state::SyncStateEvent) {
        eprintln!("sync-state: {:?} {:?}", ev.state, ev.detail);
        self.sync.lock().push(ev);
    }
}

struct FakeSource {
    saved: Mutex<Vec<String>>,
}

const ACCT: &str = "0fa4e1d2";

fn fake_account_json() -> serde_json::Value {
    json!({
        "id": ACCT, "__cls": "Account", "name": "Test", "provider": "imap",
        "emailAddress": "test@example.invalid", "label": "test@example.invalid", "aliases": [],
        "settings": {
            "imap_host": "127.0.0.1", "imap_port": 9, "imap_username": "test",
            "imap_password": "not-a-real-password", "imap_security": "none",
            "imap_allow_insecure_ssl": false,
            "smtp_host": "127.0.0.1", "smtp_port": 9, "smtp_username": "test",
            "smtp_password": "not-a-real-password", "smtp_security": "none",
            "smtp_allow_insecure_ssl": false,
            "container_folder": "Peregrine", "create_helper_folders": false
        }
    })
}

impl AccountSource for FakeSource {
    fn account_ids(&self) -> Vec<String> {
        vec![ACCT.into()]
    }
    fn launch_spec(&self, _id: &str) -> Result<LaunchSpec, LaunchError> {
        Ok(LaunchSpec {
            email: "test@example.invalid".into(),
            account_json: fake_account_json(),
            env: vec![],
            secrets: vec!["not-a-real-password".into()],
        })
    }
    fn save_refresh_token(&self, _id: &str, token: &str) -> Result<()> {
        self.saved.lock().push(token.into());
        Ok(())
    }
}

async fn wait_for(rec: &Recorder, what: &str, f: impl Fn(&AccountStateEvent) -> bool, secs: u64) {
    let deadline = Instant::now() + Duration::from_secs(secs);
    while Instant::now() < deadline {
        if rec.states.lock().iter().any(&f) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!("timed out waiting for {what}: {:?}", rec.states.lock());
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "runs the real engine binary"]
async fn real_engine_migrate_spawn_shutdown() {
    let _ = env_logger::builder().is_test(true).try_init();
    let binary = crate::paths::engine_binary();
    assert!(
        binary.is_absolute() && binary.exists(),
        "engine binary missing: {}",
        binary.display()
    );
    let home = tempfile::tempdir().unwrap();
    let cfg = EngineConfig {
        binary: binary.clone(),
        config_dir: home.path().join("engine"),
        tzdata_dir: binary.parent().unwrap().join("icu-tzdata"),
        body_window: process::BODY_WINDOW_ALL.into(),
    };
    std::fs::create_dir_all(&cfg.config_dir).unwrap();
    let rec = Arc::new(Recorder::default());
    let sup = Arc::new(Supervisor::with_parts(
        rec.clone(),
        Arc::new(FakeSource {
            saved: Mutex::new(vec![]),
        }),
        cfg.clone(),
        cfg.config_dir.join("edgehill.db"),
    ));

    sup.start_all();
    wait_for(&rec, "starting", |e| e.state == SyncState::Starting, 5).await;
    // B8: queued while the engine migrates and starts: held, then written after the handshake.
    let held = sup.queue_tasks(vec![json!({"__cls":"ChangeStarredTask","id":"it-held-1","aid":ACCT,
        "status":"local","v":0,"metadata":[],"source":"peregrine","messageIds":["no-such-message"],"starred":true})]);
    assert!(held[0].accepted, "{:?}", held[0].error);
    // Migration ran and created the DB.
    tokio::time::timeout(Duration::from_secs(120), async {
        while sup
            .runs
            .lock()
            .get(ACCT)
            .is_none_or(|r| r.pid.load(Ordering::SeqCst) == 0)
        {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("engine spawned");
    assert!(cfg.config_dir.join("edgehill.db").exists());
    assert!(sup.migrate.lock().await.done);

    // The unreachable server shows up as offline via ProcessState (no exit).
    wait_for(&rec, "offline", |e| e.state == SyncState::Offline, 60).await;
    let pid = sup
        .runs
        .lock()
        .get(ACCT)
        .unwrap()
        .pid
        .load(Ordering::SeqCst);
    assert_ne!(pid, 0, "still running while offline");
    // CONTRACT: engine:sync-state went syncing (spawn) then offline.
    {
        let sync = rec.sync.lock();
        assert_eq!(sync.first().map(|e| e.state), Some(sync_state::WireSyncState::Syncing));
        assert!(sync.iter().any(|e| e.state == sync_state::WireSyncState::Offline), "{sync:?}");
    }
    // The held task reached the engine (its local phase reports a Task delta).
    let deadline = Instant::now() + Duration::from_secs(20);
    while !rec.tasks.lock().iter().any(|t| t.id == "it-held-1") {
        assert!(Instant::now() < deadline, "no task:update for the held task");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    // Packets reach a live engine; bodies for unknown ids are harmless.
    sup.wake_all();
    sup.request_bodies(ACCT, vec!["no-such-message".into()]);
    assert!(
        sup.send(ACCT, &OutPacket::NeedBodies { ids: vec![] })
            .is_err()
    );
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_ne!(
        sup.runs
            .lock()
            .get(ACCT)
            .unwrap()
            .pid
            .load(Ordering::SeqCst),
        0,
        "survived packets"
    );

    // tasks_queue: a valid ChangeStarredTask is written and its Task delta comes back as a
    // task:update; invalid ones are rejected without reaching the engine.
    let res = sup.queue_tasks(vec![
        json!({"__cls":"ChangeStarredTask","id":"it-star-1","aid":ACCT,"status":"local","v":0,
               "metadata":[],"source":"peregrine","messageIds":["no-such-message"],"starred":true}),
        json!({"__cls":"ChangeStarredTask","id":"it-bad-1","aid":ACCT,"status":"local",
               "messageIds":["m"],"threadIds":[],"starred":true}),
        json!({"__cls":"SendDraftTask","id":"it-bad-2","aid":ACCT,"status":"local"}),
        json!({"__cls":"ChangeStarredTask","id":"it-bad-3","aid":"other-acct","status":"local",
               "messageIds":["m"],"starred":true}),
    ]);
    eprintln!("queue results: {}", serde_json::to_string(&res).unwrap());
    assert!(res[0].accepted, "{:?}", res[0].error);
    assert!(!res[1].accepted && res[1].error.as_ref().unwrap().code == "invalid-task");
    assert!(!res[2].accepted && res[2].error.as_ref().unwrap().code == "invalid-task");
    assert!(!res[3].accepted && res[3].error.as_ref().unwrap().code == "engine-not-running");
    let deadline = Instant::now() + Duration::from_secs(20);
    while !rec.tasks.lock().iter().any(|t| t.id == "it-star-1") {
        assert!(Instant::now() < deadline, "no task:update for it-star-1");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    tokio::time::sleep(Duration::from_millis(500)).await;
    let last_status = {
        let tasks = rec.tasks.lock();
        let mine: Vec<_> = tasks.iter().filter(|t| t.id == "it-star-1").collect();
        assert!(
            mine.iter()
                .all(|t| t.cls == "ChangeStarredTask" && t.aid == ACCT)
        );
        assert!(tasks.iter().all(|t| !t.id.starts_with("it-bad")));
        mine.last().unwrap().status
    };
    eprintln!("it-star-1 last status {last_status:?}");
    // Offline: the local phase ran; the remote phase waits for a connection.
    if last_status == TaskStatus::Remote {
        let run = sup.runs.lock().get(ACCT).cloned().unwrap();
        // it-star-1 and the held it-held-1.
        assert_eq!(run.remote_tasks.lock().len(), 2);
        // A restart decision holds while it is remote (short limits for the test).
        let quiet = sup
            .hold_for_remote_tasks(ACCT, Duration::from_millis(300), Duration::from_millis(300))
            .await;
        assert!(!quiet, "remote task blocks the hold until the limit");
    }
    assert_ne!(
        sup.runs
            .lock()
            .get(ACCT)
            .unwrap()
            .pid
            .load(Ordering::SeqCst),
        0,
        "survived the queued task"
    );

    // Clean shutdown: SIGTERM, classified as Stopped, no restart.
    let shut = sup.clone();
    tokio::task::spawn_blocking(move || shut.shutdown())
        .await
        .unwrap();
    wait_for(&rec, "stopped", |e| e.state == SyncState::Stopped, 10).await;
    assert_eq!(
        rec.sync.lock().last().map(|e| (e.state, e.detail.clone())),
        Some((sync_state::WireSyncState::Idle, Some("stopped".into())))
    );
    assert!(unsafe { libc::kill(pid as i32, 0) } != 0, "process gone");
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(sup.runs.lock().get(ACCT).is_none());

    // Reset for the stopped account succeeds.
    sup.reset_account(&fake_account_json())
        .await
        .expect("reset");

    // No secret leaked into events.
    for e in rec.states.lock().iter() {
        assert!(!format!("{e:?}").contains("not-a-real-password"));
    }
}
