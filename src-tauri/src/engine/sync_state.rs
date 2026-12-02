//! `engine:sync-state`: what one account's engine is doing right now, for the sync
//! indicator. Contract (shared with the UI, docs/engine-protocol.md §4.4):
//!
//! ```text
//! {accountId: string, state: "idle" | "syncing" | "offline" | "error",
//!  detail: string | null, at: number /* unix ms */}
//! ```
//!
//! Emitted only when `state` or `detail` changes. Sources:
//! - the engine's worker-state lines (`WORKER_STATE_EVENTS=1`): background running/sleeping,
//!   foreground busy/idle/sleeping, `error` on a sleep after a failure;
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

/// Worker states of one engine process, folded into one `WireSyncState`.
#[derive(Debug, Default, Clone)]
pub struct WorkerTracker {
    /// `running` / `sleeping`; None until the background's first event.
    background: Option<String>,
    background_error: bool,
    /// `busy` / `idle` / `sleeping`; None until the foreground exists.
    foreground: Option<String>,
    foreground_error: bool,
    offline: bool,
}

impl WorkerTracker {
    /// A worker-state line. Returns whether it was the foreground's first event of this
    /// process (from then on the engine keeps `need-bodies`, engine-protocol §3.2).
    pub fn worker(&mut self, worker: &str, state: Option<&str>, error: bool) -> bool {
        let Some(state) = state else { return false };
        match worker {
            "background" => {
                self.background = Some(state.to_string());
                self.background_error = state == "sleeping" && error;
                false
            }
            "foreground" => {
                let first = self.foreground.is_none();
                self.foreground = Some(state.to_string());
                self.foreground_error = state == "sleeping" && error;
                first
            }
            _ => false,
        }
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
        if self.background_error || self.foreground_error {
            return (WireSyncState::Error, Some(DETAIL_WORKER_ERROR.into()));
        }
        let bg_busy = self.background.as_deref() != Some("sleeping");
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
        assert!(!t.worker("background", Some("running"), false));
        assert_eq!(t.state().0, WireSyncState::Syncing);
        assert!(t.worker("foreground", Some("busy"), false), "first foreground event");
        assert!(!t.worker("foreground", Some("idle"), false));
        assert_eq!(t.state().0, WireSyncState::Syncing, "background still running");
        t.worker("background", Some("sleeping"), false);
        assert_eq!(t.state(), (WireSyncState::Idle, None));
        // Pushed mail: the foreground leaves IDLE, fetches, idles again.
        t.worker("foreground", Some("busy"), false);
        assert_eq!(t.state().0, WireSyncState::Syncing);
        t.worker("foreground", Some("idle"), false);
        assert_eq!(t.state().0, WireSyncState::Idle);
        // main's acks change nothing.
        t.worker("main", None, false);
        assert_eq!(t.state().0, WireSyncState::Idle);
        // A failed background pass, then offline, then back.
        t.worker("background", Some("sleeping"), true);
        assert_eq!(t.state(), (WireSyncState::Error, Some(DETAIL_WORKER_ERROR.into())));
        t.connection_error(true);
        assert_eq!(t.state().0, WireSyncState::Offline);
        t.connection_error(false);
        t.worker("background", Some("running"), false);
        assert_eq!(t.state().0, WireSyncState::Syncing);
        t.worker("background", Some("sleeping"), false);
        t.worker("foreground", Some("sleeping"), true);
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
