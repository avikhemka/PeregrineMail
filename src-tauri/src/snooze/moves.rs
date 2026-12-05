//! Mail-DB lookups (read-only edgehill.db) and the server-side moves for snooze / unsnooze /
//! follow-up resurfacing (engine-protocol §6 "Snoozed"; §3.5 task shapes).
//!
//! The kind of the account's `snoozed` category decides the provider shape:
//! - Gmail: `Peregrine/Snoozed` is a **Label** → `ChangeLabelsTask` (+snoozed −inbox; undo swaps).
//! - Microsoft 365: it is a **Folder** → `ChangeFolderTask` to it from the thread's folders;
//!   unsnooze = `ChangeFolderTask` to Inbox with `sourceFolderIds=[snoozed]`.

use std::collections::HashSet;
use std::rc::Rc;

use anyhow::Result;
use rusqlite::types::Value as SqlValue;
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};

use crate::engine::protocol::{CategoryRef, Task, TaskKind, TaskTarget};
use crate::types::Participant;

/// A Folder or Label row (enough to build a task's category JSON).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Cat {
    /// "Folder" | "Label"
    pub cls: String,
    pub id: String,
    pub path: String,
    #[serde(default)]
    pub role: String,
}

impl Cat {
    fn is_label(&self) -> bool {
        self.cls == "Label"
    }
    fn to_ref(&self, aid: &str) -> CategoryRef {
        CategoryRef {
            cls: if self.is_label() { "Label" } else { "Folder" },
            id: self.id.clone(),
            aid: aid.to_string(),
            path: self.path.clone(),
            role: self.role.clone(),
        }
    }
}

/// The two categories a snooze moves between, stored with the snooze so the return needs
/// no mail-DB lookup (works even while the mail DB is unavailable).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SnoozeCats {
    pub snoozed: Cat,
    pub inbox: Option<Cat>,
}

#[derive(Debug, Clone, Default)]
pub struct ThreadInfo {
    pub subject: String,
    pub participants: Vec<Participant>,
    pub last_message_at: i64,
    pub folders: Vec<Cat>,
    pub labels: Vec<Cat>,
}

impl ThreadInfo {
    pub fn in_inbox(&self) -> bool {
        self.folders.iter().chain(&self.labels).any(|c| c.role == "inbox")
    }
}

#[derive(Debug, Clone)]
pub struct Msg {
    pub id: String,
    pub thread_id: String,
    pub date: i64,
    pub draft: bool,
    pub from: Vec<String>,
    /// Bounce, out-of-office or other machine-sent message (see [`is_automated`]).
    pub automated: bool,
    /// Its own Message-ID.
    pub hmid: String,
    /// In-Reply-To (the engine's `rthMsgId`, set for received mail too).
    pub rth: Option<String>,
}

/// Senders that are never a person answering.
const AUTOMATED_LOCAL_PARTS: &[&str] = &[
    "mailer-daemon", "postmaster", "mail-daemon", "mailerdaemon", "mail-delivery-subsystem", "noreply", "no-reply",
    "no_reply", "donotreply", "do-not-reply", "do_not_reply",
];

/// Subjects auto-replies and delivery reports start with (Exchange, Gmail, Postfix, Exim, …).
const AUTOMATED_SUBJECTS: &[&str] = &[
    "automatic reply", "auto:", "autoreply", "auto-reply", "auto reply", "out of office", "out of the office",
    "ooo:", "undeliverable", "undelivered mail", "delivery status notification", "delivery failure",
    "mail delivery failed", "mail delivery failure", "delivery has failed", "returned mail", "failure notice",
    "message not delivered", "abwesenheitsnotiz", "réponse automatique", "respuesta automática",
    "risposta automatica", "automatisch antwoord",
];

