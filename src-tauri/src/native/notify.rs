//! New-mail notifications with actions (NAV-7). A notification for one message offers
//! Mark Done, Mark Read and Reply (Reply opens the composer); clicking a notification opens that
//! conversation (or the app, for a "3 new messages" summary).
//!
//! tauri-plugin-notification has no actions on macOS desktop (they are mobile-only there), so
//! these go through mac-notification-sys (`NSUserNotification`, the API the plugin itself uses
//! underneath). Each actionable notification needs a thread waiting for the user's answer, and
//! that wait only ends on a click, an action, or the notification leaving Notification Center;
//! a banner that slides into Notification Center keeps it waiting. So at most `MAX_WAITING` wait
//! at once and the newest always gets actions: when the cap is reached the oldest waiting
//! notification is removed from Notification Center, which ends its wait. (The new mail is in
//! the inbox and the Dock badge either way.) macOS shows the actions on hover for banners and as
//! buttons for alerts (System Settings → Notifications → Peregrine → Alerts).

use std::collections::VecDeque;

use parking_lot::Mutex;
use tauri::{AppHandle, Runtime};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Target {
    pub account_id: String,
    pub thread_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Act {
    /// The notification itself was clicked.
    Open,
    MarkDone,
    MarkRead,
    Reply,
}

pub const ACTIONS: &[(&str, Act)] = &[("Mark Done", Act::MarkDone), ("Mark Read", Act::MarkRead), ("Reply", Act::Reply)];
/// Notifications waiting for an answer at once (one parked thread each; each parked wait also
/// polls Notification Center twice a second on the main run loop, inside mac-notification-sys).
pub const MAX_WAITING: usize = 4;
/// Parked threads, evicted ones still unwinding included. Past this (eviction is not ending
/// waits), new notifications are plain.
pub const MAX_PARKED: usize = MAX_WAITING * 2;

/// The user's answer → what to do (None: dismissed / closed / timed out).
pub fn act_for(response_button: Option<&str>, clicked: bool) -> Option<Act> {
    match response_button {
        Some(b) => ACTIONS.iter().find(|(t, _)| *t == b).map(|(_, a)| *a),
        None if clicked => Some(Act::Open),
        None => None,
    }
}

/// A waiting notification, as Notification Center lists it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Shown {
    pub title: String,
    pub body: String,
}

/// The waits in progress, oldest first.
#[derive(Debug, Default)]
pub struct Waiters {
    next: u64,
    /// Live waits (not evicted), oldest first.
    live: VecDeque<(u64, Shown)>,
    /// Threads parked, evicted ones included.
    parked: usize,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Admit {
    /// Show it with actions; remove `evict` from Notification Center to make room.
    Yes { seq: u64, evict: Option<Shown> },
    /// Too many parked threads: show a plain notification.
    No,
}

impl Waiters {
    pub fn admit(&mut self, shown: Shown) -> Admit {
        if self.parked >= MAX_PARKED {
            return Admit::No;
        }
        let evict = (self.live.len() >= MAX_WAITING).then(|| self.live.pop_front().map(|(_, s)| s)).flatten();
        self.next += 1;
        self.live.push_back((self.next, shown));
        self.parked += 1;
        Admit::Yes { seq: self.next, evict }
    }

    /// A wait ended (answered, dismissed, evicted, or never started).
    pub fn done(&mut self, seq: u64) {
        self.live.retain(|(s, _)| *s != seq);
        self.parked = self.parked.saturating_sub(1);
    }

    #[cfg(test)]
    pub fn live(&self) -> usize {
        self.live.len()
    }
}

static WAITERS: Mutex<Waiters> = Mutex::new(Waiters { next: 0, live: VecDeque::new(), parked: 0 });

/// Show a notification. `target`: the one conversation it is about (actions offered), None for a
/// summary. `on_act` runs on a background thread with the user's choice. Returns false when no
/// actionable notification could be shown (the caller then shows a plain one).
pub fn show<R: Runtime>(
    app: &AppHandle<R>,
    bundle_id: &str,
    title: &str,
    body: &str,
    target: Option<Target>,
    on_act: impl FnOnce(Option<Target>, Act) + Send + 'static,
) -> bool {
    let Admit::Yes { seq, evict } = WAITERS.lock().admit(Shown { title: title.into(), body: body.into() }) else {
        return false;
    };
    if let Some(old) = evict {
        // Removing it from Notification Center ends its wait (mac-notification-sys sees it gone).
        if let Err(e) = app.run_on_main_thread(move || imp::remove_delivered(&old)) {
            log::warn!("notification: evict: {e}");
        }
    }
    let (bundle_id, title, body) = (bundle_id.to_string(), title.to_string(), body.to_string());
    let spawned = std::thread::Builder::new().name("peregrine-notification".into()).spawn(move || {
        let answer = imp::send_and_wait(&bundle_id, &title, &body, target.is_some());
        WAITERS.lock().done(seq);
        if let Some(act) = answer {
            on_act(target, act);
        }
    });
    if spawned.is_err() {
        WAITERS.lock().done(seq);
        return false;
    }
    true
}

#[cfg(target_os = "macos")]
#[allow(deprecated)] // NSUserNotificationCenter: the API mac-notification-sys delivers through.
mod imp {
    use mac_notification_sys::{MainButton, Notification, NotificationResponse};

