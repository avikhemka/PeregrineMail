//! Insights (docs/insights.md): the long view of what docs/delight-and-focus.md counts, plus
//! what mail history alone can tell (reply time, the shape of your mail).
//!
//! Nothing here runs at launch or on a key path. The page's open reads one snapshot
//! (`insights_snapshot`) and paints it; then `insights_refresh` reads the ledger, brings
//! `mail_day` up to date (the last few days, by `MessageListDateIndex`), starts the first read
//! of older mail in the background (slices of at most 40 ms with 10 ms yields, newest first,
//! resumable, paused while Focus runs, cancelled when the page closes) and writes the snapshot.
//! The people lists (`insights_people`) are on demand and held in memory only. Card figures
//! are worked out in the UI (src/features/insights/metrics.ts) from these daily rows, so a range
//! switch needs no bridge call.

pub mod mail_day;
pub mod people;
#[cfg(test)]
mod tests;

use std::collections::HashSet;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tauri::State;

use crate::appdb::AppDb;
use crate::appdb::activity::{ActivityRange, day_str, parse_day};
use crate::appdb::insights::{Chapter, MAIL_DAYS_KEPT, MAIL_HW_VERSION, MailDay, MailHw, Records, marks_changed};
use crate::db::Db;
use crate::splits::SplitEngine;
use crate::state::AppState;
use crate::types::{CmdError, CmdResult};
use mail_day::{Reader, Tz};

/// A first-read slice (§6 step 3) and the yield after it.
pub const SLICE_MS: u64 = 40;
pub const YIELD_MS: u64 = 10;
/// The incremental pass re-reads this many days before the high-water mark (late sync).
pub const LATE_DAYS: i64 = 3;

#[derive(Default)]
pub struct Insights {
    /// The page is closed: the first read stops at its next slice.
    cancel: Arc<AtomicBool>,
    /// Focus is running: the first read waits.
    paused: Arc<AtomicBool>,
    running: Arc<AtomicBool>,
    /// The people lists for (data version, local day, names shown).
    people: Mutex<Option<(i64, String, bool, people::People)>>,
}

