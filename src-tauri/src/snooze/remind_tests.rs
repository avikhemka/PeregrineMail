//! Remind me (docs/remind-me.md §6, §9) against the small fixture: `remind_set` picks the
//! mechanism from where the conversation is, one reminder per thread, Z restores exactly what
//! was replaced, and a reply on a "regardless" snooze brings it back twice.

use std::time::Instant;

use super::*;
use crate::snooze::remind::{KIND_AWAY, KIND_WATCH};

/// In an inbox → away (moved on the server); outside every inbox → watch (nothing moves).
#[test]
fn remind_set_routes_by_where_the_conversation_is() {
    let e = env();
    let gt = e.inbox_thread(G_INBOX);
    let out = outside_inbox(&e, G, G_INBOX, 0);
    let r = e.w.remind_set(&[target(G, &gt), target(G, &out)], NOW + 3600, true, NOW).unwrap();
    assert_eq!(r.reminders.len(), 2);
    assert_eq!((r.reminders[0].kind.as_str(), r.reminders[0].if_no_reply), (KIND_AWAY, true));
    assert_eq!(r.reminders[1].kind, KIND_WATCH);
    assert!(r.replaced.is_empty());
    assert!(!r.reminders[0].subject.is_empty(), "display fields filled");
    let tasks = e.engine.take();
    assert_eq!(tasks.len(), 1, "only the inbox conversation moves");
    assert_eq!(tasks[0]["threadIds"], json!([gt]));
    assert_eq!(ids(&tasks[0], "labelsToAdd"), [G_SNOOZED]);
    assert!(e.appdb.snooze_active_for_thread(G, &gt).unwrap().is_some());
    assert!(e.appdb.follow_up_active_for_thread(G, &out).unwrap().unwrap().cancel_on_reply);
    // One list, both kinds, soonest first.
    let list = e.w.reminders_list().unwrap();
    assert_eq!(list.len(), 2);

    // Errors: past, over a year, unknown thread (nothing written).
    assert!(matches!(e.w.remind_set(&[target(G, &gt)], NOW, true, NOW), Err(WorkflowError::Invalid(_))));
    assert!(matches!(e.w.remind_set(&[target(G, &gt)], NOW + 400 * 86_400, true, NOW), Err(WorkflowError::Invalid(_))));
    assert!(matches!(e.w.remind_set(&[target(G, "t:nope")], NOW + 9, true, NOW), Err(WorkflowError::NotFound(_))));
}

/// A thread already away keeps its snooze: only time and mode change, nothing moves; Z puts
/// the old time and mode back.
#[test]
fn remind_set_on_an_away_thread_updates_it_in_place_and_z_restores() {
    let e = env();
    let gt = e.inbox_thread(G_INBOX);
    let first = e.w.remind_set(&[target(G, &gt)], NOW + 3600, true, NOW).unwrap();
    e.engine.take();
    let again = e.w.remind_set(&[target(G, &gt)], NOW + 7200, false, NOW + 1).unwrap();
    assert_eq!(again.reminders[0].id, first.reminders[0].id);
    assert_eq!((again.reminders[0].due, again.reminders[0].if_no_reply), (NOW + 7200, false));
    assert_eq!(again.replaced.len(), 1);
    assert_eq!((again.replaced[0].due, again.replaced[0].if_no_reply), (NOW + 3600, true));
    assert!(e.engine.take().is_empty(), "no second move");
    e.w.remind_restore(&[gt.clone()], &again.replaced, &[], &[], NOW + 2).unwrap();
    let s = e.appdb.snooze_active_for_thread(G, &gt).unwrap().unwrap();
    assert_eq!((s.until, s.if_no_reply), (NOW + 3600, true));
    assert!(e.engine.take().is_empty(), "still away");
    // Z of the first set: no replaced reminder, so the snooze ends and the thread comes back.
    e.w.remind_restore(&[gt.clone()], &[], &[], &[], NOW + 3).unwrap();
    assert!(e.appdb.snooze_active_for_thread(G, &gt).unwrap().is_none());
    let t = e.engine.take();
    assert_eq!(t.len(), 1);
    assert_eq!(ids(&t[0], "labelsToAdd"), [G_INBOX]);
    assert!(e.w.returned_list().is_empty(), "no returned marker on undo");
}

