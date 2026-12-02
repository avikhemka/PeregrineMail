//! AI spend log (`ai_usage`; owned by src-tauri/src/ai): one row per AI request that reached
//! the provider, finished or not, with its tokens and cost. Settings → AI shows the totals
//! (`ai_spend`). Nothing here leaves the Mac. Rows outlive a removed account (its id is
//! cleared), so the money spent stays counted.

use rusqlite::{params, Connection};

use super::{AppDb, Result};
use crate::types::{AiSpend, AiSpendRow, AiSpendTotal};

/// Where a row's `cost_usd` came from.
pub const COST_PROVIDER: &str = "provider";
pub const COST_ESTIMATED: &str = "estimated";
/// No known price: the row is counted but has no cost.
pub const COST_UNKNOWN: &str = "unknown";

/// How far back the per-feature and per-model breakdowns look.
pub const BREAKDOWN_SECS: i64 = 30 * 86_400;
/// Rows in each breakdown, at most.
const BREAKDOWN_ROWS: usize = 8;

#[derive(Debug, Clone, PartialEq, Default)]
pub struct AiUsageRow {
    /// Unix seconds.
    pub at: i64,
    pub account_id: Option<String>,
    /// `draft`, `edit`, `summarize`, `ask`, `style`, `auto-summary`, `auto-category`.
    pub kind: String,
    pub provider: String,
    pub model: String,
    /// Prompt tokens not read from or written to the cache.
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
    pub cost_usd: Option<f64>,
    /// [`COST_PROVIDER`], [`COST_ESTIMATED`] or [`COST_UNKNOWN`].
    pub cost_source: String,
    /// `ok`, `error` or `cancelled`.
    pub outcome: String,
}

/// The five aggregate columns of one window (cost, estimated cost, requests, tokens,
/// unpriced) over the rows matching `cond`.
fn total_cols(cond: &str) -> String {
    format!(
        "COALESCE(SUM(CASE WHEN {cond} THEN cost_usd END), 0), \
         COALESCE(SUM(CASE WHEN {cond} AND cost_source = 'estimated' THEN cost_usd END), 0), \
         COUNT(CASE WHEN {cond} THEN 1 END), \
         COALESCE(SUM(CASE WHEN {cond} THEN input_tokens + output_tokens + cache_read_tokens + cache_write_tokens END), 0), \
         COUNT(CASE WHEN {cond} AND cost_usd IS NULL THEN 1 END)"
    )
}

fn total(r: &rusqlite::Row, at: usize) -> rusqlite::Result<AiSpendTotal> {
    Ok(AiSpendTotal {
        cost_usd: r.get(at)?,
        estimated_usd: r.get(at + 1)?,
        requests: r.get::<_, i64>(at + 2)? as u64,
        tokens: r.get::<_, i64>(at + 3)? as u64,
        unpriced: r.get::<_, i64>(at + 4)? as u64,
    })
}

/// One row into the log and into its all-time rollup (same transaction).
fn insert(tx: &rusqlite::Transaction, r: &AiUsageRow) -> Result<()> {
    tx.prepare_cached(
        "INSERT INTO ai_usage (at, account_id, kind, provider, model, input_tokens, output_tokens, \
         cache_read_tokens, cache_write_tokens, cost_usd, cost_source, outcome) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
    )?
    .execute(params![
        r.at,
        r.account_id,
        r.kind,
        r.provider,
        r.model,
        r.input_tokens as i64,
        r.output_tokens as i64,
        r.cache_read_tokens as i64,
        r.cache_write_tokens as i64,
        r.cost_usd,
        r.cost_source,
        r.outcome,
    ])?;
    let tokens = (r.input_tokens + r.output_tokens + r.cache_read_tokens + r.cache_write_tokens) as i64;
    tx.prepare_cached(
        "INSERT INTO ai_usage_rollup (kind, provider, model, cost_source, requests, tokens, cost_usd, unpriced, first_at) \
         VALUES (?1, ?2, ?3, ?4, 1, ?5, ?6, ?7, ?8) \
         ON CONFLICT (kind, provider, model, cost_source) DO UPDATE SET \
           requests = requests + 1, tokens = tokens + excluded.tokens, cost_usd = cost_usd + excluded.cost_usd, \
           unpriced = unpriced + excluded.unpriced, first_at = MIN(first_at, excluded.first_at)",
    )?
    .execute(params![r.kind, r.provider, r.model, r.cost_source, tokens, r.cost_usd.unwrap_or(0.0), r.cost_usd.is_none() as i64, r.at])?;
    Ok(())
}