/// Everything the page computes from. Daily rows only: the UI works the cards out.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InsightsData {
    pub today: String,
    pub activity: ActivityRange,
    pub mail: Vec<MailDay>,
    pub records: Records,
    pub chapters: Vec<Chapter>,
    pub tips_dismissed: Vec<String>,
    pub off_ranges: Vec<(String, String)>,
    pub recap_week: Option<String>,
    /// The first read: done, and how far back it has reached.
    pub mail_done: bool,
    pub mail_back_to: Option<String>,
    pub mail_ready: bool,
    pub computed_at: i64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RefreshArgs {
    pub today: String,
    pub tz: Tz,
    /// The UI's part of the snapshot inputs (TIME_MODEL_V, baseline).
    pub inputs: String,
    #[serde(default)]
    pub focus_active: bool,
    /// Skip the work when the stored snapshot's inputs match.
    #[serde(default)]
    pub known_inputs: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub json: String,
    pub inputs: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Refreshed {
    /// None: nothing changed since `known_inputs`.
    pub data: Option<InsightsData>,
    pub inputs: String,
}

fn internal(e: impl std::fmt::Display) -> CmdError {
    CmdError::new("internal", e.to_string())
}

/// The mail days to bring up to date now: from `LATE_DAYS` before the high-water mark (or
/// today when there is none), never past the window.
pub fn incremental_span(hw: &MailHw, today: i64) -> (i64, i64) {
    let from = hw.hw_day.as_deref().and_then(parse_day).map(|d| d - LATE_DAYS).unwrap_or(today).max(today - MAIL_DAYS_KEPT + 1);
    (from.min(today), today)
}

/// Bring `mail_day` up to date for the last few days. Returns the high-water state.
pub fn incremental(db: &AppDb, r: &Reader, tz: &Tz, today: i64, now: i64) -> anyhow::Result<MailHw> {
    let mut hw: MailHw = db.insight_state_get("mail_hw")?.unwrap_or_default();
    if hw.version != MAIL_HW_VERSION || hw.tz != tz.name {
        // A zone change or a new way of counting: start again.
        db.mail_day_reset()?;
        hw = MailHw { version: MAIL_HW_VERSION, tz: tz.name.clone(), ..Default::default() };
    }
    let (from, to) = incremental_span(&hw, today);
    // Older mail that arrived since the last look (an account still in its initial sync when
    // the history was read, a new account): read the history again, newest first. The days
    // already stored stay on screen until each is replaced.
    let seen = if hw.cutoff > 0 { Some(r.marks(hw.cutoff)?) } else { None };
    if hw.back_to.is_some()
        && let Some(m) = &seen
        && marks_changed(&hw.marks, m)
    {
        hw.back_to = Some(day_str(from));
        hw.done = false;
    }
    for d in r.days(tz, from, to)? {
        db.mail_day_put(&d, now)?;
    }
    hw.hw_day = Some(day_str(today));
    if hw.back_to.is_none() {
        hw.back_to = Some(day_str(from));
    }
    // From here on everything at or after `from` is re-read by this pass.
    let cutoff = tz.day_start(from);
    hw.marks = match seen {
        Some(m) if cutoff == hw.cutoff => m,
        _ => r.marks(cutoff)?,
    };
    hw.cutoff = cutoff;
    db.insight_state_set("mail_hw", &hw)?;
    db.mail_day_prune(&day_str(today))?;
    Ok(hw)
}

/// One slice of the first read: days going back from `back_to`, for at most `budget`. Returns
/// the state after it (done once the window's first day is read).
pub fn backfill_slice(db: &AppDb, r: &Reader, tz: &Tz, today: i64, budget: Duration, now: i64) -> anyhow::Result<MailHw> {
    let hw: MailHw = db.insight_state_get("mail_hw")?.unwrap_or_default();
    let floor = today - MAIL_DAYS_KEPT + 1;
    let t0 = Instant::now();
    let start = hw.back_to.clone();
    let mut back = start.as_deref().and_then(parse_day).unwrap_or(today + 1);
    while back > floor && t0.elapsed() < budget {
        let d = back - 1;
        for row in r.days(tz, d, d)? {
            db.mail_day_put(&row, now)?;
        }
        back = d;
    }
    // Only this slice's own fields, on the state as it is now: the incremental pass may have
    // moved the marks, or sent the read back to the start (late sync), meanwhile.
    let mut cur: MailHw = db.insight_state_get("mail_hw")?.unwrap_or_default();
    if cur.back_to != start {
        return Ok(cur);
    }
    cur.back_to = Some(day_str(back));
    cur.done = back <= floor;
    db.insight_state_set("mail_hw", &cur)?;
    Ok(cur)
}

/// The setting that turns the page off (and deletes what it derived).
pub const ENABLED_KEY: &str = "insights.enabled";

impl Insights {
    /// `insights.enabled` turned off: the first read stops, the people lists go, and every
    /// derived table is emptied (the ledger stays: it is D&F's).
    pub fn disable(&self, db: &AppDb) -> anyhow::Result<()> {
        self.cancel.store(true, Ordering::SeqCst);
        *self.people.lock() = None;
        Ok(db.insights_delete_derived()?)
    }

    /// Start the first read in the background, unless it runs or is done.
    fn start_backfill(&self, db: Arc<Db>, appdb: Arc<AppDb>, me: Vec<String>, tz: Tz, today: i64) {
        if self.running.swap(true, Ordering::SeqCst) {
            return;
        }
        let (cancel, paused, running) = (self.cancel.clone(), self.paused.clone(), self.running.clone());
        std::thread::spawn(move || {
            let _done = scopeguard(running);
            let Ok(Some(conn)) = db.open_dedicated() else { return };
            let Ok(r) = Reader::new(&conn, &me) else { return };
            loop {
                if cancel.load(Ordering::SeqCst) {
                    return;
                }
                if paused.load(Ordering::SeqCst) {
                    std::thread::sleep(Duration::from_millis(200));
                    continue;
                }
                match backfill_slice(&appdb, &r, &tz, today, Duration::from_millis(SLICE_MS), crate::appdb::now_unix()) {
                    Ok(hw) if hw.done => return,
                    Ok(_) => std::thread::sleep(Duration::from_millis(YIELD_MS)),
                    Err(e) => {
                        log::warn!("insights: first mail read stopped: {e:#}");
                        return;
                    }
                }
            }
        });
    }
}

struct Guard(Arc<AtomicBool>);
impl Drop for Guard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}
fn scopeguard(f: Arc<AtomicBool>) -> Guard {
    Guard(f)
}