/// A bounce or an auto-reply: RFC 3834 `Auto-Submitted` (anything but `no`), `X-Autoreply` /
/// `X-Autorespond`, `Precedence: auto_reply|bulk|junk|list` (engine key `hPrec`), a
/// mailer-daemon / postmaster / no-reply sender, or a DSN / out-of-office subject. Headers
/// other than Precedence are only known when the engine stored them in `extraHeaders`.
pub fn is_automated(from: &[String], subject: &str, prec: Option<&str>, extra: &serde_json::Map<String, serde_json::Value>) -> bool {
    let header = |name: &str| {
        extra
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str().unwrap_or("").trim().to_ascii_lowercase())
    };
    if header("Auto-Submitted").is_some_and(|v| v != "no") {
        return true;
    }
    if header("X-Autoreply").is_some() || header("X-Autorespond").is_some() || header("X-Autoresponder").is_some() {
        return true;
    }
    if header("Content-Type").is_some_and(|v| v.contains("report-type=delivery-status")) {
        return true;
    }
    let prec_header = header("Precedence");
    if let Some(p) = prec.or(prec_header.as_deref()) {
        let p = p.trim().to_ascii_lowercase();
        if matches!(p.as_str(), "auto_reply" | "auto-reply" | "bulk" | "junk" | "list") {
            return true;
        }
    }
    if from.iter().any(|e| {
        let local = e.split('@').next().unwrap_or("");
        AUTOMATED_LOCAL_PARTS.iter().any(|a| local == *a || local.starts_with(&format!("{a}+")))
    }) {
        return true;
    }
    let subj = subject.trim().to_lowercase();
    AUTOMATED_SUBJECTS.iter().any(|p| subj.starts_with(p))
}

impl Msg {
    /// A reply a follow-up waits for (SNZ-5): from someone else, and written by a person
    /// (not a bounce or an out-of-office auto-reply, which must not cancel the reminder).
    pub fn is_human_reply_from_other(&self, me: &HashSet<String>, since: i64) -> bool {
        !self.automated && self.is_reply_from_other(me, since)
    }

