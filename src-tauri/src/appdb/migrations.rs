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
    // 9: answer chips (docs/answer-chips.md §11). `ai_cache.meta` (JSON beside a row's text: a
    // chip set's source and cost, a line's lite chips, a prepared draft's verification) and the
    // local reply memory: reply pairs (+ FTS5 over them, written by `appdb/reply.rs` in the same
    // transaction as their row), his fact ledger, contact cards, who-handles-what edges, chip
    // events, edit lessons and a small key/value state table. Idempotent: the tables are
    // `IF NOT EXISTS` and are re-created by the repair pass when one is missing.
    r#"
ALTER TABLE ai_cache ADD COLUMN meta TEXT;
CREATE TABLE IF NOT EXISTS reply_pair (
  id INTEGER PRIMARY KEY, account_id TEXT NOT NULL, thread_id TEXT NOT NULL,
  in_msg TEXT NOT NULL, out_msg TEXT NOT NULL UNIQUE,
  counterpart TEXT NOT NULL, domain TEXT NOT NULL,
  in_text TEXT NOT NULL, out_text TEXT NOT NULL,
  intent TEXT NOT NULL, thread_kind TEXT NOT NULL, lang TEXT,
  out_words INTEGER NOT NULL, reply_all INTEGER NOT NULL, latency_secs INTEGER,
  sent_at INTEGER NOT NULL, vec BLOB);
CREATE INDEX IF NOT EXISTS reply_pair_counterpart ON reply_pair(account_id, counterpart, sent_at);
CREATE INDEX IF NOT EXISTS reply_pair_domain ON reply_pair(account_id, domain, sent_at);
CREATE VIRTUAL TABLE IF NOT EXISTS reply_pair_fts USING fts5(
  in_text, out_text, content='reply_pair', content_rowid='id',
  tokenize='unicode61 remove_diacritics 2');
CREATE TABLE IF NOT EXISTS reply_fact (
  id INTEGER PRIMARY KEY, account_id TEXT NOT NULL, msg_id TEXT NOT NULL,
  counterpart TEXT NOT NULL, kind TEXT NOT NULL, noun TEXT, value TEXT NOT NULL,
  norm TEXT NOT NULL, sentence TEXT NOT NULL, stated_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS reply_fact_lookup ON reply_fact(account_id, noun, stated_at);
CREATE INDEX IF NOT EXISTS reply_fact_norm ON reply_fact(account_id, kind, norm);
CREATE TABLE IF NOT EXISTS contact_card (
  account_id TEXT NOT NULL, addr TEXT NOT NULL, name TEXT, domain TEXT NOT NULL,
  greeting TEXT, greeting_share REAL, signoff TEXT, signoff_share REAL, lang TEXT,
  median_words INTEGER, length_bias REAL NOT NULL DEFAULT 1.0, formality REAL,
  reply_all_rate REAL, my_reply_rate REAL, usual_cc TEXT, decisions TEXT, topics TEXT,
  n_replies INTEGER NOT NULL DEFAULT 0, last_at INTEGER,
  PRIMARY KEY (account_id, addr));
CREATE TABLE IF NOT EXISTS org_edge (
  account_id TEXT NOT NULL, person TEXT NOT NULL, term TEXT NOT NULL,
  weight REAL NOT NULL, n INTEGER NOT NULL, last_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, person, term));
CREATE TABLE IF NOT EXISTS chip_event (
  id INTEGER PRIMARY KEY, at INTEGER NOT NULL, account_id TEXT NOT NULL, thread_id TEXT NOT NULL,
  version TEXT NOT NULL, kind TEXT NOT NULL, chip_id TEXT, intent TEXT, rank INTEGER,
  n_shown INTEGER, p REAL, source TEXT, counterpart TEXT, domain TEXT, thread_kind TEXT,
  header_role TEXT, slot TEXT, answer TEXT, prepared_hit INTEGER,
  draft_text TEXT, sent_text TEXT, edit_ratio REAL, ms_pick_to_send INTEGER);
