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
//! dead. A full-screen window is now taken out of full screen first and hidden only when AppKit
//! posts `NSWindowDidExitFullScreenNotification` (the exit animation and Space switch are over);
//! it goes back into full screen when it is shown again.
//!
//! tao's own full-screen flag (`Window::is_fullscreen`) is no use for this: `set_fullscreen(None)`
//! clears it synchronously, before the asynchronous `toggleFullScreen:` even starts. So the wait
//! is on AppKit's notification, with a timeout fallback that reads the real `NSWindow.styleMask`
//! and never orders out a window that is still in full screen.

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
/// The close generation waiting for AppKit's full-screen exit to finish (0: none).
static PENDING_HIDE: AtomicU64 = AtomicU64::new(0);
/// Debug self-test: hides done from the exit notification (not the timeout).
static HIDDEN_ON_EXIT: AtomicU64 = AtomicU64::new(0);

/// How long to wait for AppKit's full-screen exit before falling back.
const FULLSCREEN_EXIT_TIMEOUT: Duration = Duration::from_millis(3000);
/// After the exit notification: let the Space switch settle before ordering the window out.
const AFTER_EXIT: Duration = Duration::from_millis(120);

/// The app is exiting for real: window closes must not be intercepted any more.
pub fn set_quitting() {
    QUITTING.store(true, Ordering::SeqCst);
}

/// A quit was stopped (R10 quit warning): window closes hide again.
pub fn clear_quitting() {
    QUITTING.store(false, Ordering::SeqCst);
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

/// AppKit said the window left full screen: hide it if that close is still the latest thing
/// that happened to the window (no show since). Takes the pending close either way.
fn take_pending_on_exit(pending: &AtomicU64, generation: u64) -> bool {
    let p = pending.swap(0, Ordering::SeqCst);
    p != 0 && p == generation
}

/// What the timeout does for close `generation` when no exit notification came.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Fallback {
    /// Already handled (notification came, or a show / newer close overtook it).
    Nothing,
    /// The window is out of full screen after all: hide it.
    Hide,
    /// Still in full screen: ordering it out would leave the black Space. Leave it showing.
    KeepShowing,
}

fn fallback(pending: &AtomicU64, generation: u64, current: u64, still_fullscreen: bool) -> Fallback {
    if pending.compare_exchange(generation, 0, Ordering::SeqCst, Ordering::SeqCst).is_err() || current != generation {
        return Fallback::Nothing;
    }
    if still_fullscreen { Fallback::KeepShowing } else { Fallback::Hide }
}

/// Is the window really in full screen (AppKit's style mask)? Must run on the main thread;
/// elsewhere (and off macOS) falls back to tao's flag.
fn native_fullscreen_here<R: Runtime>(w: &Window<R>) -> bool {
    #[cfg(target_os = "macos")]
    if let Some(v) = imp::style_mask_fullscreen(w.ns_window().ok()) {
        return v;
    }
    w.is_fullscreen().unwrap_or(false)
}

/// Same, from any thread (hops to the main thread and waits briefly).
pub fn native_fullscreen<R: Runtime>(w: &Window<R>) -> bool {
    let (tx, rx) = std::sync::mpsc::channel();
    let w2 = w.clone();
    if w.run_on_main_thread(move || {
        let _ = tx.send(native_fullscreen_here(&w2));
    })
    .is_ok()
        && let Ok(v) = rx.recv_timeout(Duration::from_secs(2))
    {
        return v;
    }
    w.is_fullscreen().unwrap_or(false)
}

/// Ask AppKit to enter full screen. tao's `set_fullscreen(true)` is a no-op while its flag is
/// stale (set by an earlier attempt AppKit ignored), so on macOS this toggles the NSWindow
/// directly, only when AppKit says it is not in full screen; tao picks the state up from
/// `windowWillEnterFullScreen:`.
fn enter_fullscreen<R: Runtime>(w: &Window<R>) {
    #[cfg(target_os = "macos")]
    {
        let w2 = w.clone();
        if w.run_on_main_thread(move || imp::enter_fullscreen(w2.ns_window().ok())).is_ok() {
            return;
        }
    }
    let _ = w.set_fullscreen(true);
}

fn main_window<R: Runtime>(app: &AppHandle<R>) -> Option<Window<R>> {
    app.get_webview_window(MAIN_WINDOW).map(|w| w.as_ref().window())
}

/// Watch the main window for AppKit's "did exit full screen". Call once from `setup` (main thread).
pub fn install<R: Runtime>(app: &AppHandle<R>) {
    let Some(w) = main_window(app) else { return };
    #[cfg(target_os = "macos")]
    {
        let ww = w.clone();
        imp::observe_exit(w.ns_window().ok(), move || on_did_exit_fullscreen(&ww));
    }
    #[cfg(not(target_os = "macos"))]
    let _ = w;
}

