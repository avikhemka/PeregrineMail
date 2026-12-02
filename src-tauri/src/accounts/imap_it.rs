//! ACC-9 end to end against the real engine and the engine harness's fake IMAP + SMTP servers
//! (tools/fixtures/fake_imap_smtp.py, Dovecot personality, cleartext on 127.0.0.1):
//! `--mode test` with the right and a wrong password, then the account saved through
//! `AccountStore` (password in a throwaway Keychain service) syncs with the password read
//! from the Keychain, gets the server's folder roles, and nothing leaks the password.
//!
//! Ignored by default. Run with:
//!   cargo test --lib accounts::imap_it -- --ignored --nocapture
//! Needs build/engine/mailsync (or PEREGRINE_ENGINE), /usr/bin/python3 and
//! third_party/Mailspring-Sync/test (scripts/fetch-engine.sh). No network beyond 127.0.0.1.

use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::Mutex;

use super::{AccountStore, NewPasswordAccount};
use crate::accounts::engine_json::build_password_account_json;
use crate::engine::process::{BODY_WINDOW_ALL, EngineConfig};
use crate::engine::{EventSink, Supervisor};
use crate::types::{AccountStateEvent, MailChangedEvent, ServerConfig, ServerSecurity, SyncState, TaskUpdateEvent};

const USER: &str = "owner";
const PASSWORD: &str = "Acc9-fake-server-pw";

#[derive(Default)]
struct Recorder {
    seen: Mutex<Vec<String>>,
    states: Mutex<Vec<AccountStateEvent>>,
}

impl EventSink for Recorder {
    fn account_state(&self, ev: AccountStateEvent) {
        eprintln!("state: {:?} {:?}", ev.state, ev.detail);
        self.seen.lock().push(format!("{ev:?}"));
        self.states.lock().push(ev);
    }
    fn mail_changed(&self, ev: MailChangedEvent) {
        self.seen.lock().push(format!("{ev:?}"));
    }
    fn task_update(&self, ev: TaskUpdateEvent) {
        self.seen.lock().push(format!("{ev:?}"));
    }
}

/// The fake servers; killed (stdin closed) on drop.
struct FakeServers {
    child: std::process::Child,
    imap_port: u16,
    smtp_port: u16,
}

