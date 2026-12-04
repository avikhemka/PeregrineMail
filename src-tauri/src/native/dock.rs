//! The Dock icon's menu (right-click / long-press): New Email, Open Inbox, Check Mail Now.
//!
//! Tauri has no Dock-menu API, so this answers AppKit's `applicationDockMenu:` itself: the
//! method is added to the app delegate's class (tao's) at launch, returning one NSMenu whose
//! items target a small Objective-C object that calls back into Rust with the item's tag.

/// Dock menu entries, in order; the index is the item's tag.
pub const ITEMS: &[(&str, DockAction)] = &[
    ("New Email", DockAction::NewEmail),
    ("Open Inbox", DockAction::OpenInbox),
    ("Check Mail Now", DockAction::CheckMail),
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DockAction {
    NewEmail,
    OpenInbox,
    CheckMail,
}

pub fn action_for_tag(tag: isize) -> Option<DockAction> {
    usize::try_from(tag).ok().and_then(|i| ITEMS.get(i)).map(|(_, a)| *a)
}

#[cfg(target_os = "macos")]
pub use imp::install;
#[cfg(all(target_os = "macos", debug_assertions))]
pub use imp::describe;

#[cfg(not(target_os = "macos"))]
pub fn install(_: impl Fn(DockAction) + Send + Sync + 'static) {}

#[cfg(target_os = "macos")]
mod imp {
    use std::cell::RefCell;
    use std::sync::OnceLock;

    use objc2::rc::Retained;
    use objc2::runtime::{AnyClass, AnyObject, Imp, Sel};
    use objc2::{MainThreadMarker, MainThreadOnly, define_class, msg_send, sel};
    use objc2_app_kit::{NSApplication, NSMenu, NSMenuItem};
    use objc2_foundation::{NSObject, NSString};

    use super::{DockAction, ITEMS, action_for_tag};

    type Handler = Box<dyn Fn(DockAction) + Send + Sync>;
    static HANDLER: OnceLock<Handler> = OnceLock::new();

    thread_local! {
        /// The menu and its target, alive for the app's lifetime (main thread only).
        static MENU: RefCell<Option<(Retained<NSMenu>, Retained<DockTarget>)>> = const { RefCell::new(None) };
    }

    define_class!(
        #[unsafe(super(NSObject))]
        #[thread_kind = MainThreadOnly]
        #[name = "PeregrineDockTarget"]
        struct DockTarget;

        impl DockTarget {
            #[unsafe(method(dockItem:))]
            fn dock_item(&self, sender: &NSMenuItem) {
                if let (Some(a), Some(h)) = (action_for_tag(sender.tag()), HANDLER.get()) {
                    h(a);
                }
            }
        }
    );

    impl DockTarget {
        fn new(mtm: MainThreadMarker) -> Retained<Self> {
            let this = Self::alloc(mtm);
            unsafe { msg_send![this, init] }
        }
    }

    /// `- (NSMenu *)applicationDockMenu:(NSApplication *)sender` (returns +0).
    unsafe extern "C-unwind" fn application_dock_menu(_this: *mut AnyObject, _cmd: Sel, _app: *mut AnyObject) -> *mut NSMenu {
        MENU.with(|m| m.borrow().as_ref().map_or(std::ptr::null_mut(), |(menu, _)| Retained::as_ptr(menu) as *mut NSMenu))
    }

    /// Debug self-test: the menu bar's top-level titles, and the Dock menu as AppKit would get it
    /// from the delegate (main thread).
    #[cfg(debug_assertions)]
    pub fn describe() -> String {
        let Some(mtm) = MainThreadMarker::new() else { return "not on the main thread".into() };
        let app = NSApplication::sharedApplication(mtm);
        let titles = |m: &NSMenu| -> Vec<String> { (0..m.numberOfItems()).filter_map(|i| m.itemAtIndex(i)).map(|it| it.title().to_string()).collect() };
        let bar = app.mainMenu().map(|m| titles(&m)).unwrap_or_default();
        let dock = app.delegate().map(|d| {
            let obj: &AnyObject = unsafe { &*(Retained::as_ptr(&d) as *const AnyObject) };
            let responds: bool = unsafe { msg_send![obj, respondsToSelector: sel!(applicationDockMenu:)] };
            let menu: Option<Retained<NSMenu>> = if responds { unsafe { msg_send![obj, applicationDockMenu: &*app] } } else { None };
            (responds, menu.map(|m| titles(&m)).unwrap_or_default())
        });
        format!("menu bar {bar:?}; dock menu {dock:?}")
    }

    /// Build the menu and teach the app delegate to return it. Call once, on the main thread,
    /// after the event loop exists (Tauri `setup`).
    pub fn install(handler: impl Fn(DockAction) + Send + Sync + 'static) {
        let Some(mtm) = MainThreadMarker::new() else {
            log::warn!("dock: menu not installed (not on the main thread)");
            return;
        };
        if HANDLER.set(Box::new(handler)).is_err() {
            return;
        }
        let target = DockTarget::new(mtm);
        let menu = NSMenu::new(mtm);
        for (i, (title, _)) in ITEMS.iter().enumerate() {
            // SAFETY: plain NSMenuItem construction; the target outlives the menu (both kept
            // in MENU for the app's lifetime).
            let item = unsafe {
                NSMenuItem::initWithTitle_action_keyEquivalent(
                    NSMenuItem::alloc(mtm),
                    &NSString::from_str(title),
                    Some(sel!(dockItem:)),
                    &NSString::from_str(""),
                )
            };
            item.setTag(i as isize);
            unsafe { item.setTarget(Some(&target)) };
            menu.addItem(&item);
        }
        MENU.with(|m| *m.borrow_mut() = Some((menu, target)));

        let app = NSApplication::sharedApplication(mtm);
        let Some(delegate) = app.delegate() else {
            log::warn!("dock: no app delegate; menu not installed");
            return;
        };
        let obj: &AnyObject = unsafe { &*(Retained::as_ptr(&delegate) as *const AnyObject) };
        let cls: &AnyClass = obj.class();
        // SAFETY: the signature matches the "@@:@" type encoding; adding a method the class does
        // not implement (tao's delegate has no applicationDockMenu:).
        let added = unsafe {
            let imp: Imp = std::mem::transmute::<unsafe extern "C-unwind" fn(*mut AnyObject, Sel, *mut AnyObject) -> *mut NSMenu, Imp>(application_dock_menu);
            objc2::ffi::class_addMethod(cls as *const AnyClass as *mut AnyClass, sel!(applicationDockMenu:), imp, c"@@:@".as_ptr())
        };
        if !added.as_bool() {
            log::warn!("dock: applicationDockMenu: not added (already defined?)");
        }
        // AppKit looks up optional delegate methods when the delegate is set: set it again.
        app.setDelegate(None);
        app.setDelegate(Some(&delegate));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tags_map_to_actions() {
        assert_eq!(action_for_tag(0), Some(DockAction::NewEmail));
        assert_eq!(action_for_tag(1), Some(DockAction::OpenInbox));
        assert_eq!(action_for_tag(2), Some(DockAction::CheckMail));
        assert_eq!(action_for_tag(3), None);
        assert_eq!(action_for_tag(-1), None);
    }
}
