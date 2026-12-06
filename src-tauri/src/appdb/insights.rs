//! Insights' own storage (docs/insights.md §5.3-5.4): mail history per local day (derived from
//! the mail DB, rebuildable at any time), the last computed page, chapters and a small state
//! table (records, dismissed tips, the mail read's high-water mark). Nothing here holds an id,
//! an address, a subject or an account id.

use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};

use super::activity::{DECISIONS, day_str, parse_day};
use super::{AppDb, Result};

/// Reply-time buckets (upper edges, seconds); the last is open. 16 buckets.
pub const REPLY_EDGES: [i64; 15] = [
    15 * 60,
    30 * 60,
    3600,
    2 * 3600,
    4 * 3600,
    8 * 3600,
    12 * 3600,
    24 * 3600,
    36 * 3600,
    48 * 3600,
    72 * 3600,
    4 * 86_400,
    7 * 86_400,
    14 * 86_400,
    30 * 86_400,
];
pub const REPLY_BUCKETS: usize = 16;
/// Mail history kept (§5.3).
pub const MAIL_MONTHS: i64 = 24;
pub const MAIL_DAYS_KEPT: i64 = 731;

/// The bucket of a reply latency (seconds).
pub fn reply_bucket(secs: i64) -> usize {
    REPLY_EDGES.iter().position(|&e| secs < e).unwrap_or(REPLY_BUCKETS - 1)
}

/// One local day of mail, all accounts together.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MailDay {
    pub day: String,
    pub recv: i64,
    pub recv_person: i64,
    pub recv_attach: i64,
    pub sent: i64,
    pub replies: i64,
    /// `REPLY_BUCKETS` counts.
    pub reply_hist: Vec<i64>,
    /// 24 counts: the local hour of each send.
    pub sent_hours: Vec<i64>,
}

impl MailDay {
    pub fn empty(day: &str) -> Self {
        MailDay { day: day.to_string(), reply_hist: vec![0; REPLY_BUCKETS], sent_hours: vec![0; 24], ..Default::default() }
    }
    pub fn is_empty(&self) -> bool {
        self.recv == 0 && self.sent == 0 && self.replies == 0
    }
}

/// A chapter (§3 card 6): numbers and trait ids only.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Chapter {
    pub id: i64,
    pub at: i64,
    pub decisions: i64,
    pub json: serde_json::Value,
    pub ai_text: Option<String>,
    pub ai_model: Option<String>,
}

/// One record (§3 card 7). `value` is the figure (a count, minutes, days, an inbox size, a
/// median in seconds); `day` the local day it was set; `extra` carries a second figure where
/// one is shown (a best run's first day).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Record {
    pub value: f64,
    pub day: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extra: Option<String>,
}

/// How each record improves.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Better {
    /// Higher is better (most handled, longest Focus, best run).
    Max,
    /// Lower is better (lowest inbox, fastest reply week).
    Min,
    /// A first: once set it never moves (first inbox zero, backlog gone, a decision milestone).
    First,
}

/// Which rule a record id follows.
pub fn better_of(id: &str) -> Better {
    match id {
        "mostHandled" | "longestFocus" | "bestRun" => Better::Max,
        "lowestInbox" | "fastestReplyWeek" => Better::Min,
        _ => Better::First,
    }
}

pub type Records = std::collections::BTreeMap<String, Record>;

/// Merge freshly computed records into the stored ones: a record only improves, except that a
/// record set today may move either way until the day closes (`Z` on the same day takes credit
/// back). Firsts never move. Ids are kept to a known shape (letters and digits).
pub fn merge_records(stored: &Records, fresh: &Records, today: &str) -> Records {
    let mut out = stored.clone();
    for (id, f) in fresh {
        if id.is_empty() || id.len() > 40 || !id.bytes().all(|b| b.is_ascii_alphanumeric()) || !f.value.is_finite() {
            continue;
        }
        match out.get(id) {
            None => {
                out.insert(id.clone(), f.clone());
            }
            Some(s) => {
                let replace = match better_of(id) {
                    Better::First => false,
                    _ if s.day == today && f.day == today => true,
                    Better::Max => f.value > s.value,
                    Better::Min => f.value < s.value,
                };
                if replace {
                    out.insert(id.clone(), f.clone());
                }
            }
        }
    }
    out
}

