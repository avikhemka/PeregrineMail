//! Activity counts for "time bought back" and Your week (docs/delight-and-focus.md §6).
//!
//! Raw counts only (seconds are computed at display by the UI's versioned time model, never
//! stored), per local day: decisions by kind, surface and how they were made, plus a daily
//! row (focus sessions and active time, caught up, views taken to zero, inbox samples). No
//! thread ids, subjects, addresses or account ids. Kept 400 days; "Clear activity history"
//! deletes both tables and the `activity.start` baseline.

use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};

use super::{AppDb, Result};

/// App-DB setting: the "since" baseline `{ day, inbox }`, written once with the first sample.
pub const ACTIVITY_START_KEY: &str = "activity.start";
/// Days kept.
pub const RETENTION_DAYS: i64 = 400;

pub const KINDS: &[&str] = &[
    "done", "trash", "spam", "moved", "muted", "snoozed", "thinking", "replied", "skipped",
    // docs/insights.md §5.1: counted at a confirmed send or on a timer, always `via = auto`.
    "words_sent", "words_replied", "chip_sent", "chip_words", "fix_fact", "fix_unsupported", "fix_style", "fix_promise", "summary_shown", "summary_msgs",
];
/// Kinds Insights adds (§5.1): never a decision, never time; recorded with `via = auto`.
pub const AUTO_KINDS: &[&str] = &["words_sent", "words_replied", "chip_sent", "chip_words", "fix_fact", "fix_unsupported", "fix_style", "fix_promise", "summary_shown", "summary_msgs"];
/// Kinds that are a decision on a conversation (not a reply or a skip).
pub const DECISIONS: &[&str] = &["done", "trash", "spam", "moved", "muted", "snoozed", "thinking"];
pub const SURFACES: &[&str] = &["focus", "list", "thread", "compose"];
/// `auto`: counted by Peregrine itself (a send, a summary on screen), never by a key or click,
/// so it can never enter the keyboard share (docs/insights.md §5.1).
pub const VIAS: &[&str] = &["key", "click", "bulk", "auto"];

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CountDelta {
    pub kind: String,
    pub surface: String,
    pub via: String,
    /// Negative on undo (a count never goes below 0).
    pub n: i64,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct DailyDelta {
    pub focus_sessions: i64,
    pub focus_ms: i64,
    pub caught_up: bool,
    pub zeros: i64,
}

#[derive(Debug, Clone, Copy, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InboxSample {
    pub inbox: i64,
    /// Inbox threads last received more than 7 days ago.
    pub backlog: i64,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ActivityBump {
    /// Local 'YYYY-MM-DD'.
    pub day: String,
    #[serde(default)]
    pub counts: Vec<CountDelta>,
    #[serde(default)]
    pub daily: DailyDelta,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CountRow {
    pub day: String,
    pub kind: String,
    pub surface: String,
    pub via: String,
    pub n: i64,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DayRow {
    pub day: String,
    pub focus_sessions: i64,
    pub focus_ms: i64,
    pub caught_up: bool,
    pub zeros: i64,
    pub inbox_open: Option<i64>,
    pub inbox_low: Option<i64>,
    pub inbox_close: Option<i64>,
    pub backlog_close: Option<i64>,
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ActivityStart {
    pub day: DayString,
    pub inbox: i64,
}

/// A local day as `YYYYMMDD` (serialised as 'YYYY-MM-DD').
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct DayString(pub i64);

impl Serialize for DayString {
    fn serialize<S: serde::Serializer>(&self, s: S) -> std::result::Result<S::Ok, S::Error> {
        s.serialize_str(&day_str(self.0))
    }
}

impl<'de> Deserialize<'de> for DayString {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> std::result::Result<Self, D::Error> {
        let s = String::deserialize(d)?;
        parse_day(&s).map(DayString).ok_or_else(|| serde::de::Error::custom("bad day"))
    }
}

#[derive(Debug, Clone, Copy, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Pace7 {
    /// Median decisions per active day, last 7 days (0 when none).
    pub decisions_per_day: f64,
    /// Median focus minutes per active day, last 7 days.
    pub focus_min_per_day: f64,
    /// Active days (at least one decision) in the last 7.
    pub active_days: u32,
}

/// One lifetime total (docs/insights.md §5.2): survives the 400-day prune.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RollupRow {
    pub kind: String,
    pub surface: String,
    pub via: String,
    pub n: i64,
    pub first_day: String,
}

/// `activity_range`: per-day counts, the daily rows, the baseline and the lifetime rollup.
#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ActivityRange {
    pub from: String,
    pub to: String,
    pub counts: Vec<CountRow>,
    pub days: Vec<DayRow>,
    pub start: Option<ActivityStart>,
    pub rollup: Vec<RollupRow>,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ActivitySummary {
    pub today: String,
    pub counts: Vec<CountRow>,
    pub days: Vec<DayRow>,
    /// Days of the last 7 (today included) marked caught up.
    pub caught_up_days7: u32,
    /// The most recent earlier day whose lowest inbox was at or below today's; None: "since you
    /// started" (or no sample today).
    pub lowest_since: Option<String>,
    pub start: Option<ActivityStart>,
    pub pace7: Pace7,
}

/// 'YYYY-MM-DD' → days since 1970-01-01.
pub fn parse_day(s: &str) -> Option<i64> {
    let b = s.as_bytes();
    if b.len() != 10 || b[4] != b'-' || b[7] != b'-' {
        return None;
    }
    let y: i64 = s[0..4].parse().ok()?;
    let m: i64 = s[5..7].parse().ok()?;
    let d: i64 = s[8..10].parse().ok()?;
    if !(1..=12).contains(&m) || !(1..=31).contains(&d) {
        return None;
    }
    // days_from_civil (Howard Hinnant).
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    Some(era * 146_097 + doe - 719_468)
}

pub fn day_str(days: i64) -> String {
    let (y, m, d) = crate::focus::civil_from_days(days);
    format!("{y:04}-{m:02}-{d:02}")
}

fn median(mut v: Vec<f64>) -> f64 {
    if v.is_empty() {
        return 0.0;
    }
    v.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let n = v.len();
    if n % 2 == 1 { v[n / 2] } else { (v[n / 2 - 1] + v[n / 2]) / 2.0 }
}

impl AppDb {
    /// One flush of the UI's ledger (and, at most once a minute, an inbox sample).
    pub fn activity_bump(&self, b: &ActivityBump, sample: Option<InboxSample>, now: i64) -> Result<()> {
        let Some(dn) = parse_day(&b.day) else { return Ok(()) };
        let day = day_str(dn);
        // Retention: once a day, on that day's first flush, in the same write.
        let prune = self.activity_pruned.fetch_max(dn, std::sync::atomic::Ordering::Relaxed) < dn;
        self.write(|tx| {
            if prune {
                let cut = day_str(dn - RETENTION_DAYS);
                tx.execute("DELETE FROM activity_count WHERE day < ?1", [&cut])?;
                tx.execute("DELETE FROM activity_day WHERE day < ?1", [&cut])?;
            }
            for c in &b.counts {
                if c.n == 0 || !KINDS.contains(&c.kind.as_str()) || !SURFACES.contains(&c.surface.as_str()) || !VIAS.contains(&c.via.as_str()) {
                    continue;
                }
                // The delta the day's row actually takes (it clamps at 0), so the lifetime rollup
                // always equals the sum of the daily rows (docs/insights.md §5.2).
                let old: i64 = tx
                    .query_row("SELECT n FROM activity_count WHERE day = ?1 AND kind = ?2 AND surface = ?3 AND via = ?4", params![day, c.kind, c.surface, c.via], |r| r.get(0))
                    .optional()?
                    .unwrap_or(0);
                let applied = (old + c.n).max(0) - old;
                tx.execute(
                    "INSERT INTO activity_count (day, kind, surface, via, n) VALUES (?1, ?2, ?3, ?4, MAX(0, ?5))
                     ON CONFLICT(day, kind, surface, via) DO UPDATE SET n = MAX(0, n + ?5)",
                    params![day, c.kind, c.surface, c.via, c.n],
                )?;
                if applied != 0 {
                    tx.execute(
                        "INSERT INTO activity_rollup (kind, surface, via, n, first_day) VALUES (?1, ?2, ?3, MAX(0, ?4), ?5)
                         ON CONFLICT(kind, surface, via) DO UPDATE SET n = MAX(0, n + ?4), first_day = MIN(first_day, ?5)",
                        params![c.kind, c.surface, c.via, applied, day],
                    )?;
                }
            }
            let d = &b.daily;
            let touch = d.focus_sessions != 0 || d.focus_ms != 0 || d.caught_up || d.zeros != 0 || sample.is_some();
            if touch {
                tx.execute(
                    "INSERT INTO activity_day (day, focus_sessions, focus_ms, caught_up, zeros, updated_at) VALUES (?1, MAX(0, ?2), MAX(0, ?3), ?4, MAX(0, ?5), ?6)
                     ON CONFLICT(day) DO UPDATE SET focus_sessions = MAX(0, focus_sessions + ?2), focus_ms = MAX(0, focus_ms + ?3),
                       caught_up = MAX(caught_up, ?4), zeros = MAX(0, zeros + ?5), updated_at = ?6",
                    params![day, d.focus_sessions, d.focus_ms, d.caught_up as i64, d.zeros, now],
                )?;
            }
            if let Some(s) = sample {
                tx.execute(
                    "UPDATE activity_day SET inbox_open = IFNULL(inbox_open, ?2), inbox_low = MIN(IFNULL(inbox_low, ?2), ?2),
                       inbox_close = ?2, backlog_close = ?3 WHERE day = ?1",
                    params![day, s.inbox, s.backlog],
                )?;
                let has: bool = tx.query_row("SELECT 1 FROM settings WHERE key = ?1", [ACTIVITY_START_KEY], |_| Ok(true)).optional()?.unwrap_or(false);
                if !has {
                    let v = serde_json::json!({ "day": day, "inbox": s.inbox }).to_string();
                    tx.execute("INSERT INTO settings (key, value_json) VALUES (?1, ?2)", params![ACTIVITY_START_KEY, v])?;
                }
            }
            Ok(())
        })
    }

    /// The last `days` days up to `today` (local 'YYYY-MM-DD'), with what Your week and the end
    /// card derive from them. Read-only: retention is applied by the day's first flush.
    pub fn activity_summary(&self, today: &str, days: i64) -> Result<ActivitySummary> {
        let Some(t) = parse_day(today) else { return Ok(ActivitySummary::default()) };
        let today = day_str(t);
        let from = day_str(t - days.clamp(1, RETENTION_DAYS) + 1);
        self.read(|c| {
            let mut out = ActivitySummary { today: today.clone(), ..Default::default() };
            out.counts = read_counts(c, &from, &today)?;
            out.days = read_days(c, &from, &today)?;
            let week_from = day_str(t - 6);
            out.caught_up_days7 = out.days.iter().filter(|d| d.day >= week_from && d.caught_up).count() as u32;
            // Lowest since: the latest earlier day at or below today's low.
            let today_low = out.days.iter().find(|d| d.day == today).and_then(|d| d.inbox_low);
            if let Some(low) = today_low {
                out.lowest_since = c
                    .query_row(
                        "SELECT day FROM activity_day WHERE day < ?1 AND inbox_low IS NOT NULL AND inbox_low <= ?2 ORDER BY day DESC LIMIT 1",
                        params![today, low],
                        |r| r.get(0),
                    )
                    .optional()?;
            }
            out.start = read_start(c)?;
            // Pace over active days of the last 7.
            let mut per_day: std::collections::BTreeMap<&str, i64> = Default::default();
            for r in out.counts.iter().filter(|r| r.day >= week_from && DECISIONS.contains(&r.kind.as_str())) {
                *per_day.entry(r.day.as_str()).or_default() += r.n;
            }
            let active: Vec<&str> = per_day.iter().filter(|(_, n)| **n > 0).map(|(d, _)| *d).collect();
            out.pace7 = Pace7 {
                decisions_per_day: median(active.iter().map(|d| per_day[d] as f64).collect()),
                focus_min_per_day: median(
                    active.iter().map(|d| out.days.iter().find(|x| x.day == *d).map(|x| x.focus_ms as f64 / 60_000.0).unwrap_or(0.0)).collect(),
                ),
                active_days: active.len() as u32,
            };
            Ok(out)
        })
    }

    /// `activity_range` (docs/insights.md §5.1): per-day counts and daily rows for
    /// `from..=to` (local 'YYYY-MM-DD', at most the retention), the baseline and the lifetime
    /// rollup. The same queries as `activity_summary`.
    pub fn activity_range(&self, from: &str, to: &str) -> Result<ActivityRange> {
        let (Some(f), Some(t)) = (parse_day(from), parse_day(to)) else { return Ok(ActivityRange::default()) };
        let f = f.max(t - RETENTION_DAYS);
        let (from, to) = (day_str(f), day_str(t));
        self.read(|c| {
            let mut st = c.prepare_cached("SELECT kind, surface, via, n, first_day FROM activity_rollup WHERE n > 0 ORDER BY kind, surface, via")?;
            let rollup = st
                .query_map([], |r| Ok(RollupRow { kind: r.get(0)?, surface: r.get(1)?, via: r.get(2)?, n: r.get(3)?, first_day: r.get(4)? }))?
                .collect::<rusqlite::Result<_>>()?;
            Ok(ActivityRange { counts: read_counts(c, &from, &to)?, days: read_days(c, &from, &to)?, start: read_start(c)?, rollup, from, to })
        })
    }

    /// "Clear activity history": both tables and the baseline, and what Insights built from
    /// them (the lifetime rollup, snapshots, chapters and records; docs/insights.md §5.5).
    pub fn activity_clear(&self) -> Result<()> {
        self.write(|tx| {
            tx.execute("DELETE FROM activity_count", [])?;
            tx.execute("DELETE FROM activity_day", [])?;
            tx.execute("DELETE FROM activity_rollup", [])?;
            tx.execute("DELETE FROM insight_snapshot", [])?;
            tx.execute("DELETE FROM insight_chapter", [])?;
            tx.execute("DELETE FROM insight_state WHERE key IN ('records', 'off_ranges', 'off_since', 'recap_week')", [])?;
            tx.execute("DELETE FROM settings WHERE key = ?1", [ACTIVITY_START_KEY])?;
            Ok(())
        })
    }
}

fn read_counts(c: &rusqlite::Connection, from: &str, to: &str) -> Result<Vec<CountRow>> {
    let mut st = c.prepare_cached("SELECT day, kind, surface, via, n FROM activity_count WHERE day >= ?1 AND day <= ?2 AND n > 0 ORDER BY day")?;
    let rows = st.query_map(params![from, to], |r| Ok(CountRow { day: r.get(0)?, kind: r.get(1)?, surface: r.get(2)?, via: r.get(3)?, n: r.get(4)? }))?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

fn read_days(c: &rusqlite::Connection, from: &str, to: &str) -> Result<Vec<DayRow>> {
    const COLS: &str = "day, focus_sessions, focus_ms, caught_up, zeros, inbox_open, inbox_low, inbox_close, backlog_close";
    let mut st = c.prepare_cached(&format!("SELECT {COLS} FROM activity_day WHERE day >= ?1 AND day <= ?2 ORDER BY day"))?;
    let rows = st.query_map(params![from, to], |r| {
        Ok(DayRow {
            day: r.get(0)?,
            focus_sessions: r.get(1)?,
            focus_ms: r.get(2)?,
            caught_up: r.get::<_, i64>(3)? != 0,
            zeros: r.get(4)?,
            inbox_open: r.get(5)?,
            inbox_low: r.get(6)?,
            inbox_close: r.get(7)?,
            backlog_close: r.get(8)?,
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

fn read_start(c: &rusqlite::Connection) -> Result<Option<ActivityStart>> {
    Ok(c.query_row("SELECT value_json FROM settings WHERE key = ?1", [ACTIVITY_START_KEY], |r| r.get::<_, String>(0))
        .optional()?
        .and_then(|s| serde_json::from_str(&s).ok()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::appdb::testutil;

    fn c(kind: &str, surface: &str, via: &str, n: i64) -> CountDelta {
        CountDelta { kind: kind.into(), surface: surface.into(), via: via.into(), n }
    }

    fn bump(day: &str, counts: Vec<CountDelta>) -> ActivityBump {
        ActivityBump { day: day.into(), counts, daily: DailyDelta::default() }
    }

    #[test]
    fn days_round_trip() {
        for s in ["1970-01-01", "2026-12-02", "2024-02-29", "2027-01-01"] {
            assert_eq!(day_str(parse_day(s).unwrap()), s);
        }
        assert_eq!(parse_day("2026-13-01"), None);
        assert_eq!(parse_day("nope"), None);
    }

    #[test]
    fn bump_upserts_and_undo_clamps_at_zero() {
        let t = testutil::open();
        let db = &t.db;
        db.activity_bump(&bump("2026-12-02", vec![c("done", "focus", "key", 3), c("replied", "thread", "key", 1)]), None, 1).unwrap();
        db.activity_bump(&bump("2026-12-02", vec![c("done", "focus", "key", 2), c("done", "focus", "key", -1)]), None, 2).unwrap();
        // Unknown kinds are ignored; an undo past zero stops at zero.
        db.activity_bump(&bump("2026-12-02", vec![c("hacked", "focus", "key", 9), c("replied", "thread", "key", -5)]), None, 3).unwrap();
        let s = db.activity_summary("2026-12-02", 7).unwrap();
        assert_eq!(s.counts, vec![CountRow { day: "2026-12-02".into(), kind: "done".into(), surface: "focus".into(), via: "key".into(), n: 4 }]);
        // A first undo with nothing counted yet never goes negative.
        db.activity_bump(&bump("2026-12-02", vec![c("trash", "list", "click", -2)]), None, 4).unwrap();
        let n: i64 = db.read(|c| Ok(c.query_row("SELECT n FROM activity_count WHERE kind = 'trash'", [], |r| r.get(0))?)).unwrap();
        assert_eq!(n, 0);
    }

    #[test]
    fn days_roll_over_and_samples_track_open_low_close() {
        let t = testutil::open();
        let db = &t.db;
        let s = |i| Some(InboxSample { inbox: i, backlog: i / 2 });
        db.activity_bump(&bump("2026-11-30", vec![]), s(2051), 1).unwrap();
        db.activity_bump(&bump("2026-11-30", vec![]), s(1990), 2).unwrap();
        db.activity_bump(&bump("2026-11-30", vec![]), s(2000), 3).unwrap();
        db.activity_bump(&bump("2026-12-01", vec![]), s(1980), 4).unwrap();
        db.activity_bump(&bump("2026-12-02", vec![]), s(1985), 5).unwrap();
        let sum = db.activity_summary("2026-12-02", 7).unwrap();
        let d0 = &sum.days[0];
        assert_eq!((d0.inbox_open, d0.inbox_low, d0.inbox_close, d0.backlog_close), (Some(2051), Some(1990), Some(2000), Some(1000)));
        assert_eq!(sum.days.len(), 3);
        // Today's low 1985: the latest earlier day at or below it is 1 Dec (1980).
        assert_eq!(sum.lowest_since.as_deref(), Some("2026-12-01"));
        // The baseline is the first sample, written once.
        assert_eq!(sum.start, Some(ActivityStart { day: DayString(parse_day("2026-11-30").unwrap()), inbox: 2051 }));
        db.activity_bump(&bump("2026-12-03", vec![]), s(100), 6).unwrap();
        let sum = db.activity_summary("2026-12-03", 7).unwrap();
        assert_eq!(sum.lowest_since, None, "a record low: since you started");
    }

    #[test]
    fn caught_up_and_pace() {
        let t = testutil::open();
        let db = &t.db;
        for (day, n, ms, cu) in [("2026-11-26", 40, 600_000, true), ("2026-11-28", 10, 120_000, false), ("2026-12-01", 30, 300_000, true), ("2026-12-02", 20, 0, true)] {
            db.activity_bump(
                &ActivityBump { day: day.into(), counts: vec![c("done", "focus", "key", n), c("skipped", "focus", "key", 99)], daily: DailyDelta { focus_ms: ms, caught_up: cu, focus_sessions: 1, zeros: 0 } },
                None,
                1,
            )
            .unwrap();
        }
        // Outside the 7 days: 20 Nov.
        db.activity_bump(&ActivityBump { day: "2026-11-20".into(), counts: vec![c("done", "list", "key", 500)], daily: DailyDelta { caught_up: true, ..Default::default() } }, None, 1).unwrap();
        let s = db.activity_summary("2026-12-02", 7).unwrap();
        assert_eq!(s.caught_up_days7, 3);
        assert_eq!(s.pace7.active_days, 4);
        assert_eq!(s.pace7.decisions_per_day, 25.0, "median of 10, 20, 30, 40; skips are not decisions");
        assert_eq!(s.pace7.focus_min_per_day, 3.5);
    }

    #[test]
    fn prune_at_400_days_and_clear() {
        let t = testutil::open();
        let db = &t.db;
        let today = parse_day("2026-12-02").unwrap();
        db.activity_bump(&bump(&day_str(today - 401), vec![c("done", "list", "key", 1)]), Some(InboxSample { inbox: 5, backlog: 1 }), 1).unwrap();
        db.activity_bump(&bump(&day_str(today - 400), vec![c("done", "list", "key", 1)]), None, 1).unwrap();
        // Today's first flush prunes (the summary read never writes).
        db.activity_bump(&bump("2026-12-02", vec![]), None, 1).unwrap();
        let s = db.activity_summary("2026-12-02", 400).unwrap();
        let rows: i64 = db.read(|c| Ok(c.query_row("SELECT COUNT(*) FROM activity_count", [], |r| r.get(0))?)).unwrap();
        assert_eq!(rows, 1, "401 days back is pruned; 400 is kept");
        assert!(s.start.is_some(), "the baseline outlives retention");
        db.activity_clear().unwrap();
        let s = db.activity_summary("2026-12-02", 400).unwrap();
        assert!(s.counts.is_empty() && s.days.is_empty() && s.start.is_none());
    }

    #[test]
    fn migration_is_idempotent() {
        let t = testutil::open();
        t.db.write(|tx| {
            super::super::migrations::run_activity_again(tx)?;
            super::super::migrations::run_activity_again(tx)?;
            Ok(())
        })
        .unwrap();
        t.db.activity_bump(&bump("2026-12-02", vec![c("done", "list", "key", 1)]), None, 1).unwrap();
    }

    /// `activity.bump` (one flush) and `activity.summary` (400 days) timings:
    /// `cargo test --release --lib appdb::activity::tests::timing -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn timing() {
        let t = testutil::open();
        let db = &t.db;
        let today = parse_day("2026-12-02").unwrap();
        for k in 0..400 {
            let day = day_str(today - k);
            let counts = DECISIONS.iter().flat_map(|kind| SURFACES.iter().map(move |s| c(kind, s, "key", 3))).collect();
            db.activity_bump(&ActivityBump { day, counts, daily: DailyDelta { focus_ms: 60_000, focus_sessions: 1, caught_up: k % 2 == 0, zeros: 0 } }, Some(InboxSample { inbox: 2000 - k, backlog: 1000 }), 1).unwrap();
        }
        let pct = |mut v: Vec<f64>, p: f64| {
            v.sort_by(|a, b| a.partial_cmp(b).unwrap());
            v[((v.len() as f64 - 1.0) * p).round() as usize]
        };
        let mut bumps = Vec::new();
        for i in 0..50 {
            let b = ActivityBump { day: "2026-12-02".into(), counts: vec![c("done", "focus", "key", 4), c("skipped", "focus", "key", 1), c("replied", "thread", "key", 1)], daily: DailyDelta { focus_ms: 5000, ..Default::default() } };
            let t0 = std::time::Instant::now();
            db.activity_bump(&b, (i % 12 == 0).then_some(InboxSample { inbox: 1900, backlog: 900 }), 2).unwrap();
            bumps.push(t0.elapsed().as_secs_f64() * 1e3);
        }
        let mut sums = Vec::new();
        for _ in 0..30 {
            let t0 = std::time::Instant::now();
            db.activity_summary("2026-12-02", 400).unwrap();
            sums.push(t0.elapsed().as_secs_f64() * 1e3);
        }
        println!("BENCH activity.bump p50 {:.2} ms p95 {:.2} ms max {:.2} ms", pct(bumps.clone(), 0.5), pct(bumps.clone(), 0.95), pct(bumps, 1.0));
        println!("BENCH activity.summary p50 {:.2} ms p95 {:.2} ms max {:.2} ms", pct(sums.clone(), 0.5), pct(sums.clone(), 0.95), pct(sums, 1.0));
    }
}
