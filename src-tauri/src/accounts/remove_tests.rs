//! ACC-6 end to end: `purge::Removal::run` against a fake `mailsync` (a /bin/sh script that
//! answers `--mode migrate` / `--mode reset`), a throwaway Keychain service, a temp app DB,
//! mail DB, `files/` tree and engine directory, with a second account that must survive.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use parking_lot::Mutex;
use rusqlite::params;
use serde_json::json;

use super::purge::{AccountDataOwner, Removal};
use super::{AccountStore, NewAccount};
use crate::appdb::{AppDb, NewIdentity, NewOutboxItem, NewSnooze, SendMode};
use crate::compose::{Compose, ComposeEvents};
use crate::engine::process::{BODY_WINDOW_ALL, EngineConfig};
use crate::engine::{EventSink, Supervisor};
use crate::keychain;
use crate::settings::Settings;
use crate::snooze::{Workflow, WorkflowEvents};
use crate::types::{
    AccountStateEvent, MailChangedEvent, OutboxUpdateEvent, Provider, SnoozeReturnedEvent,
    SyncState, TaskUpdateEvent,
};

/// `reset` records the account JSON it was given; `migrate` succeeds.
const SCRIPT: &str = r#"#!/bin/sh
d="$CONFIG_DIR_PATH"
case "$2" in
migrate) echo '{"error":null}'; exit 0;;
reset) cat >> "$d/reset-input"; echo '{"error":null}'; exit 0;;
esac
exit 2
"#;

#[derive(Default)]
struct Rec {
    states: Mutex<Vec<AccountStateEvent>>,
    changes: Mutex<Vec<MailChangedEvent>>,
    outbox: Mutex<Vec<OutboxUpdateEvent>>,
    workflow_changed: Mutex<usize>,
}
impl EventSink for Rec {
    fn account_state(&self, ev: AccountStateEvent) {
        self.states.lock().push(ev);
    }
    fn mail_changed(&self, ev: MailChangedEvent) {
        self.changes.lock().push(ev);
    }
    fn task_update(&self, _ev: TaskUpdateEvent) {}
}
impl ComposeEvents for Rec {
    fn outbox_update(&self, ev: OutboxUpdateEvent) {
        self.outbox.lock().push(ev);
    }
}
impl WorkflowEvents for Rec {
    fn returned(&self, _ev: SnoozeReturnedEvent) {}
    fn changed(&self) {
        *self.workflow_changed.lock() += 1;
    }
}

fn file(root: &Path, id: &str, name: &str) -> PathBuf {
    root.join(&id[0..2]).join(&id[2..4]).join(id).join(name)
}

fn touch(p: &Path) {
    std::fs::create_dir_all(p.parent().unwrap()).unwrap();
    std::fs::write(p, b"data").unwrap();
}

/// Everything one account owns, so the test can check it is gone (or still there).
fn seed_app_db(db: &AppDb, acct: &str, staged: &Path) -> String {
    let now = 1_000;
    db.draft_put(
        &format!("draft-{acct}"),
        acct,
        &format!("<draft-{acct}@x>"),
        &json!({"x": 1}),
        now,
    )
    .unwrap();
    db.outbox_create(
        NewOutboxItem {
            account_id: acct.into(),
            header_message_id: format!("<sched-{acct}@x>"),
            draft: json!({}),
            attachments: vec![staged.display().to_string()],
            mode: SendMode::At { at: now + 86_400 },
        },
        now,
    )
    .unwrap();
    db.snooze_create(
        NewSnooze {
            account_id: acct.into(),
            thread_id: format!("t-{acct}"),
            until: now + 3_600,
            original_folder_ids: vec![],
            original_label_ids: vec![],
            if_no_reply: true,
        },
        now,
    )
    .unwrap();
    db.follow_up_set(acct, &format!("t-{acct}"), now + 3_600, true, None, now)
        .unwrap();
    db.undo_push("archive", Some(acct), &json!({}), now)
        .unwrap();
    let ident = db
        .identity_add(NewIdentity {
            account_id: acct.into(),
            email: format!("alias-{acct}@example.com"),
            name: "Me".into(),
            signature_html: String::new(),
            is_default: true,
        })
        .unwrap();
    db.from_rule_set(&format!("{acct}.example"), &ident.id)
        .unwrap();
    ident.id
}

