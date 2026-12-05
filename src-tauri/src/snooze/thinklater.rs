//! Think later (docs/focus-mode.md §5): a pile for mail that needs thought before an answer.
//!
//! Not a snooze: nothing moves on the server and there is no default wake time. A parked
//! conversation stays in the server inbox (the phone still shows it); Peregrine's inbox views
//! leave it out (`PinSource::inbox_hidden`) and the `thinklater` view lists it
//! (`PinSource::pile`). It comes back ("back": in the inbox again, lifted to the top with an
//! inbox pin, still listed in the pile) at the time the user chose, gently (no notification),
//! or at once when someone else replies. Archiving it anywhere takes it off the pile view
//! (the view only lists threads still in an inbox); an entry out of every inbox for
//! `GONE_RETENTION_SECS` is dropped, so an undo or a server-side undo still finds it.
//!
//! State: the app DB setting `workflow.thinkLater` (a small JSON list, like
//! `workflow.returned`; internal, never in settings.json). The scheduler's `next_due_at`
//! reads the earliest `resurfaceAt` of a parked entry from it, so one timer serves everything.

use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use std::sync::Arc;

use rusqlite::params;
use rusqlite::types::Value as SqlValue;
use serde::{Deserialize, Serialize};

use super::{Result, Workflow, WorkflowError, moves};
use crate::db::InboxPin;
use crate::types::{MailChangedEvent, SnoozeTarget, ThinkLaterView};

/// App DB setting holding the pile (read by `AppDb::next_due_at` too).
pub const THINK_LATER_KEY: &str = crate::appdb::THINK_LATER_KEY;
pub const BACK_TIME: &str = "time";
pub const BACK_REPLY: &str = "reply";
/// An entry whose thread has been out of every inbox this long is dropped.
pub const GONE_RETENTION_SECS: i64 = 7 * 86_400;
/// The pile is small by nature; this bounds the setting's size all the same.
pub const MAX_ENTRIES: usize = 5_000;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Entry {
    pub account_id: String,
    pub thread_id: String,
    /// When it was (last) parked; replies from others after this bring it back.
    pub added_at: i64,
    /// The gentle resurfacing time the user chose (none by default).
    #[serde(default)]
    pub resurface_at: Option<i64>,
    /// When it came back (None while parked).
    #[serde(default)]
    pub back_at: Option<i64>,
    #[serde(default)]
    pub back_reason: Option<String>,
    /// First seen out of every inbox (archived, trashed, moved: here or elsewhere).
    #[serde(default)]
    pub gone_since: Option<i64>,
    /// The thread's `lastMessageReceivedTimestamp` when it was parked: a message from someone
    /// else dated after it is new to the thread (whatever the local clock or sync delay says).
    #[serde(default)]
    pub seen: Option<i64>,
}

impl Entry {
    fn parked(&self) -> bool {
        self.back_at.is_none()
    }

    /// A message (any kind: a person, an approval system, an auto-reply) from someone other
    /// than the user that is new to the thread since it was parked. New mail is never kept out
    /// of sight.
    fn brought_back_by(&self, m: &moves::Msg, me: &HashSet<String>) -> bool {
        let since = match self.seen {
            Some(t) => t + 1,
            None => self.added_at,
        };
        m.thread_id == self.thread_id && m.is_reply_from_other(me, since)
    }
}

/// Thread id → (account, unread, in an inbox, last received) for the given ids, from the mail DB.
type ThreadState = (String, bool, bool, i64);
fn thread_states(c: &rusqlite::Connection, ids: &[String]) -> anyhow::Result<HashMap<String, ThreadState>> {
    let arr: Rc<Vec<SqlValue>> = Rc::new(ids.iter().map(|s| SqlValue::Text(s.clone())).collect());
    let mut out = HashMap::new();
    let mut s = c.prepare_cached("SELECT id, accountId, unread, lastMessageReceivedTimestamp FROM Thread WHERE id IN rarray(?1)")?;
    let mut rows = s.query(params![arr.clone()])?;
    while let Some(r) = rows.next()? {
        let id: String = r.get(0)?;
        let acct: Option<String> = r.get(1)?;
        let unread = r.get::<_, Option<f64>>(2)?.unwrap_or(0.0) > 0.0;
        let lmrt = r.get::<_, Option<f64>>(3)?.unwrap_or(0.0) as i64;
        out.insert(id, (acct.unwrap_or_default(), unread, false, lmrt));
    }
    // In an inbox: a ThreadCategory row whose category has the inbox role (Folder or Label).
    let mut s = c.prepare_cached(
        "SELECT DISTINCT tc.id FROM ThreadCategory tc
           WHERE tc.id IN rarray(?1) AND tc.inAllMail = 1
             AND (tc.value IN (SELECT id FROM Folder WHERE role = 'inbox')
                  OR tc.value IN (SELECT id FROM Label WHERE role = 'inbox'))",
    )?;
    let mut rows = s.query(params![arr])?;
    while let Some(r) = rows.next()? {
        let id: String = r.get(0)?;
        if let Some(e) = out.get_mut(&id) {
            e.2 = true;
        }
    }
    Ok(out)
}

