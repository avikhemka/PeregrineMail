//! `engine:sync-state`: what one account's engine is doing right now, for the sync
//! indicator. Contract (shared with the UI, docs/engine-protocol.md §4.4):
//!
//! ```text
//! {accountId: string, state: "idle" | "syncing" | "offline" | "error",
//!  detail: string | null, at: number /* unix ms */}
//! ```
//!
//! Emitted only when `state` or `detail` changes; `Supervisor::sync_states` (command
//! `engine_sync_states`) returns the last one per account, which the UI reads before it
//! listens. Sources:
//! - the engine's worker-state lines (`WORKER_STATE_EVENTS=1`): background running/sleeping,
//!   foreground busy/idle/sleeping, `error` on a sleep after a failure (`reason`
//!   "login-rejected" while a rejected login waits to be retried, patch 0015). Going to
//!   "syncing" from these waits 1 s (`SYNCING_SHOWN_AFTER` in mod.rs) so short foreground
//!   work (a task, a body, a pushed message) and quick background passes don't flash it;
//!   a running background whose folders' headers are all current is idle: it is only draining
//!   the offline body backlog (patch 0016, reported apart as `account:state.bodies`);
//! - `ProcessState` (connection error on/off);
//! - the process itself: spawned → syncing; exited → idle (stopped), offline (network) or
//!   error (anything else, including restart backoff and a failed launch).

use serde::Serialize;

