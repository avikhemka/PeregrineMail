//! AI cache (PRD §7.4): finished AI output worth keeping across restarts: thread summaries
//! (AI-4, kind `summary`), automatic one-line summaries (AI-8, kind `line`) and AI categories
//! (SPL-6, kind `category`). Keyed by thread, kind, provider and model, so a summary written by one
//! model is never shown as another's; `version_key` is the thread state it describes (the
//! caller compares it with the thread's current one). Old rows of the automatic kinds are
//! pruned on write; what the user asked for (summaries, translations: [`is_kept`]) is never
//! pruned by age or count, only with its thread (account removal).

use rusqlite::{params, OptionalExtension};

use super::{AppDb, Result};
use crate::types::AiSummaryAction;

/// Automatic rows older than this are dropped on the next write.
const MAX_AGE_SECS: i64 = 90 * 86_400;
/// At most this many automatic rows are kept (newest win).
const MAX_ROWS: i64 = 20_000;
/// SQL: the row is one the user paid for by hand (kind `summary` or `translation:…`), kept
/// until its thread goes. Mirrors [`is_kept`].
const KEPT_SQL: &str = "(kind = 'summary' OR substr(kind, 1, 12) = 'translation:')";

/// A row the user asked for (a summary or a translation): exempt from the age and count prune
/// that keeps the automatic rows (one-line summaries, categories) bounded.
pub fn is_kept(kind: &str) -> bool {
    kind == "summary" || kind.starts_with("translation:")
}

#[derive(Debug, Clone, PartialEq)]
pub struct AiCacheEntry {
    pub thread_id: String,
    pub kind: String,
    pub provider: String,
    pub model: String,
    pub version_key: String,
    pub text: String,
    pub message_count: u32,
    pub created_at: i64,
    /// Summaries: the "Action for you" line (stored as JSON; None before it existed).
    pub action: Option<AiSummaryAction>,
}

fn action_from(json: Option<String>) -> Option<AiSummaryAction> {
    json.and_then(|j| serde_json::from_str(&j).ok())
}

fn action_json(a: &Option<AiSummaryAction>) -> Option<String> {
    a.as_ref().and_then(|a| serde_json::to_string(a).ok())
}

impl AppDb {
    pub fn ai_cache_get(&self, thread_id: &str, kind: &str, provider: &str, model: &str) -> Result<Option<AiCacheEntry>> {
        self.read(|c| {
            Ok(c.query_row(
                "SELECT version_key, text, message_count, created_at, action FROM ai_cache \
                 WHERE thread_id=?1 AND kind=?2 AND provider=?3 AND model=?4",
                params![thread_id, kind, provider, model],
                |r| {
                    Ok(AiCacheEntry {
                        thread_id: thread_id.into(),
                        kind: kind.into(),
                        provider: provider.into(),
                        model: model.into(),
                        version_key: r.get(0)?,
                        text: r.get(1)?,
                        message_count: r.get(2)?,
                        created_at: r.get(3)?,
                        action: action_from(r.get(4)?),
                    })
                },
            )
            .optional()?)
        })
    }

    /// The newest entry of `kind` for `thread_id`, whoever wrote it (any provider or model): a
    /// stored summary stays valid when the model setting changes (the model is metadata).
    pub fn ai_cache_latest(&self, thread_id: &str, kind: &str) -> Result<Option<AiCacheEntry>> {
        Ok(self.ai_cache_kind_prefix(thread_id, kind, false)?.into_iter().next())
    }