impl Workflow {
    /// The entries (a copy to edit; `tl_shared` for reads).
    pub(crate) fn tl_entries(&self) -> Vec<Entry> {
        self.tl_shared().as_ref().clone()
    }

    fn tl_shared(&self) -> Arc<Vec<Entry>> {
        let mut c = self.tl_cache.lock();
        if let Some(v) = c.as_ref() {
            return v.clone();
        }
        let v: Arc<Vec<Entry>> = Arc::new(self.appdb.setting_get(THINK_LATER_KEY).ok().flatten().unwrap_or_default());
        *c = Some(v.clone());
        v
    }

    fn tl_save(&self, v: &[Entry]) -> Result<()> {
        let r = self.appdb.setting_set(THINK_LATER_KEY, v);
        // On a failed write, read the setting again next time.
        *self.tl_cache.lock() = r.is_ok().then(|| Arc::new(v.to_vec()));
        r?;
        self.mail.pins_changed();
        Ok(())
    }

    fn tl_changed(&self) {
        self.events.think_later_changed();
    }

    fn tl_view(e: &Entry, unread: bool) -> ThinkLaterView {
        ThinkLaterView {
            account_id: e.account_id.clone(),
            thread_id: e.thread_id.clone(),
            added_at: e.added_at,
            resurface_at: e.resurface_at,
            back_at: e.back_at,
            back_reason: e.back_reason.clone(),
            unread,
        }
    }

    /// Park (or re-park) these conversations, with an optional gentle resurfacing time (or
    /// change the time of ones already parked). `resurface_at` must be in the future.
    pub fn think_later_set(&self, items: &[SnoozeTarget], resurface_at: Option<i64>, now: i64) -> Result<Vec<ThinkLaterView>> {
        if items.is_empty() {
            return Ok(Vec::new());
        }
        if resurface_at.is_some_and(|t| t <= now) {
            return Err(WorkflowError::Invalid("the time to bring it back has already passed".into()));
        }
        let ids: Vec<String> = items.iter().map(|i| i.thread_id.clone()).collect();
        let states = super::mail_err(self.mail.with_conn(|c| thread_states(c, &ids)))?;
        for i in items {
            match states.get(&i.thread_id) {
                Some((acct, _, true, _)) if *acct == i.account_id => {}
                // Only an inbox conversation can be parked: anything else would sit on the pile
                // unseen (the pile lists inbox conversations) and could later hide a return.
                Some((acct, _, false, _)) if *acct == i.account_id => {
                    return Err(WorkflowError::Invalid("Only conversations in the Inbox can go on Think later".into()));
                }
                _ => return Err(WorkflowError::NotFound(format!("thread {}", i.thread_id))),
            }
        }
        let lmrt = |id: &str| states.get(id).map(|s| s.3);
        let _g = self.op.lock();
        let mut v = self.tl_entries();
        for i in items {
            match v.iter_mut().find(|e| e.thread_id == i.thread_id && e.account_id == i.account_id) {
                Some(e) => {
                    if !e.parked() {
                        e.added_at = now;
                        e.seen = lmrt(&i.thread_id);
                    }
                    e.back_at = None;
                    e.back_reason = None;
                    e.resurface_at = resurface_at;
                    e.gone_since = None;
                }
                None => v.push(Entry {
                    account_id: i.account_id.clone(),
                    thread_id: i.thread_id.clone(),
                    added_at: now,
                    resurface_at,
                    back_at: None,
                    back_reason: None,
                    gone_since: None,
                    seen: lmrt(&i.thread_id),
                }),
            }
        }
        if v.len() > MAX_ENTRIES {
            return Err(WorkflowError::Invalid(format!("Think later holds at most {MAX_ENTRIES} conversations")));
        }
        self.tl_save(&v)?;
        // A parked conversation is not "returned" from a snooze any more.
        self.returned_remove(&ids)?;
        drop(_g);
        if resurface_at.is_some() {
            self.kick();
        }
        self.tl_changed();
        let wanted: HashSet<&str> = ids.iter().map(String::as_str).collect();
        Ok(v
            .iter()
            .filter(|e| wanted.contains(e.thread_id.as_str()))
            .map(|e| Self::tl_view(e, states.get(&e.thread_id).is_some_and(|s| s.1)))
            .collect())
    }

