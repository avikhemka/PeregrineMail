//! Remind me (docs/remind-me.md): one user-facing feature over the two mechanisms.
//!
//! `remind_set` picks the mechanism from where the conversation is: in an inbox → a snooze
//! ("away": it leaves the inbox on the server, back at the time); anywhere else, or on an
//! account with no Snoozed folder → a follow-up ("watch": nothing moves, put back in the inbox
//! at the time). A thread already snoozed keeps its snooze (time and mode change in place).
//! Both carry the mode: "if no reply" (a reply first brings it back and ends it) or
//! "regardless". One reminder per thread: setting one replaces the other kind too.

use std::collections::{HashMap, HashSet};

use super::{follow_up_mine, moves, ReturnedEntry, Result, SnoozeCats, Workflow, WorkflowError, MAX_FOLLOW_UP_DAYS, SNOOZE_CATS_KEY};
use crate::appdb::{FollowUp, NewFollowUp, NewSnooze, RemindOp, RemindPrev, RemindRow, Snooze};
use crate::types::{ReminderView, RemindSetResult, ReturnedView, SnoozeTarget, ThinkLaterView};

pub const KIND_AWAY: &str = "away";
pub const KIND_WATCH: &str = "watch";

/// What `remind_set` resolved for one target before anything is written.
enum Plan {
    Away { target: usize, new: NewSnooze, cats: Option<SnoozeCats> },
    Watch { target: usize, sent_message_id: Option<String>, sent_hmid: Option<String>, sent_at: Option<i64> },
}

fn check_due(due: i64, now: i64) -> Result<()> {
    if due <= now {
        return Err(WorkflowError::Invalid("pick a time in the future".into()));
    }
    if due - now > MAX_FOLLOW_UP_DAYS as i64 * 86_400 {
        return Err(WorkflowError::Invalid(format!("a reminder must be within {MAX_FOLLOW_UP_DAYS} days")));
    }
    Ok(())
}

pub(crate) fn away_view(s: &Snooze, info: Option<&moves::ThreadInfo>) -> ReminderView {
    ReminderView {
        kind: KIND_AWAY.into(),
        id: s.id.clone(),
        account_id: s.account_id.clone(),
        thread_id: s.thread_id.clone(),
        due: s.until,
        if_no_reply: s.if_no_reply,
        created_at: s.created_at,
        subject: info.map(|i| i.subject.clone()).unwrap_or_default(),
        participants: info.map(|i| i.participants.clone()).unwrap_or_default(),
        last_message_at: info.map(|i| i.last_message_at).unwrap_or(0),
        sent_at: None,
    }
}

pub(crate) fn watch_view(f: &FollowUp, info: Option<&moves::ThreadInfo>) -> ReminderView {
    ReminderView {
        kind: KIND_WATCH.into(),
        id: f.id.clone(),
        account_id: f.account_id.clone(),
        thread_id: f.thread_id.clone(),
        due: f.due,
        if_no_reply: f.cancel_on_reply,
        created_at: f.created_at,
        subject: info.map(|i| i.subject.clone()).unwrap_or_default(),
        participants: info.map(|i| i.participants.clone()).unwrap_or_default(),
        last_message_at: info.map(|i| i.last_message_at).unwrap_or(0),
        // Only a message the user sent is "sent" (none: a reminder on mail they only received).
        sent_at: follow_up_mine(f).then(|| f.sent_at.unwrap_or(f.created_at)),
    }
}

fn row_view(r: &RemindRow, info: Option<&moves::ThreadInfo>) -> ReminderView {
    match r {
        RemindRow::Away(s) => away_view(s, info),
        RemindRow::Watch(f) => watch_view(f, info),
    }
}