    /// Entries of `thread_id` whose kind is `kind` (`prefix` false) or starts with `kind`
    /// (`prefix` true, e.g. `translation:English:`), newest first.
    pub fn ai_cache_kind_prefix(&self, thread_id: &str, kind: &str, prefix: bool) -> Result<Vec<AiCacheEntry>> {
        self.read(|c| {
            let sql = if prefix {
                "SELECT kind, provider, model, version_key, text, message_count, created_at, action FROM ai_cache \
                 WHERE thread_id=?1 AND substr(kind, 1, length(?2)) = ?2 ORDER BY created_at DESC, rowid DESC"
            } else {
                "SELECT kind, provider, model, version_key, text, message_count, created_at, action FROM ai_cache \
                 WHERE thread_id=?1 AND kind = ?2 ORDER BY created_at DESC, rowid DESC"
            };
            let mut st = c.prepare_cached(sql)?;
            let rows = st.query_map(params![thread_id, kind], |r| {
                Ok(AiCacheEntry {
                    thread_id: thread_id.into(),
                    kind: r.get(0)?,
                    provider: r.get(1)?,
                    model: r.get(2)?,
                    version_key: r.get(3)?,
                    text: r.get(4)?,
                    message_count: r.get(5)?,
                    created_at: r.get(6)?,
                    action: action_from(r.get(7)?),
                })
            })?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        })
    }

    /// Every entry of `kind` written by `provider`/`model` (SPL-6 labels).
    pub fn ai_cache_list(&self, kind: &str, provider: &str, model: &str) -> Result<Vec<AiCacheEntry>> {
        self.read(|c| {
            let mut st = c.prepare_cached(
                "SELECT thread_id, version_key, text, message_count, created_at, action FROM ai_cache \
                 WHERE kind=?1 AND provider=?2 AND model=?3",
            )?;
            let rows = st.query_map(params![kind, provider, model], |r| {
                Ok(AiCacheEntry {
                    thread_id: r.get(0)?,
                    kind: kind.into(),
                    provider: provider.into(),
                    model: model.into(),
                    version_key: r.get(1)?,
                    text: r.get(2)?,
                    message_count: r.get(3)?,
                    created_at: r.get(4)?,
                    action: action_from(r.get(5)?),
                })
            })?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        })
    }

    /// The entries of `kind` for these threads (missing ones are left out).
    pub fn ai_cache_get_many(&self, thread_ids: &[String], kind: &str, provider: &str, model: &str) -> Result<Vec<AiCacheEntry>> {
        let mut out = Vec::with_capacity(thread_ids.len());
        for id in thread_ids {
            if let Some(e) = self.ai_cache_get(id, kind, provider, model)? {
                out.push(e);
            }
        }
        Ok(out)
    }

    /// Focus order (docs/focus-mode.md §6): the threads whose newest cached summary (by hand or
    /// the automatic line, any provider or model) says "Action for you: Yes" or "Waiting on
    /// you". Every such row is read (the cache is bounded at `MAX_ROWS` automatic rows plus what
    /// was asked for by hand); the caller intersects. Local; nothing is requested.
    pub fn ai_cache_asks(&self) -> Result<std::collections::HashSet<String>> {
        let mut out = std::collections::HashSet::new();
        self.read(|c| {
            let mut st = c.prepare_cached(
                "SELECT thread_id, action FROM ai_cache
                  WHERE kind IN ('summary', 'line') AND action IS NOT NULL
                  ORDER BY created_at DESC",
            )?;
            let mut rows = st.query([])?;
            let mut seen = std::collections::HashSet::new();
            while let Some(r) = rows.next()? {
                let id: String = r.get(0)?;
                if !seen.insert(id.clone()) {
                    continue; // an older row of a thread already decided
                }
                if let Some(a) = action_from(r.get(1)?)
                    && matches!(a.action, crate::types::AiActionKind::Yes | crate::types::AiActionKind::Waiting)
                {
                    out.insert(id);
                }
            }
            Ok(out)
        })
    }

    /// Every thread that has a cached entry of any kind (ACC-6: which of them belong to an
    /// account being removed is decided against the mail DB).
    pub fn ai_cache_thread_ids(&self) -> Result<Vec<String>> {
        self.read(|c| {
            let mut st = c.prepare_cached("SELECT DISTINCT thread_id FROM ai_cache")?;
            let rows = st.query_map([], |r| r.get(0))?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        })
    }

    /// ACC-6: drop every entry (any kind, provider and model) of these threads. Returns the
    /// number of rows deleted.
    pub fn ai_cache_delete_threads(&self, thread_ids: &[String]) -> Result<usize> {
        if thread_ids.is_empty() {
            return Ok(0);
        }
        self.write(|tx| {
            let mut n = 0;
            let mut st = tx.prepare_cached("DELETE FROM ai_cache WHERE thread_id = ?1")?;
            for id in thread_ids {
                n += st.execute([id])?;
            }
            Ok(n)
        })
    }

