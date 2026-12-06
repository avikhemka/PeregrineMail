//! Debug builds only: drive the real Quick Look path in a fixture dev build and log each step
//! as `qlselftest:` (docs/attachments.md §3.1).
//!
//! `PEREGRINE_DEBUG_QL=<file id>,…` (with `PEREGRINE_HOME` and `PEREGRINE_NO_ENGINE=1`) starts
//! it a few seconds after launch. The app is made active before each step, keys are posted to
//! the app's event queue (so they are routed to the key window like typed keys), and each step
//! logs the panel's state, its frame in screen coordinates (for `screencapture -R`), and which
//! Quick Look display bundles are loaded in the process. `PEREGRINE_DEBUG_QL_STEP_MS` sets the
//! pause per step. `PEREGRINE_DEBUG_QL_ALLOW_MEDIA=1` lets audio and video into the panel (the
//! experiment behind `plays_media`).
//!
//! The self-test never opens other apps: while it runs, "open in its app" only logs.

use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use objc2::MainThreadMarker;
use objc2::rc::Retained;
use objc2::runtime::AnyObject;
use objc2::{ClassType, msg_send};
use objc2_app_kit::{NSApplication, NSEvent, NSEventType};
use objc2_foundation::NSString;
use tauri::Manager;

use super::imp;
use crate::reading::{PreviewSource, Reading};

static ACTIVE: AtomicBool = AtomicBool::new(false);

/// While the self-test runs, files are not opened in other apps.
pub fn active() -> bool {
    ACTIVE.load(Ordering::Relaxed)
}

/// The experiment: audio and video go to the panel too.
pub fn allow_media() -> bool {
    std::env::var_os("PEREGRINE_DEBUG_QL_ALLOW_MEDIA").is_some()
}

