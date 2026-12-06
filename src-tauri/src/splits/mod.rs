//! Split inbox (PRD §5.6 SPL-1..5). Design: docs/m1-design.md "Splits".
//!
//! * Splits are stored in appdb (`splits` table, ordered, rules JSON = [`rules::Rule`]).
//!   "Other" is implicit (id [`OTHER_ID`]) and always last.
//! * Membership is computed for every inbox thread in one pass per (`data_version`, config):
//!   the unified inbox order snapshot from `db` is walked, each thread's cached feature row
//!   ([`features::Store`]) is tested against the splits in order and lands in the first match
//!   (SPL-3). Each split becomes an ordinary `db` order snapshot, so
//!   `threads_pages(View::Split{id}, …)` pages exactly like any other view.
//! * The engine is registered with `Db::set_split_source`; it caches one [`Membership`].

pub mod commands;
pub mod features;
pub mod rules;
#[cfg(test)]
mod tests;

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Instant;

use anyhow::{Context, Result, anyhow};
use parking_lot::Mutex;
use serde::Serialize;

use crate::appdb::AppDb;
use crate::db::queries::{self, Snapshot};
use crate::db::{Db, SplitSource};
use crate::types::{ThreadRow, View};
use features::{NONE, Store};
use rules::{AiLabels, Compiled, Ctx, Rule};

/// Most threads outside the inbox whose features one focus queue reads.
pub const FOCUS_FEATURE_READ_MAX: usize = 3000;

/// What the focus order needs from a thread's split features.
#[derive(Debug, Clone, PartialEq)]
pub struct FocusFeat {
    /// Not automated: no list headers, no "X via Y" sender, a sender that isn't a no-reply /
    /// bulk address.
    pub person: bool,
    /// Someone else sent it with one of the user's addresses in To.
    pub direct: bool,
    /// `Thread.lastMessageReceivedTimestamp` / `lastMessageSentTimestamp`.
    pub lmrt: i64,
    pub lmst: i64,
    pub unread: bool,
    /// The user has written to one of its senders (set by `focus_features_with` only).
    pub known: bool,
    /// Lower-cased senders other than the user (empty from `focus_features_with`).
    pub senders: Vec<String>,
    /// The latest sender who is not the user (lower-cased), for sender batches.
    pub primary: Option<String>,
}

