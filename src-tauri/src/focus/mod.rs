//! Focus mode's queue: Smart routing (docs/delight-and-focus.md §2, §3).
//!
//! * A focus **session** is made by the UI (`id`, `t0` in ms, `tzOffsetMin`). On its first call
//!   the view's conversations are captured once at `t0`: signals from the user's own data (a
//!   person wrote it, To the user, waiting on the user, an AI "asks you" line captured now,
//!   written-to before, unread) and every row is routed into exactly one **section**:
//!   Needs you, New today, This week, then the backlog one local calendar month at a time
//!   (Think later: Back, then On the pile). Inside a section people come first and automated
//!   mail is walked in sender batches.
//! * The routed rows are **frozen** for the session (`sessions`, an LRU of 4, no timer):
//!   reading, replying, summarising or an engine delta never reorder a running walk. Each
//!   order (Smart / Newest / Oldest) is a sort of the frozen rows, built once, no DB reads.
//!   A session the core does not know (app restarted, evicted) is routed again from current
//!   data with the `t0` the UI sent: sections are the same by construction.
//! * Every page re-checks membership against the view's current snapshot (a conversation
//!   archived elsewhere is never served) and counts what is left per section.
//! * Unread is captured for the reader but is never an ordering signal.
//! * Local only. No network, no writes.

#[cfg(test)]
mod tests;

use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use std::sync::Arc;

use anyhow::Result;
use parking_lot::Mutex;
use rusqlite::Connection;
use rusqlite::types::Value as SqlValue;
use serde::{Deserialize, Serialize};
use tauri::State;

use crate::appdb::AppDb;
use crate::db::Db;
use crate::db::queries::{self, PageKeys, Snapshot};
use crate::reading::trust::TrustSet;
use crate::splits::SplitEngine;
use crate::state::AppState;
use crate::types::{CmdError, CmdResult, ThreadRow, View};

/// An idle capture serves a session that starts within this long of it (seconds).
const WARM_SECS: i64 = 120;
/// Most rows one call returns.
const MAX_LIMIT: usize = 200;
/// Sessions kept (a new one past this drops the least recently used).
const SESSIONS: usize = 4;
/// "Needs you" looks back this many days from `t0`.
pub const NEEDS_DAYS: i64 = 14;
/// A sender group of at least this many automated conversations is walked as a batch.
pub const BATCH_MIN: usize = 3;
const DAY: i64 = 86_400;

/// The session the UI made: its id, start (unix ms) and the local zone's offset east of UTC.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionArg {
    pub id: String,
    pub t0: i64,
    #[serde(default)]
    pub tz_offset_min: i32,
}

/// Why a conversation is where it is (shown as chips; `None`: not known, never shown).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Signals {
    /// Written by a person, not automated mail. `None`: the sender details aren't available.
    pub person: Option<bool>,
    /// Someone else sent it with one of the user's addresses in To. `None` as `person`.
    pub direct: Option<bool>,
    /// Someone else wrote last: the next move is the user's.
    pub waiting: bool,
    /// How long it has waited at `t0` (seconds; 0 when not waiting). Filled when a page is
    /// served (the captured rows do not depend on the clock).
    pub waiting_secs: i64,
    /// An AI summary captured at `t0` says "Action for you: Yes" or "Waiting on you".
    pub ask: bool,
    /// The user has written to one of its senders before.
    pub known: bool,
    /// Captured for the reader; never an ordering signal.
    pub unread: bool,
}

impl Signals {
    /// A person is waiting on the user's answer: from a person, someone else wrote last, and
    /// To the user or the AI line says it asks them.
    pub fn waiting_on_you(&self) -> bool {
        self.person == Some(true) && self.waiting && (self.direct == Some(true) || self.ask)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Deserialize, Serialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum Order {
    /// Routed into sections (§2.2).
    #[default]
    Smart,
    Newest,
    Oldest,
}

/// A section's identity; sorts in walk order for Smart.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Sec {
    Needs,
    Today,
    Week,
    /// Local calendar month as `-(year * 12 + month0)`, so newer months sort first.
    Month(i64),
    Back,
    Pile,
}

impl Sec {
    fn month(ym: i64) -> Sec {
        Sec::Month(-ym)
    }

    pub fn id(&self) -> String {
        match self {
            Sec::Needs => "needs".into(),
            Sec::Today => "today".into(),
            Sec::Week => "week".into(),
            Sec::Month(m) => {
                let ym = -m;
                format!("m:{:04}-{:02}", ym.div_euclid(12), ym.rem_euclid(12) + 1)
            }
            Sec::Back => "back".into(),
            Sec::Pile => "pile".into(),
        }
    }