/// What Insights' first mail read has done (§6 step 3) and the incremental high-water mark.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct MailHw {
    /// Rebuild version: a different one starts the read again.
    pub version: i64,
    /// The newest local day computed (the incremental pass starts 3 days before it).
    pub hw_day: Option<String>,
    /// The oldest local day the first read has reached (it walks back month by month).
    pub back_to: Option<String>,
    /// The first read reached its 24-month limit.
    pub done: bool,
    /// The time zone the days were computed in (a change rebuilds).
    pub tz: String,
}

/// Bumped when how a mail day is computed changes: every stored day is read again.
pub const MAIL_HW_VERSION: i64 = 1;

impl AppDb {
    // ---- mail_day --------------------------------------------------------------------------

    /// Replace one day (delete and insert in one transaction, so a re-run is harmless). An
    /// empty day is stored too (it was read: the first read does not come back for it).
    pub fn mail_day_put(&self, d: &MailDay, now: i64) -> Result<()> {
        self.write(|tx| {
            tx.execute("DELETE FROM mail_day WHERE day = ?1", [&d.day])?;
            tx.execute(
                "INSERT INTO mail_day (day, recv, recv_person, recv_attach, sent, replies, reply_hist, sent_hours, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                params![d.day, d.recv, d.recv_person, d.recv_attach, d.sent, d.replies, serde_json::to_string(&d.reply_hist)?, serde_json::to_string(&d.sent_hours)?, now],
            )?;
            Ok(())
        })
    }

    /// Mail days from `from` (inclusive), oldest first.
    pub fn mail_days(&self, from: &str) -> Result<Vec<MailDay>> {
        self.read(|c| {
            let mut st = c.prepare_cached("SELECT day, recv, recv_person, recv_attach, sent, replies, reply_hist, sent_hours FROM mail_day WHERE day >= ?1 ORDER BY day")?;
            let rows = st.query_map([from], |r| {
                let hist: String = r.get(6)?;
                let hours: String = r.get(7)?;
                Ok(MailDay {
                    day: r.get(0)?,
                    recv: r.get(1)?,
                    recv_person: r.get(2)?,
                    recv_attach: r.get(3)?,
                    sent: r.get(4)?,
                    replies: r.get(5)?,
                    reply_hist: serde_json::from_str(&hist).unwrap_or_else(|_| vec![0; REPLY_BUCKETS]),
                    sent_hours: serde_json::from_str(&hours).unwrap_or_else(|_| vec![0; 24]),
                })
            })?;
            Ok(rows.collect::<rusqlite::Result<_>>()?)
        })
    }

    /// "Rebuild mail history" and an account removal: empty `mail_day` and start the read
    /// again (snapshots go too: they were painted from it).
    pub fn mail_day_reset(&self) -> Result<()> {
        self.write(|tx| {
            tx.execute("DELETE FROM mail_day", [])?;
            tx.execute("DELETE FROM insight_snapshot", [])?;
            tx.execute("DELETE FROM insight_state WHERE key = 'mail_hw'", [])?;
            Ok(())
        })
    }

    // ---- state -----------------------------------------------------------------------------

    pub fn insight_state_get<T: serde::de::DeserializeOwned>(&self, key: &str) -> Result<Option<T>> {
        self.read(|c| {
            let v: Option<String> = c.query_row("SELECT value FROM insight_state WHERE key = ?1", [key], |r| r.get(0)).optional()?;
            Ok(v.and_then(|s| serde_json::from_str(&s).ok()))
        })
    }

    pub fn insight_state_set<T: Serialize + ?Sized>(&self, key: &str, v: &T) -> Result<()> {
        let s = serde_json::to_string(v)?;
        self.write(|tx| {
            tx.execute("INSERT INTO insight_state (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = ?2", params![key, s])?;
            Ok(())
        })
    }

