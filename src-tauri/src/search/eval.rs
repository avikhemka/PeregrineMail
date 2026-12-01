//! In-memory search evaluator (the fast path behind `search_threads`).
//!
//! Why: on the 100k fixture the single-statement SQL from `compile.rs` costs ~300 ms for a
//! broad term (`b*` matches 66k threads): SQLite looks every FTS hit up in `Thread` by its
//! text primary key and then sorts. Instead:
//!
//! 1. [`Base`]: one sequential scan of `Thread` (id, date, flag columns; ~10-20 ms for 100k)
//!    sorted newest first, built once per engine `data_version` and shared by every keystroke.
//! 2. Each FTS subtree (condensed exactly as `compile.rs` does) is ONE
//!    `SELECT rowid FROM ThreadSearch WHERE ThreadSearch MATCH ?`. Only rowids: reading the
//!    UNINDEXED `content_id` column costs a content-table lookup per hit (`to:alex`, 88k hits:
//!    64 ms → 7 ms). [`FtsMap`] maps FTS rowids to thread ids; it is rebuilt only when the
//!    FTS table's (max rowid, row count) fingerprint changes, not on every engine commit;
//!    folder/label terms are one `ThreadCategory` id query; flags and dates are read from
//!    the base. Each produces a bitset over base positions; AND/OR/NOT are bitset ops.
//! 3. The result is the base positions whose bit is set, already in date order.
//!
//! Semantics match `compile.rs` (tests compare the two on every fixture query).

use std::collections::HashMap;
use std::sync::Arc;
use std::hash::{BuildHasherDefault, Hasher};

use rusqlite::types::{Value, ValueRef};
use rusqlite::{Connection, OptionalExtension};

use super::ast::*;
use super::compile::{self, Builder, Ctx};
use super::dates;

const UNREAD: u8 = 1;
const STARRED: u8 = 2;
const ATTACH: u8 = 4;
const IN_ALL: u8 = 8;
const READ: u8 = 16; // unread = 0 (NULL is neither)
const UNSTARRED: u8 = 32;

/// FxHash (rustc's): much cheaper than SipHash for 100k short keys; inputs are local ids.
#[derive(Default, Clone, Copy)]
pub struct Fx(u64);

impl Hasher for Fx {
    fn write(&mut self, bytes: &[u8]) {
        for chunk in bytes.chunks(8) {
            let mut w = [0u8; 8];
            w[..chunk.len()].copy_from_slice(chunk);
            self.0 = (self.0.rotate_left(5) ^ u64::from_le_bytes(w)).wrapping_mul(0x51_7c_c1_b7_27_22_0a_95);
        }
    }
    fn write_u8(&mut self, i: u8) {
        self.0 = (self.0.rotate_left(5) ^ i as u64).wrapping_mul(0x51_7c_c1_b7_27_22_0a_95);
    }
    fn write_u64(&mut self, i: u64) {
        self.0 = (self.0.rotate_left(5) ^ i).wrapping_mul(0x51_7c_c1_b7_27_22_0a_95);
    }
    fn finish(&self) -> u64 {
        self.0
    }
}

type FxMap<K, V> = HashMap<K, V, BuildHasherDefault<Fx>>;

/// What identifies the state of the FTS index cheaply: (max rowid, row count, hash of the
/// thread id at the max rowid). The engine inserts with automatic rowids (max + 1) and deletes
/// by rowid, so deleting the top row and indexing another thread reuses its rowid and leaves
/// (max, count) unchanged; the top row's thread id tells them apart.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FtsPrint {
    pub max: i64,
    pub count: i64,
    pub top: u64,
}

/// `ThreadSearch` rowid → thread id, for every indexed thread, sorted by rowid.
pub struct FtsMap {
    /// None when it can't be read (then the map is rebuilt with every base).
    pub fingerprint: Option<FtsPrint>,
    /// Made by an incremental update (diagnostics / tests).
    pub incremental: bool,
    rows: Vec<(i64, Arc<str>)>,
}