    /// Take these conversations off the pile (back in the inbox, if they are in one).
    pub fn think_later_remove(&self, thread_ids: &[String]) -> Result<()> {
        let _g = self.op.lock();
        if !self.tl_drop(thread_ids)?.is_empty() {
            drop(_g);
            self.tl_changed();
        }
        Ok(())
    }

    /// Z: put these conversations' entries back exactly as they were (`entries`; an id of
    /// `thread_ids` with no entry there was not on the pile and is removed).
    pub fn think_later_restore(&self, thread_ids: &[String], entries: &[ThinkLaterView]) -> Result<()> {
        let _g = self.op.lock();
        let replace: HashSet<&str> = thread_ids.iter().chain(entries.iter().map(|e| &e.thread_id)).map(String::as_str).collect();
        let mut v = self.tl_entries();
        let seen: HashMap<String, Option<i64>> = v.iter().map(|e| (e.thread_id.clone(), e.seen)).collect();
        v.retain(|e| !replace.contains(e.thread_id.as_str()));
        for e in entries {
            v.push(Entry {
                account_id: e.account_id.clone(),
                thread_id: e.thread_id.clone(),
                added_at: e.added_at,
                resurface_at: e.resurface_at,
                back_at: e.back_at,
                back_reason: e.back_reason.clone(),
                gone_since: None,
                seen: seen.get(&e.thread_id).copied().flatten(),
            });
        }
        self.tl_save(&v)?;
        drop(_g);
        self.kick();
        self.tl_changed();
        Ok(())
    }

    /// Drop entries; returns the ones that were on the pile (as views, for Z). Caller holds `op`.
    pub(crate) fn tl_drop(&self, thread_ids: &[String]) -> Result<Vec<ThinkLaterView>> {
        let gone: HashSet<&str> = thread_ids.iter().map(String::as_str).collect();
        let (out, keep): (Vec<Entry>, Vec<Entry>) = self.tl_entries().into_iter().partition(|e| gone.contains(e.thread_id.as_str()));
        if out.is_empty() {
            return Ok(Vec::new());
        }
        self.tl_save(&keep)?;
        Ok(out.iter().map(|e| Self::tl_view(e, false)).collect())
    }

    /// Z after something took these entries off the pile (`tl_drop`'s views): back as they
    /// were, unless the thread is on the pile again meanwhile. True when any came back.
    /// Caller holds `op`.
    pub(crate) fn tl_repark(&self, entries: &[ThinkLaterView]) -> Result<bool> {
        if entries.is_empty() {
            return Ok(false);
        }
        let mut v = self.tl_entries();
        let n = v.len();
        for e in entries {
            if v.iter().any(|x| x.thread_id == e.thread_id) {
                continue;
            }
            v.push(Entry {
                account_id: e.account_id.clone(),
                thread_id: e.thread_id.clone(),
                added_at: e.added_at,
                resurface_at: e.resurface_at,
                back_at: e.back_at,
                back_reason: e.back_reason.clone(),
                gone_since: None,
                seen: None,
            });
        }
        if v.len() == n {
            return Ok(false);
        }
        self.tl_save(&v)?;
        Ok(true)
    }

