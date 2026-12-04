//! New-mail notifications with actions (NAV-7). A notification for one message offers
//! Mark Done, Mark Read and Reply (Reply opens the composer); clicking a notification opens that
//! conversation (or the app, for a "3 new messages" summary).
//!
//! tauri-plugin-notification has no actions on macOS desktop (they are mobile-only there), so
//! these go through mac-notification-sys (`NSUserNotification`, the API the plugin itself uses
//! underneath). Each actionable notification needs a thread waiting for the user's answer; at
//! most `MAX_WAITING` wait at once, and past that new notifications are plain (no actions), as
//! before. macOS shows the actions on hover for banners and as buttons for alerts (System
//! Settings → Notifications → Peregrine → Alerts).

use std::sync::atomic::{AtomicUsize, Ordering};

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
/// Notifications waiting for an answer at once (one parked thread each).
pub const MAX_WAITING: usize = 6;
static WAITING: AtomicUsize = AtomicUsize::new(0);

/// The user's answer → what to do (None: dismissed / closed / timed out).
pub fn act_for(response_button: Option<&str>, clicked: bool) -> Option<Act> {
    match response_button {
        Some(b) => ACTIONS.iter().find(|(t, _)| *t == b).map(|(_, a)| *a),
        None if clicked => Some(Act::Open),
        None => None,
    }
}

/// Reserve a waiting slot (false when `MAX_WAITING` are already parked).
fn take_slot() -> bool {
    WAITING.try_update(Ordering::SeqCst, Ordering::SeqCst, |n| (n < MAX_WAITING).then_some(n + 1)).is_ok()
}

fn release_slot() {
    WAITING.fetch_sub(1, Ordering::SeqCst);
}

/// Show a notification. `target`: the one conversation it is about (actions offered), None for a
/// summary. `on_act` runs on a background thread with the user's choice. Returns false when no
/// actionable notification could be shown (the caller then shows a plain one).
pub fn show(bundle_id: &str, title: &str, body: &str, target: Option<Target>, on_act: impl FnOnce(Option<Target>, Act) + Send + 'static) -> bool {
    if !take_slot() {
        return false;
    }
    let (bundle_id, title, body) = (bundle_id.to_string(), title.to_string(), body.to_string());
    let spawned = std::thread::Builder::new().name("peregrine-notification".into()).spawn(move || {
        let answer = imp::send_and_wait(&bundle_id, &title, &body, target.is_some());
        release_slot();
        if let Some(act) = answer {
            on_act(target, act);
        }
    });
    if spawned.is_err() {
        release_slot();
        return false;
    }
    true
}

#[cfg(target_os = "macos")]
mod imp {
    use mac_notification_sys::{MainButton, Notification, NotificationResponse};

    use super::{ACTIONS, Act, act_for};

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
    fn waiting_slots_are_capped() {
        let taken: usize = (0..MAX_WAITING + 3).filter(|_| take_slot()).count();
        assert_eq!(taken, MAX_WAITING);
        for _ in 0..taken {
            release_slot();
        }
        assert!(take_slot());
        release_slot();
    }
}
