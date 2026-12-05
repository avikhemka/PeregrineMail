//! "Write in my voice" (PRD AI-6): pick the user's own sent emails as style examples.
//!
//! Selection works on the read-only mail DB in two cheap steps:
//!
//! 1. **Candidates** (metadata only, no bodies): messages of the newest threads in the
//!    account's Sent folder / Gmail Sent label (`ThreadCategory` ordered by
//!    `lastMessageSentTimestamp`, the `ThreadListCategorySentIndex`), plus, when the draft has
//!    recipients, this account's sent threads found by an FTS lookup of each recipient's
//!    address in `ThreadSearch` (`to_`/`from_`), newest first. Only messages the user sent count: Gmail `\Sent` label,
//!    a copy in the Sent folder, or the account address as sender. Without a Sent mailbox the
//!    newest messages of the account (`MessageListDateIndex`) are scanned for the address.
//! 2. **Ranking**, then bodies one by one until enough samples fit: (a) sent to one of the
//!    draft's recipients, (b) the same kind (reply vs new email), (c) newest. Quoted history and
//!    signatures are removed; very short, auto-generated and near-duplicate messages skipped.
//!
//! Every step is bounded (threads scanned, bodies rendered), so drafting stays fast on a
//! 100k-thread mailbox (`timing_100k` below; budget `ai.voice_samples` in bench/budgets.json).

use std::collections::{BTreeMap, HashSet};

use rusqlite::{Connection, OptionalExtension, params_from_iter};

use super::context::{html_to_text, truncate_chars};
use crate::db::sanitize;

/// Draft requests: up to 12 samples of ≤ 800 chars, ≤ 9,000 chars in all.
pub const DRAFT_SAMPLES: usize = 12;
pub const DRAFT_SAMPLE_CHARS: usize = 800;
pub const DRAFT_TOTAL_CHARS: usize = 9_000;
/// "Generate from my sent mail": a wider, recency-ordered sample.
pub const STYLE_SAMPLES: usize = 36;
pub const STYLE_SAMPLE_CHARS: usize = 700;
pub const STYLE_TOTAL_CHARS: usize = 22_000;
/// Shortest sample worth sending (chars after cleaning).
pub const MIN_CHARS: usize = 40;
/// At most this many recipient-matched samples, so the general voice is still represented.
const MAX_MATCHED_SHARE: f32 = 0.67;

#[derive(Debug, Clone)]
pub struct VoiceQuery {
    pub account_id: String,
    /// The account address (lower-cased when compared).
    pub email: String,
    /// Addresses the draft goes to (To/Cc, and for a reply the thread's participants).
    pub recipients: Vec<String>,
    /// Kind of the draft: `Some(true)` reply, `Some(false)` new email, `None` no preference.
    pub reply: Option<bool>,
    /// The thread being replied to: already in the prompt, so not used as an example.
    pub exclude_thread: Option<String>,
    pub max_samples: usize,
    pub max_chars: usize,
    pub total_chars: usize,
    /// Sent threads scanned for candidates (newest first).
    pub max_threads: usize,
    /// Bodies rendered at most (each is a sanitise + text pass).
    pub max_bodies: usize,
}

impl VoiceQuery {
    /// Samples for a draft (12 × 800 chars, 9,000 in all).
    pub fn draft(account_id: &str, email: &str, recipients: Vec<String>, reply: bool, exclude_thread: Option<String>) -> Self {
        Self {
            account_id: account_id.into(),
            email: email.into(),
            recipients,
            reply: Some(reply),
            exclude_thread,
            max_samples: DRAFT_SAMPLES,
            max_chars: DRAFT_SAMPLE_CHARS,
            total_chars: DRAFT_TOTAL_CHARS,
            max_threads: 200,
            max_bodies: 40,
        }
    }

    /// Samples for generating a style profile: the newest sent mail, any kind.
    pub fn style(account_id: &str, email: &str) -> Self {
        Self {
            account_id: account_id.into(),
            email: email.into(),
            recipients: Vec::new(),
            reply: None,
            exclude_thread: None,
            max_samples: STYLE_SAMPLES,
            max_chars: STYLE_SAMPLE_CHARS,
            total_chars: STYLE_TOTAL_CHARS,
            max_threads: 600,
            max_bodies: 120,
        }
    }
}

/// One example of the user's writing.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct VoiceSample {
    pub text: String,
    /// The draft recipient it was also sent to (name, else address): "to <name>".
    pub to: Option<String>,
    pub reply: bool,
}

#[derive(serde::Deserialize, Default)]
#[serde(default)]
struct Contact {
    name: Option<String>,
    email: Option<String>,
}

#[derive(serde::Deserialize, Default)]
#[serde(default)]
struct MsgData {
    from: Vec<Contact>,
    to: Vec<Contact>,
    cc: Vec<Contact>,
    bcc: Vec<Contact>,
    subject: String,
    plaintext: bool,
    #[serde(rename = "rthMsgId")]
    rth_msg_id: Option<String>,
    labels: Vec<String>,
    folders: BTreeMap<String, serde_json::Value>,
    #[serde(rename = "hListId")]
    h_list_id: Option<String>,
    #[serde(rename = "hListUnsub")]
    h_list_unsub: Option<String>,
    #[serde(rename = "hPrec")]
    h_prec: Option<String>,
}

struct Candidate {
    id: String,
    date: i64,
    plaintext: bool,
    reply: bool,
    /// First draft recipient this message also went to.
    matched: Option<String>,
}

/// Lower-cased, trimmed addresses without the user's own and without duplicates.
pub fn normalize_recipients<'a>(addrs: impl IntoIterator<Item = &'a str>, me: &str, cap: usize) -> Vec<String> {
    let me = me.trim().to_ascii_lowercase();
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for a in addrs {
        let a = a.trim().trim_matches(|c| c == '<' || c == '>').to_ascii_lowercase();
        if a.is_empty() || !a.contains('@') || a == me || !seen.insert(a.clone()) {
            continue;
        }
        out.push(a);
        if out.len() >= cap {
            break;
        }
    }
    out
}

