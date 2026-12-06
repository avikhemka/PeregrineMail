//! Read-only lookups in the engine's edgehill.db for composing and confirming sends.

use anyhow::Result;
use rusqlite::{Connection, OptionalExtension, params};
use serde::Deserialize;

use crate::types::Participant;

use super::recency::{Candidate, ContactHit, Index};

#[derive(Debug, Clone, Default)]
pub struct SourceFile {
    pub id: String,
    pub filename: String,
    pub size: u64,
    pub content_type: String,
    pub content_id: Option<String>,
    pub local_filename: Option<String>,
    pub part_id: Option<String>,
    pub message_id: Option<String>,
}

/// A message of the thread being replied to / forwarded.
#[derive(Debug, Clone, Default)]
pub struct SourceMessage {
    pub id: String,
    pub account_id: String,
    pub header_message_id: String,
    pub subject: String,
    pub date: i64,
    pub from: Vec<Participant>,
    pub to: Vec<Participant>,
    pub cc: Vec<Participant>,
    pub bcc: Vec<Participant>,
    pub reply_to: Vec<Participant>,
    pub draft: bool,
    pub plaintext: bool,
    pub snippet: String,
    /// `MessageBody.value`, when downloaded (loaded only for the message being quoted).
    pub body: Option<String>,
    pub files: Vec<SourceFile>,
}

#[derive(Debug, Clone)]
pub struct SourceThread {
    pub id: String,
    pub account_id: String,
    /// Oldest first, deletion stubs excluded, drafts included (flagged).
    pub messages: Vec<SourceMessage>,
}