    /// The pile: entries whose thread is in an inbox, newest first. Marks entries whose thread
    /// left every inbox, and drops those gone for `GONE_RETENTION_SECS`.
    pub fn think_later_list(&self, now: i64) -> Result<Vec<ThinkLaterView>> {
        let v = self.tl_entries();
        if v.is_empty() {
            return Ok(Vec::new());
        }
        let ids: Vec<String> = v.iter().map(|e| e.thread_id.clone()).collect();
        let Some(states) = self.mail.with_conn(|c| thread_states(c, &ids))? else {
            return Ok(Vec::new());
        };
        let mut out: Vec<(i64, ThinkLaterView)> = Vec::new();
        let mut changed = false;
        let _g = self.op.lock();
        // Re-read under the lock: a set / remove may have run since.
        let mut v = self.tl_entries();
        v.retain_mut(|e| {
            match states.get(&e.thread_id) {
                Some((_, unread, true, _)) => {
                    if e.gone_since.take().is_some() {
                        changed = true;
                    }
                    out.push((e.back_at.unwrap_or(e.added_at), Self::tl_view(e, *unread)));
                    true
                }
                // Not in an inbox, or no thread row (a resync may bring it back).
                _ => match e.gone_since {
                    None => {
                        e.gone_since = Some(now);
                        changed = true;
                        true
                    }
                    Some(t) if now - t > GONE_RETENTION_SECS => {
                        changed = true;
                        false
                    }
                    Some(_) => true,
                },
            }
        });
        if changed {
            self.tl_save(&v)?;
        }
        out.sort_by(|a, b| b.0.cmp(&a.0));
        Ok(out.into_iter().map(|(_, x)| x).collect())
    }

    /// Scheduler pass: parked entries whose time came are back (gently: no notification).
    pub(crate) fn tl_tick(&self, now: i64) -> Result<bool> {
        let mut v = self.tl_entries();
        let mut changed = false;
        for e in v.iter_mut().filter(|e| e.parked() && e.resurface_at.is_some_and(|t| t <= now)) {
            e.back_at = Some(now);
            e.back_reason = Some(BACK_TIME.into());
            changed = true;
        }
        if changed {
            self.tl_save(&v)?;
        }
        Ok(changed)
    }

    /// New messages: a reply from someone else in a parked conversation brings it back now
    /// (new mail is never kept out of sight). Caller holds `op`.
    pub(crate) fn tl_on_messages(&self, ev: &MailChangedEvent, me: &HashSet<String>, msgs: &[moves::Msg], now: i64) -> Result<bool> {
        let mut v = self.tl_entries();
        let mut changed = false;
        for e in v.iter_mut().filter(|e| e.parked() && e.account_id == ev.account_id) {
            if msgs.iter().any(|m| e.brought_back_by(m, me)) {
                e.back_at = Some(now);
                e.back_reason = Some(BACK_REPLY.into());
                changed = true;
            }
        }
        if changed {
            self.tl_save(&v)?;
        }
        Ok(changed)
    }

    /// Any parked entry on this account (cheap check before reading messages).
    pub(crate) fn tl_parked_on(&self, account_id: &str) -> bool {
        self.tl_shared().iter().any(|e| e.parked() && e.account_id == account_id)
    }

    /// Launch: replies that arrived while the app was closed. Caller holds `op`.
    pub(crate) fn tl_startup(&self, me: &HashSet<String>, now: i64) -> Result<bool> {
        let mut v = self.tl_entries();
        let mut changed = false;
        for e in v.iter_mut().filter(|e| e.parked()) {
            let Some(msgs) = self.mail.with_conn(|c| moves::thread_messages(c, &e.account_id, &e.thread_id))? else {
                return Ok(false);
            };
            if msgs.iter().any(|m| e.brought_back_by(m, me)) {
                e.back_at = Some(now);
                e.back_reason = Some(BACK_REPLY.into());
                changed = true;
            }
        }
        if changed {
            self.tl_save(&v)?;
        }
        Ok(changed)
    }

    /// Account removed: drop its entries. Caller holds `op`.
    pub(crate) fn tl_forget_account(&self, account_id: &str) -> Result<()> {
        let mut v = self.tl_entries();
        let n = v.len();
        v.retain(|e| e.account_id != account_id);
        if v.len() != n {
            self.tl_save(&v)?;
        }
        Ok(())
    }

    pub(crate) fn tl_hidden(&self) -> HashSet<String> {
        self.tl_shared().iter().filter(|e| e.parked()).map(|e| e.thread_id.clone()).collect()
    }

    pub(crate) fn tl_pile(&self) -> Vec<String> {
        self.tl_shared().iter().map(|e| e.thread_id.clone()).collect()
    }

    /// Back conversations sit at the top of the inbox as of when they came back.
    pub(crate) fn tl_pins(&self) -> Vec<(String, InboxPin)> {
        self.tl_shared()
            .iter()
            .filter_map(|e| e.back_at.map(|t| (e.thread_id.clone(), InboxPin { sort_ts: t, inject: false })))
            .collect()
    }
}
