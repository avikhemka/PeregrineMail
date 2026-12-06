//! Per-thread feature rows for split evaluation, cached across data_versions.
//!
//! A refresh walks the inbox order snapshot and checks every known thread's `Thread.version`
//! with one rowid-ordered query (rowids are remembered, so no id→rowid index walk). Only
//! threads that are new or whose version moved get their messages re-read (one bulk
//! `json_extract` over `Message.data` plus one `ThreadCategory` read). The engine saves the
//! thread on every message save (`Message::afterSave`), so any flag, label, body or header
//! change bumps the version.

use std::collections::HashMap;
use std::path::Path;
use std::rc::Rc;

use anyhow::Result;
use rusqlite::Connection;
use rusqlite::types::{Value, ValueRef};
use serde::{Deserialize, Serialize};

use super::rules::is_bulk_address;
use crate::db::queries::Snapshot;

pub const NONE: u32 = u32::MAX;

/// Automated mail, the one rule splits' "mailing list" condition and Insights' "from a person"
/// share (docs/insights.md §5.3), so the two can never disagree: a list or precedence header
/// (List-Unsubscribe, List-Id, Precedence), an "X via Y" sender name, or a bulk / no-reply
/// sender address.
pub fn is_automated(list_header: bool, list_name: bool, any_bulk_sender: bool) -> bool {
    list_header || list_name || any_bulk_sender
}

/// One message from a person: none of [`is_automated`]'s signs. `from` is the sender address
/// (any case), `name` its display name.
pub fn classify_message(from: &str, name: Option<&str>, list_header: bool) -> bool {
    let a = from.trim().to_ascii_lowercase();
    let list_name = name.is_some_and(|n| n.to_ascii_lowercase().contains(" via "));
    !is_automated(list_header, list_name, is_bulk_address(&a))
}

/// FxHash-style hasher: the per-refresh id lookups (31k on the 100k fixture) are a visible
/// part of the warm path with SipHash.
#[derive(Default, Clone, Copy)]
pub struct Fx(u64);

impl std::hash::Hasher for Fx {
    fn finish(&self) -> u64 {
        self.0
    }
    fn write(&mut self, bytes: &[u8]) {
        let mut chunks = bytes.chunks_exact(8);
        for c in &mut chunks {
            self.add(u64::from_le_bytes(c.try_into().unwrap()));
        }
        for &b in chunks.remainder() {
            self.add(b as u64);
        }
    }
    fn write_u8(&mut self, i: u8) {
        self.add(i as u64);
    }
    fn write_usize(&mut self, i: usize) {
        self.add(i as u64);
    }
}

impl Fx {
    #[inline]
    fn add(&mut self, w: u64) {
        self.0 = (self.0.rotate_left(5) ^ w).wrapping_mul(0x51_7c_c1_b7_27_22_0a_95);
    }
}

type FxMap<K, V> = HashMap<K, V, std::hash::BuildHasherDefault<Fx>>;

/// Everything a rule can ask about one thread. Address/category/account fields are ids into
/// the store's interners.
#[derive(Debug, Clone, Default)]
pub struct Feat {
    pub rowid: i64,
    pub version: i64,
    pub account: u32,
    pub unread: bool,
    pub attach: bool,
    /// Some message carries `hListUnsub` (engine, set at body fetch) or a List-* extra header.
    pub list_header: bool,
    /// Some sender's display name is "X via Y" (Google Groups, DocuSign, …).
    pub list_name: bool,
    /// Someone other than the user sent a message with a user address in To.
    pub direct: bool,
    /// `Thread.lastMessageReceivedTimestamp` / `lastMessageSentTimestamp` (focus order's
    /// "waiting on you"; a new message bumps the version, so they are as fresh as the row).
    pub lmrt: i64,
    pub lmst: i64,
    /// Distinct non-user senders / To+Cc recipients (non-draft messages).
    pub senders: Box<[u32]>,
    pub rcpts: Box<[u32]>,
    pub cats: Box<[u32]>,
    /// The latest sender who is not the user (focus's sender batches,
    /// docs/delight-and-focus.md §2.3).
    pub primary: Option<u32>,
}

#[derive(Default)]
struct Interner {
    map: FxMap<Box<str>, u32>,
    names: Vec<Box<str>>,
}