CREATE INDEX IF NOT EXISTS chip_event_at ON chip_event(at);
CREATE INDEX IF NOT EXISTS chip_event_ctx ON chip_event(account_id, counterpart, kind);
CREATE TABLE IF NOT EXISTS edit_lesson (
  id INTEGER PRIMARY KEY, at INTEGER NOT NULL, account_id TEXT NOT NULL,
  counterpart TEXT, intent TEXT, kind TEXT NOT NULL,
  draft_span TEXT, final_span TEXT, n INTEGER NOT NULL DEFAULT 1, state TEXT NOT NULL DEFAULT 'active');
CREATE TABLE IF NOT EXISTS reply_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
"#,
    // 10: Remind me (docs/remind-me.md §6.2). A snooze gets the reminder's mode: 1 = "if no
    // reply" (a reply brings it back and ends it: what every snooze did before, so existing
    // rows keep their behaviour), 0 = "regardless" (a reply brings it back and a follow-up
    // brings it back again at its time). Idempotent (IDEMPOTENT_FROM).
    r#"
ALTER TABLE snoozes ADD COLUMN if_no_reply INTEGER NOT NULL DEFAULT 1;
"#,
    // 11: activity counts for "time bought back" and Your week (docs/delight-and-focus.md §6).
    // Raw counts only, per local day; no thread ids, subjects, addresses or accounts.
    // Idempotent (`IF NOT EXISTS`).
    r#"
CREATE TABLE IF NOT EXISTS activity_count (
  day TEXT NOT NULL, kind TEXT NOT NULL, surface TEXT NOT NULL, via TEXT NOT NULL,
  n INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, kind, surface, via));
CREATE TABLE IF NOT EXISTS activity_day (
  day TEXT PRIMARY KEY,
  focus_sessions INTEGER NOT NULL DEFAULT 0,
  focus_ms INTEGER NOT NULL DEFAULT 0,
  caught_up INTEGER NOT NULL DEFAULT 0,
  zeros INTEGER NOT NULL DEFAULT 0,
  inbox_open INTEGER, inbox_low INTEGER, inbox_close INTEGER,
  backlog_close INTEGER,
  updated_at INTEGER NOT NULL);
"#,
    // 12: Insights (docs/insights.md §5.2-5.4): the lifetime rollup of the activity counts,
    // mail history per local day (derived, rebuildable; no ids, addresses, subjects or
    // accounts), the last computed page, chapters (numbers and trait ids only) and state.
    // Idempotent (`IF NOT EXISTS`).
    r#"
CREATE TABLE IF NOT EXISTS activity_rollup (
  kind TEXT NOT NULL, surface TEXT NOT NULL, via TEXT NOT NULL,
  n INTEGER NOT NULL, first_day TEXT NOT NULL,
  PRIMARY KEY (kind, surface, via));