    /// Insert or replace the entry, then prune the automatic rows by age and row count (never
    /// a summary or translation the user asked for: [`is_kept`]).
    pub fn ai_cache_put(&self, e: &AiCacheEntry) -> Result<()> {
        self.write(|tx| {
            tx.execute(
                "INSERT INTO ai_cache (thread_id, kind, provider, model, version_key, text, message_count, created_at, action) \
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9) \
                 ON CONFLICT(thread_id, kind, provider, model) DO UPDATE SET \
                 version_key=excluded.version_key, text=excluded.text, \
                 message_count=excluded.message_count, created_at=excluded.created_at, action=excluded.action",
                params![e.thread_id, e.kind, e.provider, e.model, e.version_key, e.text, e.message_count, e.created_at, action_json(&e.action)],
            )?;
            tx.execute(&format!("DELETE FROM ai_cache WHERE created_at < ?1 AND NOT {KEPT_SQL}"), [e.created_at - MAX_AGE_SECS])?;
            tx.execute(
                &format!(
                    "DELETE FROM ai_cache WHERE rowid IN \
                     (SELECT rowid FROM ai_cache WHERE NOT {KEPT_SQL} ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?1)"
                ),
                [MAX_ROWS],
            )?;
            Ok(())
        })
    }
}

impl AppDb {
    /// [`ai_cache_put`](Self::ai_cache_put) with the row's `meta` JSON (answer chips: a chip
    /// set, a line's lite chips, a prepared draft's verification); `None` clears it. A plain
    /// `ai_cache_put` keeps the row's `meta` (a recount of an automatic line keeps its chips).
    pub fn ai_cache_put_meta(&self, e: &AiCacheEntry, meta: Option<&str>) -> Result<()> {
        self.ai_cache_put(e)?;
        self.write(|tx| {
            tx.execute(
                "UPDATE ai_cache SET meta = ?5 WHERE thread_id=?1 AND kind=?2 AND provider=?3 AND model=?4",
                params![e.thread_id, e.kind, e.provider, e.model, meta],
            )?;
            Ok(())
        })
    }

    /// The newest row of `kind` for `thread_id` (any provider / model) with its `meta`.
    pub fn ai_cache_latest_meta(&self, thread_id: &str, kind: &str) -> Result<Option<(AiCacheEntry, Option<String>)>> {
        self.read(|c| {
            Ok(c.query_row(
                "SELECT provider, model, version_key, text, message_count, created_at, action, meta FROM ai_cache \
                 WHERE thread_id=?1 AND kind=?2 ORDER BY created_at DESC, rowid DESC LIMIT 1",
                params![thread_id, kind],
                |r| {
                    Ok((
                        AiCacheEntry {
                            thread_id: thread_id.into(),
                            kind: kind.into(),
                            provider: r.get(0)?,
                            model: r.get(1)?,
                            version_key: r.get(2)?,
                            text: r.get(3)?,
                            message_count: r.get(4)?,
                            created_at: r.get(5)?,
                            action: action_from(r.get(6)?),
                        },
                        r.get(7)?,
                    ))
                },
            )
            .optional()?)
        })
    }

    /// Every row of `thread_id` whose kind starts with `prefix`, newest first, with `meta`.
    pub fn ai_cache_prefix_meta(&self, thread_id: &str, prefix: &str) -> Result<Vec<(AiCacheEntry, Option<String>)>> {
        self.read(|c| {
            let mut st = c.prepare_cached(
                "SELECT kind, provider, model, version_key, text, message_count, created_at, action, meta FROM ai_cache \
                 WHERE thread_id=?1 AND substr(kind, 1, length(?2)) = ?2 ORDER BY created_at DESC, rowid DESC",
            )?;
            let rows = st.query_map(params![thread_id, prefix], |r| {
                Ok((
                    AiCacheEntry {
                        thread_id: thread_id.into(),
                        kind: r.get(0)?,
                        provider: r.get(1)?,
                        model: r.get(2)?,
                        version_key: r.get(3)?,
                        text: r.get(4)?,
                        message_count: r.get(5)?,
                        created_at: r.get(6)?,
                        action: action_from(r.get(7)?),
                    },
                    r.get(8)?,
                ))
            })?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        })
    }

