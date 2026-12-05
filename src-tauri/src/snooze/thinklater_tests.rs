//! Think later (docs/focus-mode.md §5) against the small fixture: parking hides a conversation
//! from every inbox read path without moving it, the pile view lists it, and it comes back at
//! its time (gently) or on a reply.

use super::*;

fn pile_ids(e: &Env) -> Vec<String> {
    e.mail
        .threads_page(&View::Role { role: "thinklater".into() }, 0, 500, &[])
        .unwrap()
        .rows
        .into_iter()
        .map(|r| r.id)
        .collect()
}

/// The inbox's first page through the B1 prefix path (no snapshot at this version yet).
fn inbox_prefix(e: &Env) -> (Vec<String>, u32) {
    e.mail.clear_snapshots();
    let p = e.mail.threads_pages(&View::Role { role: "inbox".into() }, &[0], 100, &[], None).unwrap();
    let rows = p.pages.unwrap().remove(0).rows.into_iter().map(|r| r.id).collect();
    (rows, p.total)
}

#[test]
fn parking_hides_from_the_inbox_without_moving_anything() {
    let e = env();
    let gt = e.inbox_thread(G_INBOX);
    let mt = e.inbox_thread(M_INBOX);
    let before = e.inbox_ids();
    let (_, total_before) = inbox_prefix(&e);
    assert!(before.contains(&gt) && before.contains(&mt));

    let v = e.w.think_later_set(&[target(G, &gt), target(M, &mt)], None, NOW).unwrap();
    assert_eq!(v.len(), 2);
    assert!(v.iter().all(|x| x.back_at.is_none() && x.resurface_at.is_none()));
    // Nothing goes to the engine: the server inbox is untouched.
    assert!(e.engine.take().is_empty());

    let after = e.inbox_ids();
    assert!(!after.contains(&gt) && !after.contains(&mt));
    assert_eq!(after.len(), before.len() - 2);
    // The B1 first-page path leaves them out too, and its total follows.
    let (rows, total) = inbox_prefix(&e);
    assert!(!rows.contains(&gt) && !rows.contains(&mt));
    assert_eq!(total, total_before - 2);
    // The per-account inbox mailbox too.
    let g_inbox: Vec<String> = e
        .mail
        .threads_page(&View::Mailbox { id: G_INBOX.into() }, 0, 500, &[])
        .unwrap()
        .rows
        .into_iter()
        .map(|r| r.id)
        .collect();
    assert!(!g_inbox.contains(&gt));
    // Every split (membership is computed from the inbox snapshot) and "Other".
    let splits = Arc::new(crate::splits::SplitEngine::new(e.appdb.clone(), Box::new(|| vec![G_ME.to_string(), M_ME.to_string()])));
    e.mail.set_split_source(splits.clone());
    let mut in_splits = Vec::new();
    for s in splits.list(&e.mail).unwrap() {
        in_splits.extend(e.mail.threads_page(&View::Split { id: s.id }, 0, 500, &[]).unwrap().rows.into_iter().map(|r| r.id));
    }
    assert_eq!(in_splits.len(), after.len());
    assert!(!in_splits.contains(&gt) && !in_splits.contains(&mt));

    // The pile view lists both; think_later_list too.
    let pile: HashSet<String> = pile_ids(&e).into_iter().collect();
    assert_eq!(pile, HashSet::from([gt.clone(), mt.clone()]));
    assert_eq!(e.w.think_later_list(NOW).unwrap().len(), 2);

    // Back to the inbox: removed from the pile.
    e.w.think_later_remove(std::slice::from_ref(&gt)).unwrap();
    assert!(e.inbox_ids().contains(&gt));
    assert_eq!(pile_ids(&e), vec![mt.clone()]);
}

