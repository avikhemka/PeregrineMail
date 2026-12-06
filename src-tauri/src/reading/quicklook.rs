//! The system Quick Look panel (`QLPreviewPanel`, QuickLookUI.framework) inside Peregrine
//! (docs/attachments.md §3.1): the panel Finder uses, in our process, over the cached
//! read-only copies of §3.4.
//!
//! Everything AppKit happens on the main thread ([`show`], [`close`], [`prewarm`],
//! [`shutdown`]); `Reading::preview` dispatches there. The panel finds its controller through the
//! responder chain: the app's main window (a `TaoWindow`, passed in by the caller) answers
//! `acceptsPreviewPanelControl:` (the three controller methods are added to `TaoWindow` at first
//! use, and to no other class) and hands the panel one long-lived [`Controller`] object as data
//! source and delegate. The controller serves the file URLs, reports the panel's current item
//! (key-value observing `currentPreviewItemIndex`) as [`PanelEvent::Current`], closes on Space
//! and Esc, steps on ← / → (wrapping), and reports [`PanelEvent::Closed`] once when the panel
//! goes away. If the framework or the panel is not available, [`show`] fails and the caller opens
//! the file in its own app.
//!
//! Audio and video never reach the panel ([`plays_media`]), not even as neighbours (the panel
//! preloads the items next to the current one). The panel draws every preview in Quick Look's
//! own service process (`QuickLookUIService`; checked with `lsof` on macOS 27: `Image`,
//! `PDFKit`, `Music` and `Movie.qldisplay` load there, none in Peregrine), so a display bundle
//! that throws takes that service down, not Peregrine. But `Movie.qldisplay` is the bundle that
//! threw in every `qlmanage` crash on macOS 27 (`-[AVPlayerItem setHighlightedTimeRanges:]`), so
//! audio and video open in their own app instead of risking a dead preview. `qlmanage -p` (the
//! previous path) is gone.
//!
//! Every method AppKit calls reads the shown set with `try_with` / `try_borrow` and no AppKit
//! call is made while the set is borrowed, so nothing here can panic inside an AppKit callback
//! (a panic there aborts the app).

use std::path::{Path, PathBuf};

/// What the panel reports back (the UI's `preview:current` / `preview:closed`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PanelEvent {
    Current(String),
    Closed(String),
}

/// The files one preview shows: item keys (`fileId` or `draft/attachment`) and their cached
/// copies, in the conversation's order, opened at `index`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PanelSet {
    pub keys: Vec<String>,
    pub paths: Vec<PathBuf>,
    pub index: usize,
}

impl PanelSet {
    /// The set from every item of the request (`None` path: not on disk yet or not for the
    /// panel, left out), opened on the item at `index`. `None` when that item has no path.
    pub fn build(entries: Vec<(String, Option<PathBuf>)>, index: usize) -> Option<PanelSet> {
        entries.get(index)?.1.as_ref()?;
        let mut set = PanelSet { keys: Vec::new(), paths: Vec::new(), index: 0 };
        for (i, (key, path)) in entries.into_iter().enumerate() {
            let Some(path) = path else { continue };
            if i == index {
                set.index = set.keys.len();
            }
            set.keys.push(key);
            set.paths.push(path);
        }
        Some(set)
    }

    pub fn current_key(&self) -> &str {
        &self.keys[self.index]
    }
}

/// The next index from `index` in a set of `n` (wrapping both ways, as Finder's panel does).
pub fn step(index: usize, n: usize, forward: bool) -> usize {
    if n == 0 {
        return 0;
    }
    let i = index.min(n - 1);
    if forward { (i + 1) % n } else { (i + n - 1) % n }
}

/// The index the panel reports, as a valid index of a set of `n` (`NSNotFound` and the like are
/// `None`).
pub fn valid_index(raw: isize, n: usize) -> Option<usize> {
    usize::try_from(raw).ok().filter(|&i| i < n)
}

/// Audio and video extensions (the panel would load `Movie.qldisplay` / `Music.qldisplay` for
/// them). On macOS the system's type table is asked as well (`public.audiovisual-content`).
const MEDIA_EXTS: &[&str] = &[
    // video
    "3g2", "3gp", "3gpp", "asf", "avi", "dv", "f4v", "flv", "m2t", "m2ts", "m2v", "m4v", "mkv", "mov", "movie", "mp4", "mpe", "mpeg", "mpg",
    "mts", "mxf", "ogv", "qt", "rm", "rmvb", "ts", "vob", "webm", "wmv",
    // audio
    "aac", "ac3", "adts", "aif", "aifc", "aiff", "amr", "ape", "au", "caf", "eac3", "flac", "kar", "m4a", "m4b", "m4p", "m4r", "mid", "midi",
    "mka", "mp2", "mp3", "mpga", "oga", "ogg", "opus", "ra", "snd", "wav", "wave", "weba", "wma",
];