    /// Merge computed records into the stored ones (see `merge_records`) and return the result.
    pub fn insight_records_merge(&self, fresh: &Records, today: &str) -> Result<Records> {
        self.write(|tx| {
            let stored: Records = tx
                .query_row("SELECT value FROM insight_state WHERE key = 'records'", [], |r| r.get::<_, String>(0))
                .optional()?
                .and_then(|s| serde_json::from_str(&s).ok())
                .unwrap_or_default();
            let out = merge_records(&stored, fresh, today);
            if out != stored {
                tx.execute(
                    "INSERT INTO insight_state (key, value) VALUES ('records', ?1) ON CONFLICT(key) DO UPDATE SET value = ?1",
                    [serde_json::to_string(&out)?],
                )?;
            }
            Ok(out)
        })
    }

    // ---- snapshots -------------------------------------------------------------------------

    /// (json, inputs) of a snapshot.
    pub fn insight_snapshot_get(&self, key: &str) -> Result<Option<(String, String)>> {
        self.read(|c| Ok(c.query_row("SELECT json, inputs FROM insight_snapshot WHERE key = ?1", [key], |r| Ok((r.get(0)?, r.get(1)?))).optional()?))
    }

    pub fn insight_snapshot_put(&self, key: &str, json: &str, inputs: &str, now: i64) -> Result<()> {
        self.write(|tx| {
            tx.execute(
                "INSERT INTO insight_snapshot (key, json, inputs, computed_at) VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(key) DO UPDATE SET json = ?2, inputs = ?3, computed_at = ?4",
                params![key, json, inputs, now],
            )?;
            Ok(())
        })
    }

    // ---- chapters --------------------------------------------------------------------------

    pub fn insight_chapters(&self) -> Result<Vec<Chapter>> {
        self.read(|c| {
            let mut st = c.prepare_cached("SELECT id, at, decisions, json, ai_text, ai_model FROM insight_chapter ORDER BY decisions, id")?;
            let rows = st.query_map([], |r| {
                let js: String = r.get(3)?;
                Ok(Chapter { id: r.get(0)?, at: r.get(1)?, decisions: r.get(2)?, json: serde_json::from_str(&js).unwrap_or(serde_json::Value::Null), ai_text: r.get(4)?, ai_model: r.get(5)? })
            })?;
            Ok(rows.collect::<rusqlite::Result<_>>()?)
        })
    }

    /// Save a chapter at `decisions` unless one at that milestone exists. Returns its id.
    pub fn insight_chapter_add(&self, decisions: i64, json: &serde_json::Value, at: i64) -> Result<i64> {
        let js = serde_json::to_string(json)?;
        self.write(|tx| {
            if let Some(id) = tx.query_row("SELECT id FROM insight_chapter WHERE decisions = ?1", [decisions], |r| r.get::<_, i64>(0)).optional()? {
                return Ok(id);
            }
            tx.execute("INSERT INTO insight_chapter (at, decisions, json) VALUES (?1, ?2, ?3)", params![at, decisions, js])?;
            Ok(tx.last_insert_rowid())
        })
    }

    pub fn insight_chapter_set_ai(&self, id: i64, text: Option<&str>, model: Option<&str>) -> Result<()> {
        self.write(|tx| {
            tx.execute("UPDATE insight_chapter SET ai_text = ?2, ai_model = ?3 WHERE id = ?1", params![id, text, model])?;
            Ok(())
        })
    }

    pub fn insight_chapter(&self, id: i64) -> Result<Option<Chapter>> {
        Ok(self.insight_chapters()?.into_iter().find(|c| c.id == id))
    }

    // ---- whole-feature ---------------------------------------------------------------------

    /// `insights.enabled = false`: every derived table goes (§5.5). The ledger stays (it is D&F's).
    pub fn insights_delete_derived(&self) -> Result<()> {
        self.write(|tx| {
            tx.execute("DELETE FROM mail_day", [])?;
            tx.execute("DELETE FROM insight_snapshot", [])?;
            tx.execute("DELETE FROM insight_chapter", [])?;
            tx.execute("DELETE FROM insight_state", [])?;
            Ok(())
        })
    }