pub const EVENT_SYNC_STATE: &str = "engine:sync-state";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum WireSyncState {
    Idle,
    Syncing,
    Offline,
    Error,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncStateEvent {
    pub account_id: String,
    pub state: WireSyncState,
    pub detail: Option<String>,
    /// Unix ms of the change.
    pub at: i64,
}

/// Detail of the error state a failed worker leaves until its next pass.
pub const DETAIL_WORKER_ERROR: &str = "sync failed; retrying";
/// Detail while a worker waits 30-120 s to retry a rejected login (patch 0015).
pub const DETAIL_LOGIN_REJECTED: &str = "login rejected; retrying";

/// Worker states of one engine process, folded into one `WireSyncState`.
#[derive(Debug, Default, Clone)]
pub struct WorkerTracker {
    /// `running` / `sleeping`; None until the background's first event.
    background: Option<String>,
    background_error: bool,
    background_login_rejected: bool,
    /// `busy` / `idle` / `sleeping`; None until the foreground exists.
    foreground: Option<String>,
    foreground_error: bool,
    foreground_login_rejected: bool,
    offline: bool,
    /// Every folder's headers are current (`FolderTracker` summary done). The background then
    /// runs only for the offline body download (patch 0016), which is not "syncing".
    headers_current: bool,
}

impl WorkerTracker {
    /// A worker-state line. Returns whether it was the foreground's first event of this
    /// process (from then on the engine keeps `need-bodies`, engine-protocol §3.2).
    pub fn worker(&mut self, worker: &str, state: Option<&str>, error: bool, reason: Option<&str>) -> bool {
        let Some(state) = state else { return false };
        let failed = state == "sleeping" && error;
        let login = failed && reason == Some("login-rejected");
        match worker {
            "background" => {
                self.background = Some(state.to_string());
                self.background_error = failed;
                self.background_login_rejected = login;
                false
            }
            "foreground" => {
                let first = self.foreground.is_none();
                self.foreground = Some(state.to_string());
                self.foreground_error = failed;
                self.foreground_login_rejected = login;
                first
            }
            _ => false,
        }
    }

    /// Returns whether it changed.
    pub fn headers_current(&mut self, on: bool) -> bool {
        std::mem::replace(&mut self.headers_current, on) != on
    }

    pub fn connection_error(&mut self, on: bool) {
        self.offline = on;
    }

    /// The folded state: offline beats error beats syncing beats idle. Before the background's
    /// first event the process is starting, which counts as syncing.
    pub fn state(&self) -> (WireSyncState, Option<String>) {
        if self.offline {
            return (WireSyncState::Offline, None);
        }
        if self.background_login_rejected || self.foreground_login_rejected {
            return (WireSyncState::Error, Some(DETAIL_LOGIN_REJECTED.into()));
        }
        if self.background_error || self.foreground_error {
            return (WireSyncState::Error, Some(DETAIL_WORKER_ERROR.into()));
        }
        // Before its first event the process is starting (syncing). A running background with
        // every folder's headers current is draining the body backlog: idle for the indicator.
        let bg_busy = match self.background.as_deref() {
            None => true,
            Some("sleeping") => false,
            Some(_) => !self.headers_current,
        };
        let fg_busy = matches!(self.foreground.as_deref(), Some("busy"));
        if bg_busy || fg_busy {
            (WireSyncState::Syncing, None)
        } else {
            (WireSyncState::Idle, None)
        }
    }
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn folds_worker_states() {
        let mut t = WorkerTracker::default();
        assert_eq!(t.state().0, WireSyncState::Syncing, "starting");
        assert!(!t.worker("background", Some("running"), false, None));
        assert_eq!(t.state().0, WireSyncState::Syncing);
        assert!(t.worker("foreground", Some("busy"), false, None), "first foreground event");
        assert!(!t.worker("foreground", Some("idle"), false, None));
        assert_eq!(t.state().0, WireSyncState::Syncing, "background still running");
        t.worker("background", Some("sleeping"), false, None);
        assert_eq!(t.state(), (WireSyncState::Idle, None));
        // Pushed mail: the foreground leaves IDLE, fetches, idles again.
        t.worker("foreground", Some("busy"), false, None);
        assert_eq!(t.state().0, WireSyncState::Syncing);
        t.worker("foreground", Some("idle"), false, None);
        assert_eq!(t.state().0, WireSyncState::Idle);
        // main's acks change nothing.
        t.worker("main", None, false, None);
        assert_eq!(t.state().0, WireSyncState::Idle);
        // A failed background pass, then offline, then back.
        t.worker("background", Some("sleeping"), true, None);
        assert_eq!(t.state(), (WireSyncState::Error, Some(DETAIL_WORKER_ERROR.into())));
        t.connection_error(true);
        assert_eq!(t.state().0, WireSyncState::Offline);
        t.connection_error(false);
        t.worker("background", Some("running"), false, None);
        assert_eq!(t.state().0, WireSyncState::Syncing);
        t.worker("background", Some("sleeping"), false, None);
        t.worker("foreground", Some("sleeping"), true, None);
        assert_eq!(t.state().0, WireSyncState::Error);
    }

    #[test]
    fn login_rejected_wait_is_an_error_not_syncing() {
        let mut t = WorkerTracker::default();
        t.worker("background", Some("sleeping"), false, None);
        t.worker("foreground", Some("busy"), false, None);
        assert_eq!(t.state().0, WireSyncState::Syncing);
        // Patch 0015: the foreground waits 30 s before retrying a rejected login.
        t.worker("foreground", Some("sleeping"), true, Some("login-rejected"));
        assert_eq!(t.state(), (WireSyncState::Error, Some(DETAIL_LOGIN_REJECTED.into())));
        t.worker("foreground", Some("busy"), false, None);
        assert_eq!(t.state().0, WireSyncState::Syncing);
        t.worker("background", Some("sleeping"), true, Some("login-rejected"));
        assert_eq!(t.state(), (WireSyncState::Error, Some(DETAIL_LOGIN_REJECTED.into())));
        t.worker("background", Some("running"), false, None);
        t.worker("foreground", Some("idle"), false, None);
        t.worker("background", Some("sleeping"), false, None);
        assert_eq!(t.state(), (WireSyncState::Idle, None));
    }

    #[test]
    fn body_backlog_alone_is_idle() {
        let mut t = WorkerTracker::default();
        t.worker("background", Some("running"), false, None);
        t.worker("foreground", Some("idle"), false, None);
        assert_eq!(t.state().0, WireSyncState::Syncing, "headers not known current yet");
        assert!(t.headers_current(true));
        assert!(!t.headers_current(true), "unchanged");
        // Patch 0016: the background loops over the body backlog for hours.
        assert_eq!(t.state(), (WireSyncState::Idle, None));
        // The user's work on the foreground still shows.
        t.worker("foreground", Some("busy"), false, None);
        assert_eq!(t.state().0, WireSyncState::Syncing);
        t.worker("foreground", Some("idle"), false, None);
        // A wake marks every folder busy: header work again.
        assert!(t.headers_current(false));
        assert_eq!(t.state().0, WireSyncState::Syncing);
        // Errors and offline still win.
        t.headers_current(true);
        t.worker("background", Some("sleeping"), true, None);
        assert_eq!(t.state().0, WireSyncState::Error);
    }

    #[test]
    fn wire_format() {
        let ev = SyncStateEvent { account_id: "a".into(), state: WireSyncState::Offline, detail: None, at: 5 };
        assert_eq!(
            serde_json::to_value(&ev).unwrap(),
            serde_json::json!({"accountId": "a", "state": "offline", "detail": null, "at": 5})
        );
    }
}