/// Everything the page needs, from the app DB (after the mail pass).
pub fn gather(db: &AppDb, today: &str) -> anyhow::Result<InsightsData> {
    let t = parse_day(today).ok_or_else(|| anyhow::anyhow!("bad day {today}"))?;
    let hw: MailHw = db.insight_state_get("mail_hw")?.unwrap_or_default();
    Ok(InsightsData {
        today: day_str(t),
        activity: db.activity_range(&day_str(t - crate::appdb::activity::RETENTION_DAYS + 1), &day_str(t))?,
        mail: db.mail_days(&day_str(t - MAIL_DAYS_KEPT + 1))?,
        records: db.insight_state_get("records")?.unwrap_or_default(),
        chapters: db.insight_chapters()?,
        tips_dismissed: db.insight_state_get("tips_dismissed")?.unwrap_or_default(),
        off_ranges: db.insight_state_get("off_ranges")?.unwrap_or_default(),
        recap_week: db.insight_state_get("recap_week")?,
        mail_done: hw.done,
        mail_back_to: hw.back_to.clone(),
        mail_ready: hw.hw_day.is_some(),
        computed_at: crate::appdb::now_unix(),
    })
}

/// Whether to write the snapshot now: always once the first read is done, else at most every
/// `SNAPSHOT_EVERY_SECS`.
pub fn snapshot_due(db: &AppDb, done: bool, now: i64) -> anyhow::Result<bool> {
    if done {
        return Ok(true);
    }
    let at: Option<i64> = db.read(|c| {
        use rusqlite::OptionalExtension;
        Ok(c.query_row("SELECT computed_at FROM insight_snapshot WHERE key = ?1", [SNAPSHOT_KEY], |r| r.get(0)).optional()?)
    })?;
    Ok(at.is_none_or(|a| now - a >= SNAPSHOT_EVERY_SECS))
}

// ---- commands -----------------------------------------------------------------------------

/// The one snapshot key: the page's data is the same whatever the range (a range switch is
/// pure TypeScript), so one copy is kept. Older builds wrote `page:<range>`.
pub const SNAPSHOT_KEY: &str = "page";
/// While the first read runs (the page refreshes every 1.5 s), the snapshot is rewritten at
/// most this often; its end writes it at once.
pub const SNAPSHOT_EVERY_SECS: i64 = 15;

/// `insights_snapshot`: the last computed page (else the newest an older build left), painted
/// in the same frame as the open. `range` is accepted and ignored (older UIs pass it).
#[tauri::command]
pub fn insights_snapshot(splits: State<'_, Arc<SplitEngine>>, range: Option<String>) -> CmdResult<Option<Snapshot>> {
    let _ = range;
    let db = splits.appdb();
    let got = match db.insight_snapshot_get(SNAPSHOT_KEY).map_err(internal)? {
        Some(x) => Some(x),
        None => db
            .read(|c| {
                use rusqlite::OptionalExtension;
                Ok(c.query_row("SELECT json, inputs FROM insight_snapshot WHERE key LIKE 'page:%' ORDER BY computed_at DESC LIMIT 1", [], |r| Ok((r.get(0)?, r.get(1)?))).optional()?)
            })
            .map_err(internal)?,
    };
    Ok(got.map(|(json, inputs)| Snapshot { json, inputs }))
}