    /// Delete `thread_id`'s rows whose kind starts with `prefix` (prepared drafts that went stale).
    pub fn ai_cache_delete_prefix(&self, thread_id: &str, prefix: &str) -> Result<usize> {
        self.write(|tx| Ok(tx.execute("DELETE FROM ai_cache WHERE thread_id=?1 AND substr(kind, 1, length(?2)) = ?2", params![thread_id, prefix])?))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(thread: &str, model: &str, at: i64) -> AiCacheEntry {
        AiCacheEntry {
            thread_id: thread.into(),
            kind: "summary".into(),
            provider: "anthropic".into(),
            model: model.into(),
            version_key: "m9:3".into(),
            text: "Ana asks for a date.".into(),
            message_count: 3,
            created_at: at,
            action: None,
        }
    }

    #[test]
    fn action_is_stored_with_the_entry_and_legacy_rows_have_none() {
        use crate::types::AiActionKind;
        let t = crate::appdb::testutil::open();
        let now = crate::appdb::now_unix();
        // A row written before the column existed (NULL) and one with garbage read as none.
        t.db.ai_cache_put(&entry("legacy", "m", now)).unwrap();
        t.db.write(|tx| Ok(tx.execute("UPDATE ai_cache SET action='not json' WHERE thread_id='legacy'", [])?)).unwrap();
        assert_eq!(t.db.ai_cache_latest("legacy", "summary").unwrap().unwrap().action, None);
        let a = AiSummaryAction { action: AiActionKind::Waiting, detail: "PO approval".into() };
        t.db.ai_cache_put(&AiCacheEntry { action: Some(a.clone()), ..entry("t1", "m", now) }).unwrap();
        assert_eq!(t.db.ai_cache_get("t1", "summary", "anthropic", "m").unwrap().unwrap().action, Some(a.clone()));
        assert_eq!(t.db.ai_cache_latest("t1", "summary").unwrap().unwrap().action, Some(a.clone()));
        assert_eq!(t.db.ai_cache_list("summary", "anthropic", "m").unwrap().iter().find(|e| e.thread_id == "t1").unwrap().action, Some(a));
        let raw: String = t.db.read(|c| Ok(c.query_row("SELECT action FROM ai_cache WHERE thread_id='t1'", [], |r| r.get(0))?)).unwrap();
        assert_eq!(raw, r#"{"action":"waiting","detail":"PO approval"}"#);
        // Replacing the row replaces the action too.
        t.db.ai_cache_put(&entry("t1", "m", now + 1)).unwrap();
        assert_eq!(t.db.ai_cache_latest("t1", "summary").unwrap().unwrap().action, None);
    }

    #[test]
    fn round_trip_keyed_by_provider_and_model_and_persists() {
        let t = crate::appdb::testutil::open();
        let now = crate::appdb::now_unix();
        assert_eq!(t.db.ai_cache_get("t1", "summary", "anthropic", "claude-opus-5-5").unwrap(), None);
        t.db.ai_cache_put(&entry("t1", "claude-opus-5-5", now)).unwrap();
        let got = t.db.ai_cache_get("t1", "summary", "anthropic", "claude-opus-5-5").unwrap().unwrap();
        assert_eq!(got, entry("t1", "claude-opus-5-5", now));
        assert_eq!(t.db.ai_cache_get("t1", "summary", "anthropic", "claude-haiku-5-5").unwrap(), None, "other model");
        assert_eq!(t.db.ai_cache_get("t1", "summary", "openrouter", "claude-opus-5-5").unwrap(), None, "other provider");

        // Replace in place.
        let mut e = entry("t1", "claude-opus-5-5", now + 5);
        e.version_key = "m10:4".into();
        e.text = "Newer".into();
        t.db.ai_cache_put(&e).unwrap();
        assert_eq!(t.db.ai_cache_get("t1", "summary", "anthropic", "claude-opus-5-5").unwrap().unwrap().text, "Newer");

        // Survives a reopen.
        let path = t.db.path().to_path_buf();
        drop(t.db);
        let db = AppDb::open(&path).unwrap();
        assert_eq!(db.ai_cache_get("t1", "summary", "anthropic", "claude-opus-5-5").unwrap().unwrap().version_key, "m10:4");
    }

    #[test]
    fn deletes_every_entry_of_the_given_threads_only() {
        let t = crate::appdb::testutil::open();
        let now = crate::appdb::now_unix();
        for (thread, kind, model) in [("t1", "summary", "m"), ("t1", "line", "m"), ("t1", "category", "other"), ("t2", "line", "m")] {
            let mut e = entry(thread, model, now);
            e.kind = kind.into();
            t.db.ai_cache_put(&e).unwrap();
        }
        let mut ids = t.db.ai_cache_thread_ids().unwrap();
        ids.sort();
        assert_eq!(ids, ["t1", "t2"]);
        assert_eq!(t.db.ai_cache_delete_threads(&[]).unwrap(), 0);
        assert_eq!(t.db.ai_cache_delete_threads(&["t1".into(), "missing".into()]).unwrap(), 3);
        assert_eq!(t.db.ai_cache_thread_ids().unwrap(), ["t2"]);
        assert!(t.db.ai_cache_get("t2", "line", "anthropic", "m").unwrap().is_some());
    }

    #[test]
    fn latest_ignores_provider_and_model_and_prefix_matches_kinds() {
        let t = crate::appdb::testutil::open();
        let now = crate::appdb::now_unix();
        assert_eq!(t.db.ai_cache_latest("t1", "summary").unwrap(), None);
        t.db.ai_cache_put(&entry("t1", "claude-opus-5-5", now - 50)).unwrap();
        let mut newer = entry("t1", "claude-haiku-5-5", now);
        newer.provider = "openrouter".into();
        newer.text = "Newest".into();
        t.db.ai_cache_put(&newer).unwrap();
        let got = t.db.ai_cache_latest("t1", "summary").unwrap().unwrap();
        assert_eq!((got.text.as_str(), got.model.as_str(), got.provider.as_str()), ("Newest", "claude-haiku-5-5", "openrouter"));
        assert_eq!(t.db.ai_cache_latest("t2", "summary").unwrap(), None, "other thread");

        for (kind, at) in [("translation:English:m1", now - 5), ("translation:English:m2", now), ("translation:Spanish:m1", now)] {
            let mut e = entry("t1", "m", at);
            e.kind = kind.into();
            t.db.ai_cache_put(&e).unwrap();
        }
        let tr = t.db.ai_cache_kind_prefix("t1", "translation:English:", true).unwrap();
        assert_eq!(tr.iter().map(|e| e.kind.as_str()).collect::<Vec<_>>(), ["translation:English:m2", "translation:English:m1"]);
        assert!(t.db.ai_cache_kind_prefix("t1", "translation:English:", false).unwrap().is_empty(), "exact match only without prefix");
        // A '%' or '_' in the prefix is literal (no LIKE).
        assert!(t.db.ai_cache_kind_prefix("t1", "translation:%", true).unwrap().is_empty());
    }

    #[test]
    fn prunes_old_automatic_rows_only() {
        let t = crate::appdb::testutil::open();
        let now = crate::appdb::now_unix();
        let old = now - MAX_AGE_SECS - 10;
        for kind in ["line", "category", "summary", "translation:English:m1"] {
            t.db.ai_cache_put(&AiCacheEntry { kind: kind.into(), ..entry("old", "m", old) }).unwrap();
        }
        // A later write (the automatic queue's) prunes.
        t.db.ai_cache_put(&AiCacheEntry { kind: "line".into(), ..entry("new", "m", now) }).unwrap();
        assert!(t.db.ai_cache_get("old", "line", "anthropic", "m").unwrap().is_none());
        assert!(t.db.ai_cache_get("old", "category", "anthropic", "m").unwrap().is_none());
        assert!(t.db.ai_cache_get("new", "line", "anthropic", "m").unwrap().is_some());
        // What the user paid for stays.
        assert!(t.db.ai_cache_get("old", "summary", "anthropic", "m").unwrap().is_some(), "an old summary survives");
        assert!(t.db.ai_cache_get("old", "translation:English:m1", "anthropic", "m").unwrap().is_some(), "an old translation survives");
        assert!(is_kept("summary") && is_kept("translation:Nepali:x") && !is_kept("line") && !is_kept("category"));
    }

    #[test]
    fn row_cap_counts_automatic_rows_only() {
        let t = crate::appdb::testutil::open();
        let now = crate::appdb::now_unix();
        t.db.ai_cache_put(&AiCacheEntry { kind: "summary".into(), ..entry("mine", "m", now - 1000) }).unwrap();
        t.db.ai_cache_put(&AiCacheEntry { kind: "translation:English:x".into(), ..entry("mine", "m", now - 1000) }).unwrap();
        t.db.ai_cache_put(&AiCacheEntry { kind: "line".into(), ..entry("auto-old", "m", now - 999) }).unwrap();
        // Fill past the cap with newer automatic rows in one transaction, then one put prunes.
        t.db.write(|tx| {
            let mut st = tx.prepare("INSERT INTO ai_cache (thread_id, kind, provider, model, version_key, text, message_count, created_at) VALUES (?1,'line','p','m','k','x',1,?2)")?;
            for i in 0..MAX_ROWS {
                st.execute(params![format!("bulk{i}"), now - 500])?;
            }
            Ok(())
        })
        .unwrap();
        t.db.ai_cache_put(&AiCacheEntry { kind: "line".into(), ..entry("auto-new", "m", now) }).unwrap();
        assert!(t.db.ai_cache_get("auto-old", "line", "anthropic", "m").unwrap().is_none(), "oldest automatic row goes");
        assert!(t.db.ai_cache_get("auto-new", "line", "anthropic", "m").unwrap().is_some());
        assert!(t.db.ai_cache_get("mine", "summary", "anthropic", "m").unwrap().is_some(), "older summary kept");
        assert!(t.db.ai_cache_get("mine", "translation:English:x", "anthropic", "m").unwrap().is_some(), "older translation kept");
    }

    #[test]
    fn meta_round_trips_and_a_plain_put_keeps_it() {
        let t = crate::appdb::testutil::open();
        let now = crate::appdb::now_unix();
        let e = AiCacheEntry { kind: "chips".into(), ..entry("t1", "m", now) };
        t.db.ai_cache_put_meta(&e, Some(r#"{"source":"full"}"#)).unwrap();
        let (got, meta) = t.db.ai_cache_latest_meta("t1", "chips").unwrap().unwrap();
        assert_eq!(got.text, e.text);
        assert_eq!(meta.as_deref(), Some(r#"{"source":"full"}"#));
        t.db.ai_cache_put(&AiCacheEntry { message_count: 9, ..e.clone() }).unwrap();
        assert_eq!(t.db.ai_cache_latest_meta("t1", "chips").unwrap().unwrap().1.as_deref(), Some(r#"{"source":"full"}"#), "a recount keeps meta");
        t.db.ai_cache_put_meta(&e, None).unwrap();
        assert_eq!(t.db.ai_cache_latest_meta("t1", "chips").unwrap().unwrap().1, None, "put_meta(None) clears it");
        for k in ["reply:aaaa", "reply:bbbb"] {
            t.db.ai_cache_put_meta(&AiCacheEntry { kind: k.into(), ..entry("t1", "m", now) }, Some("{}")).unwrap();
        }
        assert_eq!(t.db.ai_cache_prefix_meta("t1", "reply:").unwrap().len(), 2);
        assert_eq!(t.db.ai_cache_delete_prefix("t1", "reply:").unwrap(), 2);
        assert!(t.db.ai_cache_latest_meta("t1", "chips").unwrap().is_some(), "other kinds kept");
        assert!(!is_kept("chips") && !is_kept("reply:aaaa"), "automatic rows: pruned by age and count");
    }
}
