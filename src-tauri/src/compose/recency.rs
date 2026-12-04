//! Recipient recency (CMP-5): which of a person's addresses you actually use.
//!
//! Per address (lower-cased): when you last sent to it (To / Cc / Bcc of a message with Sent
//! evidence), when it last wrote to you (From of a message that is not yours, not a draft, not
//! only in Spam / Trash), how often each happened recently (the newest `KEEP` dates of each, so
//! a 90-day count never drifts as time passes), and the two most recent conversations with it.
//!
//! Precomputed in the background, never per keystroke: one full read of the mail DB (read-only)
//! shortly after launch, then incremental passes over the message ids of `mail:changed`
//! (coalesced on one worker), and a full rebuild at most every `REBUILD_EVERY` to settle deletes.
//! Autocomplete takes the read lock for a few hash lookups.
//!
//! Ranking (`rank`): the exact address typed first; then real two-way use, where sending to an
//! address weighs about three times its writing to you, plus a small bonus (`PREFIX_BONUS`) when
//! the name or the address starts with what was typed; then the engine's `refs`. The bonus orders
//! addresses you barely use; it never lifts an unused one above the person you write to.

use std::collections::hash_map::DefaultHasher;
use std::collections::{HashMap, HashSet};
use std::hash::{Hash, Hasher};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use parking_lot::{Mutex, RwLock};
use rusqlite::{Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::db::Db;

/// Dates kept per address and direction (newest first): enough for "N in 90 days" to rank.
pub const KEEP: usize = 24;
/// Conversations kept per address.
pub const THREADS: usize = 2;
/// A full rebuild (deleted mail settles) at most this often, on the next change.
pub const REBUILD_EVERY: Duration = Duration::from_secs(30 * 60);
/// More changed ids than this in one pass: rebuild instead.
const BACKLOG_FULL: usize = 5000;
/// The first build waits this long after `start` (launch warm-up first).
const FIRST_BUILD_DELAY: Duration = Duration::from_secs(3);
const DAY: f64 = 86_400.0;
/// The exact address typed: always first.
const EXACT: f64 = 100.0;
/// The name or the address starts with what was typed (vs. a later word): a tie-break among
/// addresses with little or no use (sent to two days ago alone scores about 2.6).
pub const PREFIX_BONUS: f64 = 1.0;

/// One recent conversation with an address.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentThread {
    pub thread_id: String,
    pub subject: String,
    pub date: i64,
}

/// What autocomplete shows about an address. Unix seconds.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Recency {
    /// You last sent to it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_sent: Option<i64>,
    /// It last wrote to you.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_received: Option<i64>,
    /// Sends to it in the last 90 days (at most `KEEP`).
    pub sent90: u32,
    /// Messages from it in the last 90 days (at most `KEEP`).
    pub received90: u32,
    /// The most recent conversations with it, newest first (at most `THREADS`).
    pub threads: Vec<RecentThread>,
}

/// One autocomplete row.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContactHit {
    pub name: Option<String>,
    pub email: String,
    /// None until the index is built (the row shows no note).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recency: Option<Recency>,
}

/// Everything known about one address.
#[derive(Debug, Clone, Default)]
pub struct AddrUse {
    /// The display name last seen with it.
    pub name: Option<String>,
    name_at: i64,
    /// Dates you sent to it, newest first (at most `KEEP`).
    pub sent: Vec<i64>,
    /// Dates it wrote to you, newest first (at most `KEEP`).
    pub received: Vec<i64>,
    pub sent_total: u32,
    pub received_total: u32,
    pub threads: Vec<RecentThread>,
}

fn push_date(v: &mut Vec<i64>, d: i64) {
    let i = v.partition_point(|&x| x > d);
    if i < KEEP {
        v.insert(i, d);
        v.truncate(KEEP);
    }
}

impl AddrUse {
    fn see_name(&mut self, name: Option<&str>, date: i64) {
        if let Some(n) = name.map(str::trim).filter(|n| !n.is_empty() && !n.contains('@'))
            && (self.name.is_none() || date >= self.name_at)
        {
            self.name = Some(n.to_string());
            self.name_at = date;
        }
    }

    fn see_thread(&mut self, thread_id: &str, subject: &str, date: i64) {
        if thread_id.is_empty() {
            return;
        }
        if let Some(t) = self.threads.iter_mut().find(|t| t.thread_id == thread_id) {
            if date > t.date {
                t.date = date;
                t.subject = subject.to_string();
            }
        } else {
            self.threads.push(RecentThread { thread_id: thread_id.to_string(), subject: subject.to_string(), date });
        }
        self.threads.sort_by_key(|t| std::cmp::Reverse(t.date));
        self.threads.truncate(THREADS);
    }