/// `insights_refresh`: ledger + mail pass + snapshot (skipped when the inputs match).
#[tauri::command]
pub async fn insights_refresh(state: State<'_, AppState>, splits: State<'_, Arc<SplitEngine>>, ins: State<'_, Arc<Insights>>, args: RefreshArgs) -> CmdResult<Refreshed> {
    let db = state.db.clone();
    let splits = splits.inner().clone();
    let ins = ins.inner().clone();
    tauri::async_runtime::spawn_blocking(move || -> anyhow::Result<Refreshed> {
        let appdb = splits.appdb();
        let today = parse_day(&args.today).ok_or_else(|| anyhow::anyhow!("bad day"))?;
        ins.cancel.store(false, Ordering::SeqCst);
        ins.paused.store(args.focus_active, Ordering::SeqCst);
        let me = splits.me_now();
        let mut hw: MailHw = appdb.insight_state_get("mail_hw")?.unwrap_or_default();
        // The mail pass, on its own read-only connection (list and reader queries never queue
        // behind it).
        if let Some(conn) = db.open_dedicated()? {
            let r = Reader::new(&conn, &me)?;
            hw = incremental(appdb, &r, &args.tz, today, crate::appdb::now_unix())?;
            if !hw.done {
                ins.start_backfill(db.clone(), splits.appdb_arc(), me.clone(), args.tz.clone(), today);
            }
        }
        let (at, n) = appdb.activity_fingerprint()?;
        let dv = db.data_version()?.unwrap_or(0);
        let inputs = format!("{at}|{n}|{dv}|{}|{}|{}|{}|{}", args.inputs, args.tz.name, args.today, hw.back_to.unwrap_or_default(), appdb.insight_chapters()?.len());
        if args.known_inputs.as_deref() == Some(inputs.as_str()) {
            return Ok(Refreshed { data: None, inputs });
        }
        let data = gather(appdb, &args.today)?;
        let now = crate::appdb::now_unix();
        if snapshot_due(appdb, hw.done, now)? {
            appdb.insight_snapshot_put(SNAPSHOT_KEY, &serde_json::to_string(&data)?, &inputs, now)?;
            appdb.write(|tx| {
                tx.execute("DELETE FROM insight_snapshot WHERE key LIKE 'page:%'", [])?;
                Ok(())
            })?;
        }
        Ok(Refreshed { data: Some(data), inputs })
    })
    .await
    .map_err(internal)?
    .map_err(|e| CmdError::new("internal", format!("{e:#}")))
}

