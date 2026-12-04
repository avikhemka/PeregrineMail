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
    // 6: "Action for you" (owner request, 4 Dec 2026): a summary's parsed final line, as JSON
    // `{"action":"yes"|"waiting"|"none","detail":…}`. NULL: stored before it (no line shown).
    r#"
ALTER TABLE ai_cache ADD COLUMN action TEXT;
"#,
    // 7: reliable send-later and Remind (0.2.11, docs/m1-design.md "Send later and Remind").
    // outbox: `scheduled_for` keeps a send-later time after release (the late rule is applied
    // again when a down engine returns); the reminder rides on the row, written in the same
    // transaction as the send (`remind_at` absolute, or `remind_after_send_secs` from the
    // confirmed send; `remind_if_no_reply` 1/0, NULL = no reminder; `remind_thread_id` is the
    // reply's thread, the fallback when the sent copy cannot be found); `auto_retries` /
    // `auto_retry_at` drive the automatic retry of a send whose task line was never written.
    // follow_ups: `sent_hmid` (replies on any account name it in In-Reply-To / References),
    // `sent_at`, `hold_until` (a due reminder waiting for its account's sync pass), and
    // `unchecked` (fired without that check).
    // (Written as 6 on the nl-time-scheduling branch; renumbered after 0.2.10's 6. Idempotent:
    // see IDEMPOTENT_FROM.)
    r#"
ALTER TABLE outbox ADD COLUMN scheduled_for INTEGER;
ALTER TABLE outbox ADD COLUMN remind_at INTEGER;
ALTER TABLE outbox ADD COLUMN remind_after_send_secs INTEGER;
ALTER TABLE outbox ADD COLUMN remind_if_no_reply INTEGER;
ALTER TABLE outbox ADD COLUMN remind_thread_id TEXT;
ALTER TABLE outbox ADD COLUMN auto_retries INTEGER NOT NULL DEFAULT 0;
ALTER TABLE outbox ADD COLUMN auto_retry_at INTEGER;
UPDATE outbox SET scheduled_for = send_at WHERE state = 'scheduled' AND send_at IS NOT NULL AND scheduled_for IS NULL;
ALTER TABLE follow_ups ADD COLUMN sent_hmid TEXT;
ALTER TABLE follow_ups ADD COLUMN sent_at INTEGER;
ALTER TABLE follow_ups ADD COLUMN hold_until INTEGER;
ALTER TABLE follow_ups ADD COLUMN unchecked INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS follow_ups_sent_hmid ON follow_ups(sent_hmid) WHERE state = 'active';
"#,
    // 8: outbox `remind_started` is set in the same transaction that inserts the follow-up a
    // confirmed send asked for (or when it is skipped), so a crash between "sent" and the
    // follow-up is recovered at the next pass instead of losing the reminder.
    // (Written as 7 on the nl-time-scheduling branch.) The UPDATE runs only when this
    // migration adds the column (see `run_idempotent`), so a re-run never marks a sent row's
    // pending reminder as started.
    r#"
ALTER TABLE outbox ADD COLUMN remind_started INTEGER NOT NULL DEFAULT 0;
UPDATE outbox SET remind_started = 1 WHERE state = 'sent';
"#,
];

pub(crate) fn latest() -> i64 {
    MIGRATIONS.len() as i64
}

/// Migrations from this index on (v6+) are idempotent: each `ALTER TABLE … ADD COLUMN` runs
/// only when the column is missing, indexes are `IF NOT EXISTS`, and a migration's other
/// statements run only when it added a column (so data fix-ups apply once). On every open
/// they are also re-checked below the stored version ("repair"): v6 and v7 were written in
/// parallel (0.2.10's `ai_cache.action` and the scheduling branch's outbox columns, first
/// numbered 6 and 7 there), so a DB from a pre-release build of either can be at a version
/// whose number names other columns than it has; the repair adds what is missing.
const IDEMPOTENT_FROM: usize = 5;