    pub fn last_sent(&self) -> Option<i64> {
        self.sent.first().copied()
    }
    pub fn last_received(&self) -> Option<i64> {
        self.received.first().copied()
    }

    pub fn recency(&self, now: i64) -> Recency {
        let since = now - 90 * 86_400;
        Recency {
            last_sent: self.last_sent(),
            last_received: self.last_received(),
            sent90: self.sent.iter().filter(|&&d| d >= since).count() as u32,
            received90: self.received.iter().filter(|&&d| d >= since).count() as u32,
            threads: self.threads.clone(),
        }
    }

    /// Real use, 0 for none (below 10). Sending weighs most: an address you write to is the one
    /// you use.
    pub fn use_score(&self, now: i64) -> f64 {
        let fresh = |d: Option<i64>| d.map_or(0.0, |d| 1.0 / (1.0 + ((now - d).max(0) as f64 / DAY) / 14.0));
        let r = self.recency(now);
        3.0 * fresh(self.last_sent()) + fresh(self.last_received()) + 0.8 * (1.0 + r.sent90 as f64).ln() + 0.3 * (1.0 + r.received90 as f64).ln() + 0.2 * (1.0 + self.sent_total.min(5000) as f64).ln()
    }
}

/// The built index: address → use, plus what was counted (for incremental passes).
#[derive(Debug, Default)]
pub struct Index {
    pub map: HashMap<String, AddrUse>,
    /// Hashes of counted message ids and RFC Message-IDs (one send stored twice counts once).
    counted: HashSet<u64>,
    /// Addresses you have sent to, with their search key ("name email", lower-case): the
    /// candidates autocomplete adds when the contact list ranks them too low to be fetched.
    pub sent_keys: Vec<(String, String)>,
    /// Your addresses at build time.
    pub me: HashSet<String>,
    pub built: bool,
}

fn h(s: &str) -> u64 {
    let mut x = DefaultHasher::new();
    s.hash(&mut x);
    x.finish()
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct C {
    name: Option<String>,
    email: Option<String>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct Msg {
    from: Vec<C>,
    to: Vec<C>,
    cc: Vec<C>,
    bcc: Vec<C>,
    draft: bool,
    labels: Vec<String>,
    folders: HashMap<String, serde::de::IgnoredAny>,
    #[serde(rename = "hMsgId")]
    h_msg_id: Option<String>,
}

fn lower(c: &C) -> Option<String> {
    c.email.as_deref().map(|e| e.trim().to_ascii_lowercase()).filter(|e| e.contains('@'))
}

/// Sent / Spam / Trash mailbox ids of every account.
#[derive(Default)]
pub struct Boxes {
    sent: HashSet<String>,
    junk: HashSet<String>,
}

pub fn boxes(conn: &Connection) -> rusqlite::Result<Boxes> {
    let mut st = conn.prepare_cached(
        "SELECT id, role FROM Folder WHERE role IN ('sent','spam','trash') UNION ALL SELECT id, role FROM Label WHERE role IN ('sent','spam','trash')",
    )?;
    let mut b = Boxes::default();
    for r in st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)))? {
        let (id, role) = r?;
        if role.as_deref() == Some("sent") {
            b.sent.insert(id);
        } else {
            b.junk.insert(id);
        }
    }
    Ok(b)
}

/// The search key of an address: "name email", lower-case.
pub fn key_of(name: Option<&str>, email: &str) -> String {
    format!("{} {}", name.unwrap_or("").to_lowercase(), email.to_lowercase())
}

impl Index {
    fn first_time(&mut self, id: &str, m: &Msg) -> bool {
        if !self.counted.insert(h(id)) {
            return false;
        }
        match m.h_msg_id.as_deref().map(str::trim).filter(|x| !x.is_empty()) {
            Some(x) => self.counted.insert(h(&format!("\u{1}{x}"))),
            None => true,
        }
    }

