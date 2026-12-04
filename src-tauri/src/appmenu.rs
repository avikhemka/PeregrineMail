//! The app menu (macOS menu bar). Tauri's default menu uses the predefined Quit item, which
//! calls `NSApp terminate:` directly: no `RunEvent::ExitRequested`, so the R10 quit warning
//! ("2 scheduled sends will wait…") never ran for ⌘Q. This menu is the default one with Quit
//! replaced by an ordinary item (same ⌘Q accelerator) that asks to exit through
//! `AppHandle::exit`, which raises `ExitRequested` and so goes through `quit_warning`.
//!
//! Dock › Quit and AppleScript `quit` still go straight to `terminate:` (tao has no
//! `applicationShouldTerminate:` hook); they quit without the warning.

use tauri::menu::{Menu, MenuEvent};
use tauri::{AppHandle, Runtime};

/// Menu id of the app menu's Quit item.
pub const QUIT_ID: &str = "app-quit";

/// What a menu-bar item does.
#[derive(Debug, PartialEq, Eq)]
pub enum MenuAction {
    /// Ask to exit (`AppHandle::exit` → `ExitRequested` → R10 quit warning).
    RequestQuit,
}

pub fn action_for(id: &str) -> Option<MenuAction> {
    (id == QUIT_ID).then_some(MenuAction::RequestQuit)
}

#[cfg(target_os = "macos")]
pub fn build<R: Runtime>(h: &AppHandle<R>) -> tauri::Result<Menu<R>> {
    use tauri::menu::{AboutMetadata, MenuItem, PredefinedMenuItem, Submenu};
    let pkg = h.package_info();
    let about = AboutMetadata {
        name: Some(pkg.name.clone()),
        version: Some(pkg.version.to_string()),
        copyright: h.config().bundle.copyright.clone(),
        ..Default::default()
    };
    let quit = MenuItem::with_id(h, QUIT_ID, format!("Quit {}", pkg.name), true, Some("CmdOrCtrl+Q"))?;
    let app_menu = Submenu::with_items(
        h,
        pkg.name.clone(),
        true,
        &[
            &PredefinedMenuItem::about(h, None, Some(about))?,
            &PredefinedMenuItem::separator(h)?,
            &PredefinedMenuItem::services(h, None)?,
            &PredefinedMenuItem::separator(h)?,
            &PredefinedMenuItem::hide(h, None)?,
            &PredefinedMenuItem::hide_others(h, None)?,
            &PredefinedMenuItem::separator(h)?,
            &quit,
        ],
    )?;
    let file = Submenu::with_items(h, "File", true, &[&PredefinedMenuItem::close_window(h, None)?])?;
    let edit = Submenu::with_items(
        h,
        "Edit",
        true,
        &[
            &PredefinedMenuItem::undo(h, None)?,
            &PredefinedMenuItem::redo(h, None)?,
            &PredefinedMenuItem::separator(h)?,
            &PredefinedMenuItem::cut(h, None)?,
            &PredefinedMenuItem::copy(h, None)?,
            &PredefinedMenuItem::paste(h, None)?,
            &PredefinedMenuItem::select_all(h, None)?,
        ],
    )?;
    let view = Submenu::with_items(h, "View", true, &[&PredefinedMenuItem::fullscreen(h, None)?])?;
    let window = Submenu::with_items(
        h,
        "Window",
        true,
        &[
            &PredefinedMenuItem::minimize(h, None)?,
            &PredefinedMenuItem::maximize(h, None)?,
            &PredefinedMenuItem::separator(h)?,
            &PredefinedMenuItem::close_window(h, None)?,
        ],
    )?;
    Menu::with_items(h, &[&app_menu, &file, &edit, &view, &window])
}

#[cfg(not(target_os = "macos"))]
pub fn build<R: Runtime>(h: &AppHandle<R>) -> tauri::Result<Menu<R>> {
    Menu::default(h)
}

/// `Builder::on_menu_event`.
pub fn on_menu_event<R: Runtime>(app: &AppHandle<R>, e: MenuEvent) {
    if action_for(e.id().as_ref()) == Some(MenuAction::RequestQuit) {
        // Not a direct terminate: `exit` raises ExitRequested, where the warning is decided.
        app.exit(0);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_app_quit_item_requests_a_quit() {
        assert_eq!(action_for(QUIT_ID), Some(MenuAction::RequestQuit));
        assert_eq!(action_for("quit"), None, "the tray's own Quit is handled by the tray");
        assert_eq!(action_for("open"), None);
    }
}