    /// Seed the lifetime rollup from the daily rows once (a ledger written before the rollup
    /// existed). Idempotent: only when the rollup is empty and has never been seeded.
    pub fn activity_rollup_seed(&self) -> Result<bool> {
        self.write(|tx| {
            let seeded: bool = tx.query_row("SELECT 1 FROM insight_state WHERE key = 'rollup_seeded'", [], |_| Ok(true)).optional()?.unwrap_or(false);
            if seeded {
                return Ok(false);
            }
            let empty: bool = tx.query_row("SELECT NOT EXISTS (SELECT 1 FROM activity_rollup)", [], |r| r.get(0))?;
            if empty {
                tx.execute(
                    "INSERT INTO activity_rollup (kind, surface, via, n, first_day)
                     SELECT kind, surface, via, SUM(n), MIN(day) FROM activity_count WHERE n > 0 GROUP BY kind, surface, via",
                    [],
                )?;
            }
            tx.execute("INSERT INTO insight_state (key, value) VALUES ('rollup_seeded', 'true') ON CONFLICT(key) DO NOTHING", [])?;
            Ok(empty)
        })
    }

    /// What a snapshot's freshness depends on from the ledger: the newest daily write and the
    /// total of the counts (a change to either means a refresh is not skipped).
    pub fn activity_fingerprint(&self) -> Result<(i64, i64)> {
        self.read(|c| {
            let at: i64 = c.query_row("SELECT IFNULL(MAX(updated_at), 0) FROM activity_day", [], |r| r.get(0))?;
            let n: i64 = c.query_row("SELECT IFNULL(SUM(n), 0) + COUNT(*) FROM activity_rollup", [], |r| r.get(0))?;
            Ok((at, n))
        })
    }

    /// Lifetime decisions (from the rollup).
    pub fn lifetime_decisions(&self) -> Result<i64> {
        self.read(|c| {
            let list = DECISIONS.iter().map(|k| format!("'{k}'")).collect::<Vec<_>>().join(",");
            Ok(c.query_row(&format!("SELECT IFNULL(SUM(n), 0) FROM activity_rollup WHERE kind IN ({list})"), [], |r| r.get(0))?)
        })
    }