fn is_reply_subject(s: &str) -> bool {
    let l = s.trim_start().to_lowercase();
    ["re:", "re :", "aw:", "sv:", "antw:", "réf:"].iter().any(|p| l.starts_with(p))
}

/// Auto-generated mail the user "sent": calendar responses, auto-replies, list traffic.
fn looks_automatic(m: &MsgData) -> bool {
    if m.h_list_id.is_some() || m.h_list_unsub.is_some() {
        return true;
    }
    if m.h_prec.as_deref().is_some_and(|p| matches!(p.trim().to_ascii_lowercase().as_str(), "bulk" | "list" | "junk" | "auto_reply")) {
        return true;
    }
    let s = m.subject.trim_start().to_lowercase();
    const PREFIXES: &[&str] = &[
        "automatic reply",
        "auto:",
        "autoreply",
        "auto-reply",
        "out of office",
        "out of the office",
        "accepted:",
        "declined:",
        "tentative:",
        "tentatively accepted:",
        "invitation:",
        "updated invitation",
        "canceled:",
        "cancelled:",
        "canceled event",
        "cancelled event",
        "read:",
        "undeliverable:",
        "delivery status notification",
    ];
    PREFIXES.iter().any(|p| s.starts_with(p))
}

fn automatic_text(t: &str) -> bool {
    let l = t.to_lowercase();
    [
        "this is an automatically generated",
        "this message was automatically generated",
        "auto-generated message",
        "i am currently out of the office",
        "i'm currently out of the office",
        "i am out of the office",
        "i'm out of the office",
        "has invited you to",
        "invitation from google calendar",
    ]
    .iter()
    .any(|p| l.contains(p))
}

/// Remove what is not the user's own writing from body text that already has the quoted
/// blocks the sanitiser recognises removed: a signature after `-- `, mobile footers, and any
/// quoted history the sanitiser missed (`On … wrote:`, `-----Original Message-----`, an
/// Outlook `From:` / `Sent:` header block, `>` lines).
pub fn clean_sample(text: &str) -> String {
    let lines: Vec<&str> = text.lines().collect();
    let mut out: Vec<&str> = Vec::with_capacity(lines.len());
    for (i, line) in lines.iter().enumerate() {
        let t = line.trim();
        let l = t.to_lowercase();
        let sig = t == "--" || *line == "-- " || t == "—" || t == "__" || t.starts_with("____");
        let footer = l.starts_with("sent from my ")
            || l.starts_with("get outlook for ")
            || l.starts_with("sent from outlook")
            || l.starts_with("sent with ")
            || l.starts_with("sent via ");
        let original = (l.starts_with("-----") && l.contains("original message")) || l.starts_with("begin forwarded message")
            || (l.starts_with("---------- forwarded message"));
        let ends_wrote = l.ends_with("wrote:") || l.ends_with("a écrit :") || l.ends_with("schrieb:");
        // Nothing but a quote (or nothing) follows.
        let then_quote = lines[i + 1..].iter().find(|n| !n.trim().is_empty()).is_none_or(|n| n.trim_start().starts_with('>'));
        let wrote = ends_wrote && (opens_attribution(&l) || then_quote);
        // A wrapped attribution: "On Mon, … <x@y>" with "wrote:" on the next line.
        let wrapped = wrote
            && !opens_attribution(&l)
            && out.iter().rev().find(|x| !x.trim().is_empty()).is_some_and(|x| opens_attribution(&x.trim().to_lowercase()));
        let outlook = l.starts_with("from:")
            && lines.iter().skip(i + 1).take(4).any(|n| {
                let n = n.trim().to_lowercase();
                n.starts_with("sent:") || n.starts_with("date:") || n.starts_with("subject:")
            });
        if wrapped {
            while out.last().is_some_and(|x| x.trim().is_empty()) {
                out.pop();
            }
            out.pop();
        }
        if sig || footer || original || wrote || wrapped || outlook {
            break;
        }
        if t.starts_with('>') {
            continue;
        }
        out.push(line);
    }
    // The opening half of an attribution whose "wrote:" line the sanitiser already removed.
    while out.last().is_some_and(|x| x.trim().is_empty()) {
        out.pop();
    }
    if out.last().is_some_and(|x| dangling_attribution(x.trim())) {
        out.pop();
    }
    out.join("\n").trim().to_string()
}

/// "On …", "Le …", "Am …": how a reply attribution starts (lower-cased line).
fn opens_attribution(l: &str) -> bool {
    l.starts_with("on ") || l.starts_with("le ") || l.starts_with("am ")
}

/// A last line that is an attribution cut before its "wrote:": "On Mon, Jan 1, 2026 at 10:00
/// AM Bob Stone <bob@x.com>" (ends in an address) or "On Mon, 1 Jan 2026 10:00, Bob Stone"
/// (a year and a time). Narrow on purpose: the user's own last line may start with "On".
fn dangling_attribution(t: &str) -> bool {
    if !opens_attribution(&t.to_lowercase()) {
        return false;
    }
    let address = t.ends_with('>') && t.rfind('<').is_some_and(|p| t[p..].contains('@'));
    let b = t.as_bytes();
    let year = b.windows(4).any(|w| w.iter().all(u8::is_ascii_digit) && (w[..2] == *b"19" || w[..2] == *b"20"));
    let time = b.windows(4).any(|w| w[0].is_ascii_digit() && w[1] == b':' && w[2].is_ascii_digit() && w[3].is_ascii_digit())
        || b.windows(5).any(|w| w[0].is_ascii_digit() && w[1].is_ascii_digit() && w[2] == b':' && w[3].is_ascii_digit() && w[4].is_ascii_digit());
    address || (year && time)
}