/// Rows re-read below the previous max when updating incrementally: a reused rowid shows up
/// as a changed thread id there.
const FTS_WINDOW: i64 = 512;

impl FtsMap {
    pub fn fingerprint(conn: &Connection) -> Option<FtsPrint> {
        // ThreadSearch_docsize has one small row per document (cheaper to count than the
        // content table); fall back to the content table if the index was made without it.
        let (max, count): (i64, i64) = conn
            .prepare_cached("SELECT coalesce(max(id), 0), count(*) FROM ThreadSearch_docsize")
            .and_then(|mut s| s.query_row([], |r| Ok((r.get(0)?, r.get(1)?))))
            .or_else(|_| {
                conn.prepare_cached("SELECT coalesce(max(id), 0), count(*) FROM ThreadSearch_content")
                    .and_then(|mut s| s.query_row([], |r| Ok((r.get(0)?, r.get(1)?))))
            })
            .ok()?;
        let top: Option<String> = conn
            .prepare_cached("SELECT content_id FROM ThreadSearch WHERE rowid = ?1")
            .and_then(|mut s| s.query_row([max], |r| r.get(0)).optional())
            .ok()?
            .flatten();
        Some(FtsPrint { max, count, top: top.as_deref().map(fx).unwrap_or(0) })
    }

    pub fn build(conn: &Connection) -> rusqlite::Result<FtsMap> {
        let fingerprint = Self::fingerprint(conn);
        let mut stmt = conn.prepare_cached("SELECT rowid, content_id FROM ThreadSearch")?;
        let mut rows = stmt.query([])?;
        let mut out = Vec::new();
        while let Some(r) = rows.next()? {
            let rowid: i64 = r.get(0)?;
            if let ValueRef::Text(id) = r.get_ref(1)?
                && let Ok(id) = std::str::from_utf8(id)
            {
                out.push((rowid, id.into()));
            }
        }
        out.sort_unstable_by_key(|(r, _)| *r);
        Ok(FtsMap { fingerprint, incremental: false, rows: out })
    }

    pub fn len(&self) -> usize {
        self.rows.len()
    }

    #[cfg(test)]
    pub fn rows_for_test(&self) -> Vec<(i64, String)> {
        self.rows.iter().map(|(r, id)| (*r, id.to_string())).collect()
    }

    /// The map for the index as it is now: `self` when nothing changed, else an incremental
    /// update (new rows appended, deleted rows dropped) instead of re-reading every row. Falls
    /// back to a full build whenever the update can't be proven right.
    pub fn refreshed(self: &Arc<FtsMap>, conn: &Connection) -> rusqlite::Result<Arc<FtsMap>> {
        let now = Self::fingerprint(conn);
        match (now, self.fingerprint) {
            (Some(n), Some(o)) if n == o => Ok(self.clone()),
            (Some(n), Some(o)) => Ok(Arc::new(match self.update(conn, n, o)? {
                Some(m) => m,
                None => Self::build(conn)?,
            })),
            _ => Ok(Arc::new(Self::build(conn)?)),
        }
    }