    /// Count one message. Returns whether it changed anything.
    fn add(&mut self, b: &Boxes, id: &str, thread_id: &str, subject: &str, date: i64, m: &Msg) -> bool {
        if m.draft || id.starts_with("deleted-") {
            return false;
        }
        let from = m.from.first().and_then(lower);
        let from_me = from.as_deref().is_some_and(|f| self.me.contains(f));
        // Sent evidence: the Gmail \Sent label or a copy in a Sent mailbox (a From of yours alone
        // is unauthenticated, see reading::trust).
        let sent = from_me && (m.labels.iter().any(|l| l == "\\Sent") || m.folders.keys().any(|f| b.sent.contains(f)));
        let junk = !m.folders.is_empty() && m.folders.keys().all(|f| b.junk.contains(f));
        if junk || (!sent && (from.is_none() || from_me)) {
            return false;
        }
        if !self.first_time(id, m) {
            return false;
        }
        if sent {
            let mut seen = HashSet::new();
            for c in m.to.iter().chain(&m.cc).chain(&m.bcc) {
                let Some(a) = lower(c) else { continue };
                if self.me.contains(&a) || !seen.insert(a.clone()) {
                    continue;
                }
                let u = self.map.entry(a.clone()).or_default();
                let first = u.sent_total == 0;
                push_date(&mut u.sent, date);
                u.sent_total += 1;
                u.see_name(c.name.as_deref(), date);
                u.see_thread(thread_id, subject, date);
                if first {
                    let k = key_of(u.name.as_deref(), &a);
                    self.sent_keys.push((k, a));
                }
            }
        } else if let Some(a) = from {
            let u = self.map.entry(a).or_default();
            push_date(&mut u.received, date);
            u.received_total += 1;
            u.see_name(m.from[0].name.as_deref(), date);
            u.see_thread(thread_id, subject, date);
        }
        true
    }
}

/// Full build over the mail DB (read-only, background thread).
pub fn build(conn: &Connection, me: &HashSet<String>) -> rusqlite::Result<Index> {
    let b = boxes(conn)?;
    let mut ix = Index { me: me.clone(), ..Default::default() };
    let mut st = conn.prepare("SELECT id, threadId, subject, date, data FROM Message WHERE draft = 0")?;
    let mut rows = st.query([])?;
    while let Some(r) = rows.next()? {
        let id: String = r.get(0)?;
        if id.starts_with("deleted-") {
            continue;
        }
        let data: Option<String> = r.get(4)?;
        let Some(m) = data.as_deref().and_then(|d| serde_json::from_str::<Msg>(d).ok()) else { continue };
        let thread: Option<String> = r.get(1)?;
        let subject: Option<String> = r.get(2)?;
        let date: Option<i64> = r.get(3)?;
        ix.add(&b, &id, thread.as_deref().unwrap_or(""), subject.as_deref().unwrap_or(""), date.unwrap_or(0), &m);
    }
    // Keys carry the newest name.
    for (k, a) in ix.sent_keys.iter_mut() {
        if let Some(u) = ix.map.get(a.as_str()) {
            *k = key_of(u.name.as_deref(), a);
        }
    }
    ix.built = true;
    Ok(ix)
}

/// Read the changed messages not counted yet (no lock held). The caller applies them.
/// A changed message: (id, thread id, subject, date, data).
type Changed = (String, String, String, i64, Msg);

fn read_changed(conn: &Connection, ids: &[String]) -> rusqlite::Result<(Boxes, Vec<Changed>)> {
    let b = boxes(conn)?;
    let mut st = conn.prepare_cached("SELECT threadId, subject, date, data, draft FROM Message WHERE id = ?1")?;
    let mut out = Vec::new();
    for id in ids {
        if id.starts_with("deleted-") {
            continue;
        }
        let row = st
            .query_row([id], |r| {
                Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<String>>(1)?, r.get::<_, Option<i64>>(2)?, r.get::<_, Option<String>>(3)?, r.get::<_, Option<i64>>(4)?))
            })
            .optional()?;
        let Some((t, s, d, data, draft)) = row else { continue };
        if draft.unwrap_or(0) != 0 {
            continue;
        }
        let Some(m) = data.as_deref().and_then(|x| serde_json::from_str::<Msg>(x).ok()) else { continue };
        out.push((id.clone(), t.unwrap_or_default(), s.unwrap_or_default(), d.unwrap_or(0), m));
    }
    Ok((b, out))
}

// ---- ranking ----------------------------------------------------------------------------------

/// Does every word of `q` start a word of `key` (words split at space . @ - _ +)?
pub fn words_match(key: &str, q: &str) -> bool {
    q.split_whitespace().all(|w| {
        let mut from = 0;
        while let Some(i) = key[from..].find(w) {
            let at = from + i;
            if at == 0 || key[..at].ends_with([' ', '.', '@', '-', '_', '+']) {
                return true;
            }
            from = at + key[at..].chars().next().map_or(1, char::len_utf8);
        }
        false
    })
}

/// 3: the exact address; 2: the name or the address starts with what was typed; 1: otherwise.
pub fn tier(name: Option<&str>, email: &str, q: &str) -> u8 {
    let q = q.trim().to_lowercase();
    let e = email.to_lowercase();
    if e == q {
        3
    } else if e.starts_with(&q) || name.is_some_and(|n| n.trim().to_lowercase().starts_with(&q)) {
        2
    } else {
        1
    }
}