pub const OTHER_ID: &str = "other";
pub const OTHER_NAME: &str = "Other";
/// appdb setting: JSON array of internal domains (PRD §14, SET-1).
pub const SETTING_INTERNAL_DOMAINS: &str = "internalDomains";
/// appdb setting: true once the SPL-5 defaults were created (deleting them all sticks).
pub const SETTING_DEFAULTS_SEEDED: &str = "splits.defaultsSeeded";
const PREVIEW_SAMPLE: usize = 20;
/// Persist the feature cache after a full build or a refresh that re-read this many threads.
const PERSIST_AFTER_REREAD: usize = 500;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SplitSummary {
    pub id: String,
    pub name: String,
    pub unread: u32,
    pub total: u32,
    /// The stored rule (null for "Other" and for rules that failed to parse).
    pub rules: Option<serde_json::Value>,
    /// Set when the stored rules JSON does not parse; such a split matches nothing.
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SplitPreview {
    pub count: u32,
    pub sample: Vec<ThreadRow>,
}

#[derive(Debug, Clone, PartialEq)]
struct SplitDef {
    id: String,
    name: String,
    raw: serde_json::Value,
    rule: Result<Rule, String>,
}

/// Everything membership depends on besides the mail DB.
#[derive(Debug, Clone, PartialEq)]
struct Config {
    splits: Vec<SplitDef>,
    internal: Vec<String>,
    me: Vec<String>,
    /// SPL-6: generation of the AI labels (a change re-evaluates only).
    ai_gen: u64,
}

struct SplitOut {
    id: String,
    snap: Arc<Snapshot>,
    unread: u32,
}

pub struct Membership {
    pub version: i64,
    config: Config,
    inbox: Arc<Snapshot>,
    /// Feature slot per inbox position (for previews).
    order: Vec<u32>,
    splits: Vec<SplitOut>,
    /// Timings of the computation that produced this (ms): refresh, evaluate, total.
    pub timings: (f64, f64, f64),
}

type MeFn = dyn Fn() -> Vec<String> + Send + Sync;

pub struct SplitEngine {
    appdb: Arc<AppDb>,
    me: Box<MeFn>,
    /// Where the feature cache is persisted between launches (None: memory only).
    cache_path: Option<PathBuf>,
    store: Mutex<Store>,
    cached: Mutex<Option<Arc<Membership>>>,
    /// SPL-6 classifications, pushed by the automatic AI queue.
    ai: Mutex<Arc<AiLabels>>,
    /// Inbox head sizes for a split's first page (B1): first try, largest try.
    head: (usize, usize),
    /// Most new threads one focus queue reads ([`FOCUS_FEATURE_READ_MAX`]; smaller in tests).
    focus_read_max: usize,
}

fn inbox_view() -> View {
    View::Role { role: "inbox".into() }
}

fn ms(t: Instant) -> f64 {
    t.elapsed().as_secs_f64() * 1000.0
}

impl SplitEngine {
    /// `me` returns the user's addresses (accounts + identities); called once per request.
    pub fn new(appdb: Arc<AppDb>, me: Box<MeFn>) -> Self {
        Self {
            appdb,
            me,
            cache_path: None,
            store: Mutex::new(Store::default()),
            cached: Mutex::new(None),
            ai: Mutex::new(Arc::new(AiLabels::default())),
            head: (HEAD_MIN, HEAD_MAX),
            focus_read_max: FOCUS_FEATURE_READ_MAX,
        }
    }

    /// A smaller focus read cap, so the small fixture exercises a view past it (tests).
    #[cfg(test)]
    pub fn with_focus_read_max(mut self, n: usize) -> Self {
        self.focus_read_max = n;
        self
    }

    /// Smaller inbox heads, so the small fixture exercises a partial head (tests).
    #[cfg(test)]
    pub fn with_head(mut self, min: usize, max: usize) -> Self {
        self.head = (min, max);
        self
    }

    /// Persist the per-thread feature cache at `path` (loaded on the first computation).
    pub fn with_cache_path(mut self, path: PathBuf) -> Self {
        self.cache_path = Some(path);
        self
    }

    /// The user's addresses: account emails plus every appdb identity.
    pub fn me_from(accounts: Arc<crate::accounts::AccountStore>, appdb: Arc<AppDb>) -> Box<MeFn> {
        Box::new(move || {
            let mut v: Vec<String> = accounts.list().into_iter().map(|a| a.email).collect();
            if let Ok(ids) = appdb.identity_list(None) {
                v.extend(ids.into_iter().map(|i| i.email));
            }
            v
        })
    }

    pub fn appdb(&self) -> &AppDb {
        &self.appdb
    }

    pub fn appdb_arc(&self) -> Arc<AppDb> {
        self.appdb.clone()
    }

    /// The user's addresses now (accounts and identities).
    pub fn me_now(&self) -> Vec<String> {
        (self.me)()
    }

    /// SPL-6: replace the AI classifications (thread id → category id or `"none"`). Returns
    /// false (and changes nothing) when they are the same as before.
    pub fn set_ai_labels(&self, by_thread: HashMap<String, String>) -> bool {
        let mut g = self.ai.lock();
        if g.by_thread == by_thread {
            return false;
        }
        *g = Arc::new(AiLabels { generation: g.generation + 1, by_thread });
        true
    }

    pub fn ai_labels(&self) -> Arc<AiLabels> {
        self.ai.lock().clone()
    }

    /// Focus order (docs/delight-and-focus.md §3.3): per row of `snap` (an id-mode snapshot of
    /// any view), whether a person wrote it, whether it was addressed To the user, its senders
    /// and its latest outside sender, from the same cached feature rows the splits use.
    ///
    /// Never all-or-nothing: every id the **last** membership covers takes its slot from it, even
    /// when that membership is older than the current data version (an engine delta bumps the
    /// version before the splits refresh). Those slots are version-checked against the Thread
    /// table in one pass, and only new or changed threads are re-read; ids no membership
    /// covers (a label, the pile's few) are read up to the focus read cap. Past the cap they
    /// get `None` (the caller reports `partial`). `None` while the mail DB isn't ready; a row
    /// without a Thread is `None`.
    pub fn focus_features(&self, db: &Db, snap: &Snapshot) -> Result<Option<Vec<Option<FocusFeat>>>> {
        self.focus_features_with(db, snap, None)
    }

    /// [`Self::focus_features`] for a focus capture: with `known` (is this sender someone the
    /// user wrote to?) each row says `known` itself and carries no sender list, and only
    /// automated rows carry `primary` (the hot path allocates no strings per person row).
    pub fn focus_features_with(&self, db: &Db, snap: &Snapshot, known: Option<&dyn Fn(&str) -> bool>) -> Result<Option<Vec<Option<FocusFeat>>>> {
        let me: Vec<String> = (self.me)();
        let version = db.data_version()?;
        let last = self.cached.lock().clone();
        let mut store = self.store.lock();
        if store.is_empty()
            && let Some(p) = &self.cache_path
        {
            let mut norm: Vec<String> = me.iter().map(|m| m.trim().to_lowercase()).collect();
            norm.sort();
            norm.dedup();
            if let Some(loaded) = Store::load(p, &norm) {
                *store = loaded;
            }
        }
        let n = snap.len();
        let mut slots = vec![NONE; n];
        // Positions the last membership covers (`fresh`: at the current version, so its slots
        // need no check) and positions it does not.
        let mut covered: Vec<u32> = Vec::new();
        let mut missing: Vec<u32> = Vec::new();
        let mut fresh = false;
        // Membership slots are only valid for the store they were computed with (a change of
        // addresses resets it on the next refresh).
        match last.as_ref().filter(|_| store.me_matches(&me)) {
            Some(m) => {
                fresh = Some(m.version) == version;
                let at: HashMap<&str, u32> =
                    (0..m.inbox.len()).filter_map(|i| m.inbox.id_at(i).map(|id| (id, m.order[i]))).collect();
                for (i, slot) in slots.iter_mut().enumerate() {
                    match snap.id_at(i).and_then(|id| at.get(id)) {
                        Some(&s) if s != NONE => {
                            *slot = s;
                            covered.push(i as u32);
                        }
                        _ => missing.push(i as u32),
                    }
                }
            }
            None => missing = (0..n as u32).collect(),
        }
        // A stale membership: version-check its slots (one pass by rowid), re-read the changed.
        if !fresh && !covered.is_empty() {
            let sub = snap.subset(&covered, snap.version);
            let Some(order) = db.with_conn(|c| store.refresh_head(c, &sub, &me))? else { return Ok(None) };
            for (k, &p) in covered.iter().enumerate() {
                slots[p as usize] = order.get(k).copied().unwrap_or(NONE);
            }
        }
        // Rows outside the inbox: read their features, but never grow the shared store by a
        // whole large view (it would hold the splits' lock for the read and force a full
        // re-read at the next membership). Past the cap they get no feature signals.
        if !missing.is_empty() && missing.len() <= self.focus_read_max {
            let sub = snap.subset(&missing, snap.version);
            let Some(order) = db.with_conn(|c| store.refresh_head(c, &sub, &me))? else { return Ok(None) };
            for (k, &p) in missing.iter().enumerate() {
                slots[p as usize] = order.get(k).copied().unwrap_or(NONE);
            }
        }
        Ok(Some(
            slots
                .iter()
                .map(|&slot| {
                    (slot != NONE).then(|| {
                        let f = store.feat(slot);
                        let person = !f.list_header
                            && !f.list_name
                            && (f.senders.is_empty() || f.senders.iter().any(|&a| !store.addr_is_bulk(a)));
                        match known {
                            Some(k) => FocusFeat {
                                person,
                                direct: f.direct,
                                lmrt: f.lmrt,
                                lmst: f.lmst,
                                unread: f.unread,
                                known: f.senders.iter().any(|&a| k(store.addr(a).0)),
                                senders: Vec::new(),
                                primary: if person { None } else { f.primary.map(|a| store.addr(a).0.to_string()) },
                            },
                            None => FocusFeat {
                                person,
                                direct: f.direct,
                                lmrt: f.lmrt,
                                lmst: f.lmst,
                                unread: f.unread,
                                known: false,
                                senders: f.senders.iter().map(|&a| store.addr(a).0.to_string()).collect(),
                                primary: f.primary.map(|a| store.addr(a).0.to_string()),
                            },
                        }
                    })
                })
                .collect(),
        ))
    }

    /// SPL-5: create Important / Team / News once, on the first run with no splits.
    fn ensure_defaults(&self) -> Result<()> {
        if self.appdb.setting_get::<bool>(SETTING_DEFAULTS_SEEDED)?.unwrap_or(false) {
            return Ok(());
        }
        if self.appdb.split_list()?.is_empty() {
            let now = crate::appdb::now_unix();
            for (name, rule) in rules::default_splits() {
                self.appdb.split_create(name, &serde_json::to_value(&rule)?, now)?;
            }
        }
        self.appdb.setting_set(SETTING_DEFAULTS_SEEDED, &true)?;
        Ok(())
    }

    pub fn internal_domains(&self) -> Result<Vec<String>> {
        Ok(self
            .appdb
            .setting_get::<Vec<String>>(SETTING_INTERNAL_DOMAINS)?
            .unwrap_or_else(|| rules::DEFAULT_INTERNAL_DOMAINS.iter().map(|s| s.to_string()).collect()))
    }

    fn config(&self) -> Result<Config> {
        self.ensure_defaults()?;
        let splits = self
            .appdb
            .split_list()?
            .into_iter()
            .map(|s| SplitDef {
                rule: Rule::from_json(&s.rules).map_err(|e| e.to_string()),
                id: s.id,
                name: s.name,
                raw: s.rules,
            })
            .collect();
        let mut me: Vec<String> = (self.me)().into_iter().map(|m| m.trim().to_lowercase()).collect();
        me.sort();
        me.dedup();
        let ai_gen = self.ai.lock().generation;
        Ok(Config { splits, internal: self.internal_domains()?, me, ai_gen })
    }

    /// Membership at `version` (current config). `None` while the mail DB isn't ready.
    pub fn membership(&self, db: &Db, version: i64) -> Result<Option<Arc<Membership>>> {
        let config = self.config()?;
        let mut store = self.store.lock(); // serialises recomputes
        if let Some(m) = self.cached.lock().as_ref()
            && m.version == version
            && m.config == config
        {
            return Ok(Some(m.clone()));
        }
        let t0 = Instant::now();
        // Same data_version and identities (e.g. a rule edit): only re-evaluate.
        let reuse = self
            .cached
            .lock()
            .as_ref()
            .filter(|m| m.version == version && m.config.me == config.me)
            .map(|m| (m.inbox.clone(), m.order.clone()));
        let (inbox, order) = match reuse {
            Some(x) => x,
            None => {
                let Some(inbox) = db.snapshot_for(&inbox_view(), version)? else { return Ok(None) };
                if store.is_empty()
                    && let Some(p) = &self.cache_path
                    && let Some(loaded) = Store::load(p, &config.me)
                {
                    *store = loaded;
                }
                let Some(order) = db.with_conn(|c| store.refresh(c, &inbox, &config.me))? else { return Ok(None) };
                let (reread, total) = store.last_reread;
                if reread > 0
                    && (reread >= PERSIST_AFTER_REREAD || reread == total)
                    && let Some(p) = &self.cache_path
                    && let Err(e) = store.save(p)
                {
                    log::warn!("splits: saving feature cache {}: {e:#}", p.display());
                }
                (inbox, order)
            }
        };
        let t1 = ms(t0);
        let t2 = Instant::now();
        let ai = self.ai_labels();
        let mut m = evaluate(&store, inbox, order, config, version, &ai);
        m.timings = (t1, ms(t2), ms(t0));
        log::debug!(
            "splits: version {version}: {} inbox threads, {} re-read; refresh {:.1} ms, evaluate {:.1} ms",
            m.inbox.len(),
            store.last_reread.0,
            t1,
            m.timings.1
        );
        let m = Arc::new(m);
        *self.cached.lock() = Some(m.clone());
        Ok(Some(m))
    }

    fn current(&self, db: &Db) -> Result<Option<Arc<Membership>>> {
        match db.data_version()? {
            Some(v) => self.membership(db, v),
            None => Ok(None),
        }
    }

    /// NAV-7 (reading::notify): (split id, split name) of each given thread that is in the
    /// inbox now. "Other" is `("other", "Other")`.
    pub fn splits_of(&self, db: &Db, thread_ids: &HashSet<String>) -> Result<HashMap<String, (String, String)>> {
        let mut out = HashMap::new();
        let Some(m) = self.current(db)? else { return Ok(out) };
        for s in &m.splits {
            let name = m.config.splits.iter().find(|d| d.id == s.id).map(|d| d.name.clone()).unwrap_or_else(|| "Other".into());
            for i in 0..s.snap.len() {
                if let Some(id) = s.snap.id_at(i)
                    && thread_ids.contains(id)
                {
                    out.insert(id.to_string(), (s.id.clone(), name.clone()));
                }
            }
        }
        Ok(out)
    }

    /// Stored splits in order plus "Other", without counts (unread/total 0): reads only the
    /// app DB, never membership. Launch (B4) decides its start view from this.
    pub fn defs(&self) -> Result<Vec<SplitSummary>> {
        let config = self.config()?;
        let mut out: Vec<SplitSummary> = config
            .splits
            .iter()
            .map(|s| SplitSummary {
                id: s.id.clone(),
                name: s.name.clone(),
                unread: 0,
                total: 0,
                rules: Some(s.raw.clone()),
                error: s.rule.as_ref().err().cloned(),
            })
            .collect();
        out.push(SplitSummary { id: OTHER_ID.into(), name: OTHER_NAME.into(), unread: 0, total: 0, rules: None, error: None });
        Ok(out)
    }

    /// Stored splits in order plus "Other", with per-split unread/total.
    pub fn list(&self, db: &Db) -> Result<Vec<SplitSummary>> {
        let m = self.current(db)?;
        let config = match &m {
            Some(m) => m.config.clone(),
            None => self.config()?,
        };
        let count = |id: &str| -> (u32, u32) {
            m.as_ref()
                .and_then(|m| m.splits.iter().find(|s| s.id == id))
                .map(|s| (s.unread, s.snap.len() as u32))
                .unwrap_or((0, 0))
        };
        let mut out: Vec<SplitSummary> = config
            .splits
            .iter()
            .map(|s| {
                let (unread, total) = count(&s.id);
                SplitSummary {
                    id: s.id.clone(),
                    name: s.name.clone(),
                    unread,
                    total,
                    rules: Some(s.raw.clone()),
                    error: s.rule.as_ref().err().cloned(),
                }
            })
            .collect();
        let (unread, total) = count(OTHER_ID);
        out.push(SplitSummary { id: OTHER_ID.into(), name: OTHER_NAME.into(), unread, total, rules: None, error: None });
        Ok(out)
    }

    /// How many inbox threads `rules` matches on its own (ignoring earlier splits), plus the
    /// newest few, for the settings editor.
    pub fn preview(&self, db: &Db, rules: &serde_json::Value) -> Result<SplitPreview> {
        let rule = Rule::from_json(rules).map_err(|e| anyhow!("invalid rules: {e}"))?;
        let Some(m) = self.current(db)? else { return Ok(SplitPreview { count: 0, sample: Vec::new() }) };
        let ai = self.ai_labels();
        let store = self.store.lock();
        let c = rules::compile(&rule, &store, &Ctx { internal_domains: &m.config.internal, ai: Some(&ai) });
        // SPL-6: a rule with an AI condition never takes an unclassified thread.
        let classified = rule.uses_ai().then(|| ai.classified(&store));
        let mut hits: Vec<u32> = Vec::new();
        for (pos, &slot) in m.order.iter().enumerate() {
            if slot == NONE {
                continue;
            }
            let f = store.feat(slot);
            if classified.as_ref().is_some_and(|c| !c.contains(&f.rowid)) {
                continue;
            }
            if c.eval(f, &store) {
                hits.push(pos as u32);
            }
        }
        drop(store);
        let sample_snap = m.inbox.subset(&hits[..hits.len().min(PREVIEW_SAMPLE)], m.version);
        let me = m.config.me.clone();
        let sample = db
            .with_conn(|c| {
                let (keys, ts) = sample_snap.page(0, sample_snap.len());
                queries::hydrate(c, keys, ts, &me)
            })?
            .unwrap_or_default();
        Ok(SplitPreview { count: hits.len() as u32, sample })
    }

    // ------------------------------------------------------------ CRUD (SPL-4)

    pub fn create(&self, name: &str, rules: &serde_json::Value) -> Result<SplitSummary> {
        validate(name, rules)?;
        self.ensure_defaults()?;
        let s = self.appdb.split_create(name.trim(), rules, crate::appdb::now_unix())?;
        Ok(SplitSummary { id: s.id, name: s.name, unread: 0, total: 0, rules: Some(s.rules), error: None })
    }

    pub fn update(&self, id: &str, name: &str, rules: &serde_json::Value) -> Result<SplitSummary> {
        validate(name, rules)?;
        let s = self.appdb.split_update(id, name.trim(), rules, crate::appdb::now_unix())?;
        Ok(SplitSummary { id: s.id, name: s.name, unread: 0, total: 0, rules: Some(s.rules), error: None })
    }

    pub fn delete(&self, id: &str) -> Result<()> {
        if id == OTHER_ID {
            return Err(anyhow!("the Other split cannot be deleted"));
        }
        Ok(self.appdb.split_delete(id)?)
    }

    /// `ids`: every stored split id in the new order ("other" may be included last; it is
    /// always last regardless).
    pub fn reorder(&self, ids: &[String]) -> Result<()> {
        let ids: Vec<String> = ids.iter().filter(|i| *i != OTHER_ID).cloned().collect();
        Ok(self.appdb.split_reorder(&ids, crate::appdb::now_unix())?)
    }
}

fn validate(name: &str, rules: &serde_json::Value) -> Result<()> {
    if name.trim().is_empty() {
        return Err(anyhow!("split name is empty"));
    }
    if name.trim().eq_ignore_ascii_case(OTHER_NAME) {
        return Err(anyhow!("\"Other\" is reserved"));
    }
    Rule::from_json(rules).context("invalid rules")?;
    Ok(())
}

/// First-match assignment of every inbox thread (SPL-3). A split whose rule has an AI
/// condition (SPL-6) is skipped for threads not classified yet, so they fall through.
fn evaluate(store: &Store, inbox: Arc<Snapshot>, order: Vec<u32>, config: Config, version: i64, ai: &AiLabels) -> Membership {
    let ctx = Ctx { internal_domains: &config.internal, ai: Some(ai) };
    let compiled: Vec<Option<(Compiled, bool)>> = config
        .splits
        .iter()
        .map(|s| s.rule.as_ref().ok().map(|r| (rules::compile(r, store, &ctx), r.uses_ai())))
        .collect();
    let classified = if compiled.iter().flatten().any(|(_, uses)| *uses) { ai.classified(store) } else { Default::default() };
    let k = compiled.len();
    let mut positions: Vec<Vec<u32>> = vec![Vec::new(); k + 1];
    let mut unread = vec![0u32; k + 1];
    for (pos, &slot) in order.iter().enumerate() {
        let (bucket, is_unread) = if slot == NONE {
            (k, false)
        } else {
            let f = store.feat(slot);
            let b = compiled
                .iter()
                .position(|c| c.as_ref().is_some_and(|(c, uses)| (!uses || classified.contains(&f.rowid)) && c.eval(f, store)))
                .unwrap_or(k);
            (b, f.unread)
        };
        positions[bucket].push(pos as u32);
        unread[bucket] += is_unread as u32;
    }
    let mut splits: Vec<SplitOut> = config
        .splits
        .iter()
        .zip(&positions)
        .zip(&unread)
        .map(|((s, p), u)| SplitOut {
            id: s.id.clone(),
            snap: Arc::new(inbox.subset(p, version)),
            unread: *u,
        })
        .collect();
    splits.push(SplitOut {
        id: OTHER_ID.into(),
        snap: Arc::new(inbox.subset(&positions[k], version)),
        unread: unread[k],
    });
    Membership { version, config, inbox, order, splits, timings: (0.0, 0.0, 0.0) }
}

/// Head of the inbox classified for a split's first page (B1): at least this many threads,
/// growing ×4 up to `HEAD_MAX` for sparse splits before giving up (full membership).
const HEAD_MIN: usize = 1000;
const HEAD_MAX: usize = 4000;

fn config_stamp(config: &Config) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    format!("{config:?}").hash(&mut h);
    // Kept under 2^53 so it survives a JS number, should it ever be parsed.
    h.finish() & ((1 << 52) - 1)
}