/// Lower-case alphanumeric words, for near-duplicate detection.
fn words(s: &str) -> Vec<String> {
    s.split(|c: char| !c.is_alphanumeric()).filter(|w| !w.is_empty()).map(str::to_lowercase).collect()
}

/// Near-duplicates: same opening, or ≥ 80 % of distinct words shared.
fn near_duplicate(a: &[String], b: &[String]) -> bool {
    if a.is_empty() || b.is_empty() {
        return false;
    }
    let n = 12.min(a.len()).min(b.len());
    if n >= 8 && a[..n] == b[..n] {
        return true;
    }
    let sa: HashSet<&String> = a.iter().collect();
    let sb: HashSet<&String> = b.iter().collect();
    let inter = sa.intersection(&sb).count() as f32;
    let small = sa.len().min(sb.len()) as f32;
    small > 0.0 && inter / small >= 0.8 && (sa.len() as f32 / sb.len() as f32 - 1.0).abs() < 0.6
}

fn label(c: &Contact) -> String {
    let name = c.name.as_deref().map(str::trim).filter(|n| !n.is_empty() && !n.contains('@'));
    name.map(String::from).unwrap_or_else(|| c.email.clone().unwrap_or_default())
}

fn placeholders(n: usize, start: usize) -> String {
    (0..n).map(|i| format!("?{}", start + i)).collect::<Vec<_>>().join(",")
}