impl Workflow {
    /// `H` + a time (docs/remind-me.md §6.1). All targets are resolved before anything is
    /// written; an unknown thread fails the whole call. One App DB transaction for the lot.
    pub fn remind_set(&self, items: &[SnoozeTarget], due: i64, if_no_reply: bool, now: i64) -> Result<RemindSetResult> {
        if items.is_empty() {
            return Err(WorkflowError::Invalid("nothing to remind about".into()));
        }
        check_due(due, now)?;
        let me = self.me();
        let _g = self.op.lock();
        let active: HashMap<(String, String), Snooze> = self
            .appdb
            .snooze_list_active()?
            .into_iter()
            .map(|s| ((s.account_id.clone(), s.thread_id.clone()), s))
            .collect();
        // Mail-DB lookups for every target, in one connection borrow.
        let looked = super::mail_err(self.mail.with_conn(|c| {
            let mut cat_cache: HashMap<String, (Option<moves::Cat>, Option<moves::Cat>)> = HashMap::new();
            let mut out = Vec::with_capacity(items.len());
            for it in items {
                let info = moves::thread_info(c, &it.account_id, &it.thread_id)?;
                if !cat_cache.contains_key(&it.account_id) {
                    let cats = (moves::category(c, &it.account_id, "snoozed")?, moves::category(c, &it.account_id, "inbox")?);
                    cat_cache.insert(it.account_id.clone(), cats);
                }
                let (snoozed, inbox) = cat_cache[&it.account_id].clone();
                let away = active.contains_key(&(it.account_id.clone(), it.thread_id.clone()))
                    || (snoozed.is_some() && info.as_ref().is_some_and(|i| i.in_inbox()));
                let msgs = if away { Vec::new() } else { moves::thread_messages(c, &it.account_id, &it.thread_id)? };
                out.push((info, snoozed, inbox, msgs));
            }
            Ok(out)
        }))?;
        let mut plans = Vec::with_capacity(items.len());
        let mut infos = Vec::with_capacity(items.len());
        for (i, (it, (info, snoozed, inbox, msgs))) in items.iter().zip(looked).enumerate() {
            let info = info.ok_or_else(|| WorkflowError::NotFound(format!("thread {}", it.thread_id)))?;
            let key = (it.account_id.clone(), it.thread_id.clone());
            if let Some(s) = active.get(&key) {
                // Already away: only the time and mode change; it stays out of the inbox.
                plans.push(Plan::Away {
                    target: i,
                    new: NewSnooze {
                        account_id: s.account_id.clone(),
                        thread_id: s.thread_id.clone(),
                        until: due,
                        original_folder_ids: s.original_folder_ids.clone(),
                        original_label_ids: s.original_label_ids.clone(),
                        if_no_reply,
                    },
                    cats: None,
                });
            } else if let (Some(snoozed), true) = (snoozed, info.in_inbox()) {
                let (folders, labels) = moves::original_placement(&info);
                plans.push(Plan::Away {
                    target: i,
                    new: NewSnooze {
                        account_id: it.account_id.clone(),
                        thread_id: it.thread_id.clone(),
                        until: due,
                        original_folder_ids: folders,
                        original_label_ids: labels,
                        if_no_reply,
                    },
                    cats: Some(SnoozeCats { snoozed, inbox }),
                });
            } else {
                // follow_up_set's baseline: my latest message; if someone already answered
                // it, only a reply after now counts.
                let mine = msgs.iter().rev().find(|m| !m.draft && m.from.iter().any(|e| me.contains(e)));
                let answered = mine.is_some_and(|m| msgs.iter().any(|x| x.is_human_reply_from_other(&me, m.date)));
                plans.push(Plan::Watch {
                    target: i,
                    sent_message_id: mine.filter(|_| !answered).map(|m| m.id.clone()),
                    // Answered already: nothing of mine is waiting (baseline now, marker "Reminder").
                    sent_hmid: mine.filter(|_| !answered).map(|m| m.hmid.clone()).filter(|h| !h.is_empty()),
                    sent_at: if answered { Some(now) } else { mine.map(|m| m.date) },
                });
            }
            infos.push(info);
        }
        let ops: Vec<RemindOp> = plans
            .iter()
            .map(|p| match p {
                Plan::Away { new, .. } => RemindOp::Away(new.clone()),
                Plan::Watch { target, sent_message_id, sent_hmid, sent_at } => RemindOp::Watch(NewFollowUp {
                    account_id: &items[*target].account_id,
                    thread_id: &items[*target].thread_id,
                    due,
                    cancel_on_reply: if_no_reply,
                    sent_message_id: sent_message_id.as_deref(),
                    sent_hmid: sent_hmid.as_deref(),
                    sent_at: *sent_at,
                }),
            })
            .collect();
        let written = self.appdb.remind_write(&ops, now)?;
        let mut cats_map = self.snooze_cats_map();
        let mut cats_changed = false;
        let mut out =
            RemindSetResult { reminders: Vec::with_capacity(written.len()), replaced: Vec::new(), unpiled: Vec::new(), returned: Vec::new() };
        for (w, p) in written.iter().zip(&plans) {
            let target = match p {
                Plan::Away { target, .. } | Plan::Watch { target, .. } => *target,
            };
            if let (true, Plan::Away { cats: Some(cats), new, .. }, RemindRow::Away(s)) = (w.moved, p, &w.row) {
                cats_map.insert(s.id.clone(), cats.clone());
                cats_changed = true;
                self.dispatch(moves::snooze_task(&new.account_id, &new.thread_id, cats, &new.original_folder_ids));
            }
            let info = infos.get(target);
            out.reminders.push(row_view(&w.row, info));
            out.replaced.extend(w.replaced.iter().map(|r| row_view(r, info)));
        }
        if cats_changed {
            self.appdb.setting_set(SNOOZE_CATS_KEY, &cats_map)?;
        }
        let threads: Vec<String> = items.iter().map(|i| i.thread_id.clone()).collect();
        out.returned = self.returned_take(&threads)?.iter().map(ReturnedEntry::view).collect();
        // A Think later conversation given a reminder leaves the pile (a decision was made).
        out.unpiled = self.tl_drop(&threads)?;
        drop(_g);
        self.events.changed();
        if !out.unpiled.is_empty() {
            self.events.think_later_changed();
        }
        self.kick();
        Ok(out)
    }