/// Whether a file is audio or video, which opens in its own app instead of the panel (see the
/// module docs: the panel's media bundle throws on macOS 27).
pub fn plays_media(path: &Path) -> bool {
    let Some(ext) = path.extension().and_then(|e| e.to_str()).map(|e| e.to_ascii_lowercase()) else { return false };
    if MEDIA_EXTS.contains(&ext.as_str()) {
        return true;
    }
    #[cfg(target_os = "macos")]
    {
        imp::uttype_is_media(&ext)
    }
    #[cfg(not(target_os = "macos"))]
    {
        false
    }
}

#[cfg(target_os = "macos")]
pub use imp::{close, prewarm, show, shutdown};

/// Debug builds: the self-test that drives the real panel (`PEREGRINE_DEBUG_QL`).
#[cfg(all(target_os = "macos", debug_assertions))]
pub mod selftest;

#[cfg(target_os = "macos")]
mod imp {
    use std::cell::{Cell, RefCell};
    use std::ffi::{CString, c_void};
    use std::rc::Rc;

    use objc2::encode::Encode;
    use objc2::rc::Retained;
    use objc2::runtime::{AnyClass, AnyObject, AnyProtocol, Bool, Imp, Sel};
    use objc2::{ClassType, MainThreadMarker, MainThreadOnly, define_class, msg_send, sel};
    use objc2_app_kit::{NSEvent, NSEventType, NSWindow};
    use objc2_foundation::{NSObject, NSString, NSURL};

    use super::{PanelEvent, PanelSet, step, valid_index};

    /// What the panel is showing (main thread only).
    pub(super) struct Shown {
        pub(super) keys: Vec<String>,
        urls: Vec<Retained<NSURL>>,
        /// The index the panel should be on (set before the panel asks, kept as it moves).
        index: usize,
        /// The key last reported as current (so each move is reported once).
        reported: Option<String>,
        /// The index we asked the panel for and it has not shown yet: until it does, what it
        /// reports is the previous set's position and is not passed on.
        want: Option<usize>,
        /// Re-asks left for `want` (the panel can restore its old position after a reload).
        tries: u8,
        on_event: Rc<dyn Fn(PanelEvent)>,
        /// The main window: key again when we close the panel ourselves.
        window: Retained<NSWindow>,
    }

    impl Shown {
        fn current_key(&self) -> String {
            self.keys.get(self.index).cloned().unwrap_or_default()
        }
    }

    thread_local! {
        static SHOWN: RefCell<Option<Shown>> = const { RefCell::new(None) };
        /// The data source / delegate (the panel's `dataSource` and `delegate` are `assign`).
        /// One extra retain is leaked when it is made, so it outlives this thread-local at exit.
        static CONTROLLER: RefCell<Option<Retained<Controller>>> = const { RefCell::new(None) };
        /// The panel we observe `currentPreviewItemIndex` on, while we control it.
        static OBSERVED: RefCell<Option<Retained<AnyObject>>> = const { RefCell::new(None) };
        static PATCHED: Cell<bool> = const { Cell::new(false) };
        static LOADED: Cell<Option<bool>> = const { Cell::new(None) };
        /// Set while our own `hide` orders the panel out (its end / close callbacks then put
        /// the main window back in front).
        static CLOSING: Cell<bool> = const { Cell::new(false) };
    }

    /// Read the shown set: `None` when it can't be read (thread-local gone at exit, or already
    /// borrowed). Never call AppKit inside `f`.
    pub(super) fn peek<R>(f: impl FnOnce(&Option<Shown>) -> R) -> Option<R> {
        SHOWN.try_with(|s| s.try_borrow().ok().map(|s| f(&s))).ok().flatten()
    }

    fn poke<R>(f: impl FnOnce(&mut Option<Shown>) -> R) -> Option<R> {
        SHOWN.try_with(|s| s.try_borrow_mut().ok().map(|mut s| f(&mut s))).ok().flatten()
    }

    fn controller_ref() -> Option<Retained<Controller>> {
        CONTROLLER.try_with(|c| c.try_borrow().ok().and_then(|c| c.clone())).ok().flatten()
    }

