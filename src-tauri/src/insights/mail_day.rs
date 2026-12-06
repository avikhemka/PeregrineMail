//! Mail history per local day (docs/insights.md §5.3), read from the mail DB (read-only).
//!
//! Received = messages not from you, not only in Spam or Trash, not drafts or `deleted-` stubs.
//! Sent = messages from one of your identities, not drafts or stubs. A message stored twice (in
//! two of your accounts, or two copies) counts once. "Person" is splits' own rule
//! (`splits::features::classify_message`). A reply is your message answering a person's
//! message: the In-Reply-To header's message, else the newest earlier message in the thread that
//! is not yours (`ai::reply::memory::pairs::newest_inbound_before`, answer chips' rule), arrived
//! after your previous message in that thread, once per inbound.
//!
//! Days are local in the time zone the UI passes in (never read from the machine).

use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use anyhow::Result;
use rusqlite::Connection;
use rusqlite::types::{Value, ValueRef};
use serde::{Deserialize, Serialize};

use crate::ai::reply::memory::pairs::newest_inbound_before;
use crate::appdb::activity::day_str;
use crate::appdb::insights::{MailDay, Marks, reply_bucket};
use crate::splits::features::classify_message;

/// The user's time zone as offsets: `(utc seconds from, minutes east of UTC)`, ascending. The UI
/// builds it from its own zone over the window it asks about (`name` is for the snapshot key).
#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Tz {
    pub name: String,
    pub offsets: Vec<(i64, i32)>,
}

impl Tz {
    #[cfg(test)]
    pub fn fixed(name: &str, minutes_east: i32) -> Self {
        Tz { name: name.into(), offsets: vec![(i64::MIN / 2, minutes_east)] }
    }

    /// Minutes east of UTC at `ts`.
    pub fn offset_at(&self, ts: i64) -> i32 {
        let mut off = self.offsets.first().map(|o| o.1).unwrap_or(0);
        for &(from, o) in &self.offsets {
            if from <= ts {
                off = o;
            } else {
                break;
            }
        }
        off
    }

    /// Days since 1970-01-01 of `ts` in this zone.
    pub fn day_of(&self, ts: i64) -> i64 {
        (ts + self.offset_at(ts) as i64 * 60).div_euclid(86_400)
    }

    pub fn hour_of(&self, ts: i64) -> usize {
        ((ts + self.offset_at(ts) as i64 * 60).rem_euclid(86_400) / 3600) as usize
    }

    /// The UTC second local midnight of day `d` falls on.
    pub fn day_start(&self, d: i64) -> i64 {
        let local = d * 86_400;
        let guess = local - self.offset_at(local) as i64 * 60;
        local - self.offset_at(guess) as i64 * 60
    }
}

/// One message as the pairing sees it.
#[derive(Debug, Clone)]
pub struct PMsg {
    pub date: i64,
    pub hid: String,
    pub from_me: bool,
    pub person: bool,
    pub in_reply_to: Option<String>,
}

/// Replies in one thread (sorted by date): `(answered index, reply index)`. The answered message
/// is the In-Reply-To header's message, else the newest earlier one not from you; it must be from
/// a person, arrive after your previous message in the thread, and be answered once.
pub fn pair_replies(msgs: &[PMsg]) -> Vec<(usize, usize)> {
    let owner: Vec<bool> = msgs.iter().map(|m| m.from_me).collect();
    let mut answered: HashSet<usize> = HashSet::new();
    let mut out = Vec::new();
    let mut prev_own: Option<i64> = None;
    for (i, m) in msgs.iter().enumerate() {
        if !m.from_me {
            continue;
        }
        let by_header = m.in_reply_to.as_deref().filter(|h| !h.is_empty()).and_then(|h| (0..i).rev().find(|&j| !msgs[j].from_me && msgs[j].hid == h));
        let cand = by_header.or_else(|| newest_inbound_before(&owner, i));
        if let Some(j) = cand {
            let after_prev = prev_own.is_none_or(|p| msgs[j].date > p);
            if msgs[j].person && after_prev && !answered.contains(&j) {
                answered.insert(j);
                out.push((j, i));
            }
        }
        prev_own = Some(m.date);
    }
    out
}

/// The parts of `Message.data` the counts read (one `json_extract` call).
type Extract = (Option<Vec<Who>>, Option<serde_json::Value>, Option<serde_json::Value>, Option<serde_json::Value>, Option<HashMap<String, serde_json::Value>>, Option<String>);

#[derive(Deserialize)]
struct Who {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    email: Option<String>,
}