    use objc2_foundation::NSUserNotificationCenter;

    use super::{ACTIONS, Act, Shown, act_for};

    /// Remove the oldest delivered notification showing `shown` (main thread).
    pub fn remove_delivered(shown: &Shown) {
        let center = NSUserNotificationCenter::defaultUserNotificationCenter();
        let delivered = center.deliveredNotifications();
        let oldest = delivered
            .iter()
            .filter(|n| {
                n.title().is_some_and(|t| t.to_string() == shown.title) && n.informativeText().is_some_and(|b| b.to_string() == shown.body)
            })
            .min_by(|a, b| {
                let at = a.deliveryDate().map_or(0.0, |d| d.timeIntervalSince1970());
                let bt = b.deliveryDate().map_or(0.0, |d| d.timeIntervalSince1970());
                at.total_cmp(&bt)
            });
        if let Some(n) = oldest {
            center.removeDeliveredNotification(&n);
        }
    }

    pub fn send_and_wait(bundle_id: &str, title: &str, body: &str, with_actions: bool) -> Option<Act> {
        // Once per process; later calls (and the notification plugin's own) fail harmlessly.
        let _ = mac_notification_sys::set_application(bundle_id);
        let names: Vec<&str> = ACTIONS.iter().map(|(t, _)| *t).collect();
        let mut n = Notification::new();
        n.wait_for_click(true);
        if with_actions {
            n.main_button(MainButton::DropdownActions("Actions", &names));
        }
        match mac_notification_sys::send_notification(title, None, body, Some(&n)) {
            Ok(NotificationResponse::ActionButton(b)) => act_for(Some(&b), false),
            Ok(NotificationResponse::Click) => act_for(None, true),
            Ok(_) => None,
            Err(e) => {
                log::warn!("notification: {e}");
                None
            }
        }
    }
}

#[cfg(not(target_os = "macos"))]
mod imp {
    pub fn send_and_wait(_: &str, _: &str, _: &str, _: bool) -> Option<super::Act> {
        None
    }
    pub fn remove_delivered(_: &super::Shown) {}
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn answers_map_to_actions() {
        assert_eq!(act_for(Some("Mark Done"), false), Some(Act::MarkDone));
        assert_eq!(act_for(Some("Mark Read"), false), Some(Act::MarkRead));
        assert_eq!(act_for(Some("Reply"), false), Some(Act::Reply));
        assert_eq!(act_for(Some("Actions"), false), None);
        assert_eq!(act_for(None, true), Some(Act::Open));
        assert_eq!(act_for(None, false), None);
    }

    #[test]
    fn the_newest_notification_always_gets_actions() {
        let mut w = Waiters::default();
        let shown = |i: usize| Shown { title: format!("t{i}"), body: format!("b{i}") };
        // Six unanswered notifications (banners gone to Notification Center): the first
        // MAX_WAITING fit; each later one evicts the oldest live one, so it still gets actions.
        let mut seqs = Vec::new();
        for i in 0..MAX_WAITING {
            match w.admit(shown(i)) {
                Admit::Yes { seq, evict: None } => seqs.push(seq),
                other => panic!("{other:?}"),
            }
        }
        assert_eq!(w.admit(shown(4)), Admit::Yes { seq: 5, evict: Some(shown(0)) });
        assert_eq!(w.admit(shown(5)), Admit::Yes { seq: 6, evict: Some(shown(1)) });
        assert_eq!(w.live(), MAX_WAITING);
        // The evicted waits end (their notification left Notification Center): room again.
        w.done(seqs[0]);
        w.done(seqs[1]);
        assert_eq!(w.live(), MAX_WAITING);
        // Answering one frees its slot without evicting anything.
        w.done(6);
        assert_eq!(w.live(), MAX_WAITING - 1);
        assert!(matches!(w.admit(shown(7)), Admit::Yes { evict: None, .. }));
    }

    #[test]
    fn parked_threads_are_bounded_when_evictions_do_not_end_waits() {
        let mut w = Waiters::default();
        let mut admitted = 0;
        for i in 0..MAX_PARKED + 5 {
            if matches!(w.admit(Shown { title: format!("t{i}"), body: String::new() }), Admit::Yes { .. }) {
                admitted += 1;
            }
        }
        // No wait ended: past MAX_PARKED notifications are plain.
        assert_eq!(admitted, MAX_PARKED);
        assert_eq!(w.admit(Shown { title: "x".into(), body: String::new() }), Admit::No);
        w.done(1);
        assert!(matches!(w.admit(Shown { title: "y".into(), body: String::new() }), Admit::Yes { .. }));
    }
}
