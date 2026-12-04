//! Versioned migrations. `PRAGMA user_version` = number of applied entries.
//! Append only: never edit a shipped migration.

use rusqlite::Connection;

use super::{AppDbError, Result};

pub(crate) const MIGRATIONS: &[&str] = &[
    // 1: initial schema
    r#"
CREATE TABLE outbox (
    id                TEXT PRIMARY KEY,
    account_id        TEXT NOT NULL,
    header_message_id TEXT NOT NULL UNIQUE,
    draft_json        TEXT NOT NULL,
    state             TEXT NOT NULL CHECK (state IN
                        ('queued','held','scheduled','sending','confirm-pending','sent','failed','unknown')),
    send_at           INTEGER,
    created_at        INTEGER NOT NULL,
    updated_at        INTEGER NOT NULL,
    engine_task_id    TEXT UNIQUE,
    error             TEXT,
    attempts          INTEGER NOT NULL DEFAULT 0,
    interrupted       INTEGER NOT NULL DEFAULT 0,
    attachments_json  TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX outbox_state_send_at ON outbox(state, send_at);
CREATE INDEX outbox_account ON outbox(account_id);

CREATE TABLE undo_history (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id   TEXT,
    kind         TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    created_at   INTEGER NOT NULL,
    undone       INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE snoozes (
    id                      TEXT PRIMARY KEY,
    account_id              TEXT NOT NULL,
    thread_id               TEXT NOT NULL,
    until                   INTEGER NOT NULL,
    original_folder_ids_json TEXT NOT NULL DEFAULT '[]',
    original_label_ids_json  TEXT NOT NULL DEFAULT '[]',
    state                   TEXT NOT NULL CHECK (state IN ('active','woken','cancelled')),
    created_at              INTEGER NOT NULL,
    updated_at              INTEGER NOT NULL
);
CREATE UNIQUE INDEX snoozes_one_active ON snoozes(account_id, thread_id) WHERE state = 'active';
CREATE INDEX snoozes_due ON snoozes(state, until);

CREATE TABLE follow_ups (
    id              TEXT PRIMARY KEY,
    account_id      TEXT NOT NULL,
    thread_id       TEXT NOT NULL,
    due             INTEGER NOT NULL,
    cancel_on_reply INTEGER NOT NULL DEFAULT 1,
    sent_message_id TEXT,
    state           TEXT NOT NULL CHECK (state IN ('active','fired','cancelled','replied')),
    created_at      INTEGER NOT NULL,
    updated_at      INTEGER NOT NULL
);
CREATE UNIQUE INDEX follow_ups_one_active ON follow_ups(account_id, thread_id) WHERE state = 'active';
CREATE INDEX follow_ups_due ON follow_ups(state, due);

CREATE TABLE identities (
    id             TEXT PRIMARY KEY,
    account_id     TEXT NOT NULL,
    email          TEXT NOT NULL,
    name           TEXT NOT NULL DEFAULT '',
    signature_html TEXT NOT NULL DEFAULT '',
    is_default     INTEGER NOT NULL DEFAULT 0,
    UNIQUE (account_id, email)
);
CREATE UNIQUE INDEX identities_one_default ON identities(account_id) WHERE is_default = 1;

CREATE TABLE from_rules (
    domain      TEXT PRIMARY KEY,
    identity_id TEXT NOT NULL REFERENCES identities(id) ON DELETE CASCADE
);

CREATE TABLE splits (
    id         TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    position   INTEGER NOT NULL,
    rules_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE settings (
    key        TEXT PRIMARY KEY,
    value_json TEXT NOT NULL
);
"#,
    // 2: composer draft cache (CMP-7 crash safety; owned by src-tauri/src/compose)
    r#"
CREATE TABLE drafts (
    id                TEXT PRIMARY KEY,
    account_id        TEXT NOT NULL,
    header_message_id TEXT NOT NULL UNIQUE,
    state_json        TEXT NOT NULL,
    created_at        INTEGER NOT NULL,
    updated_at        INTEGER NOT NULL
);
"#,
    // 3: AI cache (PRD §7.4; owned by src-tauri/src/ai). One row per thread, kind ("summary"),
    // provider and model; `version_key` names the thread state it was written for.
    r#"
CREATE TABLE ai_cache (
    thread_id     TEXT NOT NULL,
    kind          TEXT NOT NULL,
    provider      TEXT NOT NULL,
    model         TEXT NOT NULL,
    version_key   TEXT NOT NULL,
    text          TEXT NOT NULL,
    message_count INTEGER NOT NULL,
    created_at    INTEGER NOT NULL,
    PRIMARY KEY (thread_id, kind, provider, model)
);
CREATE INDEX ai_cache_created ON ai_cache(created_at);
"#,
    // 4: AI spend log (owned by src-tauri/src/ai): one row per AI request that reached the
    // provider. `input_tokens` excludes cache reads/writes; `cost_usd` is NULL when unpriced.
    r#"
CREATE TABLE ai_usage (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    at                 INTEGER NOT NULL,
    account_id         TEXT,
    kind               TEXT NOT NULL,
    provider           TEXT NOT NULL,
    model              TEXT NOT NULL,
    input_tokens       INTEGER NOT NULL DEFAULT 0,
    output_tokens      INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens  INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    cost_usd           REAL,
    cost_source        TEXT NOT NULL CHECK (cost_source IN ('provider','estimated','unknown')),
    outcome            TEXT NOT NULL DEFAULT 'ok'
);
-- Covering: the Spend windows (a month at most) are answered from the index alone.
CREATE INDEX ai_usage_at ON ai_usage(at, kind, provider, model, cost_source, cost_usd, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens);
-- All-time totals, kept in step with ai_usage on every insert (Settings stays O(1) in history).
CREATE TABLE ai_usage_rollup (
    kind        TEXT NOT NULL,
    provider    TEXT NOT NULL,
    model       TEXT NOT NULL,
    cost_source TEXT NOT NULL,
    requests    INTEGER NOT NULL,
    tokens      INTEGER NOT NULL,
    cost_usd    REAL NOT NULL,
    unpriced    INTEGER NOT NULL,
    first_at    INTEGER NOT NULL,
    PRIMARY KEY (kind, provider, model, cost_source)
);
"#,
    // 5: signature library (docs/m1-design.md "Signature library"). Saved signatures are shared
    // by every identity; an identity names its defaults by id. `sig_new`: NULL = never chosen
    // (a Gmail import may assign one), '' = none by choice, else a signature id. `sig_reply`:
    // NULL = same as new emails, '' = none, else a signature id. `identities.signature_html`
    // is no longer read. Every non-empty identity signature becomes one entry (identical HTML
    // shares one, named after the first address), assigned to that identity for both.
    r#"
CREATE TABLE signatures (
    id         TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    html       TEXT NOT NULL,
    source     TEXT NOT NULL DEFAULT 'manual',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX signatures_source ON signatures(source);
ALTER TABLE identities ADD COLUMN sig_new TEXT;
ALTER TABLE identities ADD COLUMN sig_reply TEXT;
INSERT INTO signatures (id, name, html, source, created_at, updated_at)
    SELECT lower(hex(randomblob(16))), min(email), signature_html, 'manual',
           CAST(strftime('%s','now') AS INTEGER), CAST(strftime('%s','now') AS INTEGER)
    FROM identities WHERE trim(signature_html) <> '' GROUP BY signature_html;
UPDATE identities SET sig_new = (SELECT s.id FROM signatures s WHERE s.html = identities.signature_html)
    WHERE trim(signature_html) <> '';
"#,
    // 6: reliable send-later and Remind (0.2.11, docs/m1-design.md "Send later and Remind").
    // outbox: `scheduled_for` keeps a send-later time after release (the late rule is applied
    // again when a down engine returns); the reminder rides on the row, written in the same
    // transaction as the send (`remind_at` absolute, or `remind_after_send_secs` from the
    // confirmed send; `remind_if_no_reply` 1/0, NULL = no reminder; `remind_thread_id` is the
    // reply's thread, the fallback when the sent copy cannot be found); `auto_retries` /
    // `auto_retry_at` drive the automatic retry of a send whose task line was never written.
    // follow_ups: `sent_hmid` (replies on any account name it in In-Reply-To / References),
    // `sent_at`, `hold_until` (a due reminder waiting for its account's sync pass), and
    // `unchecked` (fired without that check).
    r#"
ALTER TABLE outbox ADD COLUMN scheduled_for INTEGER;
ALTER TABLE outbox ADD COLUMN remind_at INTEGER;
ALTER TABLE outbox ADD COLUMN remind_after_send_secs INTEGER;
ALTER TABLE outbox ADD COLUMN remind_if_no_reply INTEGER;
ALTER TABLE outbox ADD COLUMN remind_thread_id TEXT;
ALTER TABLE outbox ADD COLUMN auto_retries INTEGER NOT NULL DEFAULT 0;
ALTER TABLE outbox ADD COLUMN auto_retry_at INTEGER;
UPDATE outbox SET scheduled_for = send_at WHERE state = 'scheduled' AND send_at IS NOT NULL;
ALTER TABLE follow_ups ADD COLUMN sent_hmid TEXT;
ALTER TABLE follow_ups ADD COLUMN sent_at INTEGER;
ALTER TABLE follow_ups ADD COLUMN hold_until INTEGER;
ALTER TABLE follow_ups ADD COLUMN unchecked INTEGER NOT NULL DEFAULT 0;
CREATE INDEX follow_ups_sent_hmid ON follow_ups(sent_hmid) WHERE state = 'active';
"#,
    // 7: outbox `remind_started` is set in the same transaction that inserts the follow-up a
    // confirmed send asked for (or when it is skipped), so a crash between "sent" and the
    // follow-up is recovered at the next pass instead of losing the reminder.
    r#"
ALTER TABLE outbox ADD COLUMN remind_started INTEGER NOT NULL DEFAULT 0;
UPDATE outbox SET remind_started = 1 WHERE state = 'sent';
"#,
];

pub(crate) fn latest() -> i64 {
    MIGRATIONS.len() as i64
}

pub(crate) fn migrate(conn: &mut Connection) -> Result<()> {
    let current: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    if current > latest() {
        return Err(AppDbError::SchemaTooNew {
            found: current,
            supported: latest(),
        });
    }
    for (i, sql) in MIGRATIONS.iter().enumerate().skip(current as usize) {
        let tx = conn.transaction()?;
        tx.execute_batch(sql)?;
        tx.pragma_update(None, "user_version", (i + 1) as i64)?;
        tx.commit()?;
        log::info!("appdb: migrated to schema v{}", i + 1);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::appdb::AppDb;

    #[test]
    fn fresh_db_is_at_latest_with_all_tables() {
        let t = crate::appdb::testutil::open();
        assert_eq!(t.db.schema_version().unwrap(), latest());
        let tables: Vec<String> = t
            .db
            .read(|c| {
                let mut s = c.prepare(
                    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
                )?;
                let v = s.query_map([], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?;
                Ok(v)
            })
            .unwrap();
        assert_eq!(
            tables,
            ["ai_cache", "ai_usage", "ai_usage_rollup", "drafts", "follow_ups", "from_rules", "identities", "outbox", "settings", "signatures", "snoozes", "splits", "undo_history"]
        );
        let mode: String = t
            .db
            .read(|c| Ok(c.query_row("PRAGMA journal_mode", [], |r| r.get(0))?))
            .unwrap();
        assert_eq!(mode, "wal");
    }

    #[test]
    fn reopen_is_idempotent_and_keeps_data() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("sub/peregrine.db");
        {
            let db = AppDb::open(&p).unwrap();
            db.setting_set("k", &42).unwrap();
        }
        let db = AppDb::open(&p).unwrap();
        assert_eq!(db.schema_version().unwrap(), latest());
        assert_eq!(db.setting_get::<i32>("k").unwrap(), Some(42));
    }

    #[test]
    fn newer_schema_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("peregrine.db");
        {
            let c = Connection::open(&p).unwrap();
            c.pragma_update(None, "user_version", latest() + 1).unwrap();
        }
        match AppDb::open(&p) {
            Err(AppDbError::SchemaTooNew { found, .. }) => assert_eq!(found, latest() + 1),
            other => panic!("expected SchemaTooNew, got {:?}", other.map(|_| ())),
        }
    }

    #[test]
    fn partial_migration_resumes() {
        // A DB at v0 with nothing in it migrates cleanly; each step is its own tx.
        let mut c = Connection::open_in_memory().unwrap();
        migrate(&mut c).unwrap();
        migrate(&mut c).unwrap();
        let v: i64 = c.query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap();
        assert_eq!(v, latest());
    }

    #[test]
    fn v5_moves_identity_signatures_into_the_library_and_dedupes() {
        let mut c = Connection::open_in_memory().unwrap();
        for sql in &MIGRATIONS[..4] {
            c.execute_batch(sql).unwrap();
        }
        c.pragma_update(None, "user_version", 4).unwrap();
        let ins = |c: &Connection, id: &str, acc: &str, email: &str, sig: &str, def: bool| {
            c.execute(
                "INSERT INTO identities (id, account_id, email, name, signature_html, is_default) VALUES (?1,?2,?3,'Me',?4,?5)",
                rusqlite::params![id, acc, email, sig, def],
            )
            .unwrap();
        };
        ins(&c, "g", "ga", "me@gmail.example", "<p>Same</p>", true);
        ins(&c, "a", "ga", "alias@gmail.example", "<p>Same</p>", false);
        ins(&c, "m", "ms", "me@ms.example", "<p>MS</p>", true);
        ins(&c, "e", "im", "me@imap.example", "  ", true);
        migrate(&mut c).unwrap();
        let sigs: Vec<(String, String, String, String)> = c
            .prepare("SELECT id, name, html, source FROM signatures ORDER BY html")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(sigs.len(), 2, "identical HTML shares one entry: {sigs:?}");
        assert_eq!((sigs[0].1.as_str(), sigs[0].2.as_str(), sigs[0].3.as_str()), ("me@ms.example", "<p>MS</p>", "manual"));
        assert_eq!((sigs[1].1.as_str(), sigs[1].2.as_str()), ("alias@gmail.example", "<p>Same</p>"), "named after an address");
        let refs: Vec<(String, Option<String>, Option<String>)> = c
            .prepare("SELECT id, sig_new, sig_reply FROM identities ORDER BY id")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        let by = |id: &str| refs.iter().find(|r| r.0 == id).unwrap().clone();
        assert_eq!(by("g").1.as_deref(), Some(sigs[1].0.as_str()));
        assert_eq!(by("a").1.as_deref(), Some(sigs[1].0.as_str()));
        assert_eq!(by("m").1.as_deref(), Some(sigs[0].0.as_str()));
        assert_eq!(by("e").1, None, "an empty signature stays unset");
        assert!(refs.iter().all(|r| r.2.is_none()), "replies follow new emails");
    }
}