    /// Prune mail history to its window (with activity, in `purge`).
    pub fn mail_day_prune(&self, today: &str) -> Result<usize> {
        let Some(t) = parse_day(today) else { return Ok(0) };
        let cut = day_str(t - MAIL_DAYS_KEPT);
        self.write(|tx| Ok(tx.execute("DELETE FROM mail_day WHERE day < ?1", [cut])?))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::appdb::activity::{ActivityBump, CountDelta, DailyDelta};
    use crate::appdb::testutil;

    fn rec(v: f64, day: &str) -> Record {
        Record { value: v, day: day.into(), extra: None }
    }

    #[test]
    fn buckets_at_their_edges() {
        assert_eq!(reply_bucket(0), 0);
        assert_eq!(reply_bucket(15 * 60 - 1), 0);
        assert_eq!(reply_bucket(15 * 60), 1);
        assert_eq!(reply_bucket(3600), 3);
        assert_eq!(reply_bucket(24 * 3600 - 1), 7);
        assert_eq!(reply_bucket(24 * 3600), 8);
        assert_eq!(reply_bucket(30 * 86_400), 15);
        assert_eq!(reply_bucket(400 * 86_400), 15);
        assert_eq!(REPLY_EDGES.len() + 1, REPLY_BUCKETS);
    }

    #[test]
    fn records_only_improve_except_today() {
        let mut stored = Records::new();
        stored.insert("mostHandled".into(), rec(412.0, "2026-12-01"));
        stored.insert("lowestInbox".into(), rec(1702.0, "2026-12-01"));
        stored.insert("firstZero".into(), rec(0.0, "2026-12-01"));
        let mut fresh = Records::new();
        fresh.insert("mostHandled".into(), rec(300.0, "2026-12-03"));
        fresh.insert("lowestInbox".into(), rec(1800.0, "2026-12-03"));
        fresh.insert("firstZero".into(), rec(0.0, "2026-11-01"));
        fresh.insert("bad id!".into(), rec(1.0, "2026-12-03"));
        let out = merge_records(&stored, &fresh, "2026-12-03");
        assert_eq!(out, stored, "nothing better: unchanged; a first never moves; a bad id is dropped");
        // Better values replace.
        fresh.insert("mostHandled".into(), rec(500.0, "2026-12-03"));
        fresh.insert("lowestInbox".into(), rec(1500.0, "2026-12-03"));
        let out = merge_records(&stored, &fresh, "2026-12-03");
        assert_eq!(out["mostHandled"], rec(500.0, "2026-12-03"));
        assert_eq!(out["lowestInbox"], rec(1500.0, "2026-12-03"));
        // Z the same day can lower today's record before the day closes.
        let lowered = {
            let mut f = Records::new();
            f.insert("mostHandled".into(), rec(499.0, "2026-12-03"));
            f
        };
        assert_eq!(merge_records(&out, &lowered, "2026-12-03")["mostHandled"].value, 499.0);
        // The next day it stands.
        assert_eq!(merge_records(&out, &lowered, "2026-12-04")["mostHandled"].value, 500.0);
    }

    #[test]
    fn records_survive_and_persist() {
        let t = testutil::open();
        let mut f = Records::new();
        f.insert("bestRun".into(), rec(16.0, "2026-12-01"));
        t.db.insight_records_merge(&f, "2026-12-01").unwrap();
        // After a prune the computed best run is shorter: the stored one stands.
        f.insert("bestRun".into(), rec(3.0, "2026-12-05"));
        let out = t.db.insight_records_merge(&f, "2026-12-05").unwrap();
        assert_eq!(out["bestRun"].value, 16.0);
        let got: Records = t.db.insight_state_get("records").unwrap().unwrap();
        assert_eq!(got["bestRun"].value, 16.0);
    }

    #[test]
    fn migration_runs_twice_and_repairs_a_missing_table() {
        let t = testutil::open();
        t.db.write(|tx| {
            tx.execute_batch("DROP TABLE insight_state; DROP TABLE mail_day;")?;
            super::super::migrations::run_insights_again(tx)?;
            super::super::migrations::run_insights_again(tx)?;
            Ok(())
        })
        .unwrap();
        t.db.insight_state_set("x", &1).unwrap();
        t.db.mail_day_put(&MailDay::empty("2026-12-02"), 1).unwrap();
        assert_eq!(t.db.mail_days("2026-01-01").unwrap().len(), 1);
    }

    #[test]
    fn mail_day_replace_is_idempotent_and_prunes() {
        let t = testutil::open();
        let mut d = MailDay::empty("2026-12-02");
        d.recv = 5;
        t.db.mail_day_put(&d, 1).unwrap();
        t.db.mail_day_put(&d, 2).unwrap();
        assert_eq!(t.db.mail_days("2026-01-01").unwrap(), vec![d.clone()]);
        t.db.mail_day_put(&MailDay::empty("2024-11-01"), 1).unwrap();
        assert_eq!(t.db.mail_day_prune("2026-12-02").unwrap(), 1, "older than 24 months goes");
        t.db.mail_day_reset().unwrap();
        assert!(t.db.mail_days("2000-01-01").unwrap().is_empty());
    }

    fn c(kind: &str, surface: &str, via: &str, n: i64) -> CountDelta {
        CountDelta { kind: kind.into(), surface: surface.into(), via: via.into(), n }
    }

    /// `activity_rollup` equals the sum of the daily rows after random bump and undo sequences,
    /// clamps at 0, survives the prune and is cleared by Clear.
    #[test]
    fn rollup_equals_daily_sum_property() {
        let t = testutil::open();
        let db = &t.db;
        let mut seed = 0x2545_f491_u64;
        let mut rnd = |m: u64| {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed % m
        };
        let kinds = ["done", "trash", "replied", "words_sent"];
        for _ in 0..400 {
            let day = format!("2026-11-{:02}", 1 + rnd(28));
            let kind = kinds[rnd(kinds.len() as u64) as usize];
            let via = if kind == "words_sent" { "auto" } else { "key" };
            let n = rnd(7) as i64 - 3;
            db.activity_bump(&ActivityBump { day, counts: vec![c(kind, "list", via, n)], daily: DailyDelta::default() }, None, 1).unwrap();
        }
        let (daily, roll): (Vec<(String, i64)>, Vec<(String, i64)>) = db
            .read(|c| {
                let mut a = c.prepare("SELECT kind, SUM(n) FROM activity_count GROUP BY kind ORDER BY kind")?;
                let a = a.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
                let mut b = c.prepare("SELECT kind, n FROM activity_rollup ORDER BY kind")?;
                let b = b.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
                Ok((a, b))
            })
            .unwrap();
        assert_eq!(daily, roll);
        assert!(roll.iter().all(|(_, n)| *n >= 0));
        // The prune drops daily rows; the rollup keeps the lifetime total.
        let before = db.lifetime_decisions().unwrap();
        db.activity_bump(&ActivityBump { day: "2028-06-01".into(), counts: vec![], daily: DailyDelta::default() }, None, 1).unwrap();
        let rows: i64 = db.read(|c| Ok(c.query_row("SELECT COUNT(*) FROM activity_count", [], |r| r.get(0))?)).unwrap();
        assert_eq!(rows, 0, "all pruned");
        assert_eq!(db.lifetime_decisions().unwrap(), before);
        db.activity_clear().unwrap();
        assert_eq!(db.lifetime_decisions().unwrap(), 0);
    }

    #[test]
    fn activity_range_matches_summary_and_carries_rollup() {
        let t = testutil::open();
        let db = &t.db;
        for (day, n) in [("2026-11-26", 4), ("2026-11-30", 2), ("2026-12-02", 7)] {
            db.activity_bump(&ActivityBump { day: day.into(), counts: vec![c("done", "focus", "key", n), c("words_sent", "compose", "auto", 30)], daily: DailyDelta { focus_ms: 1000, ..Default::default() } }, None, 1)
                .unwrap();
        }
        let s = db.activity_summary("2026-12-02", 7).unwrap();
        let r = db.activity_range("2026-11-26", "2026-12-02").unwrap();
        assert_eq!(r.counts, s.counts);
        assert_eq!(r.days, s.days);
        let done: i64 = r.rollup.iter().filter(|x| x.kind == "done").map(|x| x.n).sum();
        assert_eq!(done, 13);
        assert_eq!(r.rollup.iter().find(|x| x.kind == "done").unwrap().first_day, "2026-11-26");
    }

    #[test]
    fn rollup_seed_runs_once() {
        let t = testutil::open();
        let db = &t.db;
        db.write(|tx| {
            tx.execute("INSERT INTO activity_count (day, kind, surface, via, n) VALUES ('2026-11-01', 'done', 'list', 'key', 9)", [])?;
            Ok(())
        })
        .unwrap();
        assert!(db.activity_rollup_seed().unwrap());
        assert!(!db.activity_rollup_seed().unwrap());
        assert_eq!(db.lifetime_decisions().unwrap(), 9);
    }

    #[test]
    fn chapters_once_per_milestone_and_delete_derived() {
        let t = testutil::open();
        let db = &t.db;
        let a = db.insight_chapter_add(500, &serde_json::json!({"traits": ["keyboard"]}), 1).unwrap();
        assert_eq!(db.insight_chapter_add(500, &serde_json::json!({}), 2).unwrap(), a);
        db.insight_chapter_set_ai(a, Some("text"), Some("m")).unwrap();
        assert_eq!(db.insight_chapters().unwrap()[0].ai_text.as_deref(), Some("text"));
        db.insight_snapshot_put("page:month", "{}", "i", 1).unwrap();
        db.insights_delete_derived().unwrap();
        assert!(db.insight_chapters().unwrap().is_empty());
        assert!(db.insight_snapshot_get("page:month").unwrap().is_none());
    }
}