    /// The bar's label; a month carries its year when it is not `t0`'s year. In Smart a month
    /// is "Backlog · Nov"; in Newest / Oldest (`plain`) it is just the month ("November"),
    /// since there it holds recent mail too.
    pub fn label(&self, year_now: i64, plain: bool) -> String {
        const M: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
        const FULL: [&str; 12] = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
        if let (true, Sec::Month(m)) = (plain, self) {
            let ym = -m;
            let (y, mo) = (ym.div_euclid(12), ym.rem_euclid(12) as usize);
            return if y == year_now { FULL[mo].into() } else { format!("{} {y}", FULL[mo]) };
        }
        match self {
            Sec::Needs => "Needs you".into(),
            Sec::Today => "New today".into(),
            Sec::Week => "This week".into(),
            Sec::Month(m) => {
                let ym = -m;
                let (y, mo) = (ym.div_euclid(12), ym.rem_euclid(12) as usize);
                if y == year_now { format!("Backlog · {}", M[mo]) } else { format!("Backlog · {} {y}", M[mo]) }
            }
            Sec::Back => "Back".into(),
            Sec::Pile => "On the pile".into(),
        }
    }
}

/// Days since 1970-01-01 → (year, month 1-12, day) (proleptic Gregorian).
pub fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// The clock a session routes against: `t0` (unix seconds) in a fixed local offset.
#[derive(Debug, Clone, Copy)]
pub struct Clock {
    pub t0: i64,
    pub tz_min: i32,
}

impl Clock {
    pub fn new(t0_ms: i64, tz_min: i32) -> Clock {
        Clock { t0: t0_ms.div_euclid(1000), tz_min }
    }
    fn off(&self) -> i64 {
        self.tz_min as i64 * 60
    }
    fn local_day(&self, t: i64) -> i64 {
        (t + self.off()).div_euclid(DAY)
    }
    /// Local midnight of `t0`'s day (unix seconds).
    pub fn midnight(&self) -> i64 {
        self.local_day(self.t0) * DAY - self.off()
    }
    /// `year * 12 + month0` of `t` in local time.
    pub fn ym(&self, t: i64) -> i64 {
        let (y, m, _) = civil_from_days(self.local_day(t));
        y * 12 + (m as i64 - 1)
    }
    pub fn year(&self) -> i64 {
        civil_from_days(self.local_day(self.t0)).0
    }
}

/// One conversation as captured at `t0`.
#[derive(Debug, Clone)]
pub struct RoutedRow {
    pub id: String,
    /// The view's own time (its snapshot order).
    pub ts: i64,
    /// Last received (falls back to `ts` when the thread has no received message).
    pub when: i64,
    pub signals: Signals,
    /// Latest outside sender (lower-cased), for batches.
    pub primary: Option<String>,
    /// Think later: when it came back (None while parked) and when it was parked.
    pub pile: Option<(Option<i64>, i64)>,
}

/// One built order of a session: row indices in walk order and its sections.
#[derive(Debug)]
pub struct Built {
    pub idx: Vec<u32>,
    /// Section per position.
    pub sec_at: Vec<u16>,
    /// (section, first position, length), in walk order.
    pub sections: Vec<(Sec, u32, u32)>,
    /// Batch per position: (batch number within the section, index in batch, size).
    pub batch_at: Vec<Option<(u32, u32, u32)>>,
}

/// Smart's section of a row.
pub fn smart_section(r: &RoutedRow, c: &Clock) -> Sec {
    if let Some((back, _)) = r.pile {
        return if back.is_some() { Sec::Back } else { Sec::Pile };
    }
    let s = &r.signals;
    if s.waiting_on_you() && r.when >= c.t0 - NEEDS_DAYS * DAY {
        return Sec::Needs;
    }
    let mid = c.midnight();
    if r.when >= mid {
        Sec::Today
    } else if r.when >= mid - 7 * DAY {
        Sec::Week
    } else {
        Sec::month(c.ym(r.when))
    }
}

/// Newest / Oldest: "New today" and month sections only, by the view's own time.
fn plain_section(r: &RoutedRow, c: &Clock) -> Sec {
    if r.ts >= c.midnight() { Sec::Today } else { Sec::month(c.ym(r.ts)) }
}

/// Sort key inside a Smart section: (tier, batch rank, time, id).
fn tier(r: &RoutedRow, sec: Sec) -> u8 {
    let s = &r.signals;
    match sec {
        Sec::Needs | Sec::Back | Sec::Pile => 0,
        Sec::Today | Sec::Week => match s.person {
            Some(true) => 0,
            Some(false) => 1,
            None => 2,
        },
        Sec::Month(_) => match s.person {
            Some(true) if s.waiting_on_you() => 0,
            Some(true) => 1,
            Some(false) => 2,
            None => 3,
        },
    }
}

/// The automated tier of a section (walked in sender batches).
fn is_automated_tier(sec: Sec, t: u8) -> bool {
    matches!((sec, t), (Sec::Today | Sec::Week, 1) | (Sec::Month(_), 2))
}

/// Ascending-time tiers (longest wait first, back / parked first); others are newest first.
fn ascending(r: &RoutedRow, sec: Sec, t: u8) -> i64 {
    match (sec, t) {
        (Sec::Needs, _) | (Sec::Month(_), 0) => r.when,
        (Sec::Back, _) => r.pile.and_then(|p| p.0).unwrap_or(0),
        (Sec::Pile, _) => r.pile.map(|p| p.1).unwrap_or(0),
        _ => -r.when,
    }
}

/// Build one order over the frozen rows (a sort only).
pub fn build(rows: &[RoutedRow], order: Order, c: &Clock) -> Built {
    let n = rows.len();
    match order {
        Order::Smart => {
            let secs: Vec<Sec> = rows.iter().map(|r| smart_section(r, c)).collect();
            let tiers: Vec<u8> = rows.iter().zip(&secs).map(|(r, &s)| tier(r, s)).collect();
            // Sender batches: per (section, sender) in the automated tier.
            let mut groups: HashMap<(Sec, &str), Vec<u32>> = HashMap::new();
            for i in 0..n {
                if is_automated_tier(secs[i], tiers[i])
                    && let Some(p) = rows[i].primary.as_deref()
                {
                    groups.entry((secs[i], p)).or_default().push(i as u32);
                }
            }
            // Rank batches per section: size desc, newest member desc, sender key asc.
            let mut by_sec: HashMap<Sec, Vec<(usize, i64, &str, Vec<u32>)>> = HashMap::new();
            for ((sec, key), members) in groups {
                if members.len() >= BATCH_MIN {
                    let newest = members.iter().map(|&i| rows[i as usize].when).max().unwrap_or(0);
                    by_sec.entry(sec).or_default().push((members.len(), newest, key, members));
                }
            }
            // rank per row: (batch rank, batch number); non-batch rows rank after every batch.
            let mut rank = vec![u32::MAX; n];
            let mut batch_of = vec![None::<(u32, u32)>; n]; // (batch number, size)
            for (_, mut bs) in by_sec {
                bs.sort_by(|a, b| b.0.cmp(&a.0).then(b.1.cmp(&a.1)).then(a.2.cmp(b.2)));
                for (k, (size, _, _, members)) in bs.into_iter().enumerate() {
                    for m in members {
                        rank[m as usize] = k as u32;
                        batch_of[m as usize] = Some((k as u32, size as u32));
                    }
                }
            }
            let mut idx: Vec<u32> = (0..n as u32).collect();
            idx.sort_by(|&a, &b| {
                let (a, b) = (a as usize, b as usize);
                secs[a]
                    .cmp(&secs[b])
                    .then(tiers[a].cmp(&tiers[b]))
                    .then(rank[a].cmp(&rank[b]))
                    .then(ascending(&rows[a], secs[a], tiers[a]).cmp(&ascending(&rows[b], secs[b], tiers[b])))
                    .then(rows[a].id.cmp(&rows[b].id))
            });
            let sec_of: Vec<Sec> = idx.iter().map(|&i| secs[i as usize]).collect();
            let mut built = assemble(idx, &sec_of);
            // Index of each row in its batch, in walk order.
            let mut seen: HashMap<(u16, u32), u32> = HashMap::new();
            built.batch_at = built
                .idx
                .iter()
                .zip(&built.sec_at)
                .map(|(&i, &s)| {
                    batch_of[i as usize].map(|(b, size)| {
                        let k = seen.entry((s, b)).or_insert(0);
                        *k += 1;
                        (b, *k - 1, size)
                    })
                })
                .collect();
            built
        }
        Order::Newest | Order::Oldest => {
            let mut idx: Vec<u32> = (0..n as u32).collect();
            let newest = order == Order::Newest;
            idx.sort_by(|&a, &b| {
                let (ra, rb) = (&rows[a as usize], &rows[b as usize]);
                let t = if newest { rb.ts.cmp(&ra.ts) } else { ra.ts.cmp(&rb.ts) };
                t.then(ra.id.cmp(&rb.id))
            });
            let sec_of: Vec<Sec> = idx.iter().map(|&i| plain_section(&rows[i as usize], c)).collect();
            let mut b = assemble(idx, &sec_of);
            b.batch_at = vec![None; n];
            b
        }
    }
}

/// Sections from a per-position section list (contiguous runs).
fn assemble(idx: Vec<u32>, sec_of: &[Sec]) -> Built {
    let mut sections: Vec<(Sec, u32, u32)> = Vec::new();
    let mut sec_at = Vec::with_capacity(idx.len());
    for (p, &s) in sec_of.iter().enumerate() {
        match sections.last_mut() {
            Some(last) if last.0 == s => last.2 += 1,
            _ => sections.push((s, p as u32, 1)),
        }
        sec_at.push((sections.len() - 1) as u16);
    }
    Built { idx, sec_at, sections, batch_at: Vec::new() }
}

/// A session's frozen capture of one view.
pub struct Routed {
    pub view: String,
    pub clock: Clock,
    pub version: i64,
    /// Some rows had no sender details (they sort by date in the last tier).
    pub partial: bool,
    pub rows: Arc<Vec<RoutedRow>>,
    orders: Mutex<HashMap<Order, Arc<Built>>>,
}

impl Routed {
    pub fn order(&self, o: Order) -> Arc<Built> {
        if let Some(b) = self.orders.lock().get(&o) {
            return b.clone();
        }
        let b = Arc::new(build(&self.rows, o, &self.clock));
        self.orders.lock().insert(o, b.clone());
        b
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SectionOut {
    pub id: String,
    pub label: String,
    /// Conversations in it at `t0`.
    pub total: u32,
    /// Still in the view and not decided.
    pub left: u32,
    /// Its first position in this order.
    pub start: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchOut {
    pub key: String,
    pub label: String,
    pub index: u32,
    pub size: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FocusItem {
    pub row: ThreadRow,
    /// Position in this order.
    pub pos: u32,
    pub section: String,
    pub signals: Signals,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub batch: Option<BatchOut>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FocusQueue {
    /// Conversations of the view left (not decided, still in the view).
    pub total: u32,
    /// The data version the session was captured at.
    pub version: i64,
    pub partial: bool,
    /// Every section of the view in this order (not only the page's).
    pub sections: Vec<SectionOut>,
    pub items: Vec<FocusItem>,
    /// Positions this page accounts for: every position in `[span.0, span.1)` is returned, in
    /// `skip`, decided or gone from the view. The order's length is the last section's end.
    pub span: (u32, u32),
}

/// Ids sent with each count (the chip takes the user's own decisions off at once, before the
/// engine confirms them); the counts stay exact past this.
pub const COUNT_IDS_MAX: usize = 300;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FocusCounts {
    pub needs: u32,
    pub today: u32,
    /// The first `COUNT_IDS_MAX` ids of each.
    pub needs_ids: Vec<String>,
    pub today_ids: Vec<String>,
}

fn num(v: rusqlite::types::ValueRef) -> i64 {
    match v {
        rusqlite::types::ValueRef::Integer(i) => i,
        rusqlite::types::ValueRef::Real(f) => f as i64,
        _ => 0,
    }
}

/// (last received, last sent, unread) per id, for threads the feature cache has no row for.
fn thread_times(c: &Connection, ids: &[&str]) -> Result<HashMap<String, (i64, i64, bool)>> {
    let mut by_id = HashMap::new();
    for chunk in ids.chunks(8192) {
        let arr: Rc<Vec<SqlValue>> = Rc::new(chunk.iter().map(|s| SqlValue::Text(s.to_string())).collect());
        let mut st = c.prepare_cached(
            "SELECT id, lastMessageReceivedTimestamp, lastMessageSentTimestamp, unread FROM Thread WHERE id IN rarray(?1)",
        )?;
        let mut rows = st.query([arr])?;
        while let Some(r) = rows.next()? {
            by_id.insert(r.get::<_, String>(0)?, (num(r.get_ref(1)?), num(r.get_ref(2)?), num(r.get_ref(3)?) > 0));
        }
    }
    Ok(by_id)
}

/// What the queue needs from the rest of the core (a seam for tests).
pub struct Sources<'a> {
    pub db: &'a Db,
    pub splits: &'a SplitEngine,
    pub appdb: &'a AppDb,
    pub trust: &'a TrustSet,
    pub me: &'a [String],
}

/// The Think later pile from the app DB: thread id → (back at, parked at).
fn pile_entries(appdb: &AppDb) -> HashMap<String, (Option<i64>, i64)> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct E {
        thread_id: String,
        added_at: i64,
        #[serde(default)]
        back_at: Option<i64>,
    }
    appdb
        .setting_get::<Vec<E>>(crate::appdb::THINK_LATER_KEY)
        .ok()
        .flatten()
        .unwrap_or_default()
        .into_iter()
        .map(|e| (e.thread_id, (e.back_at, e.added_at)))
        .collect()
}

fn view_key(v: &View) -> String {
    format!("{v:?}")
}

#[derive(Default)]
pub struct Focus {
    /// Most recently used first.
    sessions: Mutex<Vec<(String, Arc<Routed>)>>,
    /// `focus_counts`: (view, version, local day, tz) → counts.
    counts: Mutex<Option<((String, i64, i64, i32), FocusCounts)>>,
    /// The last idle capture (`focus_counts`): (view, data version, rows, partial, at secs).
    #[allow(clippy::type_complexity)]
    warm: Mutex<Option<(String, i64, Arc<Vec<RoutedRow>>, bool, i64)>>,
    /// When the inbox was last sampled for the activity counts (unix seconds).
    sampled_at: std::sync::atomic::AtomicI64,
    /// Captures made (tests: a reorder must not capture again).
    #[cfg(test)]
    pub captures: std::sync::atomic::AtomicUsize,
}

impl Focus {
    /// Every row of `snap` with its signals and the data routing needs (no clock involved:
    /// sections are a sort of these rows at a session's `t0`). Bool: some rows had no sender
    /// details.
    pub fn capture_rows(src: &Sources, view: &View, snap: &Snapshot) -> Result<(Arc<Vec<RoutedRow>>, bool)> {
        let ids: Vec<&str> = (0..snap.len()).filter_map(|i| snap.id_at(i)).collect();
        let known = |a: &str| src.trust.sent_to.get(a).is_some_and(|&n| n > 0);
        let feats = src.splits.focus_features_with(src.db, snap, Some(&known))?.unwrap_or_default();
        let no_feat: Vec<&str> = ids.iter().enumerate().filter(|(i, _)| !matches!(feats.get(*i), Some(Some(_)))).map(|(_, id)| *id).collect();
        let by_id = if no_feat.is_empty() { HashMap::new() } else { src.db.with_conn(|c| thread_times(c, &no_feat))?.unwrap_or_default() };
        let asks = src.appdb.ai_cache_asks().unwrap_or_default();
        let pile = if queries::is_think_later(view) { Some(pile_entries(src.appdb)) } else { None };
        let mut partial = false;
        let mut rows: Vec<RoutedRow> = Vec::with_capacity(ids.len());
        for (i, id) in ids.iter().enumerate() {
            let f = feats.get(i).cloned().flatten();
            let (lmrt, lmst, unread) = match &f {
                Some(f) => (f.lmrt, f.lmst, f.unread),
                None => {
                    let t = by_id.get(*id).copied();
                    if t.is_some() {
                        partial = true;
                    }
                    t.unwrap_or((0, 0, false))
                }
            };
            let known = f.as_ref().is_some_and(|f| f.known);
            let waiting = lmrt > 0 && lmrt > lmst;
            let ts = snap.ts_at(i).unwrap_or(lmrt);
            let signals = Signals {
                person: f.as_ref().map(|f| f.person),
                direct: f.as_ref().map(|f| f.direct),
                waiting,
                waiting_secs: 0,
                ask: asks.contains(*id),
                known,
                unread,
            };
            rows.push(RoutedRow {
                id: id.to_string(),
                ts,
                when: if lmrt > 0 { lmrt } else { ts },
                signals,
                primary: f.and_then(|f| f.primary),
                pile: pile.as_ref().map(|p| p.get(*id).copied().unwrap_or((None, ts))),
            });
        }
        Ok((Arc::new(rows), partial))
    }

    /// A capture of `snap` for a session at `clock`: the rows `focus_counts` captured on idle
    /// for this view at this data version (at most `WARM_SECS` ago) when there are any, so G F
    /// right after the inbox chip answered does not read the view again; else a fresh capture.
    pub fn capture(&self, src: &Sources, view: &View, snap: &Snapshot, clock: Clock) -> Result<Routed> {
        let key = view_key(view);
        let warm = self
            .warm
            .lock()
            .as_ref()
            .filter(|w| w.0 == key && w.1 == snap.version && (clock.t0 - w.4).abs() <= WARM_SECS)
            .map(|w| (w.2.clone(), w.3));
        let (rows, partial) = match warm {
            Some(x) => x,
            None => Self::capture_rows(src, view, snap)?,
        };
        Ok(Routed { view: key, clock, version: snap.version, partial, rows, orders: Mutex::new(HashMap::new()) })
    }

    /// The session's capture (or a new one, LRU-inserted).
    fn session(&self, src: &Sources, view: &View, snap: &Snapshot, s: &SessionArg) -> Result<Arc<Routed>> {
        let key = view_key(view);
        {
            let mut g = self.sessions.lock();
            if let Some(i) = g.iter().position(|(id, r)| *id == s.id && r.view == key) {
                let e = g.remove(i);
                let r = e.1.clone();
                g.insert(0, e);
                return Ok(r);
            }
        }
        #[cfg(test)]
        self.captures.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let r = Arc::new(self.capture(src, view, snap, Clock::new(s.t0, s.tz_offset_min))?);
        let mut g = self.sessions.lock();
        g.retain(|(id, _)| *id != s.id);
        g.insert(0, (s.id.clone(), r.clone()));
        g.truncate(SESSIONS);
        Ok(r)
    }

    /// `focus_end`: drop a session's capture.
    pub fn end(&self, session: &str) {
        self.sessions.lock().retain(|(id, _)| id != session);
    }

    #[cfg(test)]
    pub fn session_ids(&self) -> Vec<String> {
        self.sessions.lock().iter().map(|(id, _)| id.clone()).collect()
    }

    /// One page of the session's walk of `view` in `order`: the first `limit` conversations
    /// from `from`'s first row (or the start) not in `skip`, not decided and still in the view.
    /// `include`: ids also returned at their own position in this order, outside the page's
    /// span (Z of a conversation decided in another order brings it back where it belongs).
    #[allow(clippy::too_many_arguments)]
    pub fn queue(
        &self,
        src: &Sources,
        view: &View,
        session: &SessionArg,
        order: Order,
        skip: &HashSet<String>,
        decided: &HashSet<String>,
        limit: usize,
        from: Option<&str>,
        include: &HashSet<String>,
    ) -> Result<FocusQueue> {
        let empty = FocusQueue { total: 0, version: 0, partial: false, sections: Vec::new(), items: Vec::new(), span: (0, 0) };
        let Some(version) = src.db.data_version()? else { return Ok(empty) };
        let Some(snap) = src.db.snapshot_for(view, version)? else { return Ok(empty) };
        if snap.len() > 0 && snap.id_at(0).is_none() {
            return Err(anyhow::anyhow!("focus works on Inbox, a split, a mailbox or Think later"));
        }
        let routed = self.session(src, view, &snap, session)?;
        let built = routed.order(order);
        // I7: membership is re-checked against the current snapshot, unless nothing changed
        // since the capture (the first page, and every page until an engine delta).
        let current: Option<HashSet<&str>> = (snap.version != routed.version).then(|| (0..snap.len()).filter_map(|i| snap.id_at(i)).collect());
        let live = |i: u32| {
            let id = routed.rows[i as usize].id.as_str();
            current.as_ref().is_none_or(|c| c.contains(id)) && (decided.is_empty() || !decided.contains(id))
        };
        let year = routed.clock.year();
        let mut left = vec![0u32; built.sections.len()];
        for (p, &i) in built.idx.iter().enumerate() {
            if live(i) {
                left[built.sec_at[p] as usize] += 1;
            }
        }
        let sections: Vec<SectionOut> = built
            .sections
            .iter()
            .zip(&left)
            .map(|(&(s, start, len), &l)| SectionOut { id: s.id(), label: s.label(year, order != Order::Smart), total: len, left: l, start })
            .collect();
        let start = from
            .and_then(|f| sections.iter().find(|s| s.id == f).map(|s| s.start))
            .unwrap_or(0) as usize;
        let limit = limit.clamp(1, MAX_LIMIT);
        let n = built.idx.len();
        let mut page: Vec<usize> = Vec::new();
        let mut end = n;
        for p in start..n {
            let i = built.idx[p];
            if !live(i) || skip.contains(&routed.rows[i as usize].id) {
                continue;
            }
            if page.len() == limit {
                end = p;
                break;
            }
            page.push(p);
        }
        if !include.is_empty() {
            let in_view = |i: u32| current.as_ref().is_none_or(|c| c.contains(routed.rows[i as usize].id.as_str()));
            for (p, &i) in built.idx.iter().enumerate() {
                if include.contains(&routed.rows[i as usize].id) && in_view(i) && !page.contains(&p) {
                    page.push(p);
                }
            }
        }
        let keys: Vec<&str> = page.iter().map(|&p| routed.rows[built.idx[p] as usize].id.as_str()).collect();
        let ts: Vec<i64> = page.iter().map(|&p| routed.rows[built.idx[p] as usize].ts).collect();
        let hydrated = if keys.is_empty() { Vec::new() } else { src.db.with_conn(|c| queries::hydrate(c, PageKeys::Ids(keys), &ts, src.me))?.unwrap_or_default() };
        let mut by_id: HashMap<String, ThreadRow> = hydrated.into_iter().map(|r| (r.id.clone(), r)).collect();
        let items = page
            .iter()
            .filter_map(|&p| {
                let r = &routed.rows[built.idx[p] as usize];
                let row = by_id.remove(&r.id)?;
                let batch = built.batch_at.get(p).copied().flatten().map(|(_, index, size)| {
                    let key = r.primary.clone().unwrap_or_default();
                    let label = row
                        .participants
                        .iter()
                        .find(|x| x.email.eq_ignore_ascii_case(&key))
                        .and_then(|x| x.name.clone().filter(|n| !n.trim().is_empty()))
                        .unwrap_or_else(|| key.split('@').next().unwrap_or(&key).to_string());
                    BatchOut { key, label, index, size }
                });
                let mut signals = r.signals;
                if signals.waiting {
                    signals.waiting_secs = (routed.clock.t0 - r.when).max(0);
                }
                Some(FocusItem { pos: p as u32, section: sections[built.sec_at[p] as usize].id.clone(), signals, batch, row })
            })
            .collect();
        Ok(FocusQueue {
            total: left.iter().sum(),
            version: routed.version,
            partial: routed.partial,
            sections,
            items,
            span: (start as u32, end as u32),
        })
    }

    /// `focus_counts`: how many conversations of `view` need the user and arrived today, by
    /// the same rules as a session started now (cached per view, data version and local day).
    pub fn counts(&self, src: &Sources, view: &View, now_ms: i64, tz_min: i32) -> Result<FocusCounts> {
        let Some(version) = src.db.data_version()? else { return Ok(FocusCounts::default()) };
        let clock = Clock::new(now_ms, tz_min);
        let key = (view_key(view), version, clock.local_day(clock.t0), tz_min);
        if let Some((k, c)) = self.counts.lock().as_ref()
            && *k == key
        {
            return Ok(c.clone());
        }
        let Some(snap) = src.db.snapshot_for(view, version)? else { return Ok(FocusCounts::default()) };
        if snap.len() > 0 && snap.id_at(0).is_none() {
            return Ok(FocusCounts::default());
        }
        let (rows, partial) = Self::capture_rows(src, view, &snap)?;
        *self.warm.lock() = Some((view_key(view), snap.version, rows.clone(), partial, clock.t0));
        let mut c = FocusCounts::default();
        for r in rows.iter() {
            match smart_section(r, &clock) {
                Sec::Needs => {
                    c.needs += 1;
                    if c.needs_ids.len() < COUNT_IDS_MAX {
                        c.needs_ids.push(r.id.clone());
                    }
                }
                Sec::Today => {
                    c.today += 1;
                    if c.today_ids.len() < COUNT_IDS_MAX {
                        c.today_ids.push(r.id.clone());
                    }
                }
                _ => {}
            }
        }
        *self.counts.lock() = Some((key, c.clone()));
        Ok(c)
    }
}

fn sources_parts(
    state: &AppState,
    splits: &Arc<SplitEngine>,
    reading: &Arc<crate::reading::Reading>,
) -> (Arc<Db>, Vec<String>, Arc<SplitEngine>, Arc<TrustSet>) {
    let me: Vec<String> = state.accounts.list().into_iter().map(|a| a.email).collect();
    (state.db.clone(), me, splits.clone(), reading.trust_set())
}

/// `focus_queue`: one page of a focus session's walk (docs/delight-and-focus.md §3.1).
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn focus_queue(
    state: State<'_, AppState>,
    splits: State<'_, Arc<SplitEngine>>,
    reading: State<'_, Arc<crate::reading::Reading>>,
    focus: State<'_, Arc<Focus>>,
    view: View,
    skip: Vec<String>,
    decided: Option<Vec<String>>,
    limit: u32,
    order: Option<Order>,
    session: SessionArg,
    from: Option<String>,
    include: Option<Vec<String>>,
) -> CmdResult<FocusQueue> {
    let (db, me, splits, trust) = sources_parts(&state, splits.inner(), reading.inner());
    let focus = focus.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let skip: HashSet<String> = skip.into_iter().collect();
        let decided: HashSet<String> = decided.unwrap_or_default().into_iter().collect();
        let include: HashSet<String> = include.unwrap_or_default().into_iter().collect();
        let src = Sources { db: &db, splits: &splits, appdb: splits.appdb(), trust: &trust, me: &me };
        focus.queue(&src, &view, &session, order.unwrap_or_default(), &skip, &decided, limit as usize, from.as_deref(), &include)
    })
    .await
    .map_err(|e| CmdError::new("internal", e.to_string()))?
    .map_err(|e| CmdError::new("invalid", format!("{e:#}")))
}

/// `focus_end`: the walk ended; drop its capture (fire-and-forget).
#[tauri::command]
pub fn focus_end(focus: State<'_, Arc<Focus>>, session: String) {
    focus.end(&session);
}

/// `focus_counts`: the inbox chip's "N need you" / "N new today" (idle-time only).
#[tauri::command]
pub async fn focus_counts(
    state: State<'_, AppState>,
    splits: State<'_, Arc<SplitEngine>>,
    reading: State<'_, Arc<crate::reading::Reading>>,
    focus: State<'_, Arc<Focus>>,
    view: View,
    tz_offset_min: i32,
) -> CmdResult<FocusCounts> {
    let (db, me, splits, trust) = sources_parts(&state, splits.inner(), reading.inner());
    let focus = focus.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let src = Sources { db: &db, splits: &splits, appdb: splits.appdb(), trust: &trust, me: &me };
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0);
        focus.counts(&src, &view, now, tz_offset_min)
    })
    .await
    .map_err(|e| CmdError::new("internal", e.to_string()))?
    .map_err(|e| CmdError::new("invalid", format!("{e:#}")))
}

