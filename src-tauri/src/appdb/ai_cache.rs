//! AI cache (PRD §7.4): finished AI output worth keeping across restarts: thread summaries
//! (AI-4, kind `summary`), automatic one-line summaries (AI-8, kind `line`) and AI categories
//! (SPL-6, kind `category`). Keyed by thread, kind, provider and model, so a summary written by one
//! model is never shown as another's; `version_key` is the thread state it describes (the
//! caller compares it with the thread's current one). Old rows are pruned on write.

use rusqlite::{params, OptionalExtension};

use super::{AppDb, Result};

/// Rows older than this are dropped on the next write.
const MAX_AGE_SECS: i64 = 90 * 86_400;
/// At most this many rows are kept (newest win).
const MAX_ROWS: i64 = 20_000;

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
}

impl AppDb {
    pub fn ai_cache_get(&self, thread_id: &str, kind: &str, provider: &str, model: &str) -> Result<Option<AiCacheEntry>> {
        self.read(|c| {
            Ok(c.query_row(
                "SELECT version_key, text, message_count, created_at FROM ai_cache \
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
                    })
                },
            )
            .optional()?)
        })
    }

    /// Every entry of `kind` written by `provider`/`model` (SPL-6 labels).
    pub fn ai_cache_list(&self, kind: &str, provider: &str, model: &str) -> Result<Vec<AiCacheEntry>> {
        self.read(|c| {
            let mut st = c.prepare_cached(
                "SELECT thread_id, version_key, text, message_count, created_at FROM ai_cache \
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

    /// Insert or replace the entry, then prune by age and row count.
    pub fn ai_cache_put(&self, e: &AiCacheEntry) -> Result<()> {
        self.write(|tx| {
            tx.execute(
                "INSERT INTO ai_cache (thread_id, kind, provider, model, version_key, text, message_count, created_at) \
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?8) \
                 ON CONFLICT(thread_id, kind, provider, model) DO UPDATE SET \
                 version_key=excluded.version_key, text=excluded.text, \
                 message_count=excluded.message_count, created_at=excluded.created_at",
                params![e.thread_id, e.kind, e.provider, e.model, e.version_key, e.text, e.message_count, e.created_at],
            )?;
            tx.execute("DELETE FROM ai_cache WHERE created_at < ?1", [e.created_at - MAX_AGE_SECS])?;
            tx.execute(
                "DELETE FROM ai_cache WHERE rowid IN \
                 (SELECT rowid FROM ai_cache ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?1)",
                [MAX_ROWS],
            )?;
            Ok(())
        })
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
        }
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
    fn prunes_old_rows() {
        let t = crate::appdb::testutil::open();
        let now = crate::appdb::now_unix();
        t.db.ai_cache_put(&entry("old", "m", now - MAX_AGE_SECS - 10)).unwrap();
        t.db.ai_cache_put(&entry("new", "m", now)).unwrap();
        assert!(t.db.ai_cache_get("old", "summary", "anthropic", "m").unwrap().is_none());
        assert!(t.db.ai_cache_get("new", "summary", "anthropic", "m").unwrap().is_some());
    }
}