#[derive(Deserialize, Default)]
struct ContactJson {
    name: Option<String>,
    email: Option<String>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct FileJson {
    id: String,
    filename: Option<String>,
    size: Option<f64>,
    #[serde(rename = "contentType")]
    content_type: Option<String>,
    #[serde(rename = "contentId")]
    content_id: Option<String>,
    #[serde(rename = "localFilename")]
    local_filename: Option<String>,
    #[serde(rename = "partId")]
    part_id: Option<String>,
    #[serde(rename = "messageId")]
    message_id: Option<String>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct MessageJson {
    #[serde(rename = "hMsgId")]
    h_msg_id: Option<String>,
    subject: Option<String>,
    date: Option<f64>,
    from: Vec<ContactJson>,
    to: Vec<ContactJson>,
    cc: Vec<ContactJson>,
    bcc: Vec<ContactJson>,
    #[serde(rename = "replyTo")]
    reply_to: Vec<ContactJson>,
    draft: bool,
    plaintext: bool,
    snippet: Option<String>,
    files: Vec<FileJson>,
}

fn people(v: Vec<ContactJson>) -> Vec<Participant> {
    v.into_iter()
        .filter_map(|c| {
            let email = c.email?.trim().to_string();
            (!email.is_empty()).then(|| Participant {
                name: c.name.map(|n| n.trim().to_string()).filter(|n| !n.is_empty()),
                email,
            })
        })
        .collect()
}

fn to_source(id: String, account_id: String, data: Option<String>, date_col: Option<i64>) -> SourceMessage {
    let m: MessageJson = data.as_deref().and_then(|d| serde_json::from_str(d).ok()).unwrap_or_default();
    SourceMessage {
        id,
        account_id,
        header_message_id: m.h_msg_id.unwrap_or_default(),
        subject: m.subject.unwrap_or_default(),
        date: m.date.map(|d| d as i64).or(date_col).unwrap_or(0),
        from: people(m.from),
        to: people(m.to),
        cc: people(m.cc),
        bcc: people(m.bcc),
        reply_to: people(m.reply_to),
        draft: m.draft,
        plaintext: m.plaintext,
        snippet: m.snippet.unwrap_or_default(),
        body: None,
        files: m
            .files
            .into_iter()
            .filter(|f| !f.id.is_empty())
            .map(|f| SourceFile {
                filename: f.filename.unwrap_or_else(|| "Unnamed Attachment".into()),
                size: f.size.unwrap_or(0.0).max(0.0) as u64,
                content_type: f.content_type.unwrap_or_else(|| "application/octet-stream".into()),
                content_id: f.content_id,
                local_filename: f.local_filename,
                part_id: f.part_id,
                message_id: f.message_id,
                id: f.id,
            })
            .collect(),
    }
}

/// `Message.date` is DATETIME; the fixture/engine store unix seconds.
fn date_col(r: &rusqlite::Row, i: usize) -> rusqlite::Result<Option<i64>> {
    use rusqlite::types::ValueRef;
    Ok(match r.get_ref(i)? {
        ValueRef::Integer(n) => Some(n),
        ValueRef::Real(f) => Some(f as i64),
        _ => None,
    })
}

pub fn load_thread(conn: &Connection, thread_id: &str) -> Result<Option<SourceThread>> {
    let head: Option<Option<String>> = conn
        .prepare_cached("SELECT accountId FROM Thread WHERE id = ?1")?
        .query_row([thread_id], |r| r.get(0))
        .optional()?;
    let Some(account_id) = head else { return Ok(None) };
    let mut stmt = conn.prepare_cached(
        "SELECT id, accountId, data, date FROM Message WHERE threadId = ?1 ORDER BY date ASC, id ASC",
    )?;
    let mut rows = stmt.query([thread_id])?;
    let mut messages = Vec::new();
    while let Some(r) = rows.next()? {
        let id: String = r.get(0)?;
        if id.starts_with("deleted-") {
            continue;
        }
        messages.push(to_source(
            id,
            r.get::<_, Option<String>>(1)?.unwrap_or_default(),
            r.get(2)?,
            date_col(r, 3)?,
        ));
    }
    Ok(Some(SourceThread { id: thread_id.into(), account_id: account_id.unwrap_or_default(), messages }))
}

/// One engine message with what resuming a draft needs (CMP-7).
#[derive(Debug, Clone)]
pub struct LoadedMessage {
    pub message: SourceMessage,
    pub thread_id: Option<String>,
    pub rth_msg_id: Option<String>,
    pub fwd_msg_id: Option<String>,
    pub body: Option<String>,
}

pub fn load_message(conn: &Connection, message_id: &str) -> Result<Option<LoadedMessage>> {
    let row: Option<(String, Option<String>, Option<String>, Option<i64>, Option<String>)> = conn
        .prepare_cached("SELECT id, accountId, data, date, threadId FROM Message WHERE id = ?1")?
        .query_row([message_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, date_col(r, 3)?, r.get(4)?)))
        .optional()?;
    let Some((id, acc, data, date, thread_id)) = row else { return Ok(None) };
    let v: serde_json::Value = data.as_deref().and_then(|d| serde_json::from_str(d).ok()).unwrap_or_default();
    let s = |k: &str| v.get(k).and_then(|x| x.as_str()).filter(|x| !x.is_empty()).map(str::to_string);
    let (rth, fwd) = (s("rthMsgId"), s("fwdMsgId"));
    let message = to_source(id, acc.unwrap_or_default(), data, date);
    let body = load_body(conn, &message.id)?;
    Ok(Some(LoadedMessage {
        thread_id: thread_id.filter(|t| !t.is_empty()),
        rth_msg_id: rth,
        fwd_msg_id: fwd,
        body,
        message,
    }))
}

/// The thread id of a message.
pub fn thread_of_message(conn: &Connection, message_id: &str) -> Result<Option<String>> {
    Ok(conn
        .prepare_cached("SELECT threadId FROM Message WHERE id = ?1")?
        .query_row([message_id], |r| r.get::<_, Option<String>>(0))
        .optional()?
        .flatten())
}

/// Load the bodies of `thread`'s messages that carry an image with a Content-ID, so a body
/// image can be told from an attached photo (`attach::looks_inline`).
pub fn load_cid_bodies(conn: &Connection, thread: &mut SourceThread) -> Result<()> {
    for m in thread.messages.iter_mut() {
        if m.body.is_none()
            && m.files.iter().any(|f| f.content_id.is_some() && f.content_type.to_ascii_lowercase().starts_with("image/"))
        {
            m.body = load_body(conn, &m.id)?;
        }
    }
    Ok(())
}

pub fn load_body(conn: &Connection, message_id: &str) -> Result<Option<String>> {
    Ok(conn
        .prepare_cached("SELECT value FROM MessageBody WHERE id = ?1")?
        .query_row([message_id], |r| r.get::<_, Option<String>>(0))
        .optional()?
        .flatten())
}

/// True when a non-draft Message with this Message-ID has a copy in the account's Sent folder
/// or label (Gmail: All Mail with `\Sent`).
pub fn is_in_sent(conn: &Connection, account_id: &str, header_message_id: &str) -> Result<bool> {
    Ok(conn
        .prepare_cached(
            r"WITH sent(id) AS (
                SELECT id FROM Folder WHERE accountId = ?2 AND role = 'sent'
                UNION ALL SELECT id FROM Label WHERE accountId = ?2 AND role = 'sent')
              SELECT EXISTS (SELECT 1 FROM Message M
               WHERE M.headerMessageId = ?1 AND M.accountId = ?2 AND M.draft = 0
                 AND M.id NOT LIKE 'deleted-%'
                 AND (EXISTS (SELECT 1 FROM MessageFolder MF WHERE MF.messageId = M.id
                              AND (MF.folderId IN (SELECT id FROM sent)
                                   OR MF.remoteXGMLabels LIKE '%\\Sent%'))
                      OR EXISTS (SELECT 1 FROM json_each(M.data, '$.folders') j
                                 WHERE j.key IN (SELECT id FROM sent))
                      OR EXISTS (SELECT 1 FROM json_each(M.data, '$.labels') l
                                 WHERE l.value = '\Sent')))",
        )?
        .query_row(params![header_message_id, account_id], |r| r.get(0))?)
}

