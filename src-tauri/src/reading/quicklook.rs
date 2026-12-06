//! The system Quick Look panel (`QLPreviewPanel`, QuickLookUI.framework) inside Peregrine
//! (docs/attachments.md §3.1): the panel Finder uses, in our process, over the cached
//! read-only copies of §3.4.
//!
//! Everything AppKit happens on the main thread ([`show`], [`close`]); `Reading::preview`
//! dispatches there. The panel finds its controller through the responder chain: the window
//! that asked for the preview answers `acceptsPreviewPanelControl:` (the three controller
//! methods are added to its class at first use) and hands the panel one long-lived
//! [`Controller`] object as data source and delegate. The controller serves the file URLs,
//! reports the panel's current item (key-value observing `currentPreviewItemIndex`) as
//! [`PanelEvent::Current`], closes on Space and Esc, steps on ← / → (wrapping), and reports
//! [`PanelEvent::Closed`] once when the panel goes away, after which the asking window is key
//! again. If the framework or the panel is not available, [`show`] fails and the caller opens
//! the file in its own app.
//!
//! `qlmanage -p` (the previous path) is gone: launched from the app it crashed on macOS 27.

use std::path::PathBuf;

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
    /// The set from every item of the request (`None` path: not on disk yet, left out), opened
    /// on the item at `index`. `None` when that item has no path.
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

#[cfg(target_os = "macos")]
pub use imp::{close, show};
#[cfg(all(target_os = "macos", debug_assertions))]
pub use imp::{debug_capture, debug_key, debug_panel, debug_prepare};

#[cfg(target_os = "macos")]
mod imp {
    use std::cell::{Cell, RefCell};
    use std::ffi::{CString, c_void};
    use std::rc::Rc;

    use objc2::encode::Encode;
    use objc2::rc::Retained;
    use objc2::runtime::{AnyClass, AnyObject, AnyProtocol, Bool, Imp, Sel};
    use objc2::{ClassType, MainThreadMarker, MainThreadOnly, define_class, msg_send, sel};
    use objc2_app_kit::{NSApplication, NSEvent, NSEventType, NSWindow};
    use objc2_foundation::{NSObject, NSString, NSURL};

    use super::{PanelEvent, PanelSet, step, valid_index};

    /// What the panel is showing (main thread only).
    struct Shown {
        keys: Vec<String>,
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
        /// The window that asked: key again when the panel closes.
        window: Option<Retained<NSWindow>>,
    }

    thread_local! {
        static SHOWN: RefCell<Option<Shown>> = const { RefCell::new(None) };
        /// The data source / delegate, alive for the app's lifetime (the panel's `dataSource`
        /// and `delegate` are `assign`).
        static CONTROLLER: RefCell<Option<Retained<Controller>>> = const { RefCell::new(None) };
        /// The panel we observe `currentPreviewItemIndex` on, while we control it.
        static OBSERVED: RefCell<Option<Retained<AnyObject>>> = const { RefCell::new(None) };
        /// Window classes that answer the controller methods already.
        static PATCHED: RefCell<Vec<usize>> = const { RefCell::new(Vec::new()) };
        static LOADED: Cell<Option<bool>> = const { Cell::new(None) };
    }

    const KEY_SPACE: u16 = 49;
    const KEY_ESCAPE: u16 = 53;
    const KEY_LEFT: u16 = 123;
    const KEY_RIGHT: u16 = 124;
    const KVO_PATH: &str = "currentPreviewItemIndex";

    define_class!(
        #[unsafe(super(NSObject))]
        #[thread_kind = MainThreadOnly]
        #[name = "PeregrineQuickLookController"]
        struct Controller;

        impl Controller {
            // QLPreviewPanelDataSource
            #[unsafe(method(numberOfPreviewItemsInPreviewPanel:))]
            fn number_of_items(&self, _panel: Option<&AnyObject>) -> isize {
                SHOWN.with(|s| s.borrow().as_ref().map_or(0, |s| s.urls.len() as isize))
            }

            #[unsafe(method_id(previewPanel:previewItemAtIndex:))]
            fn item_at(&self, _panel: Option<&AnyObject>, index: isize) -> Option<Retained<NSURL>> {
                SHOWN.with(|s| {
                    let s = s.borrow();
                    let s = s.as_ref()?;
                    valid_index(index, s.urls.len()).map(|i| s.urls[i].clone())
                })
            }

            // QLPreviewPanelDelegate
            #[unsafe(method(previewPanel:handleEvent:))]
            fn handle_event(&self, panel: Option<&AnyObject>, event: Option<&NSEvent>) -> Bool {
                Bool::new(handle_key(panel, event))
            }

            // NSWindowDelegate (the panel's own close: its button, Esc it handled itself)
            #[unsafe(method(windowWillClose:))]
            fn window_will_close(&self, _n: Option<&AnyObject>) {
                finish();
            }

            #[unsafe(method(peregrineReassertIndex:))]
            fn reassert_index(&self, panel: Option<&AnyObject>) {
                if let Some(panel) = panel {
                    reassert(panel);
                }
            }

            // Key-value observing of the panel's `currentPreviewItemIndex`.
            #[unsafe(method(observeValueForKeyPath:ofObject:change:context:))]
            fn observe(&self, path: Option<&NSString>, object: Option<&AnyObject>, _change: Option<&AnyObject>, _ctx: *mut c_void) {
                if path.is_some_and(|p| p.to_string() == KVO_PATH)
                    && let Some(panel) = object
                {
                    report_current(panel);
                }
            }
        }
    );