    /// Rows inserted since the old state get rowids above the highest old row still present
    /// unchanged (`keep`): an insert takes max + 1, so landing at or below `keep` would need
    /// `keep` deleted first. So: our rows up to `keep` minus deletions, plus the DB's rows above.
    fn update(&self, conn: &Connection, now: FtsPrint, old: FtsPrint) -> rusqlite::Result<Option<FtsMap>> {
        let read = |sql: &str, a: i64, b: i64| -> rusqlite::Result<Vec<(i64, Arc<str>)>> {
            let mut stmt = conn.prepare_cached(sql)?;
            let mut rows = stmt.query([a, b])?;
            let mut out = Vec::new();
            while let Some(r) = rows.next()? {
                if let ValueRef::Text(id) = r.get_ref(1)?
                    && let Ok(id) = std::str::from_utf8(id)
                {
                    out.push((r.get(0)?, id.into()));
                }
            }
            Ok(out)
        };
        const RANGE: &str = "SELECT id, c0 FROM ThreadSearch_content WHERE id >= ?1 AND id <= ?2 ORDER BY id";
        let Ok(window) = read(RANGE, old.max - FTS_WINDOW, old.max) else { return Ok(None) };
        let mine = |rowid: i64| self.rows.binary_search_by_key(&rowid, |(r, _)| *r).ok().map(|i| &self.rows[i].1);
        let Some(keep) = window.iter().rev().find(|(r, id)| mine(*r).is_some_and(|m| m == id)).map(|(r, _)| *r) else {
            return Ok(None);
        };
        let Ok(tail) = read(RANGE, keep + 1, i64::MAX) else { return Ok(None) };
        let cut = self.rows.partition_point(|(r, _)| *r <= keep);
        let below = now.count - tail.len() as i64; // DB rows at or below `keep`
        let mut rows: Vec<(i64, Arc<str>)> = if below == cut as i64 {
            self.rows[..cut].to_vec()
        } else if below < cut as i64 {
            // Some of ours were deleted: keep the rowids still in the index.
            let mut stmt = conn.prepare_cached("SELECT id FROM ThreadSearch_docsize WHERE id <= ?1 ORDER BY id")?;
            let ids: Vec<i64> = match stmt.query_map([keep], |r| r.get(0)).and_then(|it| it.collect()) {
                Ok(v) => v,
                Err(_) => return Ok(None),
            };
            let mut out = Vec::with_capacity(ids.len() + tail.len());
            let mut j = 0;
            for (r, id) in &self.rows[..cut] {
                while j < ids.len() && ids[j] < *r {
                    j += 1;
                }
                if j < ids.len() && ids[j] == *r {
                    out.push((*r, id.clone()));
                }
            }
            out
        } else {
            return Ok(None);
        };
        rows.extend(tail);
        if rows.len() as i64 != now.count {
            return Ok(None);
        }
        Ok(Some(FtsMap { fingerprint: Some(now), incremental: true, rows }))
    }
}

/// FTS rowid → base position.
enum FtsIndex {
    Dense(Vec<u32>),
    Sparse(FxMap<i64, u32>),
}

impl FtsIndex {
    fn get(&self, rowid: i64) -> Option<u32> {
        match self {
            FtsIndex::Dense(v) => usize::try_from(rowid).ok().and_then(|i| v.get(i)).copied().filter(|&p| p != u32::MAX),
            FtsIndex::Sparse(m) => m.get(&rowid).copied(),
        }
    }
}

/// Every thread, newest first, with what operator terms need.
pub struct Base {
    pub version: i64,
    ids: Vec<Box<str>>,
    /// `lastMessageReceivedTimestamp` (NaN for NULL: compares false, like SQL).
    ts: Vec<f64>,
    flags: Vec<u8>,
    /// Fx hash of the id → position (no second copy of 100k ids); ids whose hash collides
    /// with an earlier one go to `collide`.
    pos: FxMap<u64, u32>,
    collide: FxMap<Box<str>, u32>,
    fts: FtsIndex,
}

fn fx(id: &str) -> u64 {
    let mut h = Fx::default();
    h.write(id.as_bytes());
    h.finish()
}

fn num(v: ValueRef<'_>) -> Option<f64> {
    match v {
        ValueRef::Integer(i) => Some(i as f64),
        ValueRef::Real(f) => Some(f),
        ValueRef::Text(t) => std::str::from_utf8(t).ok()?.trim().parse().ok(),
        _ => None,
    }
}

impl Base {
    /// Base and FTS map in one go (tests).
    pub fn build_all(conn: &Connection, version: i64) -> rusqlite::Result<Base> {
        Base::build(conn, version, &FtsMap::build(conn)?)
    }