const MSG_COLS: &str = "id, date, draft, headerMessageId, threadId,
    json_extract(data, '$.from', '$.hListUnsub', '$.hListId', '$.hPrec', '$.folders', '$.rthMsgId'),
    IFNULL(json_array_length(json_extract(data, '$.files')), 0)";

/// One row read for the counts.
#[derive(Debug, Clone)]
pub struct Row {
    pub date: i64,
    pub hid: String,
    pub thread: String,
    pub from_me: bool,
    pub person: bool,
    pub junk: bool,
    pub attach: bool,
    pub in_reply_to: Option<String>,
    pub from: String,
    pub from_name: Option<String>,
}

/// Reads mail for Insights over one connection (read-only).
pub struct Reader<'a> {
    pub c: &'a Connection,
    me: HashSet<String>,
    /// Folder ids whose role is spam or trash.
    junk: HashSet<String>,
    accounts: Vec<String>,
}

fn num(v: ValueRef) -> i64 {
    match v {
        ValueRef::Integer(i) => i,
        ValueRef::Real(f) => f as i64,
        _ => 0,
    }
}

impl<'a> Reader<'a> {
    pub fn new(c: &'a Connection, me: &[String]) -> Result<Self> {
        let me = me.iter().map(|m| m.trim().to_ascii_lowercase()).filter(|m| !m.is_empty()).collect();
        let mut junk = HashSet::new();
        let mut st = c.prepare_cached("SELECT id FROM Folder WHERE role IN ('spam', 'trash')")?;
        for r in st.query_map([], |r| r.get::<_, String>(0))? {
            junk.insert(r?);
        }
        let mut st = c.prepare_cached("SELECT DISTINCT accountId FROM Folder")?;
        let accounts = st.query_map([], |r| r.get::<_, String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(Reader { c, me, junk, accounts })
    }

    fn row(&self, r: &rusqlite::Row) -> Result<Option<Row>> {
        let id: String = r.get(0)?;
        if id.starts_with("deleted-") || num(r.get_ref(2)?) != 0 {
            return Ok(None);
        }
        let date = num(r.get_ref(1)?);
        let hid: String = r.get::<_, Option<String>>(3)?.filter(|h| !h.is_empty()).unwrap_or_else(|| id.clone());
        let thread: String = r.get::<_, Option<String>>(4)?.unwrap_or_default();
        let ValueRef::Text(js) = r.get_ref(5)? else { return Ok(None) };
        let Ok((from, h1, h2, h3, folders, irt)) = serde_json::from_slice::<Extract>(js) else { return Ok(None) };
        let who = from.unwrap_or_default().into_iter().next();
        let from = who.as_ref().and_then(|w| w.email.clone()).unwrap_or_default().trim().to_ascii_lowercase();
        let from_name = who.and_then(|w| w.name);
        let list = [h1, h2, h3].iter().any(|h| h.as_ref().is_some_and(|v| !v.is_null()));
        let from_me = !from.is_empty() && self.me.contains(&from);
        let junk = folders.as_ref().is_some_and(|f| !f.is_empty() && f.keys().all(|k| self.junk.contains(k)));
        let person = !from.is_empty() && !from_me && classify_message(&from, from_name.as_deref(), list);
        Ok(Some(Row { date, hid, thread, from_me, person, junk, attach: num(r.get_ref(6)?) > 0, in_reply_to: irt.map(|s| s.trim().to_string()), from, from_name }))
    }

    /// Every message (all accounts, by `MessageListDateIndex`) with `from <= date < to`,
    /// newest first, at most `cap`; duplicate copies once (by header Message-ID).
    pub fn messages(&self, from: i64, to: i64, cap: usize) -> Result<Vec<Row>> {
        let mut out = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();
        let sql = format!("SELECT {MSG_COLS} FROM Message WHERE accountId = ?1 AND date >= ?2 AND date < ?3 ORDER BY date DESC LIMIT ?4");
        let mut st = self.c.prepare_cached(&sql)?;
        for a in &self.accounts {
            let mut rows = st.query(rusqlite::params![a, from, to, cap as i64])?;
            while let Some(r) = rows.next()? {
                if let Some(row) = self.row(r)?
                    && seen.insert(row.hid.clone())
                {
                    out.push(row);
                }
            }
        }
        out.sort_by(|a, b| b.date.cmp(&a.date));
        out.truncate(cap);
        Ok(out)
    }

    /// Every message of these threads, deduplicated, by thread then date.
    pub fn threads(&self, ids: &[String]) -> Result<HashMap<String, Vec<Row>>> {
        let mut out: HashMap<String, Vec<Row>> = HashMap::new();
        if ids.is_empty() {
            return Ok(out);
        }
        let arr = Rc::new(ids.iter().map(|s| Value::Text(s.clone())).collect::<Vec<_>>());
        let sql = format!("SELECT {MSG_COLS} FROM Message WHERE threadId IN rarray(?1)");
        let mut st = self.c.prepare_cached(&sql)?;
        let mut rows = st.query([arr])?;
        let mut seen: HashSet<(String, String)> = HashSet::new();
        while let Some(r) = rows.next()? {
            if let Some(row) = self.row(r)?
                && seen.insert((row.thread.clone(), row.hid.clone()))
            {
                out.entry(row.thread.clone()).or_default().push(row);
            }
        }
        for v in out.values_mut() {
            v.sort_by_key(|m| m.date);
        }
        Ok(out)
    }

    /// Replies (answered row, reply row) sent within `from..to`, from their threads.
    pub fn replies_in(&self, sent: &[&Row], from: i64, to: i64) -> Result<Vec<(Row, Row)>> {
        let mut ids: Vec<String> = sent.iter().map(|r| r.thread.clone()).filter(|t| !t.is_empty()).collect();
        ids.sort();
        ids.dedup();
        let threads = self.threads(&ids)?;
        let mut out = Vec::new();
        for msgs in threads.values() {
            let p: Vec<PMsg> = msgs
                .iter()
                .map(|m| PMsg { date: m.date, hid: m.hid.clone(), from_me: m.from_me, person: m.person && !m.junk, in_reply_to: m.in_reply_to.clone() })
                .collect();
            for (j, i) in pair_replies(&p) {
                if msgs[i].date >= from && msgs[i].date < to {
                    out.push((msgs[j].clone(), msgs[i].clone()));
                }
            }
        }
        Ok(out)
    }

    /// What the mail DB holds before `cutoff`, all accounts together (no account id is kept):
    /// (accounts, oldest message date, messages dated before `cutoff`), by
    /// `MessageListDateIndex`. Compared with what the first read saw, so mail that syncs later
    /// (an account's initial sync, a new account) is noticed and read (`insights::incremental`).
    pub fn marks(&self, cutoff: i64) -> Result<Marks> {
        let mut st = self.c.prepare_cached("SELECT MIN(date), COUNT(*) FROM Message WHERE accountId = ?1 AND date < ?2")?;
        let mut out = Marks { accounts: self.accounts.len() as i64, ..Default::default() };
        for a in &self.accounts {
            let (oldest, n): (Option<i64>, i64) = st.query_row(rusqlite::params![a, cutoff], |r| Ok((r.get::<_, Option<i64>>(0).ok().flatten(), num(r.get_ref(1)?))))?;
            if let Some(o) = oldest.filter(|_| n > 0) {
                out.oldest = if out.count == 0 { o } else { out.oldest.min(o) };
            }
            out.count += n;
        }
        Ok(out)
    }

    /// Mail days `first..=last` (days since 1970, local), every day present (empty ones too).
    pub fn days(&self, tz: &Tz, first: i64, last: i64) -> Result<Vec<MailDay>> {
        let (from, to) = (tz.day_start(first), tz.day_start(last + 1));
        let msgs = self.messages(from, to, usize::MAX >> 1)?;
        let mut days: Vec<MailDay> = (first..=last).map(|d| MailDay::empty(&day_str(d))).collect();
        let idx = |ts: i64| -> Option<usize> {
            let d = tz.day_of(ts);
            (d >= first && d <= last).then(|| (d - first) as usize)
        };
        let mut sent: Vec<&Row> = Vec::new();
        for m in &msgs {
            let Some(k) = idx(m.date) else { continue };
            let d = &mut days[k];
            if m.from_me {
                d.sent += 1;
                d.sent_hours[tz.hour_of(m.date)] += 1;
                sent.push(m);
            } else if !m.junk && !m.from.is_empty() {
                d.recv += 1;
                d.recv_person += m.person as i64;
                d.recv_attach += m.attach as i64;
            }
        }
        for (inb, rep) in self.replies_in(&sent, from, to)? {
            let Some(k) = idx(rep.date) else { continue };
            let d = &mut days[k];
            d.replies += 1;
            d.reply_hist[reply_bucket((rep.date - inb.date).max(0))] += 1;
        }
        Ok(days)
    }
}