fn on_did_exit_fullscreen<R: Runtime>(w: &Window<R>) {
    let generation = GENERATION.load(Ordering::SeqCst);
    if !take_pending_on_exit(&PENDING_HIDE, generation) {
        return;
    }
    let w = w.clone();
    std::thread::spawn(move || {
        std::thread::sleep(AFTER_EXIT);
        if GENERATION.load(Ordering::SeqCst) != generation {
            return;
        }
        log::debug!("window: left full screen; hiding");
        HIDDEN_ON_EXIT.fetch_add(1, Ordering::SeqCst);
        if let Err(err) = w.hide() {
            log::warn!("window: hide after full screen: {err}");
        }
    });
}

/// `Builder::on_window_event`.
pub fn on_window_event<R: Runtime>(w: &Window<R>, e: &WindowEvent) {
    let WindowEvent::CloseRequested { api, .. } = e else { return };
    // Close requests arrive on the main thread, so the style mask can be read directly.
    let fullscreen = w.label() == MAIN_WINDOW && native_fullscreen_here(w);
    match close_action(w.label() == MAIN_WINDOW, quitting(), fullscreen) {
        CloseAction::Close => {}
        CloseAction::Hide => {
            api.prevent_close();
            GENERATION.fetch_add(1, Ordering::SeqCst);
            PENDING_HIDE.store(0, Ordering::SeqCst);
            if let Err(err) = w.hide() {
                log::warn!("window: hide: {err}");
            }
        }
        CloseAction::LeaveFullScreenThenHide => {
            api.prevent_close();
            let generation = GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
            PENDING_HIDE.store(generation, Ordering::SeqCst);
            RESTORE_FULLSCREEN.store(true, Ordering::SeqCst);
            if let Err(err) = w.set_fullscreen(false) {
                log::warn!("window: leave full screen: {err}");
            }
            // The hide itself happens in `on_did_exit_fullscreen`; this is the fallback when
            // AppKit never reports the exit (it failed, or the notification was missed).
            let w = w.clone();
            std::thread::spawn(move || {
                std::thread::sleep(FULLSCREEN_EXIT_TIMEOUT);
                let still = native_fullscreen(&w);
                match fallback(&PENDING_HIDE, generation, GENERATION.load(Ordering::SeqCst), still) {
                    Fallback::Nothing => {}
                    Fallback::Hide => {
                        log::info!("window: no full-screen exit notification; out of full screen, hiding");
                        let _ = w.hide();
                    }
                    Fallback::KeepShowing => {
                        log::warn!("window: still in full screen after close; left showing (hiding would leave a black Space)");
                        RESTORE_FULLSCREEN.store(false, Ordering::SeqCst);
                    }
                }
            });
        }
    }
}

/// Show, unminimise and focus the main window (and put it back into full screen if it was
/// closed from there). Safe to call when it is already showing.
pub fn show_main<R: Runtime>(app: &AppHandle<R>) {
    GENERATION.fetch_add(1, Ordering::SeqCst);
    PENDING_HIDE.store(0, Ordering::SeqCst);
    if let Some(w) = main_window(app) {
        log::debug!("window: show (was visible: {})", w.is_visible().unwrap_or(false));
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
        if RESTORE_FULLSCREEN.swap(false, Ordering::SeqCst) {
            // AppKit refuses to enter full screen while the window is still being ordered in:
            // ask again once it is on screen. Checked against AppKit's style mask, not tao's
            // flag (which turns true as soon as it is asked).
            let generation = GENERATION.load(Ordering::SeqCst);
            std::thread::spawn(move || {
                for _ in 0..3 {
                    std::thread::sleep(Duration::from_millis(250));
                    if GENERATION.load(Ordering::SeqCst) != generation || !w.is_visible().unwrap_or(false) || native_fullscreen(&w) {
                        return;
                    }
                    enter_fullscreen(&w);
                    std::thread::sleep(Duration::from_millis(900));
                }
            });
        }
    }
}

#[cfg(target_os = "macos")]
mod imp {
    use std::cell::RefCell;

    use objc2::rc::Retained;
    use objc2::runtime::AnyObject;
    use objc2::{MainThreadMarker, MainThreadOnly, define_class, msg_send, sel};
    use objc2_app_kit::{NSWindow, NSWindowDidExitFullScreenNotification, NSWindowStyleMask};
    use objc2_foundation::{NSNotification, NSNotificationCenter, NSObject};

    type Callback = Box<dyn Fn()>;

    thread_local! {
        /// The observer and its callback, alive for the app's lifetime (main thread only).
        static OBSERVER: RefCell<Option<(Retained<ExitObserver>, Callback)>> = const { RefCell::new(None) };
    }

    define_class!(
        #[unsafe(super(NSObject))]
        #[thread_kind = MainThreadOnly]
        #[name = "PeregrineFullScreenExitObserver"]
        struct ExitObserver;

        impl ExitObserver {
            #[unsafe(method(didExitFullScreen:))]
            fn did_exit_full_screen(&self, _n: &NSNotification) {
                OBSERVER.with(|o| {
                    if let Some((_, cb)) = o.borrow().as_ref() {
                        cb();
                    }
                });
            }
        }
    );

    /// `ns_window` as an NSWindow (main thread only).
    fn window<'a>(ns_window: Option<*mut std::ffi::c_void>) -> Option<&'a NSWindow> {
        let p = ns_window?;
        // SAFETY: Tauri's `ns_window()` is the window's live NSWindow; only used on the main
        // thread and not kept.
        (!p.is_null()).then(|| unsafe { &*(p as *const NSWindow) })
    }