impl SplitEngine {
    fn split_of(m: &Membership, split_id: &str) -> Arc<Snapshot> {
        m.splits
            .iter()
            .find(|s| s.id == split_id)
            .map(|s| s.snap.clone())
            .unwrap_or_else(|| Arc::new(Snapshot::empty(m.version)))
    }
}

impl SplitSource for SplitEngine {
    fn split_state(&self, split_id: &str, version: i64) -> Result<(u64, Option<Arc<Snapshot>>)> {
        let config = self.config()?;
        let stamp = config_stamp(&config);
        let cached = self
            .cached
            .lock()
            .as_ref()
            .filter(|m| m.version == version && m.config == config)
            .map(|m| Self::split_of(m, split_id));
        Ok((stamp, cached))
    }

    fn split_head(&self, db: &Db, split_id: &str, version: i64, need: usize) -> Result<Option<queries::Prefix>> {
        let config = self.config()?;
        // A full computation is running: its result is what the caller waits for.
        let Some(mut store) = self.store.try_lock() else { return Ok(None) };
        if store.is_empty()
            && let Some(p) = &self.cache_path
            && let Some(loaded) = Store::load(p, &config.me)
        {
            *store = loaded;
        }
        let ai = self.ai_labels();
        let (head_min, head_max) = self.head;
        let mut head = need.saturating_mul(8).max(head_min);
        // The last full membership with this configuration (any version) tells how dense the
        // split is: when even the largest head would not hold `need` of its threads, go
        // straight to full membership instead of paying for head reads that will give up,
        // and otherwise start at the head size it predicts. Its count is also the
        // provisional total (off by the commits since, not by an extrapolation).
        let prev = self
            .cached
            .lock()
            .as_ref()
            .filter(|m| m.config == config)
            .map(|m| (Self::split_of(m, split_id).len(), m.inbox.len()));
        if let Some((k, n)) = prev
            && n > head_max
        {
            let predicted = if k == 0 { usize::MAX } else { (need * n / k).saturating_mul(5) / 4 };
            if predicted > head_max {
                return Ok(None);
            }
            head = head.max(predicted).min(head_max);
        }
        loop {
            let Some(prefix) = db.fast_prefix(&inbox_view(), version, head)? else { return Ok(None) };
            let Some(order) = db.with_conn(|c| store.refresh_head(c, &prefix.snap, &config.me))? else { return Ok(None) };
            let inbox_len = prefix.snap.len();
            let m = evaluate(&store, Arc::new(prefix.snap), order, config.clone(), version, &ai);
            let snap = Self::split_of(&m, split_id);
            drop(m);
            let snap = Arc::try_unwrap(snap).unwrap_or_else(|a| {
                let all: Vec<u32> = (0..a.len() as u32).collect();
                a.subset(&all, version)
            });
            if prefix.complete {
                let n = snap.len() as u32;
                return Ok(Some(queries::Prefix { snap, complete: true, total: n, total_exact: true }));
            }
            if snap.len() >= need {
                // The last exact count, else the split's share of the head extrapolated to
                // the whole inbox.
                let est = match prev {
                    Some((k, _)) => k as u32,
                    None => (snap.len() as u64 * prefix.total as u64 / inbox_len.max(1) as u64) as u32,
                };
                let total = est.max(snap.len() as u32);
                return Ok(Some(queries::Prefix { snap, complete: false, total, total_exact: false }));
            }
            // Grow to what the split's share of this head suggests (+25 %), ×4 when it had
            // none; give up early when even the largest head would not do.
            let want = match snap.len() {
                0 => head * 4,
                k => need * head / k * 5 / 4,
            };
            if head >= head_max || want > head_max * 2 {
                return Ok(None);
            }
            head = want.clamp(head + 1, head_max);
        }
    }

    fn split_snapshot(&self, db: &Db, split_id: &str, version: i64) -> Result<Option<Arc<Snapshot>>> {
        let Some(m) = self.membership(db, version)? else { return Ok(None) };
        Ok(Some(
            m.splits
                .iter()
                .find(|s| s.id == split_id)
                .map(|s| s.snap.clone())
                .unwrap_or_else(|| Arc::new(Snapshot::empty(version))),
        ))
    }
}