/// A candidate from the contact list (`refs` = the engine's saturating count, position = its order).
pub struct Candidate {
    pub name: Option<String>,
    pub email: String,
    pub refs: i64,
}

/// Merge contact-list candidates with addresses you sent to that match `q`, rank, cut to `limit`.
pub fn rank(ix: Option<&Index>, cands: Vec<Candidate>, q: &str, limit: usize, now: i64) -> Vec<ContactHit> {
    let ql = q.trim().to_lowercase();
    let mut seen: HashSet<String> = HashSet::new();
    let mut rows: Vec<Candidate> = cands.into_iter().filter(|c| seen.insert(c.email.to_lowercase())).collect();
    if let Some(ix) = ix.filter(|_| !ql.is_empty()) {
        // Addresses you write to that the contact list did not return (ranked too low to fetch).
        let mut extra: Vec<(f64, &String)> = ix
            .sent_keys
            .iter()
            .filter(|(k, a)| !seen.contains(a.as_str()) && words_match(k, &ql))
            .filter_map(|(_, a)| ix.map.get(a).map(|u| (u.use_score(now), a)))
            .collect();
        extra.sort_by(|a, b| b.0.total_cmp(&a.0));
        for (_, a) in extra.into_iter().take(limit.max(1) * 2) {
            if seen.insert(a.clone()) {
                rows.push(Candidate { name: None, email: a.clone(), refs: 0 });
            }
        }
    }
    let built = ix.is_some_and(|ix| ix.built);
    let mut all: Vec<(f64, usize, ContactHit)> = rows
        .into_iter()
        .enumerate()
        .map(|(pos, c)| {
            let u = ix.and_then(|ix| ix.map.get(&c.email.to_lowercase()));
            let name = c.name.or_else(|| u.and_then(|u| u.name.clone()));
            let bonus = match tier(name.as_deref(), &c.email, &ql) {
                3 => EXACT,
                2 => PREFIX_BONUS,
                _ => 0.0,
            };
            let score = bonus + u.map_or(0.0, |u| u.use_score(now)) + 0.05 * (1.0 + c.refs.max(0) as f64).ln();
            let recency = built.then(|| u.map(|u| u.recency(now)).unwrap_or_default());
            (score, pos, ContactHit { name, email: c.email, recency })
        })
        .collect();
    all.sort_by(|a, b| b.0.total_cmp(&a.0).then(a.1.cmp(&b.1)));
    all.into_iter().take(limit).map(|x| x.2).collect()
}

// ---- the background index -----------------------------------------------------------------------

type MeFn = Arc<dyn Fn() -> HashSet<String> + Send + Sync>;

#[derive(Default)]
struct Pending {
    ids: Vec<String>,
    full: bool,
}

/// The shared index and its coalescing worker.
pub struct RecencyIndex {
    db: Arc<Db>,
    me: MeFn,
    ix: RwLock<Arc<Index>>,
    pending: Mutex<Pending>,
    busy: AtomicBool,
    started: AtomicBool,
    /// The launch delay is over: changes run the worker (before, they only queue).
    ready: AtomicBool,
    last_full: Mutex<Option<Instant>>,
}

impl RecencyIndex {
    pub fn new(db: Arc<Db>, me: MeFn) -> Arc<Self> {
        Arc::new(Self {
            db,
            me,
            ix: RwLock::new(Arc::new(Index::default())),
            pending: Mutex::new(Pending::default()),
            busy: AtomicBool::new(false),
            started: AtomicBool::new(false),
            ready: AtomicBool::new(false),
            last_full: Mutex::new(None),
        })
    }

    /// The current snapshot (a pointer clone).
    pub fn snapshot(&self) -> Arc<Index> {
        self.ix.read().clone()
    }

    /// Schedule the first full build (after the launch warm-up).
    pub fn start(self: &Arc<Self>) {
        if self.started.swap(true, Ordering::AcqRel) {
            return;
        }
        self.pending.lock().full = true;
        let me = self.clone();
        let _ = std::thread::Builder::new().name("recipient-recency".into()).spawn(move || {
            std::thread::sleep(FIRST_BUILD_DELAY);
            me.ready.store(true, Ordering::Release);
            me.kick();
        });
    }

    /// Forget everything now and rebuild from the mail DB (an account was removed: none of its
    /// addresses or conversations may be suggested meanwhile). Until the rebuild lands,
    /// autocomplete ranks without recency.
    pub fn invalidate(self: &Arc<Self>) {
        *self.ix.write() = Arc::new(Index::default());
        self.pending.lock().full = true;
        if self.ready.load(Ordering::Acquire) {
            self.kick();
        }
    }