/// One reminder per thread: a follow-up on an inbox thread is replaced by the snooze; Z ends
/// the snooze (thread back) and the follow-up is active again.
#[test]
fn remind_set_replaces_the_other_kind_and_z_brings_it_back() {
    let e = env();
    let gt = e.inbox_thread(G_INBOX);
    let f = e.w.follow_up_set(G, &gt, NOW + 86_400, true, NOW).unwrap();
    let r = e.w.remind_set(&[target(G, &gt)], NOW + 3600, true, NOW + 1).unwrap();
    assert_eq!(r.reminders[0].kind, KIND_AWAY);
    assert_eq!(r.replaced.len(), 1);
    assert_eq!((r.replaced[0].kind.as_str(), r.replaced[0].id.as_str()), (KIND_WATCH, f.id.as_str()));
    assert!(e.appdb.follow_up_active_for_thread(G, &gt).unwrap().is_none());
    assert_eq!(e.w.reminders_list().unwrap().len(), 1, "never two");
    e.engine.take();
    e.w.remind_restore(&[gt.clone()], &r.replaced, &r.unpiled, &r.returned, NOW + 2).unwrap();
    assert!(e.appdb.snooze_active_for_thread(G, &gt).unwrap().is_none());
    assert_eq!(e.appdb.follow_up_active_for_thread(G, &gt).unwrap().unwrap().id, f.id);
    assert_eq!(e.engine.take().len(), 1, "moved back to the inbox");
}

/// An account without a Snoozed folder gets a follow-up (nothing moves) instead of a refusal.
#[test]
fn no_snoozed_folder_falls_back_to_a_follow_up() {
    let e = env();
    e.conn().execute("UPDATE Folder SET role = '' WHERE id = ?1", [M_SNOOZED]).unwrap();
    let mt = e.inbox_thread(M_INBOX);
    let r = e.w.remind_set(&[target(M, &mt)], NOW + 3600, true, NOW).unwrap();
    assert_eq!(r.reminders[0].kind, KIND_WATCH);
    assert!(e.engine.take().is_empty());
}

/// Remove ends both kinds; one that was away comes back now, without a returned marker.
#[test]
fn remind_cancel_ends_both_kinds() {
    let e = env();
    let gt = e.inbox_thread(G_INBOX);
    let out = outside_inbox(&e, G, G_INBOX, 0);
    e.w.remind_set(&[target(G, &gt), target(G, &out)], NOW + 3600, true, NOW).unwrap();
    e.engine.take();
    let gone = e.w.remind_cancel(&[gt.clone(), out.clone()], NOW + 1).unwrap();
    assert_eq!(gone.len(), 2);
    assert!(e.w.reminders_list().unwrap().is_empty());
    assert_eq!(e.engine.take().len(), 1, "the away one moves back");
    assert!(e.w.returned_list().is_empty());
}

/// Edit keeps the kind: a snooze stays away, a follow-up stays put.
#[test]
fn remind_edit_changes_time_and_mode_of_either_kind() {
    let e = env();
    let gt = e.inbox_thread(G_INBOX);
    let out = outside_inbox(&e, G, G_INBOX, 0);
    e.w.remind_set(&[target(G, &gt), target(G, &out)], NOW + 3600, true, NOW).unwrap();
    e.engine.take();
    let a = e.w.remind_edit(&gt, NOW + 9000, false, NOW + 1).unwrap();
    assert_eq!((a.kind.as_str(), a.due, a.if_no_reply), (KIND_AWAY, NOW + 9000, false));
    let w = e.w.remind_edit(&out, NOW + 8000, false, NOW + 1).unwrap();
    assert_eq!((w.kind.as_str(), w.due, w.if_no_reply), (KIND_WATCH, NOW + 8000, false));
    assert!(e.engine.take().is_empty());
    assert!(matches!(e.w.remind_edit("t:nope", NOW + 10, true, NOW), Err(WorkflowError::NotFound(_))));
    assert!(matches!(e.w.remind_edit(&gt, NOW - 1, true, NOW), Err(WorkflowError::Invalid(_))));
}

/// Legacy data (before 0.2.18): a thread with both a snooze and a follow-up is one row, the
/// sooner one.
#[test]
fn reminders_list_merges_one_row_per_thread() {
    let e = env();
    let gt = e.inbox_thread(G_INBOX);
    e.w.snooze_set(&[target(G, &gt)], NOW + 7200, NOW).unwrap();
    start(&e, G, &gt, NOW + 3600, true, None);
    let list = e.w.reminders_list().unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!((list[0].kind.as_str(), list[0].due), (KIND_WATCH, NOW + 3600));
    e.w.remind_cancel(&[gt.clone()], NOW + 1).unwrap();
    assert!(e.appdb.snooze_active_for_thread(G, &gt).unwrap().is_none());
    assert!(e.appdb.follow_up_active_for_thread(G, &gt).unwrap().is_none(), "Remove ends both");
}