impl Interner {
    fn get(&self, s: &str) -> Option<u32> {
        self.map.get(s).copied()
    }
    fn intern(&mut self, s: &str) -> (u32, bool) {
        if let Some(&i) = self.map.get(s) {
            return (i, false);
        }
        let i = self.names.len() as u32;
        self.names.push(s.into());
        self.map.insert(s.into(), i);
        (i, true)
    }
}

#[derive(Default)]
pub struct Store {
    me: Vec<String>,
    addrs: Interner,
    /// Per address: byte offset of the domain in its name, and the bulk-heuristic verdict.
    addr_domain_at: Vec<u32>,
    addr_bulk: Vec<bool>,
    cats: Interner,
    accounts: Interner,
    slab: Vec<Feat>,
    index: FxMap<Box<str>, u32>,
    /// Stats from the last refresh: (threads re-read, total inbox threads).
    pub last_reread: (usize, usize),
}

const PERSIST_FORMAT: u32 = 3;
type PersistFeat = (Box<str>, i64, i64, u32, u8, Box<[u32]>, Box<[u32]>, Box<[u32]>, i64, i64, Option<u32>);

#[derive(Serialize, Deserialize)]
struct Persist {
    format: u32,
    me: Vec<String>,
    addrs: Vec<Box<str>>,
    cats: Vec<Box<str>>,
    accounts: Vec<Box<str>>,
    threads: Vec<PersistFeat>,
}

#[derive(Deserialize)]
struct C {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    email: Option<String>,
}

type Extract = (Option<Vec<C>>, Option<Vec<C>>, Option<Vec<C>>, Option<serde_json::Value>, Option<serde_json::Value>, Option<serde_json::Value>);

/// One bulk read of every message in the given threads. The three header paths are the list
/// headers engine patch 0005 stores at header sync: List-Unsubscribe, List-Id, Precedence.
pub const MESSAGES_SQL: &str = "SELECT threadId, id, draft,
        json_extract(data, '$.from', '$.to', '$.cc', '$.hListUnsub', '$.hListId', '$.hPrec'), date
   FROM Message WHERE threadId IN rarray(?1)";
pub const CATEGORIES_SQL: &str = "SELECT id, value FROM ThreadCategory WHERE id IN rarray(?1)";
pub const META_BY_ROWID_SQL: &str = "SELECT rowid, id, version, unread, hasAttachments FROM Thread WHERE rowid IN rarray(?1)";
pub const META_BY_ID_SQL: &str = "SELECT rowid, id, version, unread, hasAttachments, accountId,
        lastMessageReceivedTimestamp, lastMessageSentTimestamp FROM Thread WHERE id IN rarray(?1)";

fn num(v: ValueRef) -> i64 {
    match v {
        ValueRef::Integer(i) => i,
        ValueRef::Real(f) => f as i64,
        _ => 0,
    }
}

fn lower(s: &str) -> std::borrow::Cow<'_, str> {
    let t = s.trim();
    if t.bytes().any(|b| b.is_ascii_uppercase()) { t.to_ascii_lowercase().into() } else { t.into() }
}

impl Store {
    pub fn addr_count(&self) -> usize {
        self.addrs.names.len()
    }

    /// (address, domain), both lowercase.
    pub fn addr(&self, a: u32) -> (&str, &str) {
        let s = &self.addrs.names[a as usize];
        (s, &s[self.addr_domain_at[a as usize] as usize..])
    }

    pub fn addr_is_bulk(&self, a: u32) -> bool {
        self.addr_bulk[a as usize]
    }

    pub fn account_bits(&self, ids: &[String]) -> Vec<bool> {
        let mut bits = vec![false; self.accounts.names.len()];
        ids.iter().filter_map(|i| self.accounts.get(i)).for_each(|i| bits[i as usize] = true);
        bits
    }

    pub fn category_bits(&self, ids: &[String]) -> Vec<bool> {
        let mut bits = vec![false; self.cats.names.len()];
        ids.iter().filter_map(|i| self.cats.get(i)).for_each(|i| bits[i as usize] = true);
        bits
    }

    pub fn feat(&self, slot: u32) -> &Feat {
        &self.slab[slot as usize]
    }

    /// Built for these addresses (any order or case): a refresh with others resets the store.
    pub fn me_matches(&self, me: &[String]) -> bool {
        let mut m: Vec<String> = me.iter().map(|x| x.trim().to_lowercase()).collect();
        m.sort();
        m.dedup();
        m == self.me
    }