/// Inbox samples for the activity counts are taken at most this often.
const SAMPLE_EVERY_SECS: i64 = 60;

impl Focus {
    /// The unified inbox's size and its backlog (last received more than 7 days ago), at most
    /// once a minute (`None` between samples or while the mail DB isn't ready).
    pub fn inbox_sample(&self, db: &Db, now: i64) -> Result<Option<crate::appdb::activity::InboxSample>> {
        use std::sync::atomic::Ordering::SeqCst;
        let last = self.sampled_at.load(SeqCst);
        if last != 0 && now - last < SAMPLE_EVERY_SECS {
            return Ok(None);
        }
        let Some(version) = db.data_version()? else { return Ok(None) };
        let Some(snap) = db.snapshot_for(&View::Role { role: "inbox".into() }, version)? else { return Ok(None) };
        self.sampled_at.store(now, SeqCst);
        let cut = now - 7 * DAY;
        let backlog = (0..snap.len()).filter(|&i| snap.ts_at(i).is_some_and(|t| t < cut)).count() as i64;
        Ok(Some(crate::appdb::activity::InboxSample { inbox: snap.len() as i64, backlog }))
    }
}

/// `activity_bump`: one flush of the UI's activity ledger (fire-and-forget; counts only).
#[tauri::command]
pub async fn activity_bump(
    state: State<'_, AppState>,
    splits: State<'_, Arc<SplitEngine>>,
    focus: State<'_, Arc<Focus>>,
    bump: crate::appdb::activity::ActivityBump,
) -> CmdResult<()> {
    let db = state.db.clone();
    let splits = splits.inner().clone();
    let focus = focus.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let now = crate::appdb::now_unix();
        let sample = focus.inbox_sample(&db, now).unwrap_or(None);
        splits.appdb().activity_bump(&bump, sample, now).map_err(anyhow::Error::from)
    })
    .await
    .map_err(|e| CmdError::new("internal", e.to_string()))?
    .map_err(|e| CmdError::new("internal", format!("{e:#}")))
}

/// `activity_summary`: the last `days` days up to the local `today` (Your week, the end card).
#[tauri::command]
pub async fn activity_summary(splits: State<'_, Arc<SplitEngine>>, today: String, days: i64) -> CmdResult<crate::appdb::activity::ActivitySummary> {
    let splits = splits.inner().clone();
    tauri::async_runtime::spawn_blocking(move || splits.appdb().activity_summary(&today, days).map_err(anyhow::Error::from))
        .await
        .map_err(|e| CmdError::new("internal", e.to_string()))?
        .map_err(|e| CmdError::new("internal", format!("{e:#}")))
}

/// `activity_clear`: Settings' "Clear activity history".
#[tauri::command]
pub async fn activity_clear(splits: State<'_, Arc<SplitEngine>>) -> CmdResult<()> {
    let splits = splits.inner().clone();
    tauri::async_runtime::spawn_blocking(move || splits.appdb().activity_clear().map_err(anyhow::Error::from))
        .await
        .map_err(|e| CmdError::new("internal", e.to_string()))?
        .map_err(|e| CmdError::new("internal", format!("{e:#}")))
}