/// `ALTER TABLE <t> ADD COLUMN <c> …` → (t, c).
fn add_column(stmt: &str) -> Option<(&str, &str)> {
    let w: Vec<&str> = stmt.split_whitespace().take(6).collect();
    (w.len() == 6
        && w[0].eq_ignore_ascii_case("ALTER")
        && w[1].eq_ignore_ascii_case("TABLE")
        && w[3].eq_ignore_ascii_case("ADD")
        && w[4].eq_ignore_ascii_case("COLUMN"))
    .then(|| (w[2], w[5]))
}

fn has_column(c: &Connection, table: &str, col: &str) -> rusqlite::Result<bool> {
    let mut s = c.prepare("SELECT 1 FROM pragma_table_info(?1) WHERE name = ?2")?;
    s.exists([table, col])
}

/// Run one idempotent migration. `schema_only`: only add missing columns and indexes (the
/// repair of an already-applied migration). Returns whether anything was added.
fn run_idempotent(c: &Connection, sql: &str, schema_only: bool) -> rusqlite::Result<bool> {
    let stmts: Vec<&str> = sql.split(';').map(str::trim).filter(|s| !s.is_empty()).collect();
    let mut added = false;
    for st in &stmts {
        if let Some((t, col)) = add_column(st) {
            if !has_column(c, t, col)? {
                c.execute_batch(st)?;
                added = true;
            }
        } else if st.to_ascii_uppercase().starts_with("CREATE INDEX IF NOT EXISTS") {
            c.execute_batch(st)?;
        }
    }
    if added && !schema_only {
        for st in &stmts {
            if add_column(st).is_none() && !st.to_ascii_uppercase().starts_with("CREATE INDEX IF NOT EXISTS") {
                c.execute_batch(st)?;
            }
        }
    }
    Ok(added)
}