#[test]
fn comes_back_gently_at_the_chosen_time() {
    let e = env();
    let gt = e.inbox_thread(G_INBOX);
    assert!(matches!(e.w.think_later_set(&[target(G, &gt)], Some(NOW), NOW), Err(WorkflowError::Invalid(_))));
    e.w.think_later_set(&[target(G, &gt)], Some(NOW + 100), NOW).unwrap();
    // One timer serves everything: the scheduler wakes for it.
    assert_eq!(e.appdb.next_due_at().unwrap(), Some(NOW + 100));

    e.w.tick(NOW + 99);
    assert!(!e.inbox_ids().contains(&gt));

    e.w.tick(NOW + 100);
    // Back at the top of the inbox, still on the pile, marked; no snooze "returned" event
    // (no notification) and no engine task.
    assert_eq!(e.inbox_ids()[0], gt);
    assert!(e.events.take().is_empty());
    assert!(e.engine.take().is_empty());
    let l = e.w.think_later_list(NOW + 100).unwrap();
    assert_eq!(l[0].back_reason.as_deref(), Some(thinklater::BACK_TIME));
    assert_eq!(l[0].back_at, Some(NOW + 100));
    assert_eq!(pile_ids(&e), vec![gt.clone()]);
    assert_eq!(e.appdb.next_due_at().unwrap(), None);

    // T again: parked again (time cleared), out of the inbox.
    e.w.think_later_set(&[target(G, &gt)], None, NOW + 200).unwrap();
    assert!(!e.inbox_ids().contains(&gt));
    assert!(e.w.think_later_list(NOW + 200).unwrap()[0].back_at.is_none());
}

#[test]
fn new_mail_from_anyone_else_brings_it_back_at_once() {
    let e = env();
    let gt = e.inbox_thread(G_INBOX);
    let seen: i64 = e.conn().query_row("SELECT lastMessageReceivedTimestamp FROM Thread WHERE id = ?1", [&gt], |r| r.get(0)).unwrap();
    e.w.think_later_set(&[target(G, &gt)], None, NOW).unwrap();

    // Own message, a draft, a message the thread already had (re-saved: read, labels): parked.
    e.insert_msg(G, &gt, "tl-own", NOW + 10, G_ME, false);
    e.insert_msg(G, &gt, "tl-draft", NOW + 10, "bob@x.test", true);
    e.insert_msg(G, &gt, "tl-old", seen - 10, "bob@x.test", false);
    e.w.on_mail_changed(&e.changed(G, &["tl-own", "tl-draft", "tl-old"]), NOW + 20);
    assert!(!e.inbox_ids().contains(&gt));

    // Automated mail counts (an approval system, an auto-reply): new mail is never hidden.
    e.insert_msg_with(G, &gt, "tl-bot", seen + 5, "no-reply@erp.x.test", false, json!({"subject": "PO approved", "extraHeaders": {"Auto-Submitted": "auto-generated"}}));
    e.w.on_mail_changed(&e.changed(G, &["tl-bot"]), NOW + 40);
    assert!(e.inbox_ids().contains(&gt));
    let l = e.w.think_later_list(NOW + 40).unwrap();
    assert_eq!(l[0].back_reason.as_deref(), Some(thinklater::BACK_REPLY));
}

#[test]
fn a_message_dated_before_the_park_but_new_to_the_thread_brings_it_back() {
    // Sent at 10:00:00, parked at 10:00:20, synced at 10:00:40: new to the thread all the same.
    let e = env();
    let mt = e.inbox_thread(M_INBOX);
    e.w.think_later_set(&[target(M, &mt)], None, NOW).unwrap();
    e.insert_msg(M, &mt, "tl-late", NOW - 20, "carol@x.test", false);
    e.w.on_mail_changed(&e.changed(M, &["tl-late"]), NOW + 20);
    assert!(e.inbox_ids().contains(&mt));
}

#[test]
fn only_inbox_conversations_can_be_parked() {
    let e = env();
    let archived = e.one(&format!(
        "SELECT id FROM Thread WHERE accountId = '{G}' AND id NOT IN (SELECT id FROM ThreadCategory WHERE value = '{G_INBOX}') LIMIT 1"
    ));
    assert!(matches!(e.w.think_later_set(&[target(G, &archived)], None, NOW), Err(WorkflowError::Invalid(_))));
    assert!(e.w.tl_entries().is_empty());
}