/// Log that a file would have opened in its app.
pub fn would_open(p: &Path) {
    log::info!("qlselftest: opens in its app: {}", p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default());
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
struct CgRect {
    x: f64,
    y: f64,
    w: f64,
    h: f64,
}

unsafe extern "C" {
    fn _dyld_image_count() -> u32;
    fn _dyld_get_image_name(i: u32) -> *const std::ffi::c_char;
    fn CGMainDisplayID() -> u32;
    fn CGDisplayBounds(d: u32) -> CgRect;
}

/// The Quick Look display bundles (`*.qldisplay`) loaded in this process.
fn display_bundles() -> Vec<String> {
    let mut out = Vec::new();
    // SAFETY: dyld's image list; names are static C strings.
    let n = unsafe { _dyld_image_count() };
    for i in 0..n {
        let p = unsafe { _dyld_get_image_name(i) };
        if p.is_null() {
            continue;
        }
        let s = unsafe { std::ffi::CStr::from_ptr(p) }.to_string_lossy();
        if let Some(at) = s.find(".qldisplay") {
            let name = s[..at].rsplit('/').next().unwrap_or("").to_string();
            if !out.contains(&name) {
                out.push(name);
            }
        }
    }
    out
}

/// One line about the panel: visible, key, controller, frame (top-left screen points).
fn panel_state() -> String {
    let Some(mtm) = MainThreadMarker::new() else { return "off main".into() };
    let app = NSApplication::sharedApplication(mtm);
    let active = app.isActive();
    let bundles = display_bundles();
    if !imp::panel_exists() {
        return format!("no panel; app active {active}; display bundles {bundles:?}");
    }
    let Some(panel) = imp::shared_panel() else { return "no panel".into() };
    let visible = imp::is_visible(&panel);
    let key: bool = unsafe { msg_send![&*panel, isKeyWindow] };
    let owner: Option<Retained<AnyObject>> = unsafe { msg_send![&*panel, currentController] };
    let owner = owner.map(|o| o.class().name().to_string_lossy().into_owned());
    let n: isize = unsafe { msg_send![&*panel, windowNumber] };
    // NSWindowOcclusionStateVisible: some of the window is on screen.
    let occlusion: usize = unsafe { msg_send![&*panel, occlusionState] };
    let on_screen = occlusion & (1 << 1) != 0;
    let f: objc2_foundation::NSRect = unsafe { msg_send![&*panel, frame] };
    // Cocoa's origin is the primary display's bottom-left; screencapture -R wants top-left.
    let screen_h = unsafe { CGDisplayBounds(CGMainDisplayID()) }.h;
    let top = screen_h - (f.origin.y + f.size.height);
    let shown = imp::peek(|s| s.as_ref().map(|s| s.keys.len())).flatten();
    format!(
        "visible {visible}, on screen {on_screen}, key {key}, controller {owner:?}, set {shown:?}, app active {active}, window {n}, rect {},{},{},{}, display bundles {bundles:?}",
        f.origin.x.round(),
        top.round(),
        f.size.width.round(),
        f.size.height.round()
    )
}

/// Make the app active (as a click on its window would).
fn activate() {
    let Some(mtm) = MainThreadMarker::new() else { return };
    let app = NSApplication::sharedApplication(mtm);
    let _: () = unsafe { msg_send![&*app, activateIgnoringOtherApps: true] };
}

fn is_active() -> bool {
    MainThreadMarker::new().is_some_and(|mtm| NSApplication::sharedApplication(mtm).isActive())
}

/// Post a key press to the app's own event queue: AppKit routes it to the key window as it
/// would a typed key.
fn key(key_code: u16, chars: &'static str) {
    let Some(mtm) = MainThreadMarker::new() else { return };
    let app = NSApplication::sharedApplication(mtm);
    let n: isize = app.keyWindow().map(|w| w.windowNumber()).unwrap_or(0);
    let s = NSString::from_str(chars);
    let cls = NSEvent::class();
    for ty in [NSEventType::KeyDown, NSEventType::KeyUp] {
        let ev: Option<Retained<NSEvent>> = unsafe {
            msg_send![cls, keyEventWithType: ty, location: objc2_foundation::NSPoint::new(0.0, 0.0), modifierFlags: 0usize, timestamp: 0.0f64, windowNumber: n, context: std::ptr::null::<AnyObject>(), characters: &*s, charactersIgnoringModifiers: &*s, isARepeat: false, keyCode: key_code]
        };
        if let Some(ev) = ev {
            app.postEvent_atStart(&ev, false);
        }
    }
}

/// Move the panel the way its own title-bar buttons and swipes do: only the panel's index
/// changes, so only key-value observing can report it.
fn panel_index(i: isize) {
    if let Some(panel) = imp::shared_panel() {
        let _: () = unsafe { msg_send![&*panel, setCurrentPreviewItemIndex: i] };
    }
}

fn app_hide(hide: bool) {
    let Some(mtm) = MainThreadMarker::new() else { return };
    let app = NSApplication::sharedApplication(mtm);
    if hide {
        app.hide(None);
    } else {
        app.unhide(None);
    }
}

fn deactivate() {
    let Some(mtm) = MainThreadMarker::new() else { return };
    let app = NSApplication::sharedApplication(mtm);
    let _: () = unsafe { msg_send![&*app, deactivate] };
}

/// Run the self-test (debug builds, `PEREGRINE_DEBUG_QL` set).
pub fn run(reading: &Arc<Reading>) {
    let Ok(ids) = std::env::var("PEREGRINE_DEBUG_QL") else { return };
    ACTIVE.store(true, Ordering::Relaxed);
    let items: Vec<PreviewSource> = ids.split(',').filter(|s| !s.is_empty()).map(|id| PreviewSource::File { id: id.to_string() }).collect();
    let me = reading.clone();
    tauri::async_runtime::spawn(async move {
        let app = me.app.clone();
        let step: u64 = std::env::var("PEREGRINE_DEBUG_QL_STEP_MS").ok().and_then(|v| v.parse().ok()).unwrap_or(3000);
        let pause = |ms: u64| tokio::time::sleep(Duration::from_millis(ms));
        let on_main = |f: Box<dyn FnOnce() -> String + Send>| {
            let app = app.clone();
            async move {
                let (tx, rx) = tokio::sync::oneshot::channel();
                let _ = app.run_on_main_thread(move || {
                    let _ = tx.send(f());
                });
                rx.await.unwrap_or_default()
            }
        };
        let mirror = me.quicklook.clone();
        let state = |name: &'static str| {
            let mirror = mirror.clone();
            let on_main = on_main.clone();
            async move {
                let s = on_main(Box::new(panel_state)).await;
                log::info!("qlselftest: {name}: showing {:?}; panel {s}", mirror.lock().clone());
            }
        };
        // macOS 14+ lets an app activate itself only when the user (or LaunchServices) asks:
        // ask, log it so the runner can `open -a` the app, and wait until it is active.
        let act = || {
            let on_main = on_main.clone();
            async move {
                for i in 0..20 {
                    let active = on_main(Box::new(|| {
                        activate();
                        is_active().to_string()
                    }))
                    .await;
                    if active == "true" {
                        return;
                    }
                    if i % 5 == 0 {
                        log::info!("qlselftest: activate");
                    }
                    tokio::time::sleep(Duration::from_millis(250)).await;
                }
                log::warn!("qlselftest: the app could not be made active");
            }
        };
        let press = |code: u16, ch: &'static str| on_main(Box::new(move || {
            key(code, ch);
            String::new()
        }));
        let n = items.len();
        pause(4000).await;
        log::info!("qlselftest: start ({n} items)");
        act().await;
        pause(1000).await;

        log::info!("qlselftest: preview(index 1) -> {:?}", me.preview(items.clone(), 1, "q1".into()).await);
        pause(step).await;
        state("1-open-index1").await;

        press(124, "\u{f703}").await;
        pause(step).await;
        state("2-right").await;

        // Only the panel's index moves: the follow comes from key-value observing alone.
        on_main(Box::new(|| {
            panel_index(0);
            String::new()
        }))
        .await;
        pause(step).await;
        state("3-panel-index-0-kvo").await;

        press(123, "\u{f702}").await;
        pause(step).await;
        state("4-left-wrap").await;

        press(124, "\u{f703}").await;
        pause(step).await;
        state("5-right-wrap").await;

        // A new set while the panel is up: reloaded in place, the new item reported.
        log::info!("qlselftest: preview(index 2, panel up) -> {:?}", me.preview(items.clone(), 2, "q2".into()).await);
        pause(step).await;
        state("6-replace-while-up").await;

        act().await;
        press(49, " ").await;
        pause(1500).await;
        state("7-after-space").await;

        if n > 3 {
            log::info!("qlselftest: preview(index 3: video) -> {:?}", me.preview(items.clone(), 3, "q3".into()).await);
            pause(step).await;
            state("8-video").await;
            if allow_media() {
                // Give the movie time to load and play.
                pause(8000).await;
                state("8b-video-later").await;
                press(49, " ").await;
                pause(1500).await;
            }
        }
        if n > 4 {
            log::info!("qlselftest: preview(index 4: audio) -> {:?}", me.preview(items.clone(), 4, "q4".into()).await);
            pause(step).await;
            state("9-audio").await;
            if allow_media() {
                pause(8000).await;
                state("9b-audio-later").await;
                press(49, " ").await;
                pause(1500).await;
            }
        }

        act().await;
        log::info!("qlselftest: preview(index 0) -> {:?}", me.preview(items.clone(), 0, "q5".into()).await);
        pause(step).await;
        state("10-pdf").await;
        log::info!("qlselftest: preview(index 0 again: toggle) -> {:?}", me.preview(items.clone(), 0, "q6".into()).await);
        pause(1500).await;
        state("11-after-toggle").await;

        // One item: the arrows are the panel's, Esc closes.
        act().await;
        log::info!("qlselftest: preview(one item) -> {:?}", me.preview(vec![items[1].clone()], 0, "q7".into()).await);
        pause(step).await;
        press(124, "\u{f703}").await;
        pause(1000).await;
        state("12-single-after-right").await;
        press(53, "\u{1b}").await;
        pause(1500).await;
        state("13-single-after-esc").await;

        // The main window hides (closing it hides to the tray) with the panel up.
        act().await;
        log::info!("qlselftest: preview(index 1) -> {:?}", me.preview(items.clone(), 1, "q8".into()).await);
        pause(step).await;
        state("14-before-window-hide").await;
        if let Some(w) = app.get_webview_window(crate::native::window::MAIN_WINDOW) {
            let _ = w.hide();
            pause(2000).await;
            state("15-window-hidden").await;
            let _ = w.show();
            let _ = w.set_focus();
            pause(1500).await;
            state("16-window-back").await;
        }

        // ⌘H with the panel up, then back.
        act().await;
        log::info!("qlselftest: preview(index 2) -> {:?}", me.preview(items.clone(), 2, "q9".into()).await);
        pause(step).await;
        on_main(Box::new(|| {
            app_hide(true);
            String::new()
        }))
        .await;
        pause(2000).await;
        state("17-app-hidden").await;
        on_main(Box::new(|| {
            app_hide(false);
            String::new()
        }))
        .await;
        act().await;
        pause(1500).await;
        state("18-app-unhidden").await;

        // Another app becomes active with the panel up, then back.
        act().await;
        log::info!("qlselftest: preview(index 1) -> {:?}", me.preview(items.clone(), 1, "q10".into()).await);
        pause(step).await;
        on_main(Box::new(|| {
            deactivate();
            String::new()
        }))
        .await;
        pause(2000).await;
        state("19-deactivated").await;
        act().await;
        pause(1500).await;
        state("20-reactivated").await;

        me.preview_close();
        pause(1500).await;
        state("21-after-close").await;
        log::info!("qlselftest: done");
        ACTIVE.store(false, Ordering::Relaxed);
    });
}