    /// A real message from someone other than the user, dated at or after `since`.
    pub fn is_reply_from_other(&self, me: &HashSet<String>, since: i64) -> bool {
        !self.draft
            && !self.id.starts_with("deleted-")
            && self.date >= since
            && !self.from.is_empty()
            && !self.from.iter().any(|e| me.contains(e))
    }
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ContactJson {
    name: Option<String>,
    email: Option<String>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct CatJson {
    id: String,
    path: String,
    role: Option<String>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ThreadJson {
    subject: Option<String>,
    participants: Vec<ContactJson>,
    lmrt: Option<f64>,
    lmt: Option<f64>,
    folders: Vec<CatJson>,
    labels: Vec<CatJson>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct MsgJson {
    date: Option<f64>,
    from: Vec<ContactJson>,
    subject: Option<String>,
    /// Precedence header (engine patch 0005).
    #[serde(rename = "hPrec")]
    h_prec: Option<String>,
    #[serde(rename = "extraHeaders")]
    extra_headers: Option<serde_json::Value>,
    #[serde(rename = "hMsgId")]
    hmid: Option<String>,
    #[serde(rename = "rthMsgId")]
    rth: Option<String>,
}

fn cats(v: Vec<CatJson>, cls: &str) -> Vec<Cat> {
    v.into_iter()
        .filter(|c| !c.id.is_empty())
        .map(|c| Cat { cls: cls.into(), id: c.id, path: c.path, role: c.role.unwrap_or_default() })
        .collect()
}

pub fn thread_info(c: &Connection, account_id: &str, thread_id: &str) -> Result<Option<ThreadInfo>> {
    let row: Option<(Option<String>, Option<String>)> = c
        .prepare_cached("SELECT data, subject FROM Thread WHERE id = ?1 AND accountId = ?2")?
        .query_row(params![thread_id, account_id], |r| Ok((r.get(0)?, r.get(1)?)))
        .optional()?;
    let Some((data, subject)) = row else { return Ok(None) };
    let t: ThreadJson = data.as_deref().and_then(|d| serde_json::from_str(d).ok()).unwrap_or_default();
    Ok(Some(ThreadInfo {
        subject: t.subject.or(subject).unwrap_or_default(),
        participants: t
            .participants
            .into_iter()
            .filter_map(|p| {
                let email = p.email?.trim().to_string();
                (!email.is_empty()).then(|| Participant { name: p.name.filter(|n| !n.is_empty()), email })
            })
            .collect(),
        last_message_at: t.lmrt.or(t.lmt).unwrap_or(0.0) as i64,
        folders: cats(t.folders, "Folder"),
        labels: cats(t.labels, "Label"),
    }))
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct BriefJson {
    subject: Option<String>,
    participants: Vec<ContactJson>,
    lmrt: Option<f64>,
    lmt: Option<f64>,
}

/// Display fields (subject, participants, last message time) of many threads in one query
/// (the Reminders list): thread id → info with no categories. Unknown ids are left out.
pub fn thread_briefs(c: &Connection, thread_ids: &[String]) -> Result<std::collections::HashMap<String, ThreadInfo>> {
    let arr: Rc<Vec<SqlValue>> = Rc::new(thread_ids.iter().map(|s| SqlValue::Text(s.clone())).collect());
    let mut st = c.prepare_cached("SELECT id, data, subject FROM Thread WHERE id IN rarray(?1)")?;
    let rows = st.query_map(params![arr], |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?, r.get::<_, Option<String>>(2)?)))?;
    let mut out = std::collections::HashMap::with_capacity(thread_ids.len());
    for row in rows {
        let (id, data, subject) = row?;
        let t: BriefJson = data.as_deref().and_then(|d| serde_json::from_str(d).ok()).unwrap_or_default();
        out.insert(
            id,
            ThreadInfo {
                subject: t.subject.or(subject).unwrap_or_default(),
                participants: t
                    .participants
                    .into_iter()
                    .filter_map(|p| {
                        let email = p.email?.trim().to_string();
                        (!email.is_empty()).then(|| Participant { name: p.name.filter(|n| !n.is_empty()), email })
                    })
                    .collect(),
                last_message_at: t.lmrt.or(t.lmt).unwrap_or(0.0) as i64,
                folders: Vec::new(),
                labels: Vec::new(),
            },
        );
    }
    Ok(out)
}

/// The account's category with `role`; a Label wins over a Folder (Gmail's inbox and
/// snoozed are Labels; Microsoft 365 has only Folders).
pub fn category(c: &Connection, account_id: &str, role: &str) -> Result<Option<Cat>> {
    Ok(c.prepare_cached(
        "SELECT 'Label', id, path, role FROM Label WHERE accountId = ?1 AND role = ?2
         UNION ALL SELECT 'Folder', id, path, role FROM Folder WHERE accountId = ?1 AND role = ?2",
    )?
    .query_row(params![account_id, role], |r| {
        Ok(Cat { cls: r.get(0)?, id: r.get(1)?, path: r.get(2)?, role: r.get::<_, Option<String>>(3)?.unwrap_or_default() })
    })
    .optional()?)
}

fn msg_row(r: &rusqlite::Row) -> rusqlite::Result<Msg> {
    let data: Option<String> = r.get(3)?;
    let m: MsgJson = data.as_deref().and_then(|d| serde_json::from_str(d).ok()).unwrap_or_default();
    let col_date: Option<f64> = r.get::<_, Option<f64>>(4).ok().flatten();
    let from: Vec<String> = m.from.into_iter().filter_map(|c| c.email).map(|e| e.trim().to_lowercase()).collect();
    let empty = serde_json::Map::new();
    let extra = m.extra_headers.as_ref().and_then(|v| v.as_object()).unwrap_or(&empty);
    let automated = is_automated(&from, m.subject.as_deref().unwrap_or(""), m.h_prec.as_deref(), extra);
    Ok(Msg {
        id: r.get(0)?,
        thread_id: r.get::<_, Option<String>>(1)?.unwrap_or_default(),
        draft: r.get::<_, Option<i64>>(2)?.unwrap_or(0) != 0,
        date: m.date.or(col_date).unwrap_or(0.0) as i64,
        from,
        automated,
        hmid: m.hmid.unwrap_or_default(),
        rth: m.rth.filter(|s| !s.is_empty()),
    })
}

/// D3 clause 5: threads on any account that reference the Message-ID (In-Reply-To or
/// References, the engine's `ThreadReference`), as (accountId, threadId).
pub fn threads_referencing(c: &Connection, hmid: &str) -> Result<Vec<(String, String)>> {
    let mut s = c.prepare_cached(
        "SELECT DISTINCT accountId, threadId FROM ThreadReference WHERE headerMessageId = ?1",
    )?;
    Ok(s.query_map([hmid], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<rusqlite::Result<_>>()?)
}

/// True when the thread on that account references the Message-ID.
pub fn thread_references(c: &Connection, account_id: &str, thread_id: &str, hmid: &str) -> Result<bool> {
    Ok(c.prepare_cached(
        "SELECT 1 FROM ThreadReference WHERE accountId = ?1 AND threadId = ?2 AND headerMessageId = ?3 LIMIT 1",
    )?
    .query_row(params![account_id, thread_id, hmid], |_| Ok(()))
    .optional()?
    .is_some())
}

/// Messages by id (one account), for `mail:changed` deltas.
pub fn messages(c: &Connection, account_id: &str, ids: &[String]) -> Result<Vec<Msg>> {
    let arr: Rc<Vec<SqlValue>> = Rc::new(ids.iter().map(|s| SqlValue::Text(s.clone())).collect());
    let mut s = c.prepare_cached(
        "SELECT id, threadId, draft, data, date FROM Message WHERE id IN rarray(?1) AND accountId = ?2",
    )?;
    Ok(s.query_map(params![arr, account_id], msg_row)?.collect::<rusqlite::Result<_>>()?)
}

pub fn thread_messages(c: &Connection, account_id: &str, thread_id: &str) -> Result<Vec<Msg>> {
    let mut s = c.prepare_cached(
        "SELECT id, threadId, draft, data, date FROM Message WHERE threadId = ?1 AND accountId = ?2 ORDER BY date",
    )?;
    Ok(s.query_map(params![thread_id, account_id], msg_row)?.collect::<rusqlite::Result<_>>()?)
}

/// Folders a snooze moves out of / remembers (not Sent, Drafts, Trash, Spam, Snoozed, All).
fn movable(c: &Cat) -> bool {
    !matches!(c.role.as_str(), "sent" | "drafts" | "trash" | "spam" | "snoozed" | "all")
}

/// Where the thread was before the snooze: (folder ids, label ids).
pub fn original_placement(info: &ThreadInfo) -> (Vec<String>, Vec<String>) {
    (
        info.folders.iter().filter(|c| movable(c)).map(|c| c.id.clone()).collect(),
        info.labels.iter().filter(|c| movable(c)).map(|c| c.id.clone()).collect(),
    )
}

/// SNZ-2: move the thread out of the inbox into the snoozed folder / label.
pub fn snooze_task(aid: &str, thread_id: &str, cats: &SnoozeCats, original_folders: &[String]) -> Task {
    let t = vec![thread_id.to_string()];
    let kind = if cats.snoozed.is_label() {
        TaskKind::ChangeLabelsTask {
            thread_ids: t,
            labels_to_add: vec![cats.snoozed.to_ref(aid)],
            labels_to_remove: cats.inbox.iter().filter(|i| i.is_label()).map(|i| i.to_ref(aid)).collect(),
        }
    } else {
        TaskKind::ChangeFolderTask {
            target: TaskTarget::Threads(t),
            folder: cats.snoozed.to_ref(aid),
            // Empty = every copy outside Sent and Drafts (engine-protocol §3.5).
            source_folder_ids: original_folders.iter().filter(|f| **f != cats.snoozed.id).cloned().collect(),
            restore_placements: None,
        }
    };
    Task::new(aid, kind)
}

/// SNZ-3 / SNZ-4 / cancel: back to the inbox. `None` when the account has no inbox category.
pub fn unsnooze_task(aid: &str, thread_id: &str, cats: &SnoozeCats) -> Option<Task> {
    let inbox = cats.inbox.as_ref()?;
    let t = vec![thread_id.to_string()];
    let kind = if cats.snoozed.is_label() {
        TaskKind::ChangeLabelsTask {
            thread_ids: t,
            labels_to_add: vec![inbox.to_ref(aid)].into_iter().filter(|_| inbox.is_label()).collect(),
            labels_to_remove: vec![cats.snoozed.to_ref(aid)],
        }
    } else {
        if inbox.is_label() {
            return None;
        }
        TaskKind::ChangeFolderTask {
            target: TaskTarget::Threads(t),
            folder: inbox.to_ref(aid),
            source_folder_ids: vec![cats.snoozed.id.clone()],
            restore_placements: None,
        }
    };
    Some(Task::new(aid, kind))
}

/// SNZ-5: put a thread nobody answered back in the inbox. Gmail: add the inbox label.
/// Microsoft 365: move its copies in other folders (e.g. Archive) to Inbox. `None` when it
/// already is in the inbox or there is nothing to move (only the Sent copy): the app then
/// lifts it locally (an injected inbox pin).
pub fn resurface_task(aid: &str, thread_id: &str, info: &ThreadInfo, inbox: &Cat) -> Option<Task> {
    if info.in_inbox() {
        return None;
    }
    let t = vec![thread_id.to_string()];
    let kind = if inbox.is_label() {
        TaskKind::ChangeLabelsTask { thread_ids: t, labels_to_add: vec![inbox.to_ref(aid)], labels_to_remove: vec![] }
    } else {
        let sources: Vec<String> = info
            .folders
            .iter()
            .filter(|c| movable(c) && c.role != "inbox")
            .map(|c| c.id.clone())
            .collect();
        if sources.is_empty() {
            return None;
        }
        TaskKind::ChangeFolderTask {
            target: TaskTarget::Threads(t),
            folder: inbox.to_ref(aid),
            source_folder_ids: sources,
            restore_placements: None,
        }
    };
    Some(Task::new(aid, kind))
}