#[test]
fn undo_restores_an_entry_exactly() {
    let e = env();
    let gt = e.inbox_thread(G_INBOX);
    e.w.think_later_set(&[target(G, &gt)], None, NOW).unwrap();
    e.insert_msg(G, &gt, "tl-r2", NOW + 30, "bob@x.test", false);
    e.w.on_mail_changed(&e.changed(G, &["tl-r2"]), NOW + 40);
    let back = e.w.think_later_list(NOW + 40).unwrap();
    assert!(back[0].back_at.is_some());
    // T re-parks it; Z puts the "back" entry back verbatim: in the inbox again.
    e.w.think_later_set(&[target(G, &gt)], None, NOW + 50).unwrap();
    assert!(!e.inbox_ids().contains(&gt));
    e.w.think_later_restore(std::slice::from_ref(&gt), &back).unwrap();
    assert!(e.inbox_ids().contains(&gt));
    assert_eq!(e.w.think_later_list(NOW + 60).unwrap(), back);
    // Z of a first park: not on the pile at all.
    e.w.think_later_restore(std::slice::from_ref(&gt), &[]).unwrap();
    assert!(e.w.tl_entries().is_empty());
}

#[test]
fn a_reply_while_closed_is_found_at_launch() {
    let e = env();
    let mt = e.inbox_thread(M_INBOX);
    e.w.think_later_set(&[target(M, &mt)], None, NOW).unwrap();
    e.insert_msg(M, &mt, "tl-r", NOW + 5, "carol@x.test", false);
    e.w.startup(NOW + 60);
    assert!(e.inbox_ids().contains(&mt));
}

#[test]
fn archived_elsewhere_leaves_the_pile_and_is_dropped_later() {
    let e = env();
    let gt = e.inbox_thread(G_INBOX);
    e.w.think_later_set(&[target(G, &gt)], None, NOW).unwrap();
    // Archived on the phone: no inbox category any more.
    e.conn().execute("DELETE FROM ThreadCategory WHERE id = ?1 AND value = ?2", params![gt, G_INBOX]).unwrap();
    e.mail.pins_changed();
    assert!(pile_ids(&e).is_empty());
    assert!(e.w.think_later_list(NOW + 10).unwrap().is_empty());
    // Kept a while (Z or a server undo may bring it back)…
    assert_eq!(e.w.tl_entries().len(), 1);
    assert_eq!(e.w.tl_entries()[0].gone_since, Some(NOW + 10));
    // …then dropped.
    e.w.think_later_list(NOW + 10 + thinklater::GONE_RETENTION_SECS + 1).unwrap();
    assert!(e.w.tl_entries().is_empty());
}

#[test]
fn unknown_threads_and_removed_accounts() {
    let e = env();
    let gt = e.inbox_thread(G_INBOX);
    assert!(matches!(e.w.think_later_set(&[target(G, "t:nope")], None, NOW), Err(WorkflowError::NotFound(_))));
    // The thread belongs to another account.
    assert!(matches!(e.w.think_later_set(&[target(M, &gt)], None, NOW), Err(WorkflowError::NotFound(_))));
    e.w.think_later_set(&[target(G, &gt)], None, NOW).unwrap();
    e.w.forget_account(G);
    assert!(e.w.tl_entries().is_empty());
    assert!(e.inbox_ids().contains(&gt));
}

#[test]
fn snoozing_a_parked_conversation_takes_it_off_the_pile() {
    let e = env();
    let gt = e.inbox_thread(G_INBOX);
    e.w.think_later_set(&[target(G, &gt)], Some(NOW + 500), NOW).unwrap();
    e.w.snooze_set(&[target(G, &gt)], NOW + 100, NOW).unwrap();
    // Off the pile: when the snooze returns it to the inbox, it shows (not hidden as parked).
    assert!(e.w.tl_entries().is_empty());
    assert_eq!(e.appdb.next_due_at().unwrap(), Some(NOW + 100));
}