/// "If no reply" (the default) on an away thread: a reply brings it back and ends it.
/// "Regardless": a reply brings it back now and it comes back again at the time.
#[test]
fn a_reply_on_a_regardless_snooze_brings_it_back_twice() {
    let e = env();
    let gt = e.inbox_thread(G_INBOX);
    let mt = e.inbox_thread(M_INBOX);
    e.w.remind_set(&[target(G, &gt)], NOW + 3600, false, NOW).unwrap();
    e.w.remind_set(&[target(M, &mt)], NOW + 3600, true, NOW).unwrap();
    e.engine.take();
    e.insert_msg(G, &gt, "rg-1", NOW + 30, "bob@x.test", false);
    e.insert_msg(M, &mt, "rg-2", NOW + 30, "bob@x.test", false);
    e.w.on_mail_changed(&e.changed(G, &["rg-1"]), NOW + 40);
    e.w.on_mail_changed(&e.changed(M, &["rg-2"]), NOW + 40);
    let ev = e.events.take();
    assert_eq!(ev.len(), 2);
    assert!(ev.iter().all(|x| x.items[0].reason == REASON_REPLY));
    assert_eq!(e.engine.take().len(), 2, "both back now");
    // Only the regardless one keeps a reminder, at the snooze's time.
    let list = e.w.reminders_list().unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!((list[0].thread_id.as_str(), list[0].kind.as_str(), list[0].due, list[0].if_no_reply), (gt.as_str(), KIND_WATCH, NOW + 3600, false));
    e.w.tick(NOW + 3600);
    let ev = e.events.take();
    assert_eq!(ev.len(), 1);
    assert_eq!(ev[0].items[0].thread_id, gt);
    assert_eq!(ev[0].items[0].reason, REASON_FOLLOW_UP);
    assert!(ev[0].items[0].regardless, "shown as 'Reminder', not 'No reply'");
    assert!(e.w.reminders_list().unwrap().is_empty());
}

/// The same rule at launch (a reply that came while the app was closed).
#[test]
fn a_regardless_snooze_replied_while_closed_is_handled_at_launch() {
    let e = env();
    let mt = e.inbox_thread(M_INBOX);
    e.w.remind_set(&[target(M, &mt)], NOW + 86_400, false, NOW).unwrap();
    e.engine.take();
    e.insert_msg(M, &mt, "rg-c", NOW + 5, "carol@x.test", false);
    e.w.startup(NOW + 60);
    assert_eq!(e.engine.take().len(), 1);
    let l = e.w.reminders_list().unwrap();
    assert_eq!((l.len(), l[0].due, l[0].if_no_reply), (1, NOW + 86_400, false));
}

/// A reminder on mail the user only received (a newsletter they archived) is not "No reply ·
/// sent …": the returned marker says "Reminder". One on a message they sent keeps it.
#[test]
fn a_reminder_on_received_mail_is_not_no_reply() {
    let e = env();
    let got = outside_inbox(&e, G, G_INBOX, 0);
    let sent = outside_inbox(&e, G, G_INBOX, 1);
    e.insert_msg(G, &sent, "mine-r", NOW - 86_400, G_ME, false);
    let r = e.w.remind_set(&[target(G, &got), target(G, &sent)], NOW + 3600, true, NOW).unwrap();
    assert_eq!(r.reminders[0].sent_at, None, "nothing of mine is waiting");
    assert_eq!(r.reminders[1].sent_at, Some(NOW - 86_400));
    e.w.tick(NOW + 3600);
    let items: Vec<ReturnedView> = e.events.take().into_iter().flat_map(|x| x.items).collect();
    let of = |t: &str| items.iter().find(|i| i.thread_id == t).cloned().unwrap();
    let (a, b) = (of(&got), of(&sent));
    assert!(!a.sent_by_me && a.sent_at.is_none(), "marker 'Reminder': {a:?}");
    assert!(b.sent_by_me && b.sent_at == Some(NOW - 86_400), "marker 'No reply · sent yesterday': {b:?}");
}

/// Someone already answered my last message: the reminder waits on nothing of mine either.
#[test]
fn a_reminder_on_an_answered_thread_is_not_no_reply() {
    let e = env();
    let t = outside_inbox(&e, G, G_INBOX, 0);
    e.insert_msg(G, &t, "mine-a", NOW - 2 * 86_400, G_ME, false);
    e.insert_msg(G, &t, "theirs-a", NOW - 86_400, "bob@x.test", false);
    let r = e.w.remind_set(&[target(G, &t)], NOW + 3600, true, NOW).unwrap();
    assert_eq!(r.reminders[0].sent_at, None);
    e.w.tick(NOW + 3600);
    let ev = e.events.take();
    assert!(!ev[0].items[0].sent_by_me);
}