/// `(messageId, threadId)` of the sent (non-draft) copy with this Message-ID (SNZ-5).
pub fn sent_copy(conn: &Connection, account_id: &str, header_message_id: &str) -> Result<Option<(String, String)>> {
    Ok(conn
        .prepare_cached(
            "SELECT id, threadId FROM Message WHERE headerMessageId = ?1 AND accountId = ?2 AND draft = 0
               AND id NOT LIKE 'deleted-%' AND IFNULL(threadId, '') != '' ORDER BY date DESC LIMIT 1",
        )?
        .query_row(params![header_message_id, account_id], |r| Ok((r.get(0)?, r.get(1)?)))
        .optional()?)
}

/// Local draft rows still carrying this Message-ID (left over after a recovered send).
pub fn leftover_drafts(conn: &Connection, account_id: &str, header_message_id: &str) -> Result<Vec<String>> {
    let mut s = conn.prepare_cached(
        "SELECT id FROM Message WHERE headerMessageId = ?1 AND accountId = ?2 AND draft = 1",
    )?;
    let v = s
        .query_map(params![header_message_id, account_id], |r| r.get(0))?
        .collect::<rusqlite::Result<Vec<String>>>()?;
    Ok(v)
}

/// FTS5 query: every word of the input as a prefix term (implicit AND).
fn fts_query(q: &str) -> Option<String> {
    let terms: Vec<String> = q
        .split(|c: char| !c.is_alphanumeric())
        .filter(|t| !t.is_empty())
        .take(8)
        .map(|t| format!("\"{}\"*", t.to_lowercase()))
        .collect();
    (!terms.is_empty()).then(|| terms.join(" "))
}

/// Recipient autocomplete candidates (CMP-5): word-prefix match on name/email through
/// `ContactSearch` plus an exact address-prefix range on `ContactEmailIndex`; hidden contacts
/// skipped; in the engine's saturating `refs` order (people the user wrote to first); one row
/// per address; at most `pool`.
pub fn contact_candidates(conn: &Connection, query: &str, pool: usize) -> Result<Vec<Candidate>> {
    let q = query.trim();
    let Some(fts) = fts_query(q) else { return Ok(Vec::new()) };
    let lo = q.to_lowercase();
    let hi = format!("{lo}\u{10FFFF}");
    let mut stmt = conn.prepare_cached(
        // CROSS JOIN pins the join order: matching ids first, then primary-key lookups. Left
        // to itself the planner walks ContactBrowseIndex (hidden, refs) over every contact.
        "WITH ids(id) AS (
            SELECT content_id FROM ContactSearch WHERE ContactSearch MATCH ?1
            UNION SELECT id FROM Contact WHERE email >= ?2 AND email < ?3)
         SELECT c.email, json_extract(c.data, '$.name'), c.refs
           FROM ids CROSS JOIN Contact AS c ON c.id = ids.id
          WHERE c.hidden = 0
          ORDER BY c.refs DESC, c.email ASC LIMIT ?4",
    )?;
    let mut rows = stmt.query(params![fts, lo, hi, (pool.max(1) * 2) as i64])?;
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    while let Some(r) = rows.next()? {
        let email: Option<String> = r.get(0)?;
        let Some(email) = email.filter(|e| e.contains('@')) else { continue };
        if !seen.insert(email.to_lowercase()) {
            continue;
        }
        let name: Option<String> = r.get(1).ok().flatten();
        let refs: i64 = r.get::<_, Option<i64>>(2)?.unwrap_or(0);
        out.push(Candidate { name: name.filter(|n| !n.trim().is_empty()), email, refs });
        if out.len() >= pool {
            break;
        }
    }
    Ok(out)
}

/// Candidates fetched for re-ranking per row shown: a recently used address the engine counts
/// few `refs` for still makes the cut (and `recency::rank` adds addresses you sent to besides).
const POOL_PER_ROW: usize = 6;

/// Recipient autocomplete (CMP-5): candidates ranked by match tier, then real use (`ix`, when
/// built), then `refs`; each with its recency.
pub fn contacts_ranked(conn: &Connection, query: &str, limit: usize, ix: Option<&Index>, now: i64) -> Result<Vec<ContactHit>> {
    let cands = contact_candidates(conn, query, (limit.max(1) * POOL_PER_ROW).max(32))?;
    if query.trim().is_empty() {
        return Ok(Vec::new());
    }
    Ok(super::recency::rank(ix, cands, query, limit, now))
}
