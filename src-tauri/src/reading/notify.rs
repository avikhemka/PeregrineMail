//! NAV-7 (new-mail notifications for chosen splits) and ACT-6 (mute) decisions.
//!
//! On every `mail:changed` with message ids, each message not seen before is classified:
//! - **muted thread** (`reading.mutedThreads`): never notifies. A real message from someone
//!   else dated at/after the mute, on a thread that is (back) in the inbox, archives the thread
//!   (Gmail: remove the inbox label; Microsoft 365: move Inbox → Archive) through an engine task.
//! - otherwise it notifies when: `notify.enabled`, unread, not a draft, not from the user, the
//!   account has reached `idle` at least once since launch (no notifications during the first
//!   sync), dated no earlier than app start (60 s clock skew allowed), and its thread is in one
//!   of `notify.splits` (split id or name, `"other"`, or `"inbox"` = any inbox thread).

use std::collections::HashSet;
use std::rc::Rc;

use anyhow::Result;
use rusqlite::types::Value as SqlValue;
use rusqlite::{Connection, OptionalExtension, params};
use serde::Deserialize;

use crate::engine::protocol::{CategoryRef, Task, TaskKind, TaskTarget};

pub const CLOCK_SKEW_SECS: i64 = 60;

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Candidate {
    pub id: String,
    pub thread_id: String,
    pub date: i64,
    pub draft: bool,
    pub unread: bool,
    /// Lower-cased From addresses.
    pub from: Vec<String>,
    pub from_name: String,
    pub subject: String,
    pub snippet: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Decision {
    Ignore,
    Notify,
    MuteArchive,
}

pub struct Ctx<'a> {
    pub enabled: bool,
    pub started_at: i64,
    pub account_ready: bool,
    pub me: &'a HashSet<String>,
    /// `mutedAt` when the thread is muted.
    pub muted_at: Option<i64>,
    pub in_inbox: bool,
    /// The thread's split (id, name), when it is an inbox thread.
    pub split: Option<(&'a str, &'a str)>,
    pub notify_splits: &'a [String],
}

pub fn split_selected(split: Option<(&str, &str)>, in_inbox: bool, wanted: &[String]) -> bool {
    wanted.iter().any(|w| {
        let w = w.trim();
        (w.eq_ignore_ascii_case("inbox") && in_inbox)
            || split.is_some_and(|(id, name)| w == id || w.eq_ignore_ascii_case(name) || (w.eq_ignore_ascii_case("other") && id == "other"))
    })
}

pub fn decide(m: &Candidate, cx: &Ctx) -> Decision {
    let from_me = m.from.iter().any(|f| cx.me.contains(f));
    if m.draft || m.id.starts_with("deleted-") || from_me || m.from.is_empty() {
        return Decision::Ignore;
    }
    if let Some(at) = cx.muted_at {
        return if m.date >= at && cx.in_inbox { Decision::MuteArchive } else { Decision::Ignore };
    }
    if !cx.enabled || !cx.account_ready || !m.unread || m.date < cx.started_at - CLOCK_SKEW_SECS {
        return Decision::Ignore;
    }
    if !split_selected(cx.split, cx.in_inbox, cx.notify_splits) {
        return Decision::Ignore;
    }
    Decision::Notify
}

/// Notification text: one message → sender / subject / snippet; several → a count.
pub fn render(ms: &[&Candidate]) -> Option<(String, String)> {
    match ms {
        [] => None,
        [m] => {
            let subject = if m.subject.trim().is_empty() { "(no subject)" } else { m.subject.trim() };
            let snippet: String = m.snippet.chars().take(140).collect();
            let body = if snippet.trim().is_empty() { subject.to_string() } else { format!("{subject}\n{}", snippet.trim()) };
            Some((m.from_name.clone(), body))
        }
        many => {
            let mut names: Vec<&str> = Vec::new();
            for m in many {
                if !names.contains(&m.from_name.as_str()) {
                    names.push(&m.from_name);
                }
            }
            let who = if names.len() <= 2 { names.join(", ") } else { format!("{}, {} and others", names[0], names[1]) };
            Some((format!("{} new messages", many.len()), who))
        }
    }
}

// ---- mail DB (read-only) -------------------------------------------------------------------