    /// The panel's keys it leaves to us: Space and Esc close, ← / → step (wrapping).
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
                let target = SHOWN.with(|s| {
                    let s = s.borrow();
                    let s = s.as_ref()?;
                    let cur = current_index(panel, s.urls.len()).unwrap_or(s.index);
                    Some(step(cur, s.urls.len(), k == KEY_RIGHT))
                });
                if let Some(i) = target {
                    go_to(panel, i);
                }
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

    fn controller(mtm: MainThreadMarker) -> Retained<Controller> {
        CONTROLLER.with(|c| {
            c.borrow_mut()
                .get_or_insert_with(|| {
                    // Declare the protocols the panel expects (they exist once QuickLookUI is
                    // loaded); conformance is only a declaration here, the methods are above.
                    let cls = Controller::class() as *const AnyClass as *mut AnyClass;
                    for name in [c"QLPreviewPanelDataSource", c"QLPreviewPanelDelegate"] {
                        if let Some(p) = AnyProtocol::get(name) {
                            // SAFETY: adding a protocol to our own registered class.
                            unsafe { objc2::ffi::class_addProtocol(cls, p) };
                        }
                    }
                    Controller::new(mtm)
                })
                .clone()
        })
    }

    fn shared_panel() -> Option<Retained<AnyObject>> {
        let cls = panel_class()?;
        // SAFETY: `+[QLPreviewPanel sharedPreviewPanel]` returns the app's one panel.
        unsafe { msg_send![cls, sharedPreviewPanel] }
    }

    fn panel_exists() -> bool {
        panel_class().is_some_and(|cls| unsafe { msg_send![cls, sharedPreviewPanelExists] })
    }

    fn current_index(panel: &AnyObject, n: usize) -> Option<usize> {
        let raw: isize = unsafe { msg_send![panel, currentPreviewItemIndex] };
        valid_index(raw, n)
    }

    fn go_to(panel: &AnyObject, i: usize) {
        SHOWN.with(|s| {
            if let Some(s) = s.borrow_mut().as_mut() {
                s.index = i;
                s.want = Some(i);
                s.tries = 3;
            }
        });
        // KVO reports the move (report_current); call it as well in case it doesn't.
        let _: () = unsafe { msg_send![panel, setCurrentPreviewItemIndex: i as isize] };
        report_current(panel);
        // A reload can put the panel back where it was a moment later: check on the next turn.
        let ctrl = CONTROLLER.with(|c| c.borrow().clone());
        if let Some(ctrl) = ctrl {
            let obj: &AnyObject = &ctrl;
            let _: () = unsafe { msg_send![obj, performSelector: sel!(peregrineReassertIndex:), withObject: panel, afterDelay: 0.0f64] };
        }
    }

    /// The deferred check of `go_to`: ask again while the panel is not on the wanted item.
    fn reassert(panel: &AnyObject) {
        let again = SHOWN.with(|s| {
            let mut s = s.borrow_mut();
            let s = s.as_mut()?;
            let w = s.want?;
            if current_index(panel, s.keys.len()) == Some(w) || s.tries == 0 {
                s.want = None;
                return None;
            }
            s.tries -= 1;
            Some(w)
        });
        if let Some(w) = again {
            let _: () = unsafe { msg_send![panel, setCurrentPreviewItemIndex: w as isize] };
            report_current(panel);
            let ctrl = CONTROLLER.with(|c| c.borrow().clone());
            if let Some(ctrl) = ctrl {
                let obj: &AnyObject = &ctrl;
                let _: () = unsafe { msg_send![obj, performSelector: sel!(peregrineReassertIndex:), withObject: panel, afterDelay: 0.05f64] };
            }
        } else {
            report_current(panel);
        }
    }

