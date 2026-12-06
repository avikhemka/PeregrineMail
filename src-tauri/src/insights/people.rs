//! Who fills your inbox and who you write to (docs/insights.md §3 card 6): one 90-day pass,
//! capped at 60,000 messages, computed when the page asks, held in memory only (never stored,
//! logged or exported).

use std::collections::{HashMap, HashSet};

use anyhow::Result;
use serde::Serialize;

use super::mail_day::{Reader, Row};

pub const WINDOW_DAYS: i64 = 90;
pub const CAP: usize = 60_000;
pub const TOP_SENDERS: usize = 8;
pub const TOP_PEOPLE: usize = 5;
/// A latency is shown beside a person only with this many replies.
pub const LATENCY_MIN: usize = 5;
/// Card 6 sentence 2: at most this many senders.
pub const SHARE_SENDERS_MAX: usize = 20;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Sender {
    pub email: String,
    pub name: String,
    pub count: i64,
    pub share: f64,
    pub person: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Replied {
    pub email: String,
    pub name: String,
    pub replies: i64,
    /// Median seconds, only with `LATENCY_MIN` or more replies.
    pub median_secs: Option<i64>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SplitShare {
    pub id: String,
    pub name: String,
    pub share: f64,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct People {
    pub received: i64,
    /// The cap was reached: "From your most recent 60,000 messages".
    pub capped: bool,
    pub senders: Vec<Sender>,
    /// Sentence 2: the fewest senders that make up half of what was received (≤ 20), and the
    /// share they bring.
    pub half_senders: i64,
    pub half_share: f64,
    pub replied: Vec<Replied>,
    pub splits: Vec<SplitShare>,
}

fn median(mut v: Vec<i64>) -> i64 {
    v.sort_unstable();
    let n = v.len();
    if n == 0 {
        0
    } else if n % 2 == 1 {
        v[n / 2]
    } else {
        (v[n / 2 - 1] + v[n / 2]) / 2
    }
}

/// The fewest senders whose counts make up half of `total` (capped), and their share.
pub fn half_of(counts_desc: &[i64], total: i64) -> (i64, f64) {
    if total <= 0 {
        return (0, 0.0);
    }
    let mut acc = 0;
    for (i, c) in counts_desc.iter().enumerate() {
        acc += c;
        if acc * 2 >= total {
            return ((i + 1) as i64, acc as f64 / total as f64);
        }
        if i + 1 >= SHARE_SENDERS_MAX {
            return (SHARE_SENDERS_MAX as i64, acc as f64 / total as f64);
        }
    }
    (counts_desc.len() as i64, acc as f64 / total as f64)
}

/// One display name per address: the name when every message from it carries the same one
/// (or none), else the address itself (notifications@… sent on behalf of many people).
#[derive(Default)]
struct Name<'a> {
    name: Option<&'a str>,
    varies: bool,
}

impl<'a> Name<'a> {
    fn see(&mut self, n: Option<&'a str>) {
        let Some(n) = n.map(str::trim).filter(|n| !n.is_empty()) else { return };
        match self.name {
            None => self.name = Some(n),
            Some(x) if x != n => self.varies = true,
            _ => {}
        }
    }
    fn get(&self, email: &str) -> String {
        if self.varies { email.to_string() } else { self.name.map(str::to_string).unwrap_or_else(|| email.to_string()) }
    }
}

/// The pass. `split_of`: thread id → (split id, name) for threads in a split now. `names`
/// false (`insights.people` off): the two lists are left out and only the counts come back.
pub fn compute(r: &Reader, now: i64, split_of: &dyn Fn(&HashSet<String>) -> HashMap<String, (String, String)>, names: bool) -> Result<People> {
    let from = now - WINDOW_DAYS * 86_400;
    let msgs = r.messages(from, now + 86_400, CAP)?;
    let capped = msgs.len() >= CAP;
    let recv: Vec<&Row> = msgs.iter().filter(|m| !m.from_me && !m.junk && !m.from.is_empty()).collect();
    let total = recv.len() as i64;
    let mut by: HashMap<&str, (i64, Name, bool)> = HashMap::new();
    for m in &recv {
        let e = by.entry(m.from.as_str()).or_insert((0, Name::default(), m.person));
        e.0 += 1;
        if names {
            e.1.see(m.from_name.as_deref());
        }
    }
    let mut list: Vec<(&str, (i64, Name, bool))> = by.into_iter().collect();
    list.sort_by(|a, b| b.1.0.cmp(&a.1.0).then(a.0.cmp(b.0)));
    let (half_senders, half_share) = half_of(&list.iter().map(|x| x.1.0).collect::<Vec<_>>(), total);
    if !names {
        return Ok(People { received: total, capped, half_senders, half_share, ..Default::default() });
    }
    let senders = list
        .iter()
        .take(TOP_SENDERS)
        .map(|(e, (n, name, person))| Sender { email: e.to_string(), name: name.get(e), count: *n, share: *n as f64 / total.max(1) as f64, person: *person })
        .collect();
    // Who you write to: replies in the window, by the person answered.
    let sent: Vec<&Row> = msgs.iter().filter(|m| m.from_me).collect();
    let pairs = r.replies_in(&sent, from, now + 86_400)?;
    let mut rep: HashMap<&str, (Name, Vec<i64>)> = HashMap::new();
    for (inb, out) in &pairs {
        let e = rep.entry(inb.from.as_str()).or_default();
        e.0.see(inb.from_name.as_deref());
        e.1.push((out.date - inb.date).max(0));
    }
    let mut replied: Vec<Replied> = rep
        .into_iter()
        .map(|(email, (name, lat))| Replied {
            name: name.get(email),
            replies: lat.len() as i64,
            median_secs: (lat.len() >= LATENCY_MIN).then(|| median(lat.clone())),
            email: email.to_string(),
        })
        .collect();
    replied.sort_by(|a, b| b.replies.cmp(&a.replies).then(a.email.cmp(&b.email)));
    replied.truncate(TOP_PEOPLE);
    // Received share by split (the splits module's rules, over threads in the inbox now).
    let threads: HashSet<String> = recv.iter().map(|m| m.thread.clone()).collect();
    let of = split_of(&threads);
    let mut splits = Vec::new();
    if !of.is_empty() {
        let mut per: HashMap<(String, String), i64> = HashMap::new();
        let mut inbox = 0;
        for m in &recv {
            if let Some(s) = of.get(&m.thread) {
                *per.entry(s.clone()).or_default() += 1;
                inbox += 1;
            }
        }
        let mut v: Vec<SplitShare> = per.into_iter().map(|((id, name), n)| SplitShare { id, name, share: n as f64 / inbox.max(1) as f64 }).collect();
        v.sort_by(|a, b| b.share.partial_cmp(&a.share).unwrap_or(std::cmp::Ordering::Equal).then(a.name.cmp(&b.name)));
        // "Other" last.
        v.sort_by_key(|s| s.id == "other");
        splits = v;
    }
    Ok(People { received: total, capped, senders, half_senders, half_share, replied, splits })
}