#[derive(Deserialize, Default)]
#[serde(default)]
struct ContactJson {
    name: Option<String>,
    email: Option<String>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct MsgJson {
    date: Option<f64>,
    from: Vec<ContactJson>,
    unread: Option<bool>,
    snippet: Option<String>,
    subject: Option<String>,
}

pub fn candidates(c: &Connection, account_id: &str, ids: &[String]) -> Result<Vec<Candidate>> {
    let arr: Rc<Vec<SqlValue>> = Rc::new(ids.iter().map(|s| SqlValue::Text(s.clone())).collect());
    let mut s = c.prepare_cached(
        "SELECT id, threadId, draft, unread, data, date, subject FROM Message WHERE id IN rarray(?1) AND accountId = ?2",
    )?;
    let rows = s.query_map(params![arr, account_id], |r| {
        let data: Option<String> = r.get(4)?;
        let m: MsgJson = data.as_deref().and_then(|d| serde_json::from_str(d).ok()).unwrap_or_default();
        let col_date: Option<f64> = r.get::<_, Option<f64>>(5).ok().flatten();
        let first = m.from.first();
        Ok(Candidate {
            id: r.get(0)?,
            thread_id: r.get::<_, Option<String>>(1)?.unwrap_or_default(),
            draft: r.get::<_, Option<i64>>(2)?.unwrap_or(0) != 0,
            unread: m.unread.unwrap_or(r.get::<_, Option<i64>>(3)?.unwrap_or(0) != 0),
            date: m.date.or(col_date).unwrap_or(0.0) as i64,
            from_name: first
                .and_then(|c| c.name.clone().filter(|n| !n.trim().is_empty()).or_else(|| c.email.clone()))
                .unwrap_or_else(|| "New mail".into()),
            from: m.from.iter().filter_map(|c| c.email.as_ref()).map(|e| e.trim().to_lowercase()).collect(),
            subject: m.subject.or(r.get::<_, Option<String>>(6)?).unwrap_or_default(),
            snippet: m.snippet.unwrap_or_default(),
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct CatJson {
    role: Option<String>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ThreadJson {
    folders: Vec<CatJson>,
    labels: Vec<CatJson>,
}

pub fn thread_in_inbox(c: &Connection, account_id: &str, thread_id: &str) -> Result<bool> {
    let data: Option<Option<String>> = c
        .prepare_cached("SELECT data FROM Thread WHERE id = ?1 AND accountId = ?2")?
        .query_row(params![thread_id, account_id], |r| r.get(0))
        .optional()?;
    let t: ThreadJson = data.flatten().as_deref().and_then(|d| serde_json::from_str(d).ok()).unwrap_or_default();
    Ok(t.folders.iter().chain(&t.labels).any(|c| c.role.as_deref() == Some("inbox")))
}

/// A Folder/Label with `role` (a Label wins, like Gmail's inbox).
pub fn category(c: &Connection, account_id: &str, role: &str) -> Result<Option<CategoryRef>> {
    Ok(c.prepare_cached(
        "SELECT 'Label', id, path FROM Label WHERE accountId = ?1 AND role = ?2
         UNION ALL SELECT 'Folder', id, path FROM Folder WHERE accountId = ?1 AND role = ?2",
    )?
    .query_row(params![account_id, role], |r| {
        let cls: String = r.get(0)?;
        Ok(CategoryRef {
            cls: if cls == "Label" { "Label" } else { "Folder" },
            id: r.get(1)?,
            aid: account_id.to_string(),
            path: r.get::<_, Option<String>>(2)?.unwrap_or_default(),
            role: role.to_string(),
        })
    })
    .optional()?)
}

/// ACT-6: take a muted thread out of the inbox. Gmail: remove the inbox label. Microsoft 365:
/// move its Inbox copies to Archive. None when the account has no usable categories.
pub fn archive_task(aid: &str, thread_id: &str, inbox: Option<CategoryRef>, archive: Option<CategoryRef>) -> Option<Task> {
    let inbox = inbox?;
    let t = vec![thread_id.to_string()];
    let kind = if inbox.cls == "Label" {
        TaskKind::ChangeLabelsTask { thread_ids: t, labels_to_add: vec![], labels_to_remove: vec![inbox] }
    } else {
        TaskKind::ChangeFolderTask {
            target: TaskTarget::Threads(t),
            folder: archive?,
            source_folder_ids: vec![inbox.id],
            restore_placements: None,
        }
    };
    Some(Task::new(aid, kind))
}
