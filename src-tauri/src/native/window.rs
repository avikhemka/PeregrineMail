//! Closing and reopening the main window (⌘W, the red button, the Dock, the menu-bar icon).
//!
//! Closing hides the window; the process keeps running (engines sync, scheduled sends and
//! snoozes fire). The Dock icon, "Open Peregrine" in the menu-bar menu, opening the app again
//! (Finder, Spotlight, `open -a`) or any menu command bring the same window back with its state.
//! ⌘Q quits.
//!
//! **The black window (root cause).** Closing used to `orderOut:` the window in place. In full
//! screen that removes the only window from its full-screen Space but leaves the Space itself:
//! macOS shows an empty black Space with no menu bar until you swipe away, and the app looks
//! dead. A full-screen window is now taken out of full screen first and hidden once AppKit has
//! finished the exit (`windowDidExitFullScreen:` clears tao's full-screen state); it goes back
//! into full screen when it is shown again.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;

use tauri::{AppHandle, Manager, Runtime, Window, WindowEvent};

pub const MAIN_WINDOW: &str = "main";

static QUITTING: AtomicBool = AtomicBool::new(false);
/// The window was in full screen when it was closed: put it back when it is shown.
static RESTORE_FULLSCREEN: AtomicBool = AtomicBool::new(false);
/// Bumped by every close and every show, so a pending "hide after leaving full screen" that a
/// show overtook does nothing.
static GENERATION: AtomicU64 = AtomicU64::new(0);

/// How long to wait for AppKit's full-screen exit animation before hiding anyway.
const FULLSCREEN_EXIT_TIMEOUT: Duration = Duration::from_millis(2500);
const POLL: Duration = Duration::from_millis(40);

/// The app is exiting for real: window closes must not be intercepted any more.
pub fn set_quitting() {
    QUITTING.store(true, Ordering::SeqCst);
}

pub fn quitting() -> bool {
    QUITTING.load(Ordering::SeqCst)
}

/// What a close request on a window does.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloseAction {
    /// Let it close (another window, or the app is quitting).
    Close,
    /// Keep the window, hide it.
    Hide,
    /// Keep the window, leave full screen, then hide it.
    LeaveFullScreenThenHide,
}

pub fn close_action(is_main: bool, quitting: bool, fullscreen: bool) -> CloseAction {
    match (is_main, quitting, fullscreen) {
        (false, _, _) | (_, true, _) => CloseAction::Close,
        (true, false, false) => CloseAction::Hide,
        (true, false, true) => CloseAction::LeaveFullScreenThenHide,
    }
}

/// `Builder::on_window_event`.
pub fn on_window_event<R: Runtime>(w: &Window<R>, e: &WindowEvent) {
    let WindowEvent::CloseRequested { api, .. } = e else { return };
    let fullscreen = w.label() == MAIN_WINDOW && w.is_fullscreen().unwrap_or(false);
    match close_action(w.label() == MAIN_WINDOW, quitting(), fullscreen) {
        CloseAction::Close => {}
        CloseAction::Hide => {
            api.prevent_close();
            GENERATION.fetch_add(1, Ordering::SeqCst);
            if let Err(err) = w.hide() {
                log::warn!("window: hide: {err}");
            }
        }
        CloseAction::LeaveFullScreenThenHide => {
            api.prevent_close();
            let generation = GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
            RESTORE_FULLSCREEN.store(true, Ordering::SeqCst);
            if let Err(err) = w.set_fullscreen(false) {
                log::warn!("window: leave full screen: {err}");
            }
            // Off the main thread: the exit animation runs on it.
            let w = w.clone();
            std::thread::spawn(move || {
                let start = std::time::Instant::now();
                while w.is_fullscreen().unwrap_or(false) && start.elapsed() < FULLSCREEN_EXIT_TIMEOUT {
                    std::thread::sleep(POLL);
                }
                // The Space switch finishes a moment after the window leaves full screen.
                std::thread::sleep(POLL * 2);
                if GENERATION.load(Ordering::SeqCst) == generation
                    && let Err(err) = w.hide()
                {
                    log::warn!("window: hide after full screen: {err}");
                }
            });
        }
    }
}