/// `insights_close`: the page closed; the first read stops at its next slice.
#[tauri::command]
pub fn insights_close(ins: State<'_, Arc<Insights>>) {
    ins.cancel.store(true, Ordering::SeqCst);
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeopleArgs {
    pub today: String,
    /// `insights.people`: false returns the counts only (no address or name leaves Rust).
    #[serde(default = "yes")]
    pub names: bool,
}

fn yes() -> bool {
    true
}

/// `insights_people`: who fills your inbox and who you write to (in memory only).
#[tauri::command]
pub async fn insights_people(state: State<'_, AppState>, splits: State<'_, Arc<SplitEngine>>, ins: State<'_, Arc<Insights>>, args: PeopleArgs) -> CmdResult<Option<people::People>> {
    let db = state.db.clone();
    let splits = splits.inner().clone();
    let ins = ins.inner().clone();
    tauri::async_runtime::spawn_blocking(move || -> anyhow::Result<Option<people::People>> {
        let dv = db.data_version()?.unwrap_or(0);
        if let Some((v, d, n, p)) = ins.people.lock().as_ref()
            && *v == dv
            && *d == args.today
            && *n == args.names
        {
            return Ok(Some(p.clone()));
        }
        let Some(conn) = db.open_dedicated()? else { return Ok(None) };
        let r = Reader::new(&conn, &splits.me_now())?;
        let split_of = |ids: &HashSet<String>| splits.splits_of(&db, ids).unwrap_or_default();
        let p = people::compute(&r, crate::appdb::now_unix(), &split_of, args.names)?;
        *ins.people.lock() = Some((dv, args.today.clone(), args.names, p.clone()));
        Ok(Some(p))
    })
    .await
    .map_err(internal)?
    .map_err(|e| CmdError::new("internal", format!("{e:#}")))
}

/// What the page writes back: records (merged, only better), a chapter, a dismissed tip, the
/// recap week, a change of `delight.level` (so an off stretch never breaks the best run).
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Note {
    #[serde(rename_all = "camelCase")]
    Records { records: Records, today: String },
    #[serde(rename_all = "camelCase")]
    Chapter {
        decisions: i64,
        json: serde_json::Value,
        /// When the milestone was reached (unix seconds; not in the future). Default: now.
        #[serde(default)]
        at: Option<i64>,
    },
    #[serde(rename_all = "camelCase")]
    Tip { id: String },
    #[serde(rename_all = "camelCase")]
    RecapWeek { week: String },
    #[serde(rename_all = "camelCase")]
    Level { level: String, today: String },
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteResult {
    pub records: Option<Records>,
    pub chapter_id: Option<i64>,
}

/// Apply a note (pure storage; tests call it directly).
pub fn apply_note(db: &AppDb, note: Note) -> anyhow::Result<NoteResult> {
    let mut out = NoteResult::default();
    match note {
        Note::Records { records, today } => out.records = Some(db.insight_records_merge(&records, &today)?),
        Note::Chapter { decisions, json, at } => {
            if decisions > 0 && crate::ai::insights::numbers_only(&json) {
                let now = crate::appdb::now_unix();
                let at = at.filter(|&t| t > 0 && t <= now + 86_400).unwrap_or(now);
                out.chapter_id = Some(db.insight_chapter_add(decisions, &json, at)?);
            }
        }
        Note::Tip { id } => {
            if id.len() <= 20 && id.bytes().all(|b| b.is_ascii_lowercase()) {
                let mut v: Vec<String> = db.insight_state_get("tips_dismissed")?.unwrap_or_default();
                if !v.contains(&id) {
                    v.push(id);
                    db.insight_state_set("tips_dismissed", &v)?;
                }
            }
        }
        Note::RecapWeek { week } => db.insight_state_set("recap_week", &week)?,
        Note::Level { level, today } => {
            // Off: remember the day; back on: the stretch goes into `off_ranges`.
            if parse_day(&today).is_none() {
                return Ok(out);
            }
            let since: Option<String> = db.insight_state_get("off_since")?;
            if level == "off" {
                if since.is_none() {
                    db.insight_state_set("off_since", &today)?;
                }
            } else if let Some(s) = since {
                let mut v: Vec<(String, String)> = db.insight_state_get("off_ranges")?.unwrap_or_default();
                v.push((s, today));
                if v.len() > 200 {
                    v.remove(0);
                }
                db.insight_state_set("off_ranges", &v)?;
                db.write(|tx| {
                    tx.execute("DELETE FROM insight_state WHERE key = 'off_since'", [])?;
                    Ok(())
                })?;
            }
        }
    }
    Ok(out)
}

#[tauri::command]
pub async fn insights_note(splits: State<'_, Arc<SplitEngine>>, note: Note) -> CmdResult<NoteResult> {
    let splits = splits.inner().clone();
    tauri::async_runtime::spawn_blocking(move || apply_note(splits.appdb(), note))
        .await
        .map_err(internal)?
        .map_err(|e| CmdError::new("internal", format!("{e:#}")))
}

/// `insights_rebuild`: "Rebuild mail history" (empty `mail_day`, read it again on the next open).
/// `disable: true`: `insights.enabled` turned off: every derived table goes and nothing is read.
#[tauri::command]
pub async fn insights_reset(splits: State<'_, Arc<SplitEngine>>, ins: State<'_, Arc<Insights>>, disable: bool) -> CmdResult<()> {
    ins.cancel.store(true, Ordering::SeqCst);
    *ins.people.lock() = None;
    let splits = splits.inner().clone();
    tauri::async_runtime::spawn_blocking(move || if disable { splits.appdb().insights_delete_derived() } else { splits.appdb().mail_day_reset() })
        .await
        .map_err(internal)?
        .map_err(internal)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiArgs {
    /// preview | send | remove
    pub action: String,
    pub chapter_id: i64,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiResult {
    pub preview: Option<crate::ai::insights::WriteupPreview>,
    pub text: Option<String>,
    pub model: Option<String>,
}

/// `insights_ai`: the optional write-up. Never automatic: the UI calls `send` only after its
/// confirm sheet showed exactly this payload.
#[tauri::command]
pub async fn insights_ai(ai: State<'_, Arc<crate::ai::AiService>>, splits: State<'_, Arc<SplitEngine>>, args: AiArgs) -> CmdResult<AiResult> {
    let db = splits.appdb();
    match args.action.as_str() {
        "preview" => {
            // The stored chapter, as `send` will use it (what the UI passed is ignored).
            let ch = db.insight_chapter(args.chapter_id).map_err(internal)?.ok_or_else(|| CmdError::new("not-found", "chapter"))?;
            Ok(AiResult { preview: Some(ai.insights_preview(&ch.json)?), ..Default::default() })
        }
        "remove" => {
            db.insight_chapter_set_ai(args.chapter_id, None, None).map_err(internal)?;
            Ok(AiResult::default())
        }
        "send" => {
            let ch = db.insight_chapter(args.chapter_id).map_err(internal)?.ok_or_else(|| CmdError::new("not-found", "chapter"))?;
            // Only the chapter's own numbers go: whatever the UI passed is ignored.
            let (text, model) = ai.insights_writeup(&ch.json).await?;
            db.insight_chapter_set_ai(ch.id, Some(&text), Some(&model)).map_err(internal)?;
            Ok(AiResult { text: Some(text), model: Some(model), ..Default::default() })
        }
        _ => Err(CmdError::new("bad-action", "preview, send or remove")),
    }
}