/// H on a Think later conversation takes it off the pile, and on one that came back it clears
/// its "Reminder" marker; Z puts both back (and ends the new reminder).
#[test]
fn z_puts_a_reminded_conversation_back_on_think_later_and_its_marker_back() {
    let e = env();
    let gt = e.inbox_thread(G_INBOX);
    let mt = e.inbox_thread(M_INBOX);
    e.w.think_later_set(&[target(G, &gt)], None, NOW).unwrap();
    // A marker from an earlier reminder that came back.
    e.w.remind_set(&[target(M, &mt)], NOW + 10, true, NOW).unwrap();
    e.w.tick(NOW + 10);
    e.events.take();
    assert_eq!(e.w.returned_list().len(), 1);
    e.engine.take();
    let r = e.w.remind_set(&[target(G, &gt), target(M, &mt)], NOW + 3600, true, NOW + 30).unwrap();
    assert_eq!((r.unpiled.len(), r.returned.len()), (1, 1));
    assert!(e.w.tl_pile().is_empty());
    assert!(e.w.returned_list().is_empty());
    e.w.remind_restore(&[gt.clone(), mt.clone()], &r.replaced, &r.unpiled, &r.returned, NOW + 40).unwrap();
    assert_eq!(e.w.tl_pile(), vec![gt.clone()], "back on the pile");
    assert_eq!(e.w.returned_list().len(), 1, "the marker is back");
    assert!(e.w.reminders_list().unwrap().is_empty());
}

/// Z after Remove: a snooze is active again (the conversation leaves the inbox again) and a
/// follow-up is active again at its time and mode.
#[test]
fn z_after_remove_puts_both_kinds_back() {
    let e = env();
    let gt = e.inbox_thread(G_INBOX);
    let out = outside_inbox(&e, G, G_INBOX, 0);
    e.w.remind_set(&[target(G, &gt)], NOW + 3600, false, NOW).unwrap();
    e.w.remind_set(&[target(G, &out)], NOW + 7200, false, NOW).unwrap();
    e.engine.take();
    let gone = e.w.remind_cancel(&[gt.clone(), out.clone()], NOW + 1).unwrap();
    assert_eq!(e.engine.take().len(), 1, "the away one moved back");
    e.w.remind_restore(&[gt.clone(), out.clone()], &gone, &[], &[], NOW + 2).unwrap();
    let s = e.appdb.snooze_active_for_thread(G, &gt).unwrap().unwrap();
    assert_eq!((s.until, s.if_no_reply), (NOW + 3600, false));
    let t = e.engine.take();
    assert_eq!(t.len(), 1, "away again");
    assert_eq!(ids(&t[0], "labelsToAdd"), [G_SNOOZED]);
    let f = e.appdb.follow_up_active_for_thread(G, &out).unwrap().unwrap();
    assert_eq!((f.due, f.cancel_on_reply), (NOW + 7200, false));
    // And it still comes back at its time.
    e.w.tick(NOW + 3600);
    assert!(e.events.take().iter().any(|x| x.thread_ids.contains(&gt)));
}

/// Z after a changed time: the old time and mode come back, for either kind.
#[test]
fn z_after_edit_puts_the_old_time_back() {
    let e = env();
    let gt = e.inbox_thread(G_INBOX);
    let out = outside_inbox(&e, G, G_INBOX, 0);
    e.w.remind_set(&[target(G, &gt), target(G, &out)], NOW + 3600, true, NOW).unwrap();
    let before = e.w.reminders_list().unwrap();
    e.w.remind_edit(&gt, NOW + 9000, false, NOW + 1).unwrap();
    e.w.remind_edit(&out, NOW + 8000, false, NOW + 1).unwrap();
    e.engine.take();
    e.w.remind_restore(&[gt.clone(), out.clone()], &before, &[], &[], NOW + 2).unwrap();
    let s = e.appdb.snooze_active_for_thread(G, &gt).unwrap().unwrap();
    assert_eq!((s.until, s.if_no_reply), (NOW + 3600, true));
    let f = e.appdb.follow_up_active_for_thread(G, &out).unwrap().unwrap();
    assert_eq!((f.due, f.cancel_on_reply), (NOW + 3600, true));
    assert!(e.engine.take().is_empty(), "nothing moves");
}