    /// `mail:changed`: its message ids and classes. Messages changed with no ids (an account's
    /// rows were deleted, see `Supervisor::announce_removed`) rebuild the index.
    pub fn changed(self: &Arc<Self>, ids: &[String], classes: &[String]) {
        if !self.started.load(Ordering::Acquire) {
            return;
        }
        let wholesale = ids.is_empty() && classes.iter().any(|c| c == "Message");
        if ids.is_empty() && !wholesale {
            return;
        }
        {
            let mut p = self.pending.lock();
            p.ids.extend(ids.iter().cloned());
            p.full |= wholesale;
            let stale = self.last_full.lock().is_some_and(|t| t.elapsed() >= REBUILD_EVERY);
            if p.ids.len() > BACKLOG_FULL || stale || !self.ix.read().built {
                p.full = true;
            }
        }
        // During the launch delay changes only queue (the first build reads them anyway).
        if self.ready.load(Ordering::Acquire) {
            self.kick();
        }
    }

    fn kick(self: &Arc<Self>) {
        if self.busy.swap(true, Ordering::AcqRel) {
            return;
        }
        let me = self.clone();
        let spawned = std::thread::Builder::new().name("recipient-recency".into()).spawn(move || {
            loop {
                let p = std::mem::take(&mut *me.pending.lock());
                if p.ids.is_empty() && !p.full {
                    me.busy.store(false, Ordering::Release);
                    let more = {
                        let p = me.pending.lock();
                        !p.ids.is_empty() || p.full
                    };
                    if !more || me.busy.swap(true, Ordering::AcqRel) {
                        return;
                    }
                    continue;
                }
                // Ids that arrived during a build may predate its read: they are applied after it
                // (counted ids are skipped).
                if p.full
                    && let Err(e) = me.build_now()
                {
                    log::debug!("compose: recipient recency build: {e:#}");
                }
                if !p.ids.is_empty()
                    && let Err(e) = me.apply(&p.ids)
                {
                    log::debug!("compose: recipient recency update: {e:#}");
                }
            }
        });
        if spawned.is_err() {
            self.busy.store(false, Ordering::Release);
        }
    }

    /// Full build now, on this thread (the worker; tests).
    pub fn build_now(&self) -> anyhow::Result<()> {
        let started = Instant::now();
        let me = (self.me)();
        // No mail DB yet: the next mail:changed schedules a build.
        if let Some(ix) = self.db.with_conn(|c| Ok(build(c, &me)?))? {
            log::info!("compose: recipient recency: {} addresses in {:.0} ms", ix.map.len(), started.elapsed().as_secs_f64() * 1e3);
            *self.ix.write() = Arc::new(ix);
            *self.last_full.lock() = Some(Instant::now());
        }
        Ok(())
    }

    /// Incremental pass over changed message ids (copy-on-write of the snapshot). When your
    /// addresses changed since the build (an account or send-as identity added or removed), a
    /// full rebuild instead: sends are told from receipts by them.
    pub fn apply(&self, ids: &[String]) -> anyhow::Result<()> {
        let fresh: Vec<String> = {
            // Dropped before the write below (a held snapshot makes the update copy the index).
            let cur = self.snapshot();
            if !cur.built {
                return Ok(());
            }
            if (self.me)() != cur.me {
                drop(cur);
                return self.build_now();
            }
            ids.iter().filter(|id| !cur.counted.contains(&h(id))).cloned().collect()
        };
        if fresh.is_empty() {
            return Ok(());
        }
        let Some((b, msgs)) = self.db.with_conn(|c| Ok(read_changed(c, &fresh)?))? else { return Ok(()) };
        if msgs.is_empty() {
            return Ok(());
        }
        let mut w = self.ix.write();
        let ix = make_mut(&mut w);
        for (id, t, s, d, m) in &msgs {
            ix.add(&b, id, t, s, *d, m);
        }
        Ok(())
    }
}

/// `Arc::make_mut` for `Index` (not `Clone` on purpose: a copy is made only when a search still
/// holds the old snapshot while an update lands).
fn make_mut(this: &mut Arc<Index>) -> &mut Index {
    if Arc::get_mut(this).is_none() {
        let old: &Index = this;
        *this = Arc::new(Index { map: old.map.clone(), counted: old.counted.clone(), sent_keys: old.sent_keys.clone(), me: old.me.clone(), built: old.built });
    }
    Arc::get_mut(this).expect("unique")
}

#[cfg(test)]
#[path = "recency_tests.rs"]
mod tests;