    pub fn build(conn: &Connection, version: i64, fts: &FtsMap) -> rusqlite::Result<Base> {
        let mut stmt = conn.prepare_cached(
            "SELECT id, lastMessageReceivedTimestamp, unread, starred, hasAttachments, inAllMail FROM Thread",
        )?;
        let mut raw: Vec<(Box<str>, f64, u8)> = Vec::new();
        let mut rows = stmt.query([])?;
        while let Some(r) = rows.next()? {
            let ValueRef::Text(id) = r.get_ref(0)? else { continue };
            let Ok(id) = std::str::from_utf8(id) else { continue };
            let ts = num(r.get_ref(1)?).unwrap_or(f64::NAN);
            let mut f = 0u8;
            match num(r.get_ref(2)?) {
                Some(x) if x > 0.0 => f |= UNREAD,
                Some(x) if x == 0.0 => f |= READ,
                _ => {}
            }
            match num(r.get_ref(3)?) {
                Some(x) if x > 0.0 => f |= STARRED,
                Some(x) if x == 0.0 => f |= UNSTARRED,
                _ => {}
            }
            if num(r.get_ref(4)?).is_some_and(|x| x > 0.0) {
                f |= ATTACH;
            }
            if num(r.get_ref(5)?).is_some_and(|x| x == 1.0) {
                f |= IN_ALL;
            }
            raw.push((id.into(), ts, f));
        }
        // Newest first; NULL dates last (SQL DESC order). Stable: ties keep rowid order,
        // like a scan of ThreadDateIndex.
        let key = |t: f64| if t.is_nan() { f64::NEG_INFINITY } else { t };
        raw.sort_by(|a, b| key(b.1).partial_cmp(&key(a.1)).unwrap_or(std::cmp::Ordering::Equal));
        let n = raw.len();
        let mut base = Base {
            version,
            ids: Vec::with_capacity(n),
            ts: Vec::with_capacity(n),
            flags: Vec::with_capacity(n),
            pos: FxMap::with_capacity_and_hasher(n, Default::default()),
            collide: FxMap::default(),
            fts: FtsIndex::Dense(Vec::new()),
        };
        for (i, (id, ts, f)) in raw.into_iter().enumerate() {
            match base.pos.entry(fx(&id)) {
                std::collections::hash_map::Entry::Vacant(e) => {
                    e.insert(i as u32);
                }
                std::collections::hash_map::Entry::Occupied(_) => {
                    base.collide.insert(id.clone(), i as u32);
                }
            }
            base.ids.push(id);
            base.ts.push(ts);
            base.flags.push(f);
        }
        let max = fts.rows.last().map(|(r, _)| *r).unwrap_or(0);
        base.fts = if max >= 0 && (max as usize) <= fts.rows.len() * 4 + 1024 {
            let mut v = vec![u32::MAX; max as usize + 1];
            for (rowid, id) in &fts.rows {
                if let (Ok(i), Some(p)) = (usize::try_from(*rowid), base.position(id)) {
                    v[i] = p;
                }
            }
            FtsIndex::Dense(v)
        } else {
            let mut m = FxMap::with_capacity_and_hasher(fts.rows.len(), Default::default());
            for (rowid, id) in &fts.rows {
                if let Some(p) = base.position(id) {
                    m.insert(*rowid, p);
                }
            }
            FtsIndex::Sparse(m)
        };
        Ok(base)
    }

    pub fn len(&self) -> usize {
        self.ids.len()
    }

    /// Position of thread `id`, if it exists.
    pub fn position(&self, id: &str) -> Option<u32> {
        let p = *self.pos.get(&fx(id))?;
        if &*self.ids[p as usize] == id { Some(p) } else { self.collide.get(id).copied() }
    }

    pub fn id(&self, i: u32) -> &str {
        &self.ids[i as usize]
    }

    /// Unix seconds (0 when NULL).
    pub fn ts(&self, i: u32) -> i64 {
        let t = self.ts[i as usize];
        if t.is_nan() { 0 } else { t as i64 }
    }
}

#[derive(Clone)]
struct Bits(Vec<u64>);