/// "If no reply" means a person replied, for both kinds: an out-of-office does not bring an
/// away conversation back (it did not end a watched one either).
#[test]
fn an_auto_reply_does_not_end_an_if_no_reply_snooze() {
    let e = env();
    let gt = e.inbox_thread(G_INBOX);
    e.w.remind_set(&[target(G, &gt)], NOW + 3600, true, NOW).unwrap();
    e.engine.take();
    e.insert_msg_with(G, &gt, "ooo-s", NOW + 10, "erin@x.test", false,
        json!({"subject": "Automatic reply: Budget", "extraHeaders": {"Auto-Submitted": "auto-replied"}}));
    e.w.on_mail_changed(&e.changed(G, &["ooo-s"]), NOW + 20);
    assert!(e.events.take().is_empty());
    assert!(e.appdb.snooze_active_for_thread(G, &gt).unwrap().is_some());
    e.w.startup(NOW + 30);
    assert!(e.appdb.snooze_active_for_thread(G, &gt).unwrap().is_some(), "nor at launch");
    e.insert_msg(G, &gt, "bob-s", NOW + 40, "bob@x.test", false);
    e.w.on_mail_changed(&e.changed(G, &["bob-s"]), NOW + 50);
    assert!(e.appdb.snooze_active_for_thread(G, &gt).unwrap().is_none(), "a person's reply does");
}

/// 2,000 inbox conversations (the owner's backlog) in one `remind_set`, then listed.
fn bulk_env(n: usize) -> (Env, Vec<String>) {
    let e = env();
    let gt = e.inbox_thread(G_INBOX);
    let c = e.conn();
    c.execute(
        "WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < ?2)
         INSERT INTO Thread (id, accountId, version, data, gThrId, subject, snippet, unread, starred, firstMessageTimestamp,
           lastMessageTimestamp, lastMessageReceivedTimestamp, lastMessageSentTimestamp, inAllMail, isSearchIndexed, participants, hasAttachments)
         SELECT 'bulk-' || i, accountId, version, data, gThrId, subject, snippet, unread, starred, firstMessageTimestamp,
           lastMessageTimestamp, lastMessageReceivedTimestamp, lastMessageSentTimestamp, inAllMail, isSearchIndexed, participants, hasAttachments
         FROM Thread, k WHERE Thread.id = ?1",
        params![gt, n as i64],
    )
    .unwrap();
    (e, (1..=n).map(|i| format!("bulk-{i}")).collect())
}

#[test]
fn remind_set_bulk_moves_every_thread_in_one_call() {
    let (e, ids) = bulk_env(300);
    let items: Vec<SnoozeTarget> = ids.iter().map(|t| target(G, t)).collect();
    let r = e.w.remind_set(&items, NOW + 3600, true, NOW).unwrap();
    assert_eq!(r.reminders.len(), 300);
    assert!(r.reminders.iter().all(|x| x.kind == KIND_AWAY));
    assert_eq!(e.engine.take().len(), 300);
    assert_eq!(e.w.reminders_list().unwrap().len(), 300);
}

fn pct(mut v: Vec<f64>, p: f64) -> f64 {
    v.sort_by(|a, b| a.partial_cmp(b).unwrap());
    v[((v.len() as f64 - 1.0) * p).round() as usize]
}

/// Bench (scripts/bench.sh, release): ⌘A + H on 2,000 inbox conversations (off the
/// interaction path: the rows already left the list) and the Reminders list of 2,000.
#[test]
#[ignore]
fn timing_remind_2000() {
    let mut set = Vec::new();
    let mut list = Vec::new();
    for round in 0..5 {
        let (e, ids) = bulk_env(2000);
        let items: Vec<SnoozeTarget> = ids.iter().map(|t| target(G, t)).collect();
        let t = Instant::now();
        let r = e.w.remind_set(&items, NOW + 3600 + round, true, NOW).unwrap();
        set.push(t.elapsed().as_secs_f64() * 1e3);
        assert_eq!(r.reminders.len(), 2000);
        for _ in 0..10 {
            let t = Instant::now();
            let l = e.w.reminders_list().unwrap();
            list.push(t.elapsed().as_secs_f64() * 1e3);
            assert_eq!(l.len(), 2000);
        }
    }
    println!("BENCH remind.set_bulk_2000 p50 {:.2} ms p95 {:.2} ms max {:.2} ms", pct(set.clone(), 0.5), pct(set.clone(), 0.95), pct(set, 1.0));
    println!("BENCH remind.list_2000 p50 {:.2} ms p95 {:.2} ms max {:.2} ms", pct(list.clone(), 0.5), pct(list.clone(), 0.95), pct(list, 1.0));
}