    /// The `Thread` rowid of a thread id this store has seen (SPL-6 AI labels are keyed by id).
    pub fn rowid_of(&self, thread_id: &str) -> Option<i64> {
        self.index.get(thread_id).map(|&s| self.slab[s as usize].rowid)
    }

    /// Name a synthetic thread (rule unit tests).
    #[cfg(test)]
    pub fn test_name(&mut self, thread_id: &str, slot: u32) {
        self.index.insert(thread_id.into(), slot);
    }

    pub fn is_empty(&self) -> bool {
        self.slab.is_empty()
    }

    /// Write the feature cache (atomically) so the next launch only re-checks versions.
    pub fn save(&self, path: &Path) -> Result<()> {
        let mut threads: Vec<PersistFeat> = Vec::with_capacity(self.index.len());
        for (id, &slot) in &self.index {
            let f = &self.slab[slot as usize];
            let flags = f.unread as u8 | (f.attach as u8) << 1 | (f.list_header as u8) << 2 | (f.list_name as u8) << 3 | (f.direct as u8) << 4;
            threads.push((id.clone(), f.rowid, f.version, f.account, flags, f.senders.clone(), f.rcpts.clone(), f.cats.clone(), f.lmrt, f.lmst, f.primary));
        }
        let p = Persist {
            format: PERSIST_FORMAT,
            me: self.me.clone(),
            addrs: self.addrs.names.clone(),
            cats: self.cats.names.clone(),
            accounts: self.accounts.names.clone(),
            threads,
        };
        let tmp = path.with_extension("tmp");
        std::fs::write(&tmp, serde_json::to_vec(&p)?)?;
        std::fs::rename(&tmp, path)?;
        Ok(())
    }

    /// Load a cache written by [`Store::save`]; `None` if missing, unreadable, another format
    /// or built for other identities. Every entry is still version-checked on refresh.
    pub fn load(path: &Path, me: &[String]) -> Option<Store> {
        let bytes = std::fs::read(path).ok()?;
        let p: Persist = serde_json::from_slice(&bytes).ok()?;
        if p.format != PERSIST_FORMAT || p.me != me {
            return None;
        }
        let mut s = Store { me: p.me, ..Default::default() };
        for a in &p.addrs {
            s.intern_addr(a);
        }
        for c in &p.cats {
            s.cats.intern(c);
        }
        for a in &p.accounts {
            s.accounts.intern(a);
        }
        let (na, nc, nacc) = (s.addrs.names.len() as u32, s.cats.names.len() as u32, s.accounts.names.len() as u32);
        for (id, rowid, version, account, flags, senders, rcpts, cats, lmrt, lmst, primary) in p.threads {
            if account >= nacc || senders.iter().chain(rcpts.iter()).chain(primary.iter()).any(|&a| a >= na) || cats.iter().any(|&c| c >= nc) {
                return None;
            }
            let slot = s.slab.len() as u32;
            s.slab.push(Feat {
                rowid,
                version,
                account,
                unread: flags & 1 != 0,
                attach: flags & 2 != 0,
                list_header: flags & 4 != 0,
                list_name: flags & 8 != 0,
                direct: flags & 16 != 0,
                lmrt,
                lmst,
                senders,
                rcpts,
                cats,
                primary,
            });
            s.index.insert(id, slot);
        }
        Some(s)
    }

    /// Add a synthetic thread (rule unit tests). Returns its slot.
    #[cfg(test)]
    pub fn test_push(&mut self, account: &str, senders: &[&str], rcpts: &[&str], cats: &[&str], f: Feat) -> u32 {
        let account = self.accounts.intern(account).0;
        let senders = senders.iter().map(|a| self.intern_addr(a)).collect();
        let rcpts = rcpts.iter().map(|a| self.intern_addr(a)).collect();
        let cats = cats.iter().map(|c| self.cats.intern(c).0).collect();
        self.slab.push(Feat { account, senders, rcpts, cats, ..f });
        self.slab.len() as u32 - 1
    }

    fn intern_addr(&mut self, raw: &str) -> u32 {
        let a = lower(raw);
        let (i, new) = self.addrs.intern(&a);
        if new {
            let at = a.rfind('@').map(|p| p + 1).unwrap_or(a.len());
            self.addr_domain_at.push(at as u32);
            self.addr_bulk.push(is_bulk_address(&a));
        }
        i
    }