impl Bits {
    fn empty(n: usize) -> Bits {
        Bits(vec![0; n.div_ceil(64)])
    }
    fn full(n: usize) -> Bits {
        let mut b = Bits(vec![!0; n.div_ceil(64)]);
        b.trim(n);
        b
    }
    fn trim(&mut self, n: usize) {
        if n % 64 != 0 {
            if let Some(last) = self.0.last_mut() {
                *last &= (1u64 << (n % 64)) - 1;
            }
        }
    }
    fn set(&mut self, i: u32) {
        self.0[(i / 64) as usize] |= 1 << (i % 64);
    }
    fn and(&mut self, o: &Bits) {
        for (a, b) in self.0.iter_mut().zip(&o.0) {
            *a &= b;
        }
    }
    fn or(&mut self, o: &Bits) {
        for (a, b) in self.0.iter_mut().zip(&o.0) {
            *a |= b;
        }
    }
    fn not(mut self, n: usize) -> Bits {
        for a in self.0.iter_mut() {
            *a = !*a;
        }
        self.trim(n);
        self
    }
    fn positions(&self) -> Vec<u32> {
        let mut out = Vec::new();
        for (w, &word) in self.0.iter().enumerate() {
            let mut x = word;
            while x != 0 {
                let b = x.trailing_zeros();
                out.push((w as u32) * 64 + b);
                x &= x - 1;
            }
        }
        out
    }
}

/// Why an evaluation stopped early.
#[derive(Debug)]
pub enum EvalError {
    /// A newer query arrived (`cancelled()` returned true, or SQLite was interrupted).
    Superseded,
    Sql(rusqlite::Error),
}

impl From<rusqlite::Error> for EvalError {
    fn from(e: rusqlite::Error) -> Self {
        if let rusqlite::Error::SqliteFailure(f, _) = &e
            && f.code == rusqlite::ErrorCode::OperationInterrupted
        {
            return EvalError::Superseded;
        }
        EvalError::Sql(e)
    }
}

impl std::fmt::Display for EvalError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            EvalError::Superseded => write!(f, "superseded by a newer search"),
            EvalError::Sql(e) => write!(f, "{e}"),
        }
    }
}

struct Eval<'a> {
    conn: &'a Connection,
    base: &'a Base,
    ctx: Ctx,
    cancelled: &'a dyn Fn() -> bool,
}