    /// New time and mode for a conversation's reminder (H in Reminders, a mode switch in the
    /// picker): it keeps its kind (a snooze stays away).
    pub fn remind_edit(&self, thread_id: &str, due: i64, if_no_reply: bool, now: i64) -> Result<ReminderView> {
        check_due(due, now)?;
        let _g = self.op.lock();
        let row = self.appdb.remind_edit_write(thread_id, due, if_no_reply, now).map_err(|e| match e {
            crate::appdb::AppDbError::NotFound { .. } => WorkflowError::NotFound(format!("reminder for {thread_id}")),
            e => e.into(),
        })?;
        let (aid, tid) = match &row {
            RemindRow::Away(s) => (s.account_id.clone(), s.thread_id.clone()),
            RemindRow::Watch(f) => (f.account_id.clone(), f.thread_id.clone()),
        };
        let info = self.mail.with_conn(|c| moves::thread_info(c, &aid, &tid)).ok().flatten().flatten();
        drop(_g);
        self.events.changed();
        self.kick();
        Ok(row_view(&row, info.as_ref()))
    }

    /// Remove (⌫ in Reminders, Remove in the picker): every reminder of these threads ends; a
    /// conversation that was away comes back to the inbox now (no "returned" marker).
    /// Returns what was removed.
    pub fn remind_cancel(&self, thread_ids: &[String], now: i64) -> Result<Vec<ReminderView>> {
        let _g = self.op.lock();
        let rows = self.appdb.remind_cancel_write(thread_ids, now)?;
        let mut cats_map = self.snooze_cats_map();
        let mut moved = false;
        for r in &rows {
            if let RemindRow::Away(s) = r {
                self.move_back(s, &mut cats_map);
                moved = true;
            }
        }
        if moved {
            self.appdb.setting_set(SNOOZE_CATS_KEY, &cats_map)?;
        }
        drop(_g);
        self.events.changed();
        self.kick();
        Ok(rows.iter().map(|r| row_view(r, None)).collect())
    }