/// Show, unminimise and focus the main window (and put it back into full screen if it was
/// closed from there). Safe to call when it is already showing.
pub fn show_main<R: Runtime>(app: &AppHandle<R>) {
    GENERATION.fetch_add(1, Ordering::SeqCst);
    if let Some(w) = app.get_webview_window(MAIN_WINDOW) {
        log::debug!("window: show (was visible: {})", w.is_visible().unwrap_or(false));
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
        if RESTORE_FULLSCREEN.swap(false, Ordering::SeqCst) {
            // AppKit refuses to enter full screen while the window is still being ordered in:
            // ask again once it is on screen.
            let w = w.clone();
            std::thread::spawn(move || {
                for _ in 0..3 {
                    std::thread::sleep(Duration::from_millis(250));
                    if w.is_fullscreen().unwrap_or(false) || !w.is_visible().unwrap_or(false) {
                        return;
                    }
                    let _ = w.set_fullscreen(true);
                    std::thread::sleep(Duration::from_millis(900));
                }
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{CloseAction, close_action};

    #[test]
    fn close_hides_the_main_window_and_leaves_full_screen_first() {
        assert_eq!(close_action(true, false, false), CloseAction::Hide);
        // The black-window bug: a full-screen window must leave full screen before hiding.
        assert_eq!(close_action(true, false, true), CloseAction::LeaveFullScreenThenHide);
        // Quitting (⌘Q, tray Quit) and other windows close for real.
        assert_eq!(close_action(true, true, false), CloseAction::Close);
        assert_eq!(close_action(true, true, true), CloseAction::Close);
        assert_eq!(close_action(false, false, false), CloseAction::Close);
        assert_eq!(close_action(false, false, true), CloseAction::Close);
    }
}

/// Debug builds only: `PEREGRINE_SELFTEST=window` drives the close / reopen state machine against
/// the real window (enter full screen, close, check hidden and out of full screen, show, check
/// back in full screen; then the same windowed) and logs `selftest: …` lines. Used to check the
/// black-window fix in a test bundle; never compiled into release builds.
#[cfg(debug_assertions)]
pub fn selftest<R: Runtime>(app: &AppHandle<R>) {
    if std::env::var("PEREGRINE_SELFTEST").ok().as_deref() != Some("window") {
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        let sleep = |ms| std::thread::sleep(Duration::from_millis(ms));
        let Some(w) = app.get_webview_window(MAIN_WINDOW) else { return };
        let state = |w: &tauri::WebviewWindow<R>| (w.is_visible().unwrap_or(false), w.is_fullscreen().unwrap_or(false));
        let wait = |w: &tauri::WebviewWindow<R>, want: (bool, bool)| {
            for _ in 0..150 {
                if state(w) == want {
                    return true;
                }
                sleep(40);
            }
            false
        };
        let mut ok = true;
        let mut check = |what: &str, pass: bool, got: (bool, bool)| {
            ok &= pass;
            log::info!("selftest: {} {what} (visible, fullscreen) = {got:?}", if pass { "PASS" } else { "FAIL" });
        };
        sleep(2500);
        #[cfg(target_os = "macos")]
        {
            let (tx, rx) = std::sync::mpsc::channel();
            let _ = app.run_on_main_thread(move || {
                let _ = tx.send(crate::native::dock::describe());
            });
            if let Ok(d) = rx.recv_timeout(Duration::from_secs(5)) {
                log::info!("selftest: {d}");
            }
        }
        let _ = w.set_fullscreen(true);
        let p = wait(&w, (true, true));
        sleep(1500);
        check("enter full screen", p && state(&w) == (true, true), state(&w));
        sleep(1500);
        let _ = w.close();
        let p = wait(&w, (false, false));
        check("close in full screen: left full screen, hidden", p, state(&w));
        sleep(800);
        show_main(&app);
        let p = wait(&w, (true, true));
        sleep(1500);
        check("show again: visible, back in full screen", p && state(&w) == (true, true), state(&w));
        sleep(1500);
        let _ = w.set_fullscreen(false);
        let p = wait(&w, (true, false));
        check("leave full screen", p, state(&w));
        sleep(1200);
        let _ = w.close();
        let p = wait(&w, (false, false));
        check("close windowed: hidden", p, state(&w));
        show_main(&app);
        let p = wait(&w, (true, false));
        check("show again windowed", p, state(&w));
        let _ = w.close();
        let p = wait(&w, (false, false));
        check("closed again (waiting for a Dock / `open` reopen)", p, state(&w));
        log::info!("selftest: {}", if ok { "ALL PASS" } else { "SOME FAILED" });
    });
}