impl Eval<'_> {
    fn n(&self) -> usize {
        self.base.len()
    }

    fn check(&self) -> Result<(), EvalError> {
        if (self.cancelled)() { Err(EvalError::Superseded) } else { Ok(()) }
    }

    fn ids_query(&self, sql: &str, params: &[Value]) -> Result<Bits, EvalError> {
        self.check()?;
        let mut bits = Bits::empty(self.n());
        let mut stmt = self.conn.prepare_cached(sql)?;
        let mut rows = stmt.query(rusqlite::params_from_iter(params.iter()))?;
        while let Some(r) = rows.next()? {
            if let ValueRef::Text(id) = r.get_ref(0)?
                && let Ok(id) = std::str::from_utf8(id)
                && let Some(p) = self.base.position(id)
            {
                bits.set(p);
            }
        }
        Ok(bits)
    }

    fn fts(&self, expr: String) -> Result<Bits, EvalError> {
        self.check()?;
        let mut bits = Bits::empty(self.n());
        let mut stmt = self.conn.prepare_cached("SELECT rowid FROM ThreadSearch WHERE ThreadSearch MATCH ?1")?;
        let mut rows = stmt.query([expr])?;
        while let Some(r) = rows.next()? {
            if let Some(p) = self.base.fts.get(r.get(0)?) {
                bits.set(p);
            }
        }
        Ok(bits)
    }

    fn flag(&self, mask: u8) -> Bits {
        let mut b = Bits::empty(self.n());
        for (i, f) in self.base.flags.iter().enumerate() {
            if f & mask != 0 {
                b.set(i as u32);
            }
        }
        b
    }

    fn category(&self, role: &str, name: &str) -> Result<Bits, EvalError> {
        let mut b = Builder::new(self.ctx);
        let sql = b.category_ids_sql(role, name);
        self.ids_query(&sql, &b.params)
    }

    fn node(&self, n: &Node) -> Result<Bits, EvalError> {
        if let Some(e) = compile::fts_expr(n) {
            return self.fts(e);
        }
        match n {
            Node::And(c) => {
                let mut acc = Bits::full(self.n());
                let mut rest: Vec<&Node> = Vec::new();
                if let Some((pos, neg)) = compile::split_fts_and(c) {
                    acc.and(&self.fts(compile::and_not(&pos, &neg))?);
                    for x in c {
                        let condensed = match x {
                            Node::Not(inner) => compile::fts_expr(inner).is_some(),
                            other => compile::fts_expr(other).is_some(),
                        };
                        if !condensed {
                            rest.push(x);
                        }
                    }
                } else {
                    rest.extend(c.iter());
                }
                for x in rest {
                    acc.and(&self.node(x)?);
                }
                Ok(acc)
            }
            Node::Or(c) => {
                let mut acc = Bits::empty(self.n());
                let fts: Vec<String> = c.iter().filter_map(compile::fts_expr).collect();
                if !fts.is_empty() {
                    let e = if fts.len() == 1 { fts[0].clone() } else { format!("({})", fts.join(" OR ")) };
                    acc.or(&self.fts(e)?);
                }
                for x in c.iter().filter(|x| compile::fts_expr(x).is_none()) {
                    acc.or(&self.node(x)?);
                }
                Ok(acc)
            }
            Node::Not(inner) => Ok(self.node(inner)?.not(self.n())),
            Node::Term(t) => self.term(t),
        }
    }

    fn term(&self, t: &Term) -> Result<Bits, EvalError> {
        Ok(match t {
            Term::Text { .. } => unreachable!("text terms are handled by fts_expr"),
            Term::HasAttachment => self.flag(ATTACH),
            Term::Unread(true) => self.flag(UNREAD),
            Term::Unread(false) => self.flag(READ),
            Term::Starred(true) | Term::In(Mailbox::Role(Role::Starred)) => self.flag(STARRED),
            Term::Starred(false) => self.flag(UNSTARRED),
            Term::Date { cmp, when } => {
                let at = dates::resolve(*when, self.ctx.now, self.ctx.tz) as f64;
                let mut b = Bits::empty(self.n());
                for (i, &ts) in self.base.ts.iter().enumerate() {
                    let hit = match cmp {
                        DateCmp::Before => ts < at,
                        DateCmp::After => ts >= at,
                    };
                    if hit {
                        b.set(i as u32);
                    }
                }
                b
            }
            Term::In(Mailbox::Role(Role::All)) => Bits::full(self.n()),
            Term::In(Mailbox::Role(Role::Drafts)) => {
                let mut b = self.category("drafts", "drafts")?;
                b.or(&self.ids_query("SELECT threadId FROM Message WHERE draft = 1", &[])?);
                b
            }
            Term::In(Mailbox::Role(r)) => {
                let role = r.engine_role();
                self.category(role, role)?
            }
            Term::In(Mailbox::Name(name)) => self.category(&name.to_lowercase(), name)?,
        })
    }
}

/// Base positions (newest first) of the threads matching `q`. `cancelled` is polled
/// between SQL steps; a long FTS step is stopped with the connection's interrupt handle.
pub fn evaluate(
    conn: &Connection,
    base: &Base,
    q: &Query,
    ctx: &Ctx,
    cancelled: &dyn Fn() -> bool,
) -> Result<Vec<u32>, EvalError> {
    let ev = Eval { conn, base, ctx: *ctx, cancelled };
    let mut bits = match &q.root {
        Some(root) => {
            let mut b = ev.node(root)?;
            if !compile::mentions_hidden_mailboxes(root) {
                b.and(&ev.flag(IN_ALL));
            }
            b
        }
        None => ev.flag(IN_ALL),
    };
    bits.trim(base.len());
    ev.check()?;
    Ok(bits.positions())
}