    const KEY_SPACE: u16 = 49;
    const KEY_ESCAPE: u16 = 53;
    const KEY_LEFT: u16 = 123;
    const KEY_RIGHT: u16 = 124;
    const KVO_PATH: &str = "currentPreviewItemIndex";
    /// The only window class the controller methods are added to (Tauri's main window).
    const WINDOW_CLASS: &str = "TaoWindow";

    define_class!(
        #[unsafe(super(NSObject))]
        #[thread_kind = MainThreadOnly]
        #[name = "PeregrineQuickLookController"]
        struct Controller;

        impl Controller {
            // QLPreviewPanelDataSource
            #[unsafe(method(numberOfPreviewItemsInPreviewPanel:))]
            fn number_of_items(&self, _panel: Option<&AnyObject>) -> isize {
                peek(|s| s.as_ref().map_or(0, |s| s.urls.len() as isize)).unwrap_or(0)
            }

            #[unsafe(method_id(previewPanel:previewItemAtIndex:))]
            fn item_at(&self, _panel: Option<&AnyObject>, index: isize) -> Option<Retained<NSURL>> {
                peek(|s| {
                    let s = s.as_ref()?;
                    valid_index(index, s.urls.len()).map(|i| s.urls[i].clone())
                })
                .flatten()
            }

            // QLPreviewPanelDelegate
            #[unsafe(method(previewPanel:handleEvent:))]
            fn handle_event(&self, panel: Option<&AnyObject>, event: Option<&NSEvent>) -> Bool {
                Bool::new(handle_key(panel, event))
            }

            // NSWindowDelegate (the panel's own close: its button, Esc it handled itself)
            #[unsafe(method(windowWillClose:))]
            fn window_will_close(&self, _n: Option<&AnyObject>) {
                finish(CLOSING.get());
            }

            #[unsafe(method(peregrineReassertIndex:))]
            fn reassert_index(&self, panel: Option<&AnyObject>) {
                if let Some(panel) = panel {
                    reassert(panel);
                }
            }

            /// The deferred close after AppKit ended our control: order the panel out unless a
            /// new preview took it in the meantime.
            #[unsafe(method(peregrineOrderOutIfIdle:))]
            fn order_out_if_idle(&self, panel: Option<&AnyObject>) {
                let idle = peek(|s| s.is_none()).unwrap_or(false);
                if let Some(panel) = panel
                    && idle
                    && is_visible(panel)
                {
                    log::debug!("quicklook: control ended with the panel up: ordering it out");
                    let _: () = unsafe { msg_send![panel, orderOut: std::ptr::null::<AnyObject>()] };
                    detach_if_uncontrolled(panel);
                }
            }

            // Key-value observing of the panel's `currentPreviewItemIndex`.
            #[unsafe(method(observeValueForKeyPath:ofObject:change:context:))]
            fn observe(&self, path: Option<&NSString>, object: Option<&AnyObject>, _change: Option<&AnyObject>, _ctx: *mut c_void) {
                if path.is_some_and(|p| p.to_string() == KVO_PATH)
                    && let Some(panel) = object
                {
                    log::trace!("quicklook: KVO currentPreviewItemIndex");
                    report_current(panel);
                }
            }
        }
    );