impl Drop for FakeServers {
    fn drop(&mut self) {
        drop(self.child.stdin.take());
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn start_fake_servers() -> FakeServers {
    let repo = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..");
    // A worktree has no third_party/; fall back to the main checkout's.
    let test_dir = [repo.join("third_party/Mailspring-Sync/test"), repo.join("../../../third_party/Mailspring-Sync/test")]
        .into_iter()
        .find(|p| p.join("fakeimap").exists())
        .expect("engine harness missing: run scripts/fetch-engine.sh");
    let mut child = Command::new("/usr/bin/python3")
        .arg("-I")
        .arg(repo.join("tools/fixtures/fake_imap_smtp.py"))
        .arg(&test_dir)
        .args([USER, PASSWORD])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .expect("python3");
    let mut line = String::new();
    BufReader::new(child.stdout.take().unwrap()).read_line(&mut line).unwrap();
    let ports: serde_json::Value = serde_json::from_str(&line).expect("ports line");
    FakeServers {
        child,
        imap_port: ports["imap_port"].as_u64().unwrap() as u16,
        smtp_port: ports["smtp_port"].as_u64().unwrap() as u16,
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "runs the real engine binary against local fake servers"]
async fn password_account_against_fake_imap_and_smtp() {
    let _ = env_logger::builder().is_test(true).try_init();
    let binary = crate::paths::engine_binary();
    assert!(binary.is_absolute() && binary.exists(), "engine binary missing: {}", binary.display());
    let servers = start_fake_servers();
    let home = tempfile::tempdir().unwrap();
    let service = format!("com.peregrine.test.{}", uuid::Uuid::new_v4());
    let store = Arc::new(AccountStore::load_from(home.path().join("accounts.json")).unwrap().with_keychain_service(&service));
    let cfg = EngineConfig {
        binary: binary.clone(),
        config_dir: home.path().join("engine"),
        tzdata_dir: binary.parent().unwrap().join("icu-tzdata"),
        body_window: BODY_WINDOW_ALL.into(),
    };
    std::fs::create_dir_all(&cfg.config_dir).unwrap();
    let rec = Arc::new(Recorder::default());
    let sup = Arc::new(Supervisor::with_parts(rec.clone(), store.clone(), cfg.clone(), cfg.config_dir.join("edgehill.db")));

    let new = NewPasswordAccount {
        email: "owner@example.test".into(),
        display_name: "Owner".into(),
        server: ServerConfig {
            imap_host: "127.0.0.1".into(),
            imap_port: servers.imap_port,
            imap_security: ServerSecurity::None,
            imap_username: USER.into(),
            smtp_host: "127.0.0.1".into(),
            smtp_port: servers.smtp_port,
            smtp_security: ServerSecurity::None,
            smtp_username: USER.into(),
        },
        password: PASSWORD.into(),
    };
    let account = store.prepare_password_record(&new).unwrap();

    // A wrong password: IMAP refuses it.
    let bad = sup.test_account(&build_password_account_json(&account, "wrong-password").unwrap()).await.unwrap();
    eprintln!("wrong password: {bad:?}");
    assert!(!bad.ok);
    assert_eq!(bad.error.as_deref(), Some("ErrorAuthentication"));
    assert_eq!(bad.service.as_deref(), Some("imap"));
    let msg = super::imap::test_error(&bad, &new.server);
    assert_eq!(msg.field.as_deref(), Some("password"));
    assert!(!msg.message.contains("wrong-password"));

    // A closed port: a connection error on the host field.
    let mut closed = account.clone();
    closed.server.as_mut().unwrap().imap_port = 9;
    let r = sup.test_account(&build_password_account_json(&closed, PASSWORD).unwrap()).await.unwrap();
    eprintln!("closed port: {r:?}");
    assert!(!r.ok);
    assert_eq!(super::imap::test_error(&r, closed.server.as_ref().unwrap()).field.as_deref(), Some("imapHost"));

    // The right password: IMAP logs in and finds an Inbox, SMTP logs in (no test message).
    let ok = sup.test_account(&build_password_account_json(&account, PASSWORD).unwrap()).await.unwrap();
    eprintln!("right password: {ok:?}");
    assert!(ok.ok, "{ok:?}");
    assert!(!format!("{ok:?}{bad:?}").contains(PASSWORD));

    // Saved: the supervisor reads the password from the Keychain and syncs.
    let saved = store.add_password_account(account, PASSWORD).unwrap();
    assert!(!std::fs::read_to_string(home.path().join("accounts.json")).unwrap().contains(PASSWORD));
    sup.start_account(&saved.id);
    let deadline = Instant::now() + Duration::from_secs(90);
    while !rec.states.lock().iter().any(|e| e.state == SyncState::Idle) {
        let last = rec.states.lock().last().map(|e| (e.state, e.detail.clone()));
        assert!(
            !matches!(last, Some((SyncState::NeedsAuth | SyncState::Error, _))),
            "sync failed: {last:?}"
        );
        assert!(Instant::now() < deadline, "no idle within 90 s: {:?}", rec.states.lock());
        tokio::time::sleep(Duration::from_millis(200)).await;
    }

    // Folder roles from the generic server (no labels): what archive, send and snooze use.
    let db = rusqlite::Connection::open_with_flags(cfg.config_dir.join("edgehill.db"), rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    let roles: Vec<String> = db
        .prepare("SELECT role FROM Folder WHERE accountId = ?1 AND role != ''")
        .unwrap()
        .query_map([&saved.id], |r| r.get(0))
        .unwrap()
        .map(Result::unwrap)
        .collect();
    eprintln!("folder roles: {roles:?}");
    for want in ["inbox", "sent", "trash", "archive", "snoozed"] {
        assert!(roles.iter().any(|r| r == want), "no {want} folder: {roles:?}");
    }
    let labels: i64 = db.query_row("SELECT COUNT(*) FROM Label WHERE accountId = ?1", [&saved.id], |r| r.get(0)).unwrap();
    assert_eq!(labels, 0, "a generic IMAP server has no labels");

    let shut = sup.clone();
    tokio::task::spawn_blocking(move || shut.shutdown()).await.unwrap();
    for e in rec.seen.lock().iter() {
        assert!(!e.contains(PASSWORD), "password in an event: {e}");
    }
    store.remove(&saved.id).unwrap();
    assert_eq!(store.password(&saved.id).unwrap(), None);
}