/// Sent-mailbox ids (Folder / Label with role `sent`) of the account.
fn sent_ids(conn: &Connection, account_id: &str) -> rusqlite::Result<Vec<String>> {
    let mut st = conn.prepare_cached(
        "SELECT id FROM Folder WHERE accountId = ?1 AND role = 'sent' UNION ALL SELECT id FROM Label WHERE accountId = ?1 AND role = 'sent'",
    )?;
    let ids = st.query_map([account_id], |r| r.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
    Ok(ids)
}

/// FTS hits read per recipient before they are narrowed to the account's sent threads.
const RECIPIENT_FTS_HITS: usize = 2_000;

/// The account's newest sent threads where `addr` appears as a sender or recipient (FTS over
/// `ThreadSearch`, which spans every account, narrowed to `sent` mailbox ids and ordered by
/// `lastMessageSentTimestamp`; empty when there is no index). Plan: the FTS hits probe
/// `ThreadCategory_val_id (value, id)`, then a sort of the few that remain.
fn threads_with(conn: &Connection, sent: &[String], addr: &str, limit: usize) -> Vec<String> {
    let q = format!("{{to_ from_}} : {}", crate::search::compile::fts_phrase(addr, false));
    let run = || -> rusqlite::Result<Vec<String>> {
        let sql = format!(
            "SELECT id FROM ThreadCategory WHERE value IN ({}) AND id IN \
             (SELECT content_id FROM ThreadSearch WHERE ThreadSearch MATCH ?1 LIMIT ?2) \
             ORDER BY lastMessageSentTimestamp DESC LIMIT ?3",
            placeholders(sent.len(), 4)
        );
        let mut st = conn.prepare_cached(&sql)?;
        let mut args: Vec<rusqlite::types::Value> = vec![q.clone().into(), (RECIPIENT_FTS_HITS as i64).into(), (limit as i64).into()];
        args.extend(sent.iter().map(|s| s.clone().into()));
        let v = st.query_map(params_from_iter(args), |r| r.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
        Ok(v)
    };
    if sent.is_empty() {
        return Vec::new();
    }
    run().unwrap_or_default()
}

/// Below this many sent threads, sorting them all is cheaper than walking the date index.
const SENT_SORT_MAX: usize = 2_000;

/// The newest `limit` threads in the `sent` mailboxes. Two plans, picked by a cheap capped
/// count over `ThreadCategory_val_id`: few sent threads → read them by `(value, id)` and sort
/// (≤ 2,000 rows, ~3 ms on the 100k fixture); many → walk `ThreadListCategorySentIndex`
/// newest first (`+value` stops SQLite using `val_id`) and stop at the limit. The walk alone
/// scans every category row of every account when the account has fewer than `limit` sent
/// threads (20–30 ms); the sort alone sorts ~20k rows on a busy Gmail account (~200 ms cold).
fn newest_sent_threads(conn: &Connection, sent: &[String], limit: usize) -> rusqlite::Result<Vec<String>> {
    let ph = placeholders(sent.len(), 2);
    let count_sql = format!("SELECT count(*) FROM (SELECT 1 FROM ThreadCategory WHERE value IN ({ph}) LIMIT ?1)");
    let mut args: Vec<rusqlite::types::Value> = vec![((SENT_SORT_MAX + 1) as i64).into()];
    args.extend(sent.iter().map(|s| s.clone().into()));
    let n: i64 = conn.prepare_cached(&count_sql)?.query_row(params_from_iter(args.iter()), |r| r.get(0))?;
    let hint = if n as usize > SENT_SORT_MAX { "+" } else { "" };
    let sql = format!("SELECT id FROM ThreadCategory WHERE {hint}value IN ({ph}) ORDER BY lastMessageSentTimestamp DESC LIMIT ?1");
    args[0] = (limit as i64).into();
    let mut st = conn.prepare_cached(&sql)?;
    let v = st.query_map(params_from_iter(args), |r| r.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
    Ok(v)
}

type Row = (String, String, i64, Option<String>);

fn rows_for_threads(conn: &Connection, account_id: &str, threads: &[String]) -> rusqlite::Result<Vec<Row>> {
    let mut out = Vec::new();
    for chunk in threads.chunks(400) {
        let sql = format!(
            // `+accountId`: look up by `MessageListThreadIndex`, not the account's date index.
            "SELECT id, threadId, date, data FROM Message WHERE threadId IN ({}) AND +accountId = ?1 \
             AND IFNULL(draft, 0) = 0 AND id NOT LIKE 'deleted-%'",
            placeholders(chunk.len(), 2)
        );
        let mut st = conn.prepare(&sql)?;
        let mut args: Vec<&str> = vec![account_id];
        args.extend(chunk.iter().map(String::as_str));
        let mut rows = st.query(params_from_iter(args))?;
        while let Some(r) = rows.next()? {
            out.push((r.get(0)?, r.get(1)?, r.get::<_, Option<f64>>(2)?.unwrap_or(0.0) as i64, r.get(3)?));
        }
    }
    Ok(out)
}

/// The user's own sent messages, best first (see the module doc), with their metadata.
fn candidates(conn: &Connection, q: &VoiceQuery) -> rusqlite::Result<Vec<Candidate>> {
    let me = q.email.trim().to_ascii_lowercase();
    let sent = sent_ids(conn, &q.account_id)?;
    let mut rows: Vec<Row> = Vec::new();
    if sent.is_empty() {
        // No Sent mailbox known (yet): the newest messages of the account, from the address.
        let mut st = conn.prepare_cached(
            "SELECT id, threadId, date, data FROM Message WHERE accountId = ?1 AND IFNULL(draft, 0) = 0 \
             AND id NOT LIKE 'deleted-%' AND lower(json_extract(data, '$.from[0].email')) = ?2 \
             AND id IN (SELECT id FROM Message WHERE accountId = ?1 ORDER BY date DESC LIMIT ?3)",
        )?;
        let mut r = st.query(rusqlite::params![q.account_id, me, (q.max_threads * 8) as i64])?;
        while let Some(x) = r.next()? {
            rows.push((x.get(0)?, x.get(1)?, x.get::<_, Option<f64>>(2)?.unwrap_or(0.0) as i64, x.get(3)?));
        }
    } else {
        let mut threads = newest_sent_threads(conn, &sent, q.max_threads)?;
        // Older conversations with the draft's recipients (this account's sent threads only).
        let mut have: HashSet<String> = threads.iter().cloned().collect();
        for addr in q.recipients.iter().take(4) {
            for t in threads_with(conn, &sent, addr, 60) {
                if have.insert(t.clone()) {
                    threads.push(t);
                }
            }
        }
        if let Some(x) = &q.exclude_thread {
            threads.retain(|t| t != x);
        }
        rows = rows_for_threads(conn, &q.account_id, &threads)?;
    }
    let sent_set: HashSet<&str> = sent.iter().map(String::as_str).collect();
    let recips: HashSet<&str> = q.recipients.iter().map(String::as_str).collect();
    let mut out = Vec::new();
    for (id, thread_id, date, data) in rows {
        if q.exclude_thread.as_deref() == Some(thread_id.as_str()) {
            continue;
        }
        let Some(m) = data.as_deref().and_then(|d| serde_json::from_str::<MsgData>(d).ok()) else { continue };
        let from_me = m.from.first().and_then(|c| c.email.as_deref()).is_some_and(|e| e.trim().eq_ignore_ascii_case(&me));
        let in_sent = m.labels.iter().any(|l| l == "\\Sent") || m.folders.keys().any(|f| sent_set.contains(f.as_str()));
        if !(from_me || in_sent) || looks_automatic(&m) {
            continue;
        }
        let matched = m
            .to
            .iter()
            .chain(&m.cc)
            .chain(&m.bcc)
            .find(|c| c.email.as_deref().is_some_and(|e| recips.contains(e.trim().to_ascii_lowercase().as_str())))
            .map(label);
        let reply = m.rth_msg_id.as_deref().is_some_and(|s| !s.trim().is_empty()) || is_reply_subject(&m.subject);
        out.push(Candidate { id, date, plaintext: m.plaintext, reply, matched });
    }
    // (a) to a recipient of the draft, (b) the same kind, (c) newest.
    out.sort_by(|a, b| {
        let key = |c: &Candidate| (c.matched.is_some(), q.reply.is_some_and(|r| r == c.reply));
        key(b).cmp(&key(a)).then(b.date.cmp(&a.date)).then(a.id.cmp(&b.id))
    });
    Ok(out)
}

/// Pick samples for `q` (see the module doc). Bounded: at most `q.max_bodies` bodies read.
pub fn select(conn: &Connection, q: &VoiceQuery) -> anyhow::Result<Vec<VoiceSample>> {
    let cands = candidates(conn, q)?;
    let mut body_st = conn.prepare_cached("SELECT value FROM MessageBody WHERE id = ?1")?;
    let max_matched = ((q.max_samples as f32 * MAX_MATCHED_SHARE).round() as usize).max(1);
    let mut out: Vec<VoiceSample> = Vec::new();
    let mut seen: Vec<Vec<String>> = Vec::new();
    let (mut used, mut bodies, mut matched) = (0usize, 0usize, 0usize);
    for c in cands {
        if out.len() >= q.max_samples || bodies >= q.max_bodies || q.total_chars.saturating_sub(used) < MIN_CHARS {
            break;
        }
        if c.matched.is_some() && matched >= max_matched {
            continue;
        }
        let Some(body) = body_st.query_row([&c.id], |r| r.get::<_, Option<String>>(0)).optional()?.flatten() else { continue };
        bodies += 1;
        // Very large bodies are newsletters or pasted documents, not someone's own voice.
        if body.len() > 200_000 {
            continue;
        }
        let text = clean_sample(&html_to_text(&sanitize::render_body(&body, c.plaintext).html));
        if text.chars().count() < MIN_CHARS || automatic_text(&text) {
            continue;
        }
        let w = words(&text);
        if seen.iter().any(|s| near_duplicate(s, &w)) {
            continue;
        }
        let room = q.max_chars.min(q.total_chars - used);
        let (cut, _) = truncate_chars(&text, room.saturating_sub(4));
        if cut.chars().count() < MIN_CHARS {
            continue;
        }
        used += cut.chars().count();
        seen.push(w);
        if c.matched.is_some() {
            matched += 1;
        }
        out.push(VoiceSample { text: cut, to: c.matched, reply: c.reply });
    }
    Ok(out)
}

/// Answer chips' reply memory (`ai/reply/memory`): a page of the account's sent threads, newest
/// first (`offset`, `limit`). Without a Sent mailbox, the threads of the account's newest
/// messages from its own address.
pub fn sent_thread_page(conn: &Connection, account_id: &str, email: &str, offset: usize, limit: usize) -> rusqlite::Result<Vec<String>> {
    let sent = sent_ids(conn, account_id)?;
    if sent.is_empty() {
        let mut st = conn.prepare_cached(
            "SELECT threadId FROM Message WHERE accountId = ?1 AND IFNULL(draft, 0) = 0 AND id NOT LIKE 'deleted-%' \
             AND lower(json_extract(data, '$.from[0].email')) = ?2 GROUP BY threadId ORDER BY max(date) DESC LIMIT ?3 OFFSET ?4",
        )?;
        let v = st
            .query_map(rusqlite::params![account_id, email.trim().to_ascii_lowercase(), limit as i64, offset as i64], |r| r.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        return Ok(v);
    }
    let sql = format!(
        "SELECT id FROM ThreadCategory WHERE value IN ({}) ORDER BY lastMessageSentTimestamp DESC LIMIT ?1 OFFSET ?2",
        placeholders(sent.len(), 3)
    );
    let mut st = conn.prepare_cached(&sql)?;
    let mut args: Vec<rusqlite::types::Value> = vec![(limit as i64).into(), (offset as i64).into()];
    args.extend(sent.iter().map(|s| s.clone().into()));
    let v = st.query_map(params_from_iter(args), |r| r.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
    Ok(v)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    fn db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE Message (id, accountId, data, date, draft, threadId);
             CREATE TABLE MessageBody (id, value, fetchedAt);
             CREATE TABLE Folder (id, accountId, path, role);
             CREATE TABLE Label (id, accountId, path, role);
             CREATE TABLE ThreadCategory (id, value, lastMessageSentTimestamp);
             CREATE VIRTUAL TABLE ThreadSearch USING fts5(tokenize = 'porter unicode61', content_id UNINDEXED, subject, to_, from_, categories, body);
             INSERT INTO Label VALUES ('sent', 'a', '[Gmail]/Sent Mail', 'sent');",
        )
        .unwrap();
        conn
    }

    struct M<'a> {
        id: &'a str,
        thread: &'a str,
        date: i64,
        from: &'a str,
        to: &'a [(&'a str, &'a str)],
        subject: &'a str,
        reply: bool,
        body: &'a str,
        extra: serde_json::Value,
    }

    fn put(conn: &Connection, m: M) {
        let to: Vec<_> = m.to.iter().map(|(n, e)| serde_json::json!({"name": n, "email": e})).collect();
        let mut data = serde_json::json!({
            "from": [{"email": m.from}], "to": to, "subject": m.subject,
            "plaintext": !m.body.starts_with('<'),
            "labels": if m.from == "me@x.com" { vec!["\\Sent"] } else { vec!["\\Inbox"] },
        });
        if m.reply {
            data["rthMsgId"] = "<parent@x>".into();
        }
        if let Some(o) = m.extra.as_object() {
            for (k, v) in o {
                data[k] = v.clone();
            }
        }
        conn.execute("INSERT INTO Message VALUES (?1,'a',?2,?3,0,?4)", rusqlite::params![m.id, data.to_string(), m.date, m.thread]).unwrap();
        conn.execute("INSERT INTO MessageBody VALUES (?1,?2,0)", rusqlite::params![m.id, m.body]).unwrap();
        conn.execute(
            "INSERT OR REPLACE INTO ThreadCategory VALUES (?1,'sent',?2)",
            rusqlite::params![m.thread, m.date],
        )
        .unwrap();
        let tos: Vec<&str> = m.to.iter().map(|(_, e)| *e).collect();
        conn.execute(
            "INSERT INTO ThreadSearch (content_id, subject, to_, from_, categories, body) VALUES (?1,?2,?3,?4,'','')",
            rusqlite::params![m.thread, m.subject, tos.join(" "), m.from],
        )
        .unwrap();
    }

    fn mine<'a>(id: &'a str, date: i64, to: &'a [(&'a str, &'a str)], reply: bool, body: &'a str) -> M<'a> {
        M { id, thread: id, date, from: "me@x.com", to, subject: if reply { "Re: plans" } else { "Plans" }, reply, body, extra: serde_json::json!({}) }
    }

    const BOB: &[(&str, &str)] = &[("Bob Stone", "bob@y.com")];
    const ANN: &[(&str, &str)] = &[("Ann Lee", "ann@z.com")];

    fn q(recips: &[&str], reply: bool) -> VoiceQuery {
        VoiceQuery::draft("a", "me@x.com", recips.iter().map(|s| s.to_string()).collect(), reply, None)
    }

    #[test]
    fn priority_recipient_then_kind_then_recency() {
        let c = db();
        put(&c, mine("new-ann", 50, ANN, false, "Hi Ann, the slides are attached; let me know what you think of them."));
        put(&c, mine("reply-ann", 40, ANN, true, "Thanks Ann, that works for me. I will book the room for Thursday at ten."));
        put(&c, mine("old-bob", 10, BOB, false, "Yo Bob — beers on Friday? Bring the gang, it has been far too long, mate."));
        put(&c, mine("old-bob-re", 5, BOB, true, "Ha, sounds great Bob. Count me in for the match on Saturday afternoon then."));
        let s = select(&c, &q(&["bob@y.com"], true)).unwrap();
        let firsts: Vec<String> = s.iter().map(|x| x.text.chars().take(6).collect()).collect();
        // Bob first (reply before new), then the reply to Ann, then newest.
        assert_eq!(firsts, ["Ha, so", "Yo Bob", "Thanks", "Hi Ann"]);
        assert_eq!(s[0].to.as_deref(), Some("Bob Stone"));
        assert!(s[0].reply && !s[1].reply);
        assert_eq!(s[2].to, None);
        // No recipients and a new email: kind, then recency.
        let s = select(&c, &q(&[], false)).unwrap();
        let firsts: Vec<&str> = s.iter().map(|x| &x.text[..5]).collect();
        assert_eq!(firsts, ["Hi An", "Yo Bo", "Thank", "Ha, s"]);
    }

    #[test]
    fn only_own_mail_and_skips_short_auto_and_duplicates() {
        let c = db();
        let long = "Thanks for the update, I will review it tomorrow and get back to you with notes.";
        put(&c, mine("m1", 100, BOB, false, long));
        put(&c, mine("m2", 90, BOB, false, "Thanks for the update, I will review it tomorrow and get back to you with my notes."));
        put(&c, mine("short", 80, BOB, false, "ok, thanks!"));
        put(&c, M { subject: "Accepted: Weekly sync", ..mine("cal", 70, BOB, false, "Alex has accepted this invitation and will attend the meeting.") });
        put(&c, M { extra: serde_json::json!({"hListId": "<news.x.com>"}), ..mine("list", 60, BOB, false, "Our newsletter this week covers many interesting topics for you.") });
        put(&c, mine("ooo", 55, BOB, false, "I am currently out of the office until Monday with limited access to email."));
        put(&c, M { from: "bob@y.com", ..mine("theirs", 50, &[("Me", "me@x.com")], false, "A message Bob wrote that is long enough to count as a sample.") });
        put(&c, mine("ok2", 40, ANN, false, "<p>Sure, Friday works for me. See you at the office around ten.</p>"));
        let s = select(&c, &q(&[], false)).unwrap();
        let texts: Vec<&str> = s.iter().map(|x| x.text.as_str()).collect();
        assert_eq!(texts, [long, "Sure, Friday works for me. See you at the office around ten."]);
    }

    #[test]
    fn quotes_and_signatures_are_removed() {
        let t = "Sounds good, see you then.\n\nBest,\nAlex\n-- \nAlex Rivera | Acme\n+1 555 0100";
        assert_eq!(clean_sample(t), "Sounds good, see you then.\n\nBest,\nAlex");
        assert_eq!(clean_sample("Yes please.\n\nSent from my iPhone"), "Yes please.");
        assert_eq!(clean_sample("Fine by me.\nOn Mon, 1 Jan 2026, Bob <b@y.com> wrote:\n> hi"), "Fine by me.");
        assert_eq!(clean_sample("Agreed.\n> quoted\nmore of mine"), "Agreed.\nmore of mine");
        assert_eq!(clean_sample("Will do.\n\nFrom: Bob\nSent: Monday\nTo: me\nSubject: x\n\nold"), "Will do.");
        assert_eq!(clean_sample("Noted.\n-----Original Message-----\nold"), "Noted.");
        // Wrapped attributions (plain-text replies): the sanitiser may or may not have
        // removed the "wrote:" line and the quote.
        let attr = "On Mon, Jan 1, 2026 at 10:00 AM Bob Stone <bob@longcompany.com>";
        assert_eq!(clean_sample(&format!("Fine by me.\n\n{attr}")), "Fine by me.");
        assert_eq!(clean_sample(&format!("Fine by me.\n\n{attr}\n")), "Fine by me.");
        assert_eq!(clean_sample(&format!("Fine by me.\n\n{attr}\nwrote:\n> hi")), "Fine by me.");
        assert_eq!(clean_sample(&format!("Fine by me.\n\n{attr}\nwrote:")), "Fine by me.");
        assert_eq!(clean_sample("Fine by me.\n\nOn Mon, Jan 1, 2026 at 10:00 AM Bob\nStone <bob@y.com> wrote:"), "Fine by me.");
        assert_eq!(clean_sample("Fine by me.\n\nOn Mon, Jan 1, 2026 at 10:00 AM Bob\nStone <bob@y.com> wrote:\n\n> hi"), "Fine by me.");
        assert_eq!(clean_sample("Fine by me.\nOn Mon, 1 Jan 2026 10:00, Bob Stone"), "Fine by me.");
        // The user's own last line starting with "On" stays.
        assert_eq!(clean_sample("Let's talk then.\nOn Friday I'm out."), "Let's talk then.\nOn Friday I'm out.");
        assert_eq!(clean_sample("Plan below.\nOn 3 March 2026 we launch."), "Plan below.\nOn 3 March 2026 we launch.");
        // A line of the user's that happens to end in "wrote:" mid-message stays.
        assert_eq!(clean_sample("Here is what she wrote:\nthe plan is fine."), "Here is what she wrote:\nthe plan is fine.");
        // End to end: an HTML reply with a Gmail quote and a signature.
        let c = db();
        put(&c, mine(
            "g",
            1,
            BOB,
            true,
            "<div dir=\"ltr\">Great, let's lock in Tuesday afternoon for the review.<br>-- <br>Alex Rivera</div>\
             <div class=\"gmail_quote\">On Mon, Bob wrote:<blockquote>old text from Bob</blockquote></div>",
        ));
        let s = select(&c, &q(&[], true)).unwrap();
        assert_eq!(s[0].text, "Great, let's lock in Tuesday afternoon for the review.");
    }

    #[test]
    fn budget_and_caps() {
        let c = db();
        let para = "This is a fairly long paragraph about the project that I wrote to a colleague. ";
        for i in 0..30 {
            let body = format!("Message number {i}. {}", para.repeat(3 + i % 5));
            let id = format!("m{i}");
            let id: &'static str = Box::leak(id.into_boxed_str());
            let body: &'static str = Box::leak(body.into_boxed_str());
            put(&c, mine(id, 1000 - i as i64, ANN, false, body));
        }
        let s = select(&c, &q(&[], false)).unwrap();
        // near-duplicates: every message shares the paragraph, so the opening words differ but
        // the word sets overlap ≥ 80 %: only one survives.
        assert_eq!(s.len(), 1);
        // Distinct messages: the count cap and the per-sample cap hold.
        let c = db();
        for i in 0..30 {
            let body: String = (0..120).map(|w| format!("w{i}x{w} ")).collect();
            let id: &'static str = Box::leak(format!("d{i}").into_boxed_str());
            let body: &'static str = Box::leak(body.into_boxed_str());
            put(&c, mine(id, 1000 - i as i64, ANN, false, body));
        }
        let s = select(&c, &q(&[], false)).unwrap();
        assert_eq!(s.len(), DRAFT_SAMPLES);
        assert!(s.iter().all(|x| x.text.chars().count() <= DRAFT_SAMPLE_CHARS));
        let total: usize = s.iter().map(|x| x.text.chars().count()).sum();
        assert!(total <= DRAFT_TOTAL_CHARS, "{total}");
        // A small total budget stops early.
        let mut small = q(&[], false);
        small.total_chars = 1500;
        let s = select(&c, &small).unwrap();
        let total: usize = s.iter().map(|x| x.text.chars().count()).sum();
        assert!(total <= 1500 && s.len() == 2, "{total} {}", s.len());
    }

    #[test]
    fn recipient_matches_are_capped_and_thread_excluded() {
        let c = db();
        for i in 0..20 {
            let body: String = (0..30).map(|w| format!("b{i}y{w} ")).collect();
            let id: &'static str = Box::leak(format!("bob{i}").into_boxed_str());
            let body: &'static str = Box::leak(body.into_boxed_str());
            put(&c, mine(id, 500 - i as i64, BOB, false, body));
        }
        for i in 0..20 {
            let body: String = (0..30).map(|w| format!("a{i}z{w} ")).collect();
            let id: &'static str = Box::leak(format!("ann{i}").into_boxed_str());
            let body: &'static str = Box::leak(body.into_boxed_str());
            put(&c, mine(id, 1000 - i as i64, ANN, false, body));
        }
        let mut qq = q(&["bob@y.com"], false);
        qq.exclude_thread = Some("bob0".into());
        let s = select(&c, &qq).unwrap();
        assert_eq!(s.len(), DRAFT_SAMPLES);
        let to_bob = s.iter().filter(|x| x.to.is_some()).count();
        assert_eq!(to_bob, 8, "two thirds at most");
        assert!(s[..8].iter().all(|x| x.to.as_deref() == Some("Bob Stone")));
        assert!(!s.iter().any(|x| x.text.starts_with("b0y0")), "the current thread is not an example");
    }

    #[test]
    fn old_mail_to_a_recipient_is_found_beyond_the_recent_window() {
        let c = db();
        put(&c, mine("old-bob", 1, BOB, false, "Bob, the contract is signed; thanks for pushing it over the line."));
        for i in 0..20 {
            let body: String = (0..20).map(|w| format!("n{i}q{w} ")).collect();
            let id: &'static str = Box::leak(format!("n{i}").into_boxed_str());
            let body: &'static str = Box::leak(body.into_boxed_str());
            put(&c, mine(id, 1000 - i as i64, ANN, false, body));
        }
        let mut qq = q(&["bob@y.com"], false);
        qq.max_threads = 5; // the recent window does not reach Bob's thread
        let s = select(&c, &qq).unwrap();
        assert_eq!(s[0].to.as_deref(), Some("Bob Stone"));
        assert!(s[0].text.starts_with("Bob, the contract"));
    }

    #[test]
    fn recipient_lookup_ignores_other_accounts_and_inbound_mail() {
        let c = db();
        // 80 threads with Bob first in FTS rowid order: inbound mail and the other mailbox.
        for i in 0..80 {
            let t = format!("noise{i}");
            let cat = if i % 2 == 0 { "inbox" } else { "other-sent" };
            c.execute("INSERT INTO ThreadCategory VALUES (?1, ?2, ?3)", rusqlite::params![t, cat, 2000 + i]).unwrap();
            c.execute(
                "INSERT INTO ThreadSearch (content_id, subject, to_, from_, categories, body) VALUES (?1,'x','me@x.com','bob@y.com','','')",
                [&t],
            )
            .unwrap();
        }
        put(&c, mine("old-bob", 1, BOB, false, "Bob, the contract is signed; thanks for pushing it over the line."));
        for i in 0..20 {
            let body: String = (0..20).map(|w| format!("n{i}q{w} ")).collect();
            let id: &'static str = Box::leak(format!("n{i}").into_boxed_str());
            let body: &'static str = Box::leak(body.into_boxed_str());
            put(&c, mine(id, 1000 - i as i64, ANN, false, body));
        }
        assert_eq!(threads_with(&c, &["sent".into()], "bob@y.com", 60), ["old-bob"]);
        let mut qq = q(&["bob@y.com"], false);
        qq.max_threads = 5;
        let s = select(&c, &qq).unwrap();
        assert_eq!(s[0].to.as_deref(), Some("Bob Stone"));
        assert!(s[0].text.starts_with("Bob, the contract"));
    }

    #[test]
    fn newest_sent_threads_same_answer_with_either_plan() {
        let c = db();
        let ins = |id: String, v: &str, d: i64| c.execute("INSERT INTO ThreadCategory VALUES (?1, ?2, ?3)", rusqlite::params![id, v, d]).unwrap();
        for i in 0..3000 {
            ins(format!("x{i}"), "inbox", i);
        }
        // Few sent threads: fewer than the limit, sort plan.
        for i in 0..7 {
            ins(format!("s{i}"), "sent", (i * 37) % 11);
        }
        let few = newest_sent_threads(&c, &["sent".into(), "nope".into()], 200).unwrap();
        assert_eq!(few, ["s5", "s2", "s4", "s1", "s6", "s3", "s0"]);
        // Many sent threads: index-walk plan.
        for i in 0..(SENT_SORT_MAX as i64 + 50) {
            ins(format!("m{i}"), "sent2", 10_000 + i);
        }
        let many = newest_sent_threads(&c, &["sent2".into()], 3).unwrap();
        let top = SENT_SORT_MAX as i64 + 49;
        assert_eq!(many, [format!("m{top}"), format!("m{}", top - 1), format!("m{}", top - 2)]);
        assert!(newest_sent_threads(&c, &["none".into()], 200).unwrap().is_empty());
    }

    #[test]
    fn without_a_sent_mailbox_the_address_is_used() {
        let c = db();
        c.execute("DELETE FROM Label", []).unwrap();
        put(&c, mine("m1", 10, BOB, false, "Thanks for the update, I will review it tomorrow and get back to you."));
        put(&c, M { from: "bob@y.com", ..mine("m2", 20, &[], false, "Not mine but long enough to be considered as a sample here.") });
        let s = select(&c, &q(&[], false)).unwrap();
        assert_eq!(s.len(), 1);
        assert!(s[0].text.starts_with("Thanks for the update"));
    }

    #[test]
    fn recipients_normalised() {
        let r = normalize_recipients([" Bob@Y.com", "me@x.com", "bob@y.com", "nope", "<ann@z.com>"], "ME@x.com", 10);
        assert_eq!(r, ["bob@y.com", "ann@z.com"]);
        assert_eq!(normalize_recipients(["a@b.c", "d@e.f"], "x@y.z", 1).len(), 1);
    }

    /// Against the committed small fixture: real engine-shaped rows, both account kinds.
    #[test]
    fn small_fixture_both_accounts() {
        let path = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../tests/fixtures/db/small.db");
        let c = Connection::open_with_flags(&path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        for (acct, me) in [("g7f3a9c1", "alex@acme-workspace.test"), ("m2e8b4d6", "alex.rivera@contoso-corp.test")] {
            let s = select(&c, &VoiceQuery::draft(acct, me, vec![], true, None)).unwrap();
            assert!(!s.is_empty(), "{acct}");
            assert!(s.iter().all(|x| x.text.chars().count() >= MIN_CHARS && x.text.chars().count() <= DRAFT_SAMPLE_CHARS));
            let s = select(&c, &VoiceQuery::style(acct, me)).unwrap();
            assert!(!s.is_empty(), "{acct}");
        }
    }

    /// `scripts/bench.sh`: sample selection on the 100k fixture (budget `ai.voice_samples`).
    #[test]
    #[ignore]
    fn timing_100k() {
        let path = std::env::var_os("PEREGRINE_FIXTURE_DB")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|| std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../build/fixtures/edgehill.db"));
        assert!(path.exists(), "generate {} first", path.display());
        let c = Connection::open_with_flags(&path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        let me = "alex@acme-workspace.test";
        // Recipients: someone the user wrote to.
        let to: String = c
            .query_row(
                "SELECT json_extract(data, '$.to[0].email') FROM Message WHERE accountId = 'g7f3a9c1' AND data LIKE '%\\Sent%' ORDER BY date DESC LIMIT 1 OFFSET 500",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let mut times = Vec::new();
        let mut n = 0;
        for i in 0..30 {
            let recips = if i % 2 == 0 { vec![to.clone()] } else { vec![] };
            let s = Instant::now();
            let v = select(&c, &VoiceQuery::draft("g7f3a9c1", me, recips, i % 3 == 0, None)).unwrap();
            times.push(s.elapsed().as_secs_f64() * 1e3);
            n = n.max(v.len());
        }
        assert!(n > 0);
        times.sort_by(|a, b| a.partial_cmp(b).unwrap());
        let p = |q: f64| times[((times.len() - 1) as f64 * q).round() as usize];
        println!("voice samples (draft)  p50 {:.2} ms  p95 {:.2} ms  max {:.2} ms", p(0.5), p(0.95), times[times.len() - 1]);
        // An account with few (or no) sent threads yet: the thread step must not walk the
        // whole category index. A small real category, and one with no rows.
        let small: String = c
            .query_row("SELECT value FROM ThreadCategory GROUP BY value HAVING count(*) BETWEEN 20 AND 200 LIMIT 1", [], |r| r.get(0))
            .unwrap();
        let mut times = Vec::new();
        for i in 0..30 {
            let sent = if i % 2 == 0 { vec![small.clone()] } else { vec!["no-such-mailbox".to_string()] };
            let s = Instant::now();
            newest_sent_threads(&c, &sent, 200).unwrap();
            threads_with(&c, &sent, &to, 60);
            times.push(s.elapsed().as_secs_f64() * 1e3);
        }
        times.sort_by(|a, b| a.partial_cmp(b).unwrap());
        let p = |q: f64| times[((times.len() - 1) as f64 * q).round() as usize];
        println!("voice samples (few sent threads)  p50 {:.2} ms  p95 {:.2} ms  max {:.2} ms", p(0.5), p(0.95), times[times.len() - 1]);
        let s = Instant::now();
        let v = select(&c, &VoiceQuery::style("g7f3a9c1", me)).unwrap();
        println!("voice samples (style generation): {} samples in {:.2} ms", v.len(), s.elapsed().as_secs_f64() * 1e3);
    }
}