CREATE TABLE IF NOT EXISTS mail_day (
  day TEXT PRIMARY KEY,
  recv INTEGER NOT NULL, recv_person INTEGER NOT NULL, recv_attach INTEGER NOT NULL,
  sent INTEGER NOT NULL,
  replies INTEGER NOT NULL,
  reply_hist TEXT NOT NULL,
  sent_hours TEXT NOT NULL,
  updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS insight_snapshot (
  key TEXT PRIMARY KEY,
  json TEXT NOT NULL,
  inputs TEXT NOT NULL,
  computed_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS insight_chapter (
  id INTEGER PRIMARY KEY, at INTEGER NOT NULL, decisions INTEGER NOT NULL,
  json TEXT NOT NULL, ai_text TEXT, ai_model TEXT);
CREATE TABLE IF NOT EXISTS insight_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
"#,
    // 13: the lifetime rollup, rebuilt from the daily rows (`ROLLUP_REBUILD`, run in this
    // migration's transaction). A ledger written before v12, or flushed between v12 and the
    // first Insights open, is then counted in full. Exact: the rollup is younger than the
    // 400-day retention, so every row it holds is still in `activity_count`.
    r#"
-- data only: see ROLLUP_REBUILD
"#,
];

/// Migration 13's data step (see its comment). Insights' migrations were first numbered
/// 10-12 on their branch and moved to 11-13 behind Remind me's v10: a DB from a build of
/// either side is repaired by the idempotent pass (missing tables and columns are added), and
/// a DB stored at 12 by an Insights build runs this rebuild once more, which is exact.
const ROLLUP_REBUILD_V: usize = 13;
const ROLLUP_REBUILD: &str = "DELETE FROM activity_rollup;
INSERT INTO activity_rollup (kind, surface, via, n, first_day)
  SELECT kind, surface, via, SUM(n), MIN(day) FROM activity_count WHERE n > 0 GROUP BY kind, surface, via;";

/// Run the Insights migration again (tests: it is idempotent and repairs a missing table).
#[cfg(test)]
pub(crate) fn run_insights_again(tx: &rusqlite::Transaction) -> Result<()> {
    let i = MIGRATIONS.iter().position(|m| m.contains("insight_snapshot")).expect("insights migration");
    run_idempotent(tx, MIGRATIONS[i], false)?;
    Ok(())
}

/// Run the activity migration again (tests: it is idempotent).
#[cfg(test)]
pub(crate) fn run_activity_again(tx: &rusqlite::Transaction) -> Result<()> {
    let i = MIGRATIONS.iter().position(|m| m.contains("activity_count")).expect("activity migration");
    run_idempotent(tx, MIGRATIONS[i], false)?;
    Ok(())
}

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

/// `CREATE TABLE IF NOT EXISTS <t>` / `CREATE VIRTUAL TABLE IF NOT EXISTS <t>` → t.
fn create_table(stmt: &str) -> Option<&str> {
    let w: Vec<&str> = stmt.split_whitespace().take(7).collect();
    let up: Vec<String> = w.iter().map(|x| x.to_ascii_uppercase()).collect();
    let up: Vec<&str> = up.iter().map(String::as_str).collect();
    match up.as_slice() {
        ["CREATE", "TABLE", "IF", "NOT", "EXISTS", ..] if w.len() >= 6 => Some(w[5].trim_end_matches('(')),
        ["CREATE", "VIRTUAL", "TABLE", "IF", "NOT", "EXISTS", ..] if w.len() >= 7 => Some(w[6].trim_end_matches('(')),
        _ => None,
    }
}

fn has_table(c: &Connection, table: &str) -> rusqlite::Result<bool> {
    let mut s = c.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1")?;
    s.exists([table])
}

/// Schema statements: run on every pass (they are no-ops when the object exists).
fn is_schema(st: &str) -> bool {
    st.to_ascii_uppercase().starts_with("CREATE INDEX IF NOT EXISTS") || create_table(st).is_some()
}

/// Run one idempotent migration. `schema_only`: only add missing columns, tables and indexes
/// (the repair of an already-applied migration). Returns whether anything was added. Tables
/// are created before indexes so an index on a re-created table finds it; data statements run
/// only when the migration added a column (so data fix-ups apply once).
fn run_idempotent(c: &Connection, sql: &str, schema_only: bool) -> rusqlite::Result<bool> {
    let stmts: Vec<&str> = sql.split(';').map(str::trim).filter(|s| !s.is_empty()).collect();
    let mut added = false;
    let mut created = false;
    for st in &stmts {
        if let Some((t, col)) = add_column(st) {
            if !has_column(c, t, col)? {
                c.execute_batch(st)?;
                added = true;
            }
        } else if let Some(t) = create_table(st) {
            if !has_table(c, t)? {
                c.execute_batch(st)?;
                created = true;
                // An external-content FTS index created over a table that may already hold rows
                // (a repair pass): fill it, or every search over it would come back empty.
                let l = st.to_ascii_lowercase();
                if l.contains("using fts5") && l.contains("content=") {
                    c.execute_batch(&format!("INSERT INTO {t} ({t}) VALUES ('rebuild')"))?;
                }
            }
        } else if st.to_ascii_uppercase().starts_with("CREATE INDEX IF NOT EXISTS") {
            c.execute_batch(st)?;
        }
    }
    if added && !schema_only {
        for st in &stmts {
            if add_column(st).is_none() && !is_schema(st) {
                c.execute_batch(st)?;
            }
        }
    }
    Ok(added || created)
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
        if i + 1 == ROLLUP_REBUILD_V {
            tx.execute_batch(ROLLUP_REBUILD)?;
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

    /// A v12 DB whose rollup missed the daily rows written before it (one flush after the
    /// upgrade made it non-empty): v13 rebuilds it from them.
    #[test]
    fn v13_rebuilds_the_rollup_after_a_bump() {
        let mut c = Connection::open_in_memory().unwrap();
        migrate(&mut c).unwrap();
        c.execute_batch(
            "INSERT INTO activity_count (day, kind, surface, via, n) VALUES ('2026-10-01', 'done', 'list', 'key', 40), ('2026-12-01', 'done', 'list', 'key', 2), ('2026-12-01', 'trash', 'list', 'click', 0);
             DELETE FROM activity_rollup;
             INSERT INTO activity_rollup (kind, surface, via, n, first_day) VALUES ('done', 'list', 'key', 2, '2026-12-01');
             PRAGMA user_version = 12;",
        )
        .unwrap();
        migrate(&mut c).unwrap();
        let rows: Vec<(String, i64, String)> = c
            .prepare("SELECT kind, n, first_day FROM activity_rollup ORDER BY kind")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(rows, vec![("done".to_string(), 42, "2026-10-01".to_string())]);
        // Reopening at v13 leaves it alone.
        c.execute_batch("UPDATE activity_rollup SET n = n + 1").unwrap();
        migrate(&mut c).unwrap();
        assert_eq!(c.query_row("SELECT n FROM activity_rollup", [], |r| r.get::<_, i64>(0)).unwrap(), 43);
    }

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
            ["activity_count", "activity_day", "activity_rollup", "ai_cache", "ai_usage", "ai_usage_rollup", "chip_event", "contact_card", "drafts", "edit_lesson", "follow_ups", "from_rules", "identities", "insight_chapter", "insight_snapshot", "insight_state", "mail_day", "org_edge", "outbox", "reply_fact", "reply_pair", "reply_pair_fts", "reply_pair_fts_config", "reply_pair_fts_data", "reply_pair_fts_docsize", "reply_pair_fts_idx", "reply_state", "settings", "signatures", "snoozes", "splits", "undo_history"]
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

    /// A DB exactly as 0.2.12 left it (schema v8) with a stored summary.
    fn db_v8() -> Connection {
        let mut c = Connection::open_in_memory().unwrap();
        for sql in &MIGRATIONS[..5] {
            c.execute_batch(sql).unwrap();
        }
        for sql in &MIGRATIONS[5..8] {
            run_idempotent(&c, sql, false).unwrap();
        }
        c.pragma_update(None, "user_version", 8).unwrap();
        c.execute(
            "INSERT INTO ai_cache (thread_id, kind, provider, model, version_key, text, message_count, created_at) \
             VALUES ('t', 'summary', 'p', 'm', 'v', 'Sum', 2, 1)",
            [],
        )
        .unwrap();
        let _ = &mut c;
        c
    }

    const V9_TABLES: [&str; 8] = ["reply_pair", "reply_pair_fts", "reply_fact", "contact_card", "org_edge", "chip_event", "edit_lesson", "reply_state"];

    fn tables(c: &Connection) -> Vec<String> {
        c.prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap()
    }

    #[test]
    fn v9_upgrades_a_v8_db_and_keeps_its_data() {
        let mut c = db_v8();
        migrate(&mut c).unwrap();
        let v: i64 = c.query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap();
        assert_eq!(v, latest());
        assert!(cols(&c, "ai_cache").iter().any(|x| x == "meta"));
        let t = tables(&c);
        for name in V9_TABLES {
            assert!(t.iter().any(|x| x == name), "{name} missing: {t:?}");
        }
        let (text, meta): (String, Option<String>) =
            c.query_row("SELECT text, meta FROM ai_cache WHERE thread_id = 't'", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        assert_eq!((text.as_str(), meta), ("Sum", None), "old rows keep their text, no meta");
        // FTS works over the external-content table.
        c.execute(
            "INSERT INTO reply_pair (id, account_id, thread_id, in_msg, out_msg, counterpart, domain, in_text, out_text, intent, thread_kind, out_words, reply_all, sent_at) \
             VALUES (1, 'a', 't', 'i', 'o', 'r@x', 'x', 'please approve the urea PO', 'Approved.', 'approve', 'approval', 1, 0, 5)",
            [],
        )
        .unwrap();
        c.execute("INSERT INTO reply_pair_fts (rowid, in_text, out_text) VALUES (1, 'please approve the urea PO', 'Approved.')", []).unwrap();
        let hit: i64 = c.query_row("SELECT rowid FROM reply_pair_fts WHERE reply_pair_fts MATCH 'urea'", [], |r| r.get(0)).unwrap();
        assert_eq!(hit, 1);
        // Idempotent: every open runs it again with no change.
        migrate(&mut c).unwrap();
        assert!(!run_idempotent(&c, MIGRATIONS[8], false).unwrap(), "nothing left to add");
    }

    #[test]
    fn v9_repairs_a_missing_table_and_column() {
        let mut c = db_v8();
        migrate(&mut c).unwrap();
        c.execute_batch("DROP TABLE org_edge; DROP TABLE reply_state; DROP INDEX chip_event_at;").unwrap();
        // ai_cache.meta can't be dropped in SQLite without a rebuild: rebuild without it.
        c.execute_batch(
            "CREATE TABLE ai_cache2 AS SELECT thread_id, kind, provider, model, version_key, text, message_count, created_at, action FROM ai_cache; \
             DROP TABLE ai_cache; ALTER TABLE ai_cache2 RENAME TO ai_cache;",
        )
        .unwrap();
        assert!(!cols(&c, "ai_cache").iter().any(|x| x == "meta"));
        migrate(&mut c).unwrap();
        let t = tables(&c);
        assert!(t.iter().any(|x| x == "org_edge") && t.iter().any(|x| x == "reply_state"), "{t:?}");
        assert!(cols(&c, "ai_cache").iter().any(|x| x == "meta"), "column repaired");
        let idx: i64 = c.query_row("SELECT count(*) FROM sqlite_master WHERE type = 'index' AND name = 'chip_event_at'", [], |r| r.get(0)).unwrap();
        assert_eq!(idx, 1, "index repaired");
    }

    #[test]
    fn v10_snoozes_get_a_mode_and_existing_ones_stay_if_no_reply() {
        let mut c = Connection::open_in_memory().unwrap();
        for sql in &MIGRATIONS[..5] {
            c.execute_batch(sql).unwrap();
        }
        for sql in &MIGRATIONS[5..9] {
            run_idempotent(&c, sql, false).unwrap();
        }
        c.pragma_update(None, "user_version", 9).unwrap();
        c.execute(
            "INSERT INTO snoozes (id, account_id, thread_id, until, original_folder_ids_json, original_label_ids_json, state, created_at, updated_at) \
             VALUES ('s1', 'a', 't', 100, '[]', '[]', 'active', 1, 1)",
            [],
        )
        .unwrap();
        migrate(&mut c).unwrap();
        assert!(cols(&c, "snoozes").iter().any(|x| x == "if_no_reply"));
        let m: i64 = c.query_row("SELECT if_no_reply FROM snoozes WHERE id = 's1'", [], |r| r.get(0)).unwrap();
        assert_eq!(m, 1, "an existing snooze keeps behaving as 'if no reply'");
        // Idempotent: run again, nothing to add.
        migrate(&mut c).unwrap();
        assert!(!run_idempotent(&c, MIGRATIONS[9], false).unwrap());
    }

    /// A DB from a pre-merge Insights build: its migrations 10-12 were the activity, Insights
    /// and rollup steps (now 11-13), so it is at v12 without Remind me's `snoozes.if_no_reply`.
    /// The repair adds the column (existing snoozes stay "if no reply") and v13 rebuilds the
    /// rollup from the daily rows.
    #[test]
    fn insights_build_db_at_v12_gets_remind_column() {
        let mut c = Connection::open_in_memory().unwrap();
        for sql in &MIGRATIONS[..5] {
            c.execute_batch(sql).unwrap();
        }
        for sql in MIGRATIONS[5..9].iter().chain(&MIGRATIONS[10..12]) {
            run_idempotent(&c, sql, false).unwrap();
        }
        c.execute_batch(
            "INSERT INTO snoozes (id, account_id, thread_id, until, original_folder_ids_json, original_label_ids_json, state, created_at, updated_at) \
             VALUES ('s1', 'a', 't', 100, '[]', '[]', 'active', 1, 1);
             INSERT INTO activity_count (day, kind, surface, via, n) VALUES ('2026-12-01', 'snoozed', 'list', 'key', 3);
             PRAGMA user_version = 12;",
        )
        .unwrap();
        assert!(!cols(&c, "snoozes").iter().any(|x| x == "if_no_reply"));
        migrate(&mut c).unwrap();
        let v: i64 = c.query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap();
        assert_eq!(v, latest());
        let m: i64 = c.query_row("SELECT if_no_reply FROM snoozes WHERE id = 's1'", [], |r| r.get(0)).unwrap();
        assert_eq!(m, 1);
        let n: i64 = c.query_row("SELECT n FROM activity_rollup WHERE kind = 'snoozed'", [], |r| r.get(0)).unwrap();
        assert_eq!(n, 3);
    }

    #[test]
    fn run_idempotent_creates_tables_and_still_skips_data_on_repair() {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch("CREATE TABLE k (a TEXT); INSERT INTO k VALUES ('x');").unwrap();
        let sql = "ALTER TABLE k ADD COLUMN b TEXT; CREATE TABLE IF NOT EXISTS z (q TEXT); \
                   CREATE VIRTUAL TABLE IF NOT EXISTS zf USING fts5(q); CREATE INDEX IF NOT EXISTS zi ON z(q); UPDATE k SET b = 'set'";
        assert_eq!(create_table("CREATE TABLE IF NOT EXISTS z (q TEXT)"), Some("z"));
        assert_eq!(create_table("create virtual table if not exists zf using fts5(q)"), Some("zf"));
        assert_eq!(create_table("CREATE TABLE z (q TEXT)"), None, "only the idempotent form");
        // Repair pass: schema only, the UPDATE does not run.
        assert!(run_idempotent(&c, sql, true).unwrap());
        let b: Option<String> = c.query_row("SELECT b FROM k", [], |r| r.get(0)).unwrap();
        assert_eq!(b, None);
        assert!(tables(&c).iter().any(|x| x == "z") && tables(&c).iter().any(|x| x == "zf"));
        // Nothing left: false, and still no data statement.
        assert!(!run_idempotent(&c, sql, false).unwrap());
        // A table alone missing is reported (repair) but runs no data statement either.
        c.execute_batch("DROP TABLE z").unwrap();
        assert!(run_idempotent(&c, sql, false).unwrap());
        let b: Option<String> = c.query_row("SELECT b FROM k", [], |r| r.get(0)).unwrap();
        assert_eq!(b, None, "data statements run only when a column was added");
    }
}