    pub fn style_mask_fullscreen(ns_window: Option<*mut std::ffi::c_void>) -> Option<bool> {
        MainThreadMarker::new()?;
        Some(window(ns_window)?.styleMask().contains(NSWindowStyleMask::FullScreen))
    }

    pub fn enter_fullscreen(ns_window: Option<*mut std::ffi::c_void>) {
        if MainThreadMarker::new().is_none() {
            return;
        }
        if let Some(w) = window(ns_window)
            && !w.styleMask().contains(NSWindowStyleMask::FullScreen)
        {
            w.toggleFullScreen(None);
        }
    }

    pub fn observe_exit(ns_window: Option<*mut std::ffi::c_void>, cb: impl Fn() + 'static) {
        let Some(mtm) = MainThreadMarker::new() else {
            log::warn!("window: full-screen observer not installed (not on the main thread)");
            return;
        };
        let Some(w) = window(ns_window) else {
            log::warn!("window: full-screen observer not installed (no NSWindow)");
            return;
        };
        let obs: Retained<ExitObserver> = unsafe { msg_send![ExitObserver::alloc(mtm), init] };
        let center = NSNotificationCenter::defaultCenter();
        // SAFETY: the observer is kept alive (OBSERVER) for the app's lifetime; the selector takes
        // one NSNotification argument.
        unsafe {
            let w_obj: &AnyObject = &*(w as *const NSWindow as *const AnyObject);
            center.addObserver_selector_name_object(&obs, sel!(didExitFullScreen:), Some(NSWindowDidExitFullScreenNotification), Some(w_obj));
        }
        OBSERVER.with(|o| *o.borrow_mut() = Some((obs, Box::new(cb))));
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU64, Ordering};

    use super::{CloseAction, Fallback, close_action, fallback, take_pending_on_exit};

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

    #[test]
    fn hides_only_when_appkit_reports_the_exit_for_the_latest_close() {
        // Close #3 is pending; AppKit reports the exit: hide, and the pending close is used up.
        let p = AtomicU64::new(3);
        assert!(take_pending_on_exit(&p, 3));
        assert_eq!(p.load(Ordering::SeqCst), 0);
        // A second notification (or one with nothing pending, e.g. the user left full screen
        // with the green button) hides nothing.
        assert!(!take_pending_on_exit(&p, 3));
        // A show overtook the close (generation moved on): the exit does not hide the window.
        let p = AtomicU64::new(3);
        assert!(!take_pending_on_exit(&p, 4));
    }

    #[test]
    fn timeout_never_orders_out_a_full_screen_window() {
        // Notification never came, window is out of full screen: hide.
        assert_eq!(fallback(&AtomicU64::new(5), 5, 5, false), Fallback::Hide);
        // Still in full screen: hiding would leave the black Space, so keep showing.
        assert_eq!(fallback(&AtomicU64::new(5), 5, 5, true), Fallback::KeepShowing);
        // The notification already handled it, or a show / newer close came since.
        assert_eq!(fallback(&AtomicU64::new(0), 5, 5, false), Fallback::Nothing);
        assert_eq!(fallback(&AtomicU64::new(5), 5, 6, false), Fallback::Nothing);
        assert_eq!(fallback(&AtomicU64::new(6), 5, 6, false), Fallback::Nothing);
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
        let w = w.as_ref().window();
        // AppKit's own state (NSWindow.styleMask), not tao's flag, which flips as soon as it is asked.
        let state = |w: &Window<R>| (w.is_visible().unwrap_or(false), native_fullscreen(w));
        let wait = |w: &Window<R>, want: (bool, bool)| {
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
        // A test app started from a terminal is not frontmost, and AppKit refuses full screen
        // for a background app: bring it forward first.
        #[cfg(target_os = "macos")]
        {
            let _ = app.run_on_main_thread(|| {
                if let Some(mtm) = objc2::MainThreadMarker::new() {
                    #[allow(deprecated)]
                    objc2_app_kit::NSApplication::sharedApplication(mtm).activateIgnoringOtherApps(true);
                }
            });
            sleep(800);
        }
        enter_fullscreen(&w);
        let p = wait(&w, (true, true));
        sleep(1500);
        check("enter full screen", p && state(&w) == (true, true), state(&w));
        sleep(1500);
        let before = HIDDEN_ON_EXIT.load(Ordering::SeqCst);
        let t0 = std::time::Instant::now();
        let _ = w.close();
        // Still showing while AppKit animates out of full screen.
        sleep(150);
        check("close in full screen: still showing during the exit animation", state(&w).0, state(&w));
        let p = wait(&w, (false, false));
        let via_exit = HIDDEN_ON_EXIT.load(Ordering::SeqCst) > before;
        log::info!("selftest: hidden {} ms after close; via exit notification: {via_exit}", t0.elapsed().as_millis());
        check("close in full screen: left full screen, then hidden (exit notification)", p && via_exit, state(&w));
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