    /// Z: these threads' reminders go back to exactly what they were. After `remind_set`,
    /// `previous` is its `replaced` (one that was away and is no longer comes back to the
    /// inbox), and `unpiled` / `returned` what it took off the Think later pile and the
    /// "Reminder" markers it cleared. After `remind_edit` it is the reminder as it was; after
    /// `remind_cancel`, what it removed (a removed snooze goes away again).
    pub fn remind_restore(
        &self,
        thread_ids: &[String],
        previous: &[ReminderView],
        unpiled: &[ThinkLaterView],
        returned: &[ReturnedView],
        now: i64,
    ) -> Result<()> {
        let prev: Vec<RemindPrev> = previous
            .iter()
            .map(|p| RemindPrev {
                thread_id: p.thread_id.clone(),
                away: p.kind == KIND_AWAY,
                id: p.id.clone(),
                due: p.due,
                if_no_reply: p.if_no_reply,
            })
            .collect();
        let _g = self.op.lock();
        let (back, again) = self.appdb.remind_restore_write(thread_ids, &prev, now)?;
        if !back.is_empty() || !again.is_empty() {
            let mut cats_map = self.snooze_cats_map();
            for s in &back {
                self.move_back(s, &mut cats_map);
            }
            for s in &again {
                // A removed reminder put back: the conversation leaves the inbox again.
                let cats = self
                    .mail
                    .with_conn(|c| Ok((moves::category(c, &s.account_id, "snoozed")?, moves::category(c, &s.account_id, "inbox")?)))
                    .ok()
                    .flatten();
                match cats {
                    Some((Some(snoozed), inbox)) => {
                        let cats = SnoozeCats { snoozed, inbox };
                        self.dispatch(moves::snooze_task(&s.account_id, &s.thread_id, &cats, &s.original_folder_ids));
                        cats_map.insert(s.id.clone(), cats);
                    }
                    _ => log::warn!("workflow: no Snoozed category to put thread {} away again", s.thread_id),
                }
            }
            self.appdb.setting_set(SNOOZE_CATS_KEY, &cats_map)?;
        }
        if !returned.is_empty() {
            self.returned_add(&returned.iter().map(ReturnedEntry::from_view).collect::<Vec<_>>())?;
        }
        let reparked = self.tl_repark(unpiled)?;
        drop(_g);
        self.events.changed();
        if reparked {
            self.events.think_later_changed();
        }
        self.kick();
        Ok(())
    }

    /// Every active reminder, one per thread (the sooner when a thread has both kinds, from
    /// before 0.2.18), soonest first.
    pub fn reminders_list(&self) -> Result<Vec<ReminderView>> {
        let snoozes = self.appdb.snooze_list_active()?;
        let follow = self.appdb.follow_up_list_active()?;
        let mut rows: Vec<RemindRow> = snoozes.into_iter().map(RemindRow::Away).chain(follow.into_iter().map(RemindRow::Watch)).collect();
        let due = |r: &RemindRow| match r {
            RemindRow::Away(s) => s.until,
            RemindRow::Watch(f) => f.due,
        };
        rows.sort_by(|a, b| due(a).cmp(&due(b)).then_with(|| a.thread_id().cmp(b.thread_id())));
        let mut seen = HashSet::new();
        rows.retain(|r| seen.insert(r.thread_id().to_string()));
        // One query for every display field (2,000 reminders: the owner's backlog).
        let ids: Vec<String> = rows.iter().map(|r| r.thread_id().to_string()).collect();
        let infos: HashMap<String, moves::ThreadInfo> =
            self.mail.with_conn(|c| moves::thread_briefs(c, &ids)).ok().flatten().unwrap_or_default();
        Ok(rows.iter().map(|r| row_view(r, infos.get(r.thread_id()))).collect())
    }
}