    /// The panel's keys it leaves to us: Space and Esc close, ← / → step (wrapping) when there
    /// is more than one item.
    fn handle_key(panel: Option<&AnyObject>, event: Option<&NSEvent>) -> bool {
        let (Some(panel), Some(event)) = (panel, event) else { return false };
        if event.r#type() != NSEventType::KeyDown {
            return false;
        }
        match event.keyCode() {
            KEY_SPACE | KEY_ESCAPE => {
                // A held key repeats: close once.
                if !event.isARepeat() {
                    hide(panel);
                }
                true
            }
            k @ (KEY_LEFT | KEY_RIGHT) => {
                let Some(Some((n, at))) = peek(|s| s.as_ref().map(|s| (s.urls.len(), s.index))) else { return false };
                if n < 2 {
                    return false; // nothing to step to: the panel keeps the key
                }
                let cur = current_index(panel, n).unwrap_or(at);
                go_to(panel, step(cur, n, k == KEY_RIGHT));
                true
            }
            _ => false,
        }
    }

    impl Controller {
        fn new(mtm: MainThreadMarker) -> Retained<Self> {
            let this = Self::alloc(mtm);
            unsafe { msg_send![this, init] }
        }
    }

    /// Load QuickLookUI (once) and return `QLPreviewPanel`.
    fn panel_class() -> Option<&'static AnyClass> {
        if LOADED.get().is_none() {
            let ok = AnyClass::get(c"QLPreviewPanel").is_some() || {
                // SAFETY: dlopen of a system framework by absolute path; the handle is kept.
                let h = unsafe { libc::dlopen(c"/System/Library/Frameworks/QuickLookUI.framework/QuickLookUI".as_ptr(), libc::RTLD_LAZY) };
                !h.is_null()
            };
            LOADED.set(Some(ok));
        }
        if LOADED.get() != Some(true) {
            return None;
        }
        AnyClass::get(c"QLPreviewPanel")
    }

    fn controller(mtm: MainThreadMarker) -> Option<Retained<Controller>> {
        if let Some(c) = controller_ref() {
            return Some(c);
        }
        // Declare the protocols the panel expects (they exist once QuickLookUI is loaded);
        // conformance is only a declaration here, the methods are above.
        let cls = Controller::class() as *const AnyClass as *mut AnyClass;
        for name in [c"QLPreviewPanelDataSource", c"QLPreviewPanelDelegate"] {
            if let Some(p) = AnyProtocol::get(name) {
                // SAFETY: adding a protocol to our own registered class.
                unsafe { objc2::ffi::class_addProtocol(cls, p) };
            }
        }
        let c = Controller::new(mtm);
        // Never deallocated: the panel holds it unretained, possibly past thread-local teardown.
        std::mem::forget(c.clone());
        CONTROLLER.try_with(|slot| slot.try_borrow_mut().ok().map(|mut s| *s = Some(c.clone()))).ok().flatten()?;
        Some(c)
    }

    pub(super) fn shared_panel() -> Option<Retained<AnyObject>> {
        let cls = panel_class()?;
        // SAFETY: `+[QLPreviewPanel sharedPreviewPanel]` returns the app's one panel.
        unsafe { msg_send![cls, sharedPreviewPanel] }
    }

    pub(super) fn panel_exists() -> bool {
        panel_class().is_some_and(|cls| unsafe { msg_send![cls, sharedPreviewPanelExists] })
    }

    pub(super) fn is_visible(panel: &AnyObject) -> bool {
        unsafe { msg_send![panel, isVisible] }
    }

    fn current_index(panel: &AnyObject, n: usize) -> Option<usize> {
        let raw: isize = unsafe { msg_send![panel, currentPreviewItemIndex] };
        valid_index(raw, n)
    }

    fn is_ours(panel: &AnyObject) -> bool {
        let ds: *const AnyObject = unsafe { msg_send![panel, dataSource] };
        controller_ref().is_some_and(|c| std::ptr::eq(ds, &*c as *const Controller as *const AnyObject))
    }

    fn has_controller(panel: &AnyObject) -> bool {
        let owner: Option<Retained<AnyObject>> = unsafe { msg_send![panel, currentController] };
        owner.is_some()
    }

    fn schedule(panel: &AnyObject, sel: Sel, delay: f64) {
        if let Some(ctrl) = controller_ref() {
            let obj: &AnyObject = &ctrl;
            let _: () = unsafe { msg_send![obj, performSelector: sel, withObject: panel, afterDelay: delay] };
        }
    }

    fn go_to(panel: &AnyObject, i: usize) {
        poke(|s| {
            if let Some(s) = s.as_mut() {
                s.index = i;
                s.want = Some(i);
                s.tries = 3;
            }
        });
        // KVO reports the move (report_current); call it as well in case it doesn't.
        let _: () = unsafe { msg_send![panel, setCurrentPreviewItemIndex: i as isize] };
        report_current(panel);
        // A reload can put the panel back where it was a moment later: check on the next turn.
        schedule(panel, sel!(peregrineReassertIndex:), 0.0);
    }

    /// The deferred check of `go_to`: ask again while the panel is not on the wanted item.
    fn reassert(panel: &AnyObject) {
        let Some(Some((w, tries, n))) = peek(|s| s.as_ref().and_then(|s| s.want.map(|w| (w, s.tries, s.keys.len())))) else {
            report_current(panel);
            return;
        };
        if current_index(panel, n) == Some(w) || tries == 0 {
            poke(|s| {
                if let Some(s) = s.as_mut() {
                    s.want = None;
                }
            });
            report_current(panel);
            return;
        }
        poke(|s| {
            if let Some(s) = s.as_mut() {
                s.tries = s.tries.saturating_sub(1);
            }
        });
        let _: () = unsafe { msg_send![panel, setCurrentPreviewItemIndex: w as isize] };
        report_current(panel);
        schedule(panel, sel!(peregrineReassertIndex:), 0.05);
    }

    /// Report the panel's current item when it changed.
    fn report_current(panel: &AnyObject) {
        let Some(Some(n)) = peek(|s| s.as_ref().map(|s| s.keys.len())) else { return };
        // Asked of the panel before the set is borrowed: the getter may call back into us.
        let Some(i) = current_index(panel, n) else { return };
        let ev = poke(|s| {
            let s = s.as_mut()?;
            if s.keys.len() != n {
                return None; // the set changed under us
            }
            match s.want {
                // Still the previous position: not ours to report.
                Some(w) if w != i => return None,
                Some(_) => s.want = None,
                None => {}
            }
            s.index = i;
            let key = s.keys[i].clone();
            if s.reported.as_deref() == Some(key.as_str()) {
                return None;
            }
            s.reported = Some(key.clone());
            Some((s.on_event.clone(), key))
        })
        .flatten();
        if let Some((cb, key)) = ev {
            cb(PanelEvent::Current(key));
        }
    }

    /// The panel closed (or we lost it): report once, forget the set, let go of a panel we drove
    /// directly. `refocus`: our own close, so the main window is made key again (not when AppKit
    /// ended control, e.g. because another window became key). Returns whether a set was
    /// showing.
    fn finish(refocus: bool) -> bool {
        let Some(Some(s)) = poke(|s| s.take()) else { return false };
        if panel_exists()
            && let Some(panel) = shared_panel()
        {
            detach_if_uncontrolled(&panel);
        }
        if refocus && s.window.isVisible() {
            s.window.makeKeyAndOrderFront(None);
        }
        (s.on_event)(PanelEvent::Closed(s.current_key()));
        true
    }

    fn hide(panel: &AnyObject) {
        if is_visible(panel) {
            CLOSING.set(true);
            let _: () = unsafe { msg_send![panel, orderOut: std::ptr::null::<AnyObject>()] };
            CLOSING.set(false);
        }
        finish(true);
    }

    // ---- the controller methods, added to TaoWindow -------------------------------------

    /// `- (BOOL)acceptsPreviewPanelControl:(QLPreviewPanel *)panel`: only while we have a set.
    unsafe extern "C-unwind" fn accepts_control(_this: *mut AnyObject, _cmd: Sel, _panel: *mut AnyObject) -> Bool {
        let yes = peek(|s| s.is_some()).unwrap_or(false);
        log::debug!("quicklook: acceptsPreviewPanelControl -> {yes}");
        Bool::new(yes)
    }

    /// `- (void)beginPreviewPanelControl:(QLPreviewPanel *)panel`
    unsafe extern "C-unwind" fn begin_control(_this: *mut AnyObject, _cmd: Sel, panel: *mut AnyObject) {
        let Some(mtm) = MainThreadMarker::new() else { return };
        // SAFETY: AppKit passes the live shared panel.
        let Some(panel) = (unsafe { panel.as_ref() }) else { return };
        log::debug!("quicklook: beginPreviewPanelControl");
        attach(mtm, panel);
    }

    /// `- (void)endPreviewPanelControl:(QLPreviewPanel *)panel`. When AppKit ends control
    /// without the panel closing (the main window closed or hid, another window became key),
    /// the panel is ordered out on the next turn, so no empty panel is left on screen.
    unsafe extern "C-unwind" fn end_control(_this: *mut AnyObject, _cmd: Sel, panel: *mut AnyObject) {
        log::debug!("quicklook: endPreviewPanelControl");
        // SAFETY: AppKit passes the live shared panel.
        let panel = unsafe { panel.as_ref() };
        if let Some(panel) = panel {
            detach(panel);
        }
        let ours = CLOSING.get();
        let had = finish(ours);
        if had
            && !ours
            && let Some(panel) = panel
            && is_visible(panel)
        {
            schedule(panel, sel!(peregrineOrderOutIfIdle:), 0.0);
        }
    }

    /// Hand the panel our data source and delegate, observe its index, open it on our item.
    fn attach(mtm: MainThreadMarker, panel: &AnyObject) {
        let Some(ctrl) = controller(mtm) else { return };
        let obj: &AnyObject = &ctrl;
        unsafe {
            let _: () = msg_send![panel, setDataSource: obj];
            let _: () = msg_send![panel, setDelegate: obj];
        }
        let observing = OBSERVED.try_with(|o| o.borrow().is_some()).unwrap_or(true);
        if !observing {
            let path = NSString::from_str(KVO_PATH);
            // NSKeyValueObservingOptionNew = 1; removed in `detach`.
            let _: () = unsafe { msg_send![panel, addObserver: obj, forKeyPath: &*path, options: 1usize, context: std::ptr::null_mut::<c_void>()] };
            // SAFETY: retain the panel we observe so the observer is removed from the same one.
            let retained: Option<Retained<AnyObject>> = unsafe { Retained::retain(panel as *const AnyObject as *mut AnyObject) };
            let _ = OBSERVED.try_with(|o| *o.borrow_mut() = retained);
        }
        let _: () = unsafe { msg_send![panel, reloadData] };
        if let Some(Some(i)) = peek(|s| s.as_ref().map(|s| s.index)) {
            go_to(panel, i);
        }
    }

    fn detach(panel: &AnyObject) {
        if let Some(obs) = OBSERVED.try_with(|o| o.borrow_mut().take()).ok().flatten()
            && let Some(ctrl) = controller_ref()
        {
            let obj: &AnyObject = &ctrl;
            let path = NSString::from_str(KVO_PATH);
            let _: () = unsafe { msg_send![&*obs, removeObserver: obj, forKeyPath: &*path] };
        }
        unsafe {
            let _: () = msg_send![panel, setDelegate: std::ptr::null::<AnyObject>()];
            let _: () = msg_send![panel, setDataSource: std::ptr::null::<AnyObject>()];
        }
    }

    /// A panel we drove directly (no controller in the responder chain): nothing ends our
    /// control for us, so let go here.
    fn detach_if_uncontrolled(panel: &AnyObject) {
        if !has_controller(panel) && is_ours(panel) {
            detach(panel);
        }
    }

    /// Teach `TaoWindow` the three controller methods (once). Any other class is refused:
    /// methods added to a class are there for the life of the process, for every window of it.
    fn patch_window_class(w: &NSWindow) -> Result<(), String> {
        let obj: &AnyObject = w.as_ref();
        let mut cls: &AnyClass = obj.class();
        // Key-value observing swaps in an `NSKVONotifying_` subclass: teach the real class.
        if cls.name().to_bytes().starts_with(b"NSKVONotifying_")
            && let Some(sup) = cls.superclass()
        {
            cls = sup;
        }
        if cls.name().to_bytes() != WINDOW_CLASS.as_bytes() {
            return Err(format!("the asking window is a {}, not the main window", cls.name().to_string_lossy()));
        }
        if PATCHED.get() {
            return Ok(());
        }
        let bool_enc = CString::new(format!("{}@:@", Bool::ENCODING)).expect("encoding");
        let cls_mut = cls as *const AnyClass as *mut AnyClass;
        // SAFETY: each function's signature matches its type encoding; methods are added to the
        // window's own class only when it lacks them (`class_addMethod` never replaces).
        unsafe {
            let accepts: Imp = std::mem::transmute::<unsafe extern "C-unwind" fn(*mut AnyObject, Sel, *mut AnyObject) -> Bool, Imp>(accepts_control);
            let begin: Imp = std::mem::transmute::<unsafe extern "C-unwind" fn(*mut AnyObject, Sel, *mut AnyObject), Imp>(begin_control);
            let end: Imp = std::mem::transmute::<unsafe extern "C-unwind" fn(*mut AnyObject, Sel, *mut AnyObject), Imp>(end_control);
            for (s, imp, enc) in [
                (sel!(acceptsPreviewPanelControl:), accepts, bool_enc.as_c_str()),
                (sel!(beginPreviewPanelControl:), begin, c"v@:@"),
                (sel!(endPreviewPanelControl:), end, c"v@:@"),
            ] {
                if !objc2::ffi::class_addMethod(cls_mut, s, imp, enc.as_ptr()).as_bool() {
                    log::warn!("quicklook: {} already on {}", s.name().to_string_lossy(), cls.name().to_string_lossy());
                }
            }
        }
        log::debug!("quicklook: controller methods on {}", cls.name().to_string_lossy());
        PATCHED.set(true);
        Ok(())
    }

    /// Show `set` in the panel (main thread), for the app's main window (`window`: Tauri's
    /// `ns_window()` of it). A new set replaces the one showing. Errors when Quick Look is not
    /// available: the caller then opens the file in its app. A set it replaced and could not
    /// show is reported closed.
    pub fn show(set: PanelSet, window: *mut c_void, on_event: impl Fn(PanelEvent) + 'static) -> Result<(), String> {
        let Some(mtm) = MainThreadMarker::new() else { return Err("not on the main thread".into()) };
        if set.keys.is_empty() || set.keys.len() != set.paths.len() {
            return Err("nothing to preview".into());
        }
        // SAFETY: Tauri's `ns_window()` is the window's live NSWindow (main thread).
        let Some(window) = (unsafe { Retained::retain(window as *mut NSWindow) }) else { return Err("no window".into()) };
        patch_window_class(&window)?;
        let Some(panel) = shared_panel() else { return Err("Quick Look is not available".into()) };
        let Some(ctrl) = controller(mtm) else { return Err("Quick Look is not available".into()) };
        drop(ctrl);
        let mut urls = Vec::with_capacity(set.paths.len());
        for p in &set.paths {
            urls.push(NSURL::from_file_path(p).ok_or("bad file path")?);
        }
        let new = Shown { keys: set.keys, urls, index: set.index, reported: None, want: Some(set.index), tries: 0, on_event: Rc::new(on_event), window };
        let Some(old) = poke(|s| s.replace(new)) else { return Err("Quick Look is busy".into()) };
        match present(&panel, mtm) {
            Ok(()) => {
                // A set replaced while showing is not "closed" (the panel stays, and the new
                // set's current item is reported instead).
                drop(old);
                Ok(())
            }
            Err(e) => {
                // Forget the new set first, so the close below reports nothing for it.
                poke(|s| s.take());
                if is_visible(&panel) {
                    let _: () = unsafe { msg_send![&*panel, orderOut: std::ptr::null::<AnyObject>()] };
                }
                detach_if_uncontrolled(&panel);
                if let Some(old) = old {
                    (old.on_event)(PanelEvent::Closed(old.current_key()));
                }
                Err(e)
            }
        }
    }

    /// Put the panel up on the set just stored.
    fn present(panel: &AnyObject, mtm: MainThreadMarker) -> Result<(), String> {
        if is_ours(panel) && is_visible(panel) {
            // Same panel, new set: reload in place.
            let _: () = unsafe { msg_send![panel, reloadData] };
            if let Some(Some(i)) = peek(|s| s.as_ref().map(|s| s.index)) {
                go_to(panel, i);
            }
            return Ok(());
        }
        unsafe {
            let _: () = msg_send![panel, updateController];
            let _: () = msg_send![panel, makeKeyAndOrderFront: std::ptr::null::<AnyObject>()];
        }
        let owner: Option<Retained<AnyObject>> = unsafe { msg_send![panel, currentController] };
        log::debug!(
            "quicklook: controller {:?}, ours {}",
            owner.as_ref().map(|o| o.class().name().to_string_lossy().into_owned()),
            is_ours(panel)
        );
        if owner.is_none() && !is_ours(panel) {
            // Nobody in the responder chain took the panel (no key or main window, e.g. the app
            // is not active): drive it directly, as its own documentation allows for a panel
            // without a controller.
            log::debug!("quicklook: no controller in the responder chain: attaching directly");
            attach(mtm, panel);
        }
        if !is_ours(panel) {
            // Another responder took the panel: don't fight over it.
            return Err("Quick Look did not take the preview".into());
        }
        // Still our controller from an earlier preview (no new begin): load the new set.
        let _: () = unsafe { msg_send![panel, reloadData] };
        if let Some(Some(i)) = peek(|s| s.as_ref().map(|s| s.index)) {
            go_to(panel, i);
        }
        Ok(())
    }

    /// Close the panel if it is showing our files (main thread).
    pub fn close() {
        if MainThreadMarker::new().is_none() || peek(|s| s.is_none()).unwrap_or(true) {
            return;
        }
        if panel_exists()
            && let Some(panel) = shared_panel()
        {
            hide(&panel);
        } else {
            finish(true);
        }
    }

    /// Load QuickLookUI and make the panel ahead of the first preview (main thread, idle).
    pub fn prewarm() {
        if MainThreadMarker::new().is_none() {
            return;
        }
        let t = std::time::Instant::now();
        let ok = shared_panel().is_some();
        log::debug!("quicklook: prewarmed ({ok}) in {:?}", t.elapsed());
    }

    /// Quitting (main thread): close the panel and let go of it before thread-locals go.
    pub fn shutdown() {
        if MainThreadMarker::new().is_none() {
            return;
        }
        close();
        if panel_exists()
            && let Some(panel) = shared_panel()
            && is_ours(&panel)
        {
            detach(&panel);
        }
    }

    /// Whether the system's type for `ext` is audio or video (`public.audiovisual-content`).
    pub fn uttype_is_media(ext: &str) -> bool {
        let Some(cls) = AnyClass::get(c"UTType") else { return false };
        objc2::rc::autoreleasepool(|_| {
            let e = NSString::from_str(ext);
            let av = NSString::from_str("public.audiovisual-content");
            // SAFETY: UTType class methods; nil when unknown.
            let t: Option<Retained<AnyObject>> = unsafe { msg_send![cls, typeWithFilenameExtension: &*e] };
            let base: Option<Retained<AnyObject>> = unsafe { msg_send![cls, typeWithIdentifier: &*av] };
            match (t, base) {
                (Some(t), Some(base)) => unsafe { msg_send![&*t, conformsToType: &*base] },
                _ => false,
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn e(k: &str, p: Option<&str>) -> (String, Option<PathBuf>) {
        (k.into(), p.map(PathBuf::from))
    }

    #[test]
    fn build_keeps_order_and_drops_missing() {
        let set = PanelSet::build(vec![e("a", Some("/c/a.pdf")), e("b", None), e("c", Some("/c/c.png")), e("d", Some("/c/d.mov"))], 2).unwrap();
        assert_eq!(set.keys, vec!["a", "c", "d"]);
        assert_eq!(set.paths, vec![PathBuf::from("/c/a.pdf"), PathBuf::from("/c/c.png"), PathBuf::from("/c/d.mov")]);
        assert_eq!(set.index, 1);
        assert_eq!(set.current_key(), "c");
    }

    #[test]
    fn build_needs_the_current_file() {
        assert_eq!(PanelSet::build(vec![e("a", None), e("b", Some("/b"))], 0), None);
        assert_eq!(PanelSet::build(vec![e("a", Some("/a"))], 3), None);
        assert_eq!(PanelSet::build(vec![], 0), None);
        let one = PanelSet::build(vec![e("a", Some("/a"))], 0).unwrap();
        assert_eq!((one.keys.len(), one.index), (1, 0));
    }

    #[test]
    fn step_wraps_both_ways() {
        assert_eq!(step(0, 3, true), 1);
        assert_eq!(step(2, 3, true), 0);
        assert_eq!(step(0, 3, false), 2);
        assert_eq!(step(1, 3, false), 0);
        assert_eq!(step(0, 1, true), 0);
        assert_eq!(step(0, 1, false), 0);
        assert_eq!(step(5, 3, true), 0, "an out-of-range index is clamped first");
        assert_eq!(step(0, 0, true), 0);
    }

    #[test]
    fn audio_and_video_never_go_to_the_panel() {
        for f in ["clip.mp4", "Clip.MOV", "a.m4v", "voice.m4a", "song.mp3", "memo.wav", "x.webm", "a.aiff", "a.caf"] {
            assert!(plays_media(Path::new(f)), "{f}");
        }
        for f in ["invoice.pdf", "photo.png", "picture.JPG", "a.heic", "a.gif", "Q3.xlsx", "notes.txt", "noext", "a.docx", ".mp4"] {
            assert!(!plays_media(Path::new(f)), "{f}");
        }
    }

    /// The guard behind the fallback: off the main thread (or without the panel) `show` refuses
    /// instead of touching AppKit, and the caller opens the file in its app.
    #[cfg(target_os = "macos")]
    #[test]
    fn show_refuses_off_the_main_thread() {
        let set = PanelSet::build(vec![e("a", Some("/tmp/a.pdf"))], 0).unwrap();
        let r = std::thread::spawn(move || show(set, std::ptr::null_mut(), |_| {})).join().unwrap();
        assert_eq!(r, Err("not on the main thread".to_string()));
        std::thread::spawn(close).join().unwrap(); // a no-op, no panic
        std::thread::spawn(shutdown).join().unwrap();
        std::thread::spawn(prewarm).join().unwrap();
    }

    #[test]
    fn valid_index_rejects_not_found() {
        assert_eq!(valid_index(1, 3), Some(1));
        assert_eq!(valid_index(3, 3), None);
        assert_eq!(valid_index(-1, 3), None);
        assert_eq!(valid_index(isize::MAX, 3), None, "NSNotFound");
    }
}