pub(crate) fn migrate(conn: &mut Connection) -> Result<()> {
    let current: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    if current > latest() {
        return Err(AppDbError::SchemaTooNew {
            found: current,
            supported: latest(),
        });
    }
    // Repair: idempotent migrations the stored version says are applied.
    {
        let tx = conn.transaction()?;
        let mut repaired = false;
        for (i, sql) in MIGRATIONS.iter().enumerate().take(current as usize).skip(IDEMPOTENT_FROM) {
            if run_idempotent(&tx, sql, true)? {
                log::warn!("appdb: schema v{} was missing columns; added", i + 1);
                repaired = true;
            }
        }
        if repaired {
            tx.commit()?;
        }
    }
    for (i, sql) in MIGRATIONS.iter().enumerate().skip(current as usize) {
        let tx = conn.transaction()?;
        if i >= IDEMPOTENT_FROM {
            run_idempotent(&tx, sql, false)?;
        } else {
            tx.execute_batch(sql)?;
        }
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

    fn cols(c: &Connection, table: &str) -> Vec<String> {
        c.prepare("SELECT name FROM pragma_table_info(?1)")
            .unwrap()
            .query_map([table], |r| r.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap()
    }

    /// A DB exactly as 0.2.10 left it (schema v6: `ai_cache.action`), with a scheduled send, a
    /// sent one and a stored summary.
    fn db_0_2_10() -> Connection {
        let c = Connection::open_in_memory().unwrap();
        for sql in &MIGRATIONS[..6] {
            c.execute_batch(sql).unwrap();
        }
        c.pragma_update(None, "user_version", 6).unwrap();
        for (id, state, send_at) in [("s1", "scheduled", Some(1_900_000_000_i64)), ("s2", "sent", None), ("s3", "queued", None)] {
            c.execute(
                "INSERT INTO outbox (id, account_id, header_message_id, draft_json, state, send_at, created_at, updated_at) \
                 VALUES (?1, 'a', ?1 || '@x', '{}', ?2, ?3, 1, 1)",
                rusqlite::params![id, state, send_at],
            )
            .unwrap();
        }
        c.execute(
            "INSERT INTO ai_cache (thread_id, kind, provider, model, version_key, text, message_count, created_at, action) \
             VALUES ('t', 'summary', 'p', 'm', 'v', 'Sum', 2, 1, '{\"action\":\"yes\"}')",
            [],
        )
        .unwrap();
        c
    }

    #[test]
    fn upgrades_a_0_2_10_db_to_scheduling_columns() {
        let mut c = db_0_2_10();
        migrate(&mut c).unwrap();
        let v: i64 = c.query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap();
        assert_eq!(v, latest());
        let out = cols(&c, "outbox");
        for col in ["scheduled_for", "remind_at", "remind_after_send_secs", "remind_if_no_reply", "remind_thread_id", "auto_retries", "auto_retry_at", "remind_started"] {
            assert!(out.iter().any(|x| x == col), "outbox.{col} missing: {out:?}");
        }
        let fu = cols(&c, "follow_ups");
        for col in ["sent_hmid", "sent_at", "hold_until", "unchecked"] {
            assert!(fu.iter().any(|x| x == col), "follow_ups.{col} missing");
        }
        let row = |c: &Connection, id: &str| -> (Option<i64>, i64) {
            c.query_row("SELECT scheduled_for, remind_started FROM outbox WHERE id = ?1", [id], |r| Ok((r.get(0)?, r.get(1)?))).unwrap()
        };
        assert_eq!(row(&c, "s1"), (Some(1_900_000_000), 0), "a scheduled send keeps its time");
        assert_eq!(row(&c, "s2"), (None, 1), "an old sent row never starts a reminder");
        assert_eq!(row(&c, "s3"), (None, 0));
        let action: Option<String> = c.query_row("SELECT action FROM ai_cache WHERE thread_id = 't'", [], |r| r.get(0)).unwrap();
        assert_eq!(action.as_deref(), Some("{\"action\":\"yes\"}"), "0.2.10's data is kept");
        let idx: i64 = c
            .query_row("SELECT count(*) FROM sqlite_master WHERE type = 'index' AND name = 'follow_ups_sent_hmid'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(idx, 1);
        // Re-running (every open) changes nothing and never fails.
        c.execute("UPDATE outbox SET remind_started = 0 WHERE id = 's2'", []).unwrap();
        migrate(&mut c).unwrap();
        assert_eq!(row(&c, "s2"), (None, 0), "a pending reminder is not marked started again");
    }

    #[test]
    fn idempotent_migrations_tolerate_columns_already_there() {
        // A migration re-applied over its own columns (a crash after ALTERs on another path,
        // or a pre-release build) is a no-op, not "duplicate column name".
        let c = db_0_2_10();
        for sql in &MIGRATIONS[6..] {
            run_idempotent(&c, sql, false).unwrap();
        }
        for sql in &MIGRATIONS[5..] {
            assert!(!run_idempotent(&c, sql, false).unwrap(), "nothing left to add");
        }
    }

    #[test]
    fn repairs_a_pre_release_scheduling_db_numbered_the_other_way() {
        // The scheduling branch's own build numbered its migrations 6 and 7 (no ai_cache.action):
        // at user_version 7 it has the outbox columns and remind_started, but not 0.2.10's column.
        let mut c = Connection::open_in_memory().unwrap();
        for sql in &MIGRATIONS[..5] {
            c.execute_batch(sql).unwrap();
        }
        c.execute_batch(MIGRATIONS[6]).unwrap();
        c.execute_batch(MIGRATIONS[7]).unwrap();
        c.pragma_update(None, "user_version", 7).unwrap();
        c.execute(
            "INSERT INTO outbox (id, account_id, header_message_id, draft_json, state, created_at, updated_at, remind_started) \
             VALUES ('p', 'a', 'p@x', '{}', 'sent', 1, 1, 0)",
            [],
        )
        .unwrap();
        assert!(!cols(&c, "ai_cache").iter().any(|x| x == "action"));
        migrate(&mut c).unwrap();
        let v: i64 = c.query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap();
        assert_eq!(v, latest());
        assert!(cols(&c, "ai_cache").iter().any(|x| x == "action"), "repaired");
        let started: i64 = c.query_row("SELECT remind_started FROM outbox WHERE id = 'p'", [], |r| r.get(0)).unwrap();
        assert_eq!(started, 0, "its pending reminder recovery is kept");
        // And the other way: a 0.2.10 DB at v6 is not mistaken for the scheduling build's v6.
        let mut d = db_0_2_10();
        migrate(&mut d).unwrap();
        assert!(cols(&d, "outbox").iter().any(|x| x == "scheduled_for"));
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