impl AppDb {
    pub fn ai_usage_add(&self, r: &AiUsageRow) -> Result<()> {
        self.write(|tx| insert(tx, r))
    }

    /// Totals for today (`at >= day_start`), this month (`at >= month_start`) and all time,
    /// plus 30-day breakdowns ending `now`. The caller picks the local day and month starts.
    /// Aggregated in SQL: all time from the small rollup table, the rest as range scans of
    /// the `at` index (a month of rows at most), so the cost does not grow with history.
    pub fn ai_spend(&self, day_start: i64, month_start: i64, now: i64) -> Result<AiSpend> {
        let recent = now - BREAKDOWN_SECS;
        self.read(|conn| {
            // One read snapshot for every query, so the windows, the rollup and the breakdowns
            // agree even while a request is being logged (rolled back on drop: read only).
            let tx = conn.unchecked_transaction()?;
            let c: &Connection = &tx;
            let windows = format!("SELECT {}, {} FROM ai_usage WHERE at >= MIN(?1, ?2)", total_cols("at >= ?1"), total_cols("at >= ?2"));
            let (today, month) =
                c.prepare_cached(&windows)?.query_row(params![day_start, month_start], |r| Ok((total(r, 0)?, total(r, 5)?)))?;
            let (all_time, since) = c
                .prepare_cached(
                    "SELECT COALESCE(SUM(cost_usd), 0), \
                     COALESCE(SUM(CASE WHEN cost_source = 'estimated' THEN cost_usd END), 0), \
                     COALESCE(SUM(requests), 0), COALESCE(SUM(tokens), 0), COALESCE(SUM(unpriced), 0), MIN(first_at) \
                     FROM ai_usage_rollup",
                )?
                .query_row([], |r| Ok((total(r, 0)?, r.get::<_, Option<i64>>(5)?)))?;
            let breakdown = |group: &str| -> Result<Vec<AiSpendRow>> {
                let n_keys = group.split(',').count();
                let sql = format!(
                    "SELECT {group}, {} FROM ai_usage WHERE at >= ?1 GROUP BY {group} \
                     ORDER BY {} DESC, {} DESC LIMIT {BREAKDOWN_ROWS}",
                    total_cols("1"),
                    n_keys + 1,
                    n_keys + 3,
                );
                let mut st = c.prepare_cached(&sql)?;
                let rows = st.query_map(params![recent], |r| {
                    let t = total(r, n_keys)?;
                    Ok(AiSpendRow {
                        key: r.get(n_keys - 1)?,
                        provider: if n_keys > 1 { r.get(0)? } else { String::new() },
                        cost_usd: t.cost_usd,
                        estimated_usd: t.estimated_usd,
                        requests: t.requests,
                        tokens: t.tokens,
                        unpriced: t.unpriced,
                    })
                })?;
                Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
            };
            Ok(AiSpend {
                today,
                month,
                all_time,
                by_feature: breakdown("kind")?,
                by_model: breakdown("provider, model")?,
                since,
            })
        })
    }