    fn is_me(&self, raw: &str) -> bool {
        let a = lower(raw);
        self.me.iter().any(|m| *m == a)
    }

    /// Bring features up to date for every thread in `inbox`. Returns, per inbox position,
    /// the slab slot of its features (`NONE` if the Thread row is missing).
    pub fn refresh(&mut self, c: &Connection, inbox: &Snapshot, me: &[String]) -> Result<Vec<u32>> {
        self.refresh_with(c, inbox, me, true)
    }

    /// `refresh` for the head of the inbox only (B1 split first page): never compacts, so
    /// the features of the rest of the inbox stay cached.
    pub fn refresh_head(&mut self, c: &Connection, head: &Snapshot, me: &[String]) -> Result<Vec<u32>> {
        self.refresh_with(c, head, me, false)
    }

    fn refresh_with(&mut self, c: &Connection, inbox: &Snapshot, me: &[String], compact: bool) -> Result<Vec<u32>> {
        let mut me: Vec<String> = me.iter().map(|m| m.trim().to_lowercase()).collect();
        me.sort();
        me.dedup();
        if me != self.me {
            *self = Store { me, ..Default::default() };
        }
        let n = inbox.len();
        if compact && self.slab.len() > 2 * n + 4096 {
            // Compact: drop threads that left the inbox long ago.
            let me = std::mem::take(&mut self.me);
            *self = Store { me, ..Default::default() };
        }
        let mut order = vec![NONE; n];
        let mut known: Vec<(i64, u32, u32)> = Vec::with_capacity(n);
        let mut stale: Vec<u32> = Vec::new();
        for i in 0..n {
            let id = inbox.id_at(i).unwrap_or_default();
            match self.index.get(id) {
                Some(&s) => known.push((self.slab[s as usize].rowid, i as u32, s)),
                None => stale.push(i as u32),
            }
        }
        known.sort_unstable();

        // 1. Version check of known threads, in rowid order.
        if !known.is_empty() {
            let arr = Rc::new(known.iter().map(|k| Value::Integer(k.0)).collect::<Vec<_>>());
            let mut stmt = c.prepare_cached(META_BY_ROWID_SQL)?;
            let mut rows = stmt.query([arr])?;
            while let Some(r) = rows.next()? {
                let rowid: i64 = r.get(0)?;
                let Ok(k) = known.binary_search_by_key(&rowid, |k| k.0) else { continue };
                let (_, pos, slot) = known[k];
                let id = inbox.id_at(pos as usize).unwrap_or_default();
                let ValueRef::Text(rid) = r.get_ref(1)? else { continue };
                if rid != id.as_bytes() {
                    continue; // rowid reused by another thread: re-read by id below
                }
                let f = &mut self.slab[slot as usize];
                if f.version == num(r.get_ref(2)?) {
                    f.unread = num(r.get_ref(3)?) > 0;
                    f.attach = num(r.get_ref(4)?) > 0;
                    order[pos as usize] = slot;
                }
            }
            stale.extend(known.iter().filter(|k| order[k.1 as usize] == NONE).map(|k| k.1));
        }
        self.last_reread = (stale.len(), n);
        if stale.is_empty() {
            return Ok(order);
        }

        // 2. New or changed threads: metadata by id, then messages and categories.
        let ids: Vec<&str> = stale.iter().map(|&p| inbox.id_at(p as usize).unwrap_or_default()).collect();
        let arr = Rc::new(ids.iter().map(|s| Value::Text(s.to_string())).collect::<Vec<_>>());
        let mut fresh: HashMap<&str, Feat> = HashMap::with_capacity(ids.len());
        let pos_of: HashMap<&str, u32> = ids.iter().copied().zip(stale.iter().copied()).collect();
        {
            let mut stmt = c.prepare_cached(META_BY_ID_SQL)?;
            let mut rows = stmt.query([arr.clone()])?;
            while let Some(r) = rows.next()? {
                let ValueRef::Text(id) = r.get_ref(1)? else { continue };
                let Some((&key, _)) = pos_of.get_key_value(std::str::from_utf8(id)?) else { continue };
                let account = match r.get_ref(5)? {
                    ValueRef::Text(a) => self.accounts.intern(std::str::from_utf8(a)?).0,
                    _ => self.accounts.intern("").0,
                };
                fresh.insert(
                    key,
                    Feat {
                        rowid: r.get(0)?,
                        version: num(r.get_ref(2)?),
                        unread: num(r.get_ref(3)?) > 0,
                        attach: num(r.get_ref(4)?) > 0,
                        account,
                        lmrt: num(r.get_ref(6)?),
                        lmst: num(r.get_ref(7)?),
                        ..Default::default()
                    },
                );
            }
        }
        let mut senders: HashMap<&str, Vec<u32>> = HashMap::new();
        // Latest non-user sender per thread: (message date, address).
        let mut primary: HashMap<&str, (i64, u32)> = HashMap::new();
        let mut rcpts: HashMap<&str, Vec<u32>> = HashMap::new();
        {
            let mut stmt = c.prepare_cached(MESSAGES_SQL)?;
            let mut rows = stmt.query([arr.clone()])?;
            while let Some(r) = rows.next()? {
                let ValueRef::Text(tid) = r.get_ref(0)? else { continue };
                let Some((&key, _)) = pos_of.get_key_value(std::str::from_utf8(tid)?) else { continue };
                if let ValueRef::Text(mid) = r.get_ref(1)?
                    && mid.starts_with(b"deleted-")
                {
                    continue;
                }
                if num(r.get_ref(2)?) != 0 {
                    continue; // drafts say nothing about who writes to the user
                }
                let ValueRef::Text(js) = r.get_ref(3)? else { continue };
                let Ok((from, to, cc, h1, h2, h3)) = serde_json::from_slice::<Extract>(js) else { continue };
                let Some(f) = fresh.get_mut(key) else { continue };
                if [h1, h2, h3].iter().any(|h| h.as_ref().is_some_and(|v| !v.is_null())) {
                    f.list_header = true;
                }
                let from = from.unwrap_or_default();
                let from_me = from.iter().any(|p| p.email.as_deref().is_some_and(|e| self.is_me(e)));
                let date = num(r.get_ref(4)?);
                for p in &from {
                    if p.name.as_deref().is_some_and(|n| n.to_ascii_lowercase().contains(" via ")) {
                        f.list_name = true;
                    }
                    if let Some(e) = p.email.as_deref().filter(|e| !e.trim().is_empty() && !self.is_me(e)) {
                        let a = self.intern_addr(e);
                        senders.entry(key).or_default().push(a);
                        let p = primary.entry(key).or_insert((i64::MIN, a));
                        if date >= p.0 {
                            *p = (date, a);
                        }
                    }
                }
                let to = to.unwrap_or_default();
                if !from_me && to.iter().any(|p| p.email.as_deref().is_some_and(|e| self.is_me(e))) {
                    f.direct = true;
                }
                for p in to.iter().chain(cc.unwrap_or_default().iter()) {
                    if let Some(e) = p.email.as_deref().filter(|e| !e.trim().is_empty() && !self.is_me(e)) {
                        let a = self.intern_addr(e);
                        rcpts.entry(key).or_default().push(a);
                    }
                }
            }
        }
        let mut cats: HashMap<&str, Vec<u32>> = HashMap::new();
        {
            let mut stmt = c.prepare_cached(CATEGORIES_SQL)?;
            let mut rows = stmt.query([arr])?;
            while let Some(r) = rows.next()? {
                let ValueRef::Text(tid) = r.get_ref(0)? else { continue };
                let Some((&key, _)) = pos_of.get_key_value(std::str::from_utf8(tid)?) else { continue };
                let ValueRef::Text(v) = r.get_ref(1)? else { continue };
                let cat = self.cats.intern(std::str::from_utf8(v)?).0;
                cats.entry(key).or_default().push(cat);
            }
        }
        let dedup = |v: Option<Vec<u32>>| -> Box<[u32]> {
            let mut v = v.unwrap_or_default();
            v.sort_unstable();
            v.dedup();
            v.into_boxed_slice()
        };
        for (key, mut f) in fresh {
            f.senders = dedup(senders.remove(key));
            f.rcpts = dedup(rcpts.remove(key));
            f.cats = dedup(cats.remove(key));
            f.primary = primary.remove(key).map(|p| p.1);
            let slot = match self.index.get(key) {
                Some(&s) => {
                    self.slab[s as usize] = f;
                    s
                }
                None => {
                    let s = self.slab.len() as u32;
                    self.slab.push(f);
                    self.index.insert(key.into(), s);
                    s
                }
            };
            order[pos_of[key] as usize] = slot;
        }
        Ok(order)
    }
}