fn rows(db: &AppDb, acct: &str) -> i64 {
    [
        "drafts",
        "outbox",
        "snoozes",
        "follow_ups",
        "undo_history",
        "identities",
    ]
    .iter()
    .map(|t| -> i64 {
        db.read(|c| {
            Ok(c.query_row(
                &format!("SELECT COUNT(*) FROM {t} WHERE account_id = ?1"),
                [acct],
                |r| r.get(0),
            )?)
        })
        .unwrap()
    })
    .sum()
}

#[tokio::test(flavor = "multi_thread")]
async fn removal_deletes_all_local_data_of_that_account_only() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let support = dir.path();
    let engine_dir = support.join("engine");
    let files_root = engine_dir.join("files");
    std::fs::create_dir_all(&files_root).unwrap();
    let bin = support.join("mailsync");
    std::fs::write(&bin, SCRIPT).unwrap();
    std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();

    // Accounts: records in a temp accounts.json, tokens under a throwaway Keychain service.
    let service = format!("com.peregrine.test.{}", uuid::Uuid::new_v4());
    let store = Arc::new(
        AccountStore::load_from(support.join("accounts.json"))
            .unwrap()
            .with_keychain_service(&service),
    );
    let gone = store
        .add(NewAccount {
            provider: Provider::Google,
            email: "gone@example.com".into(),
            display_name: "Gone".into(),
            refresh_token: "rt-gone-value".into(),
            graph_send: false,
            client_id: "gid".into(),
            tenant: None,
        })
        .unwrap();
    let kept = store
        .add(NewAccount {
            provider: Provider::Microsoft,
            email: "kept@contoso.com".into(),
            display_name: "Kept".into(),
            refresh_token: "rt-kept-value".into(),
            graph_send: true,
            client_id: "msid".into(),
            tenant: Some("contoso".into()),
        })
        .unwrap();
    let token_key = |id: &str| keychain::refresh_token_key(id);

    // Mail DB (fixture copy) with one attachment File row per account, and the files on disk.
    let repo = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..");
    std::fs::copy(
        repo.join("tests/fixtures/db/small.db"),
        engine_dir.join("edgehill.db"),
    )
    .unwrap();
    {
        let c = rusqlite::Connection::open(engine_dir.join("edgehill.db")).unwrap();
        for (fid, acct) in [("aa11gone", &gone.id), ("bb22kept", &kept.id)] {
            c.execute(
                "INSERT INTO File (id, version, data, accountId, filename) VALUES (?1, 1, ?2, ?3, 'report.pdf')",
                params![fid, json!({"messageId": "m1", "filename": "report.pdf", "size": 4}).to_string(), acct],
            )
            .unwrap();
            touch(&file(&files_root, fid, "report.pdf"));
        }
        // One thread per account, for the AI cache rows below.
        for (tid, acct) in [("t:ai-gone", &gone.id), ("t:ai-kept", &kept.id)] {
            c.execute(
                "INSERT INTO Thread (id, accountId, version, data) VALUES (?1, ?2, 1, '{}')",
                params![tid, acct],
            )
            .unwrap();
        }
    }
    let gone_file = file(&files_root, "aa11gone", "report.pdf");
    let kept_file = file(&files_root, "bb22kept", "report.pdf");
    // Staged copies of each account's scheduled send, and engine logs for both.
    let gone_staged = file(&files_root, "cc33stag", "draft.txt");
    let kept_staged = file(&files_root, "dd44stag", "draft.txt");
    touch(&gone_staged);
    touch(&kept_staged);
    for name in [
        format!("mailsync-{}.log", gone.id),
        format!("mailsync-{}.1.log", gone.id),
        format!("mailsync-{}.log.2", gone.id),
        format!("mailsync-{}.log", kept.id),
    ] {
        std::fs::write(engine_dir.join(name), b"log").unwrap();
    }

    // App DB, services.
    let appdb = Arc::new(AppDb::open(&support.join("peregrine.db")).unwrap());
    let gone_ident = seed_app_db(&appdb, &gone.id, &gone_staged);
    seed_app_db(&appdb, &kept.id, &kept_staged);
    // AI cache (keyed by thread only): a summary, an automatic one-line summary and an AI
    // category of the removed account's thread, under two providers; one row of the other
    // account's thread; one of a thread the mail DB no longer has.
    let ai_row = |thread: &str, kind: &str, provider: &str| crate::appdb::AiCacheEntry {
        thread_id: thread.into(),
        kind: kind.into(),
        provider: provider.into(),
        model: "m".into(),
        version_key: "v".into(),
        text: "Text derived from the mail".into(),
        message_count: 1,
        created_at: crate::appdb::now_unix(),
        action: None,
    };
    for (thread, kind, provider) in [
        ("t:ai-gone", "summary", "anthropic"),
        ("t:ai-gone", "line", "openrouter"),
        ("t:ai-gone", "category", "openrouter"),
        ("t:ai-kept", "line", "openrouter"),
        ("t:ai-nowhere", "line", "openrouter"),
    ] {
        appdb.ai_cache_put(&ai_row(thread, kind, provider)).unwrap();
    }
    let rec = Arc::new(Rec::default());
    let sup = Arc::new(Supervisor::with_parts(
        rec.clone(),
        store.clone(),
        EngineConfig {
            binary: bin,
            config_dir: engine_dir.clone(),
            tzdata_dir: support.join("tz"),
            body_window: BODY_WINDOW_ALL.into(),
        },
        engine_dir.join("edgehill.db"),
    ));
    let mail = Arc::new(crate::db::Db::new(engine_dir.join("edgehill.db")));
    let compose = Compose::new(
        appdb.clone(),
        mail.clone(),
        store.clone(),
        sup.clone(),
        rec.clone(),
        files_root.clone(),
    );
    let workflow = Workflow::new(
        appdb.clone(),
        mail.clone(),
        store.clone(),
        sup.clone(),
        rec.clone(),
    );
    let settings = Settings::start(appdb.clone(), support);
    settings
        .set("compose.defaultIdentityId", &json!(gone_ident))
        .unwrap();
    settings
        .set(
            "ai.accountEnabled",
            &json!({ gone.id.clone(): false, kept.id.clone(): false }),
        )
        .unwrap();
    appdb
        .setting_set(
            "workflow.pendingTasks",
            &json!([{"aid": gone.id, "id": "t1"}, {"aid": kept.id, "id": "t2"}]),
        )
        .unwrap();
    appdb
        .setting_set(
            "compose.pendingFollowUps",
            &json!({"<a@x>": {"accountId": gone.id, "days": 3}, "<b@x>": {"accountId": kept.id, "days": 3}}),
        )
        .unwrap();

    // The engine may have stored the attachment under another name than the one we compute:
    // the whole File directory goes.
    let gone_odd = gone_file.with_file_name("report (engine name).pdf");
    touch(&gone_odd);
    // A derived cache that mixes every account's data.
    let cache_files = [support.join("splits-features.json")];
    std::fs::write(&cache_files[0], b"{}").unwrap();
    // A preview copy of the removed account's file, and one of the kept account's.
    let att_cache = support.join("AttachmentCache");
    let gone_id = gone_file.parent().unwrap().file_name().unwrap().to_string_lossy().to_lowercase();
    let kept_id = kept_file.parent().unwrap().file_name().unwrap().to_string_lossy().to_lowercase();
    touch(&att_cache.join(&gone_id).join("report.pdf"));
    touch(&att_cache.join(&kept_id).join("kept.pdf"));

    let owners: [&dyn AccountDataOwner; 2] = [workflow.as_ref(), settings.as_ref()];
    let removal = Removal {
        accounts: &store,
        engine: &sup,
        mail: &mail,
        compose: &compose,
        owners: &owners,
        files_root: &files_root,
        engine_dir: &engine_dir,
        cache_files: &cache_files,
        attachment_cache: Some(&att_cache),
    };
    // A removal already running for the account refuses a second one (and leaves it alone).
    assert!(sup.begin_removal(&gone.id));
    let busy = removal
        .run(&gone.id, &json!({"id": gone.id}))
        .await
        .unwrap_err();
    assert_eq!(busy.code, "busy");
    assert!(sup.is_removing(&gone.id));
    assert_eq!(rows(&appdb, &gone.id), 6);
    sup.end_removal(&gone.id);

    let report = removal
        .run(&gone.id, &json!({"id": gone.id}))
        .await
        .unwrap();
    assert!(!sup.is_removing(&gone.id));

    // The engine reset ran for that account.
    let reset_input = std::fs::read_to_string(engine_dir.join("reset-input")).unwrap();
    assert!(reset_input.contains(&gone.id), "{reset_input}");
    // App DB.
    assert_eq!(report.app_db.total(), 7, "{:?}", report.app_db);
    assert_eq!(rows(&appdb, &gone.id), 0);
    assert_eq!(rows(&appdb, &kept.id), 6);
    let rules = appdb.from_rule_list().unwrap();
    assert_eq!(rules.len(), 1);
    assert_eq!(rules[0].domain, format!("{}.example", kept.id));
    // AI cache: every row of the removed account's thread, and only those.
    assert_eq!(report.ai_cache, 3);
    let mut cached = appdb.ai_cache_thread_ids().unwrap();
    cached.sort();
    assert_eq!(cached, ["t:ai-kept", "t:ai-nowhere"]);
    // Settings and bookkeeping.
    let pending: serde_json::Value = appdb.setting_get("workflow.pendingTasks").unwrap().unwrap();
    assert_eq!(pending, json!([{"aid": kept.id, "id": "t2"}]));
    let follow: serde_json::Value = appdb
        .setting_get("compose.pendingFollowUps")
        .unwrap()
        .unwrap();
    assert!(follow.get("<a@x>").is_none() && follow.get("<b@x>").is_some());
    let snap = settings.snapshot().unwrap().values;
    assert_eq!(snap["compose.defaultIdentityId"], serde_json::Value::Null);
    assert_eq!(snap["ai.accountEnabled"], json!({ kept.id.clone(): false }));
    // Files and logs.
    assert_eq!((report.attachment_files, report.log_files), (1, 3));
    assert!(!gone_file.exists() && !gone_staged.exists());
    assert!(!gone_odd.exists() && !gone_file.parent().unwrap().exists());
    assert!(!cache_files[0].exists(), "derived cache deleted");
    assert!(!att_cache.join(&gone_id).exists(), "its preview copies deleted");
    assert!(att_cache.join(&kept_id).exists(), "the other account's copies kept");
    assert!(kept_file.exists() && kept_staged.exists());
    assert!(
        engine_dir
            .join(format!("mailsync-{}.log", kept.id))
            .exists()
    );
    assert!(
        !engine_dir
            .join(format!("mailsync-{}.log", gone.id))
            .exists()
    );
    // Keychain and record.
    assert_eq!(
        keychain::get_in(&service, &token_key(&gone.id)).unwrap(),
        None
    );
    assert_eq!(
        keychain::get_in(&service, &token_key(&kept.id))
            .unwrap()
            .as_deref(),
        Some("rt-kept-value")
    );
    assert!(store.get(&gone.id).is_none());
    assert!(
        AccountStore::load_from(support.join("accounts.json"))
            .unwrap()
            .get(&gone.id)
            .is_none()
    );
    assert!(store.get(&kept.id).is_some());
    // Events: UI refresh for mail, account state, outbox and workflow lists.
    assert!(rec.changes.lock().iter().any(|c| c.account_id == gone.id));
    let last = rec.states.lock().last().cloned().unwrap();
    assert_eq!(
        (last.account_id.as_str(), last.state),
        (gone.id.as_str(), SyncState::Stopped)
    );
    let outbox = rec.outbox.lock();
    assert_eq!(outbox.len(), 1);
    assert_eq!(
        (outbox[0].account_id.as_str(), outbox[0].state.as_str()),
        (gone.id.as_str(), "cancelled")
    );
    assert!(*rec.workflow_changed.lock() >= 1);
    drop(outbox);

    // Removing it again: not found, nothing else touched.
    let again = removal
        .run(&gone.id, &json!({"id": gone.id}))
        .await
        .unwrap_err();
    assert_eq!(again.code, "not-found");
    assert_eq!(rows(&appdb, &kept.id), 6);

    keychain::delete_in(&service, &token_key(&kept.id)).unwrap();
}