    /// "Clear history": delete every row. Returns how many.
    pub fn ai_usage_clear(&self) -> Result<usize> {
        self.write(|tx| {
            tx.execute("DELETE FROM ai_usage_rollup", [])?;
            Ok(tx.execute("DELETE FROM ai_usage", [])?)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::appdb::testutil;

    fn row(at: i64, kind: &str, provider: &str, model: &str, cost: Option<f64>, src: &str) -> AiUsageRow {
        AiUsageRow {
            at,
            account_id: Some("a1".into()),
            kind: kind.into(),
            provider: provider.into(),
            model: model.into(),
            input_tokens: 100,
            output_tokens: 10,
            cache_read_tokens: 5,
            cache_write_tokens: 0,
            cost_usd: cost,
            cost_source: src.into(),
            outcome: "ok".into(),
        }
    }

    #[test]
    fn windows_breakdowns_and_clear() {
        let t = testutil::open();
        let db = &t.db;
        let now = 10_000_000;
        let (day, month) = (now - 3_600, now - 10 * 86_400);
        let empty = db.ai_spend(day, month, now).unwrap();
        assert_eq!(empty.all_time, AiSpendTotal::default());
        assert_eq!(empty.since, None);
        assert!(empty.by_feature.is_empty() && empty.by_model.is_empty());

        db.ai_usage_add(&row(now - 60, "draft", "anthropic", "claude-opus-5-5", Some(0.02), COST_ESTIMATED)).unwrap();
        db.ai_usage_add(&row(now - 7_200, "summarize", "openrouter", "x/y", Some(0.01), COST_PROVIDER)).unwrap();
        db.ai_usage_add(&row(now - 20 * 86_400, "auto-summary", "openrouter", "x/y", Some(0.5), COST_PROVIDER)).unwrap();
        db.ai_usage_add(&row(now - 40 * 86_400, "draft", "anthropic", "claude-new", None, COST_UNKNOWN)).unwrap();

        let s = db.ai_spend(day, month, now).unwrap();
        let close = |a: f64, b: f64| (a - b).abs() < 1e-9;
        assert_eq!((s.today.requests, s.today.tokens), (1, 115));
        assert!(close(s.today.cost_usd, 0.02) && close(s.today.estimated_usd, 0.02));
        assert_eq!(s.month.requests, 2);
        assert!(close(s.month.cost_usd, 0.03) && close(s.month.estimated_usd, 0.02));
        assert_eq!((s.all_time.requests, s.all_time.unpriced), (4, 1));
        assert!(close(s.all_time.cost_usd, 0.53));
        assert_eq!(s.since, Some(now - 40 * 86_400));
        // 30 days: the 40-day-old row is out; most expensive first.
        let feats: Vec<_> = s.by_feature.iter().map(|r| r.key.as_str()).collect();
        assert_eq!(feats, ["auto-summary", "draft", "summarize"]);
        assert_eq!(s.by_model[0].key, "x/y");
        assert_eq!(s.by_model[0].provider, "openrouter");
        assert_eq!(s.by_model[0].requests, 2);
        assert!(close(s.by_model[0].cost_usd, 0.51));
        assert_eq!((s.by_model[1].key.as_str(), s.by_model[1].provider.as_str()), ("claude-opus-5-5", "anthropic"));
        assert!(close(s.by_model[1].estimated_usd, 0.02));

        assert_eq!(db.ai_usage_clear().unwrap(), 4);
        assert_eq!(db.ai_spend(day, month, now).unwrap().all_time.requests, 0);
    }

    /// Bench (`scripts/bench.sh`): Settings → AI → Spend over a heavy log (100k requests,
    /// about a year at the automatic-AI cap). `cargo test --release --lib
    /// appdb::ai_usage::tests::spend_timing -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn spend_timing() {
        let t = testutil::open();
        let now = 40_000_000;
        let kinds = ["draft", "edit", "summarize", "ask", "auto-summary", "auto-category"];
        let models = [("openrouter", "x/a"), ("openrouter", "x/b"), ("anthropic", "claude-opus-5-5"), ("anthropic", "claude-haiku-5-5")];
        t.db.write(|tx| {
            for i in 0..100_000i64 {
                let (p, m) = models[(i % 4) as usize];
                let src = if p == "anthropic" { COST_ESTIMATED } else { COST_PROVIDER };
                let mut r = row(now - i * 315, kinds[(i % 6) as usize], p, m, Some(0.002), src);
                r.input_tokens = 1200;
                r.output_tokens = 300;
                insert(tx, &r)?;
            }
            Ok(())
        })
        .unwrap();
        let mut ts: Vec<_> = (0..21)
            .map(|_| {
                let s = std::time::Instant::now();
                let sp = t.db.ai_spend(now - 86_400, now - 30 * 86_400, now).unwrap();
                assert_eq!(sp.all_time.requests, 100_000);
                s.elapsed()
            })
            .collect();
        ts.sort();
        println!("ai_spend 100k rows: p50 {:?} p95 {:?}", ts[10], ts[19]);
        assert!(ts[10].as_millis() < 100);
    }

    #[test]
    fn removed_account_keeps_its_spend() {
        let t = testutil::open();
        t.db.ai_usage_add(&row(5, "ask", "openrouter", "m", Some(1.0), COST_PROVIDER)).unwrap();
        t.db.delete_account("a1").unwrap();
        let s = t.db.ai_spend(0, 0, 10).unwrap();
        assert_eq!(s.all_time.requests, 1);
        let acct: Option<String> = t.db.read(|c| Ok(c.query_row("SELECT account_id FROM ai_usage", [], |r| r.get(0))?)).unwrap();
        assert_eq!(acct, None);
    }
}