    /// Report the panel's current item when it changed.
    fn report_current(panel: &AnyObject) {
        let ev = SHOWN.with(|s| {
            let mut s = s.borrow_mut();
            let s = s.as_mut()?;
            let i = current_index(panel, s.keys.len())?;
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
        });
        if let Some((cb, key)) = ev {
            cb(PanelEvent::Current(key));
        }
    }

    /// The panel closed (or we lost it): report once, forget the set, make the asking window
    /// key again.
    fn finish() {
        let Some(s) = SHOWN.with(|s| s.borrow_mut().take()) else { return };
        let key = s.keys.get(s.index).cloned().unwrap_or_default();
        if let Some(w) = &s.window
            && w.isVisible()
        {
            w.makeKeyAndOrderFront(None);
        }
        (s.on_event)(PanelEvent::Closed(key));
    }

    fn hide(panel: &AnyObject) {
        let visible: bool = unsafe { msg_send![panel, isVisible] };
        if visible {
            let _: () = unsafe { msg_send![panel, orderOut: std::ptr::null::<AnyObject>()] };
        }
        finish();
    }

    // ---- the controller methods, added to the asking window's class ---------------------

    /// `- (BOOL)acceptsPreviewPanelControl:(QLPreviewPanel *)panel`: only while we have a set.
    unsafe extern "C-unwind" fn accepts_control(_this: *mut AnyObject, _cmd: Sel, _panel: *mut AnyObject) -> Bool {
        let yes = SHOWN.with(|s| s.borrow().is_some());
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

    /// `- (void)endPreviewPanelControl:(QLPreviewPanel *)panel`
    unsafe extern "C-unwind" fn end_control(_this: *mut AnyObject, _cmd: Sel, panel: *mut AnyObject) {
        log::debug!("quicklook: endPreviewPanelControl");
        // SAFETY: AppKit passes the live shared panel.
        if let Some(panel) = unsafe { panel.as_ref() } {
            detach(panel);
        }
        finish();
    }

    /// Hand the panel our data source and delegate, observe its index, open it on our item.
    fn attach(mtm: MainThreadMarker, panel: &AnyObject) {
        let ctrl = controller(mtm);
        let obj: &AnyObject = &ctrl;
        unsafe {
            let _: () = msg_send![panel, setDataSource: obj];
            let _: () = msg_send![panel, setDelegate: obj];
        }
        let observing = OBSERVED.with(|o| o.borrow().is_some());
        if !observing {
            let path = NSString::from_str(KVO_PATH);
            // NSKeyValueObservingOptionNew = 1; removed in `detach`.
            let _: () = unsafe { msg_send![panel, addObserver: obj, forKeyPath: &*path, options: 1usize, context: std::ptr::null_mut::<c_void>()] };
            // SAFETY: retain the panel we observe so the observer is removed from the same one.
            let retained: Option<Retained<AnyObject>> = unsafe { Retained::retain(panel as *const AnyObject as *mut AnyObject) };
            OBSERVED.with(|o| *o.borrow_mut() = retained);
        }
        let _: () = unsafe { msg_send![panel, reloadData] };
        let i = SHOWN.with(|s| s.borrow().as_ref().map(|s| s.index));
        if let Some(i) = i {
            go_to(panel, i);
        }
    }

    fn detach(panel: &AnyObject) {
        if let Some(obs) = OBSERVED.with(|o| o.borrow_mut().take()) {
            let ctrl = CONTROLLER.with(|c| c.borrow().clone());
            if let Some(ctrl) = ctrl {
                let obj: &AnyObject = &ctrl;
                let path = NSString::from_str(KVO_PATH);
                let _: () = unsafe { msg_send![&*obs, removeObserver: obj, forKeyPath: &*path] };
            }
        }
        unsafe {
            let _: () = msg_send![panel, setDelegate: std::ptr::null::<AnyObject>()];
            let _: () = msg_send![panel, setDataSource: std::ptr::null::<AnyObject>()];
        }
    }

    /// Teach the window's class the three controller methods (once per class).
    fn patch_window_class(w: &NSWindow) {
        let obj: &AnyObject = w.as_ref();
        let mut cls: &AnyClass = obj.class();
        // Key-value observing swaps in an `NSKVONotifying_` subclass: teach the real class.
        if cls.name().to_bytes().starts_with(b"NSKVONotifying_")
            && let Some(sup) = cls.superclass()
        {
            cls = sup;
        }
        let id = cls as *const AnyClass as usize;
        if PATCHED.with(|p| p.borrow().contains(&id)) {
            return;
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
        PATCHED.with(|p| p.borrow_mut().push(id));
    }

    /// Show `set` in the panel (main thread). A new set replaces the one showing. Errors when
    /// Quick Look is not available: the caller then opens the file in its app.
    pub fn show(set: PanelSet, on_event: impl Fn(PanelEvent) + 'static) -> Result<(), String> {
        let Some(mtm) = MainThreadMarker::new() else { return Err("not on the main thread".into()) };
        if set.keys.is_empty() || set.keys.len() != set.paths.len() {
            return Err("nothing to preview".into());
        }
        let Some(panel) = shared_panel() else { return Err("Quick Look is not available".into()) };
        let mut urls = Vec::with_capacity(set.paths.len());
        for p in &set.paths {
            urls.push(NSURL::from_file_path(p).ok_or("bad file path")?);
        }
        let app = NSApplication::sharedApplication(mtm);
        let showing = SHOWN.with(|s| s.borrow().is_some());
        let window = if showing {
            SHOWN.with(|s| s.borrow().as_ref().and_then(|s| s.window.clone()))
        } else {
            app.keyWindow().or_else(|| app.mainWindow()).or_else(|| app.windows().iter().find(|w| w.isVisible() && w.canBecomeMainWindow()))
        };
        let Some(window) = window else { return Err("no window".into()) };
        patch_window_class(&window);
        let new = Shown { keys: set.keys, urls, index: set.index, reported: None, want: Some(set.index), tries: 0, on_event: Rc::new(on_event), window: Some(window) };
        let old = SHOWN.with(|s| s.borrow_mut().replace(new));
        // A set replaced while showing: the old one is not "closed" (the panel stays), so its
        // callback is just dropped.
        drop(old);
        let ours = {
            let ds: *const AnyObject = unsafe { msg_send![&*panel, dataSource] };
            let ctrl = controller(mtm);
            std::ptr::eq(ds, &*ctrl as *const Controller as *const AnyObject)
        };
        let visible: bool = unsafe { msg_send![&*panel, isVisible] };
        if ours && visible {
            let _: () = unsafe { msg_send![&*panel, reloadData] };
            let i = SHOWN.with(|s| s.borrow().as_ref().map_or(0, |s| s.index));
            go_to(&panel, i);
            return Ok(());
        }
        unsafe {
            let _: () = msg_send![&*panel, updateController];
            let _: () = msg_send![&*panel, makeKeyAndOrderFront: std::ptr::null::<AnyObject>()];
        }
        let ctrl = controller(mtm);
        let mut ds: *const AnyObject = unsafe { msg_send![&*panel, dataSource] };
        let owner: Option<Retained<AnyObject>> = unsafe { msg_send![&*panel, currentController] };
        log::debug!(
            "quicklook: controller {:?}, key window {}, main window {}, ours {}",
            owner.as_ref().map(|o| o.class().name().to_string_lossy().into_owned()),
            app.keyWindow().is_some(),
            app.mainWindow().is_some(),
            std::ptr::eq(ds, &*ctrl as *const Controller as *const AnyObject)
        );
        if owner.is_none() && !std::ptr::eq(ds, &*ctrl as *const Controller as *const AnyObject) {
            // Nobody in the responder chain took the panel (no key or main window, e.g. the app
            // is not active): drive it directly, as its own documentation allows for a panel
            // without a controller.
            attach(mtm, &panel);
            ds = unsafe { msg_send![&*panel, dataSource] };
        }
        if !std::ptr::eq(ds, &*ctrl as *const Controller as *const AnyObject) {
            // Another responder took the panel: don't fight over it.
            let _: () = unsafe { msg_send![&*panel, orderOut: std::ptr::null::<AnyObject>()] };
            SHOWN.with(|s| s.borrow_mut().take());
            return Err("Quick Look did not take the preview".into());
        }
        // Still our controller from an earlier preview (no new begin): load the new set.
        let _: () = unsafe { msg_send![&*panel, reloadData] };
        let i = SHOWN.with(|s| s.borrow().as_ref().map_or(0, |s| s.index));
        go_to(&panel, i);
        Ok(())
    }

    /// Debug self-test helpers (main thread): keep the panel up while the app is in the
    /// background, send it a key as if typed, and its window number for `screencapture -l`.
    #[cfg(debug_assertions)]
    pub fn debug_prepare() {
        if let Some(panel) = shared_panel() {
            let _: () = unsafe { msg_send![&*panel, setHidesOnDeactivate: false] };
        }
    }

    #[cfg(debug_assertions)]
    pub fn debug_key(key_code: u16, chars: &str) {
        let Some(panel) = shared_panel() else { return };
        let n: isize = unsafe { msg_send![&*panel, windowNumber] };
        let s = NSString::from_str(chars);
        let cls = NSEvent::class();
        let ev: Option<Retained<NSEvent>> = unsafe {
            msg_send![cls, keyEventWithType: NSEventType::KeyDown, location: objc2_foundation::NSPoint::new(0.0, 0.0), modifierFlags: 0usize, timestamp: 0.0f64, windowNumber: n, context: std::ptr::null::<AnyObject>(), characters: &*s, charactersIgnoringModifiers: &*s, isARepeat: false, keyCode: key_code]
        };
        if let Some(ev) = ev {
            let _: () = unsafe { msg_send![&*panel, sendEvent: &*ev] };
        }
    }

    /// Write the panel's window to `path` as PNG (an app may capture its own windows).
    #[cfg(debug_assertions)]
    pub fn debug_capture(path: &std::path::Path) -> Result<(), String> {
        type CreateImage = unsafe extern "C" fn(CgRect, u32, u32, u32) -> *const c_void;
        #[repr(C)]
        #[derive(Clone, Copy)]
        struct CgRect(f64, f64, f64, f64);
        unsafe extern "C" {
            fn CFRelease(p: *const c_void);
        }
        let panel = shared_panel().ok_or("no panel")?;
        let n: isize = unsafe { msg_send![&*panel, windowNumber] };
        let f = unsafe { libc::dlsym(libc::RTLD_DEFAULT, c"CGWindowListCreateImage".as_ptr()) };
        if f.is_null() {
            return Err("CGWindowListCreateImage missing".into());
        }
        let create: CreateImage = unsafe { std::mem::transmute(f) };
        // CGRectNull, kCGWindowListOptionIncludingWindow, kCGWindowImageBoundsIgnoreFraming.
        let img = unsafe { create(CgRect(f64::INFINITY, f64::INFINITY, 0.0, 0.0), 8, n as u32, 1) };
        if img.is_null() {
            return Err("no image".into());
        }
        let cls = AnyClass::get(c"NSBitmapImageRep").ok_or("no NSBitmapImageRep")?;
        let rep: Option<Retained<AnyObject>> = unsafe { msg_send![msg_send![cls, alloc], initWithCGImage: img] };
        unsafe { CFRelease(img) };
        let rep = rep.ok_or("no rep")?;
        // NSBitmapImageFileTypePNG = 4.
        let data: Option<Retained<AnyObject>> = unsafe { msg_send![&*rep, representationUsingType: 4usize, properties: &*objc2_foundation::NSDictionary::<NSString, AnyObject>::new()] };
        let data = data.ok_or("no png")?;
        let p = NSString::from_str(&path.to_string_lossy());
        let ok: bool = unsafe { msg_send![&*data, writeToFile: &*p, atomically: true] };
        if ok { Ok(()) } else { Err("write failed".into()) }
    }

    #[cfg(debug_assertions)]
    pub fn debug_panel() -> Option<(isize, bool)> {
        if !panel_exists() {
            return None;
        }
        let panel = shared_panel()?;
        let n: isize = unsafe { msg_send![&*panel, windowNumber] };
        let v: bool = unsafe { msg_send![&*panel, isVisible] };
        Some((n, v))
    }

    /// Close the panel if it is showing our files (main thread).
    pub fn close() {
        if MainThreadMarker::new().is_none() || SHOWN.with(|s| s.borrow().is_none()) {
            return;
        }
        if panel_exists()
            && let Some(panel) = shared_panel()
        {
            hide(&panel);
        } else {
            finish();
        }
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

    /// The guard behind the fallback: off the main thread (or without the panel) `show` refuses
    /// instead of touching AppKit, and the caller opens the file in its app.
    #[cfg(target_os = "macos")]
    #[test]
    fn show_refuses_off_the_main_thread() {
        let set = PanelSet::build(vec![e("a", Some("/tmp/a.pdf"))], 0).unwrap();
        let r = std::thread::spawn(move || show(set, |_| {})).join().unwrap();
        assert_eq!(r, Err("not on the main thread".to_string()));
        std::thread::spawn(close).join().unwrap(); // a no-op, no panic
    }

    #[test]
    fn valid_index_rejects_not_found() {
        assert_eq!(valid_index(1, 3), Some(1));
        assert_eq!(valid_index(3, 3), None);
        assert_eq!(valid_index(-1, 3), None);
        assert_eq!(valid_index(isize::MAX, 3), None, "NSNotFound");
    }
}