/// A failed `--mode reset` deletes nothing: record, token and app data stay for a retry.
#[tokio::test(flavor = "multi_thread")]
async fn failed_reset_keeps_everything() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let support = dir.path();
    let engine_dir = support.join("engine");
    let files_root = engine_dir.join("files");
    std::fs::create_dir_all(&files_root).unwrap();
    let bin = support.join("mailsync");
    std::fs::write(&bin, "#!/bin/sh\ncase \"$2\" in migrate) echo '{\"error\":null}'; exit 0;; sync) echo x >> \"$CONFIG_DIR_PATH/sync-started\"; while IFS= read -r l; do :; done; exit 0;; esac\necho '{\"error\":\"disk I/O error\"}'; exit 1\n").unwrap();
    std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
    let service = format!("com.peregrine.test.{}", uuid::Uuid::new_v4());
    let store = Arc::new(
        AccountStore::load_from(support.join("accounts.json"))
            .unwrap()
            .with_keychain_service(&service),
    );
    let a = store
        .add(NewAccount {
            provider: Provider::Microsoft,
            email: "a@example.com".into(),
            display_name: "A".into(),
            refresh_token: "rt-a-value".into(),
            graph_send: false,
            client_id: "msid".into(),
            tenant: Some("contoso".into()),
        })
        .unwrap();
    std::fs::write(engine_dir.join(format!("mailsync-{}.log", a.id)), b"log").unwrap();
    let appdb = Arc::new(AppDb::open(&support.join("peregrine.db")).unwrap());
    let staged = file(&files_root, "ee55stag", "x.txt");
    touch(&staged);
    seed_app_db(&appdb, &a.id, &staged);
    let rec = Arc::new(Rec::default());
    let sup = Arc::new(Supervisor::with_parts(
        rec.clone(),
        store.clone(),
        EngineConfig {
            binary: bin,
            config_dir: engine_dir.clone(),
            tzdata_dir: support.join("tz"),
            body_window: BODY_WINDOW_ALL.into(),
        },
        engine_dir.join("edgehill.db"),
    ));
    let mail = Arc::new(crate::db::Db::new(engine_dir.join("edgehill.db")));
    let compose = Compose::new(
        appdb.clone(),
        mail.clone(),
        store.clone(),
        sup.clone(),
        rec.clone(),
        files_root.clone(),
    );
    let cache_files = [support.join("splits-features.json")];
    std::fs::write(&cache_files[0], b"{}").unwrap();
    let removal = Removal {
        accounts: &store,
        engine: &sup,
        mail: &mail,
        compose: &compose,
        owners: &[],
        files_root: &files_root,
        engine_dir: &engine_dir,
        cache_files: &cache_files,
        attachment_cache: None,
    };
    // The account was syncing: after the failed removal it syncs again.
    let marker = engine_dir.join("sync-started");
    let spawns = || std::fs::read_to_string(&marker).map_or(0, |s| s.lines().count());
    let wait_spawns = async |n: usize| {
        for _ in 0..400 {
            if spawns() >= n {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
        panic!("fake engine: {} sync spawn(s), wanted {n}", spawns());
    };
    sup.start_account(&a.id);
    wait_spawns(1).await;
    let e = removal.run(&a.id, &json!({"id": a.id})).await.unwrap_err();
    assert_eq!(e.code, "reset-failed");
    assert!(sup.is_running(&a.id), "sync resumes after a failed removal");
    wait_spawns(2).await;
    sup.stop_account_wait(&a.id).await;
    assert!(e.message.contains("disk I/O error"), "{}", e.message);
    assert_eq!(rows(&appdb, &a.id), 6);
    assert!(staged.exists());
    assert!(cache_files[0].exists());
    assert!(!sup.is_removing(&a.id), "a retry is possible");
    assert!(engine_dir.join(format!("mailsync-{}.log", a.id)).exists());
    assert!(store.get(&a.id).is_some());
    assert_eq!(
        keychain::get_in(&service, &keychain::refresh_token_key(&a.id))
            .unwrap()
            .as_deref(),
        Some("rt-a-value")
    );
    keychain::delete_in(&service, &keychain::refresh_token_key(&a.id)).unwrap();
}

/// When the attachment files cannot be listed the removal stops before the reset: afterwards
/// the File rows would be gone and the files could never be found again.
#[tokio::test(flavor = "multi_thread")]
async fn unreadable_file_list_stops_before_the_reset() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let support = dir.path();
    let engine_dir = support.join("engine");
    let files_root = engine_dir.join("files");
    std::fs::create_dir_all(&files_root).unwrap();
    let bin = support.join("mailsync");
    std::fs::write(&bin, SCRIPT).unwrap();
    std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
    let service = format!("com.peregrine.test.{}", uuid::Uuid::new_v4());
    let store = Arc::new(
        AccountStore::load_from(support.join("accounts.json"))
            .unwrap()
            .with_keychain_service(&service),
    );
    let a = store
        .add(NewAccount {
            provider: Provider::Google,
            email: "a@example.com".into(),
            display_name: "A".into(),
            refresh_token: "rt-a-value".into(),
            graph_send: false,
            client_id: "gid".into(),
            tenant: None,
        })
        .unwrap();
    // A mail DB whose File table cannot be read: the listing query fails.
    let repo = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..");
    std::fs::copy(
        repo.join("tests/fixtures/db/small.db"),
        engine_dir.join("edgehill.db"),
    )
    .unwrap();
    rusqlite::Connection::open(engine_dir.join("edgehill.db"))
        .unwrap()
        .execute_batch("DROP TABLE File;")
        .unwrap();
    let appdb = Arc::new(AppDb::open(&support.join("peregrine.db")).unwrap());
    let staged = file(&files_root, "ff66stag", "x.txt");
    touch(&staged);
    seed_app_db(&appdb, &a.id, &staged);
    let rec = Arc::new(Rec::default());
    let sup = Arc::new(Supervisor::with_parts(
        rec.clone(),
        store.clone(),
        EngineConfig {
            binary: bin,
            config_dir: engine_dir.clone(),
            tzdata_dir: support.join("tz"),
            body_window: BODY_WINDOW_ALL.into(),
        },
        engine_dir.join("edgehill.db"),
    ));
    let mail = Arc::new(crate::db::Db::new(engine_dir.join("edgehill.db")));
    let compose = Compose::new(
        appdb.clone(),
        mail.clone(),
        store.clone(),
        sup.clone(),
        rec.clone(),
        files_root.clone(),
    );
    let removal = Removal {
        accounts: &store,
        engine: &sup,
        mail: &mail,
        compose: &compose,
        owners: &[],
        files_root: &files_root,
        engine_dir: &engine_dir,
        cache_files: &[],
        attachment_cache: None,
    };
    let e = removal.run(&a.id, &json!({"id": a.id})).await.unwrap_err();
    assert_eq!(e.code, "mail-db", "{}", e.message);
    assert!(
        !engine_dir.join("reset-input").exists(),
        "the reset must not have run"
    );
    assert_eq!(rows(&appdb, &a.id), 6);
    assert!(staged.exists() && store.get(&a.id).is_some());
    assert!(!sup.is_removing(&a.id));
    keychain::delete_in(&service, &keychain::refresh_token_key(&a.id)).unwrap();
}
