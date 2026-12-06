//! The macOS menu bar, built from `menu.json` (the spec the e2e inventory checks against the
//! keymap). Command items run keymap commands in the UI (one source of truth: the same handler
//! a shortcut runs); the UI reports which commands are live and their current keys
//! (`native_menu_state`), which enables / disables the items and keeps titles and the one
//! accelerator that follows the keymap (⌘N) in step with the user's remaps.

use std::collections::HashMap;

use serde::Deserialize;
use tauri::menu::{AboutMetadata, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{AppHandle, Runtime};

pub const SPEC_JSON: &str = include_str!("menu.json");

/// Menu event ids: `cmd:<command id>` runs a keymap command, `act:<action>` a Rust action.
pub const CMD_PREFIX: &str = "cmd:";
pub const ACT_PREFIX: &str = "act:";

/// Menu id of Peregrine › Quit. Not AppKit's predefined Quit, which calls `NSApp terminate:`
/// directly (no `RunEvent::ExitRequested`, so the R10 quit warning, "2 scheduled sends will
/// wait…", would never run for ⌘Q): an ordinary item with the same title and ⌘Q that asks to
/// exit through `AppHandle::exit`, which raises `ExitRequested` (lib.rs `quit_warning`).
/// Dock › Quit and AppleScript `quit` still go straight to `terminate:` (tao has no
/// `applicationShouldTerminate:` hook) and quit without the warning.
pub const QUIT_ID: &str = "app-quit";

/// What a menu event id asks Rust to do before it is routed as a command or action.
#[derive(Debug, PartialEq, Eq)]
pub enum MenuAction {
    /// Ask to exit (`AppHandle::exit` → `ExitRequested` → R10 quit warning).
    RequestQuit,
}

pub fn action_for(id: &str) -> Option<MenuAction> {
    (id == QUIT_ID).then_some(MenuAction::RequestQuit)
}

#[derive(Debug, Deserialize)]
pub struct Spec {
    pub menus: Vec<MenuSpec>,
}

#[derive(Debug, Deserialize)]
pub struct MenuSpec {
    pub title: String,
    /// "window" / "help": AppKit's Window and Help menus (window list, Help search).
    #[serde(default)]
    pub role: Option<String>,
    pub items: Vec<ItemSpec>,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(default)]
pub struct ItemSpec {
    pub sep: bool,
    pub native: Option<String>,
    pub command: Option<String>,
    pub action: Option<String>,
    pub title: Option<String>,
    /// Command items: the command's default keys in src/lib/keys.ts.
    pub keys: Vec<String>,
    /// A real key equivalent (one of `keys`, or an OS-owned chord for an action).
    pub accel: Option<String>,
    /// Action items: a shortcut shown in the title only.
    pub hint: Option<String>,
}

pub fn spec() -> Spec {
    serde_json::from_str(SPEC_JSON).expect("menu.json is valid (checked by tests)")
}

/// Chords the webview must always receive (field editing, the keymap's own ⌘ shortcuts):
/// never a key equivalent on a command or action item. ⌘B: a native key equivalent would fire
/// before the webview and take bold away from the composer (it toggles the sidebar elsewhere).
/// tests/e2e-shortcuts/inventory.mjs keeps the same list.
pub const WEBVIEW_CHORDS: &[&str] = &[
    "mod+c", "mod+v", "mod+x", "mod+a", "mod+z", "mod+shift+z", "mod+f", "mod+b", "mod+backslash", "mod+k", "mod+j", "mod+,",
];

/// Keymap chord → display text, as the shortcut sheet shows it ("mod+k" → "⌘K", "g i" → "G I").
pub fn display(seq: &str) -> String {
    seq.split(' ')
        .map(|chord| {
            chord
                .split('+')
                .map(|p| match p {
                    "mod" => "⌘".to_string(),
                    "ctrl" => "⌃".to_string(),
                    "alt" => "⌥".to_string(),
                    "shift" => "⇧".to_string(),
                    "enter" => "↵".to_string(),
                    "escape" => "Esc".to_string(),
                    "backspace" => "⌫".to_string(),
                    "backslash" => "\\".to_string(),
                    "space" => "Space".to_string(),
                    "down" => "↓".to_string(),
                    "up" => "↑".to_string(),
                    "tab" => "Tab".to_string(),
                    other => other.to_uppercase(),
                })
                .collect::<String>()
        })
        .collect::<Vec<_>>()
        .join(" ")
}

/// Keymap chord → Tauri accelerator ("mod+shift+n" → "Cmd+Shift+N"). None for sequences,
/// chords without ⌘/⌃/⌥, or the webview's chords.
pub fn accelerator(chord: &str) -> Option<String> {
    if chord.contains(' ') || WEBVIEW_CHORDS.contains(&chord) {
        return None;
    }
    let parts: Vec<&str> = chord.split('+').collect();
    let (key, mods) = parts.split_last()?;
    if !mods.iter().any(|m| matches!(*m, "mod" | "ctrl" | "alt")) {
        return None;
    }
    let mut out: Vec<String> = mods
        .iter()
        .map(|m| match *m {
            "mod" => Some("Cmd"),
            "ctrl" => Some("Ctrl"),
            "alt" => Some("Alt"),
            "shift" => Some("Shift"),
            _ => None,
        })
        .collect::<Option<Vec<_>>>()?
        .into_iter()
        .map(String::from)
        .collect();
    let k = match *key {
        k if k.len() == 1 && k.chars().all(|c| c.is_ascii_alphanumeric()) => k.to_uppercase(),
        "enter" => "Enter".into(),
        "backspace" => "Backspace".into(),
        "," => "Comma".into(),
        "." => "Period".into(),
        _ => return None,
    };
    out.push(k);
    Some(out.join("+"))
}

/// What a command item shows for the current keys: (title, accelerator).
pub fn present(item: &ItemSpec, keys: &[String]) -> (String, Option<String>) {
    let title = item.title.clone().unwrap_or_default();
    let accel = item.accel.as_ref().filter(|a| keys.iter().any(|k| k == *a)).and_then(|a| accelerator(a));
    if accel.is_some() {
        return (title, accel);
    }
    // No key equivalent: show the first shortcut in the title ("Reply (R)").
    match keys.first() {
        Some(k) => (format!("{title} ({})", display(k)), None),
        None => (title, None),
    }
}

/// The command items, by command id, for live updates.
pub struct Handles<R: Runtime> {
    pub commands: HashMap<String, Vec<(MenuItem<R>, ItemSpec)>>,
}

fn native<R: Runtime>(app: &AppHandle<R>, name: &str) -> tauri::Result<PredefinedMenuItem<R>> {
    match name {
        "about" => {
            let info = app.package_info();
            PredefinedMenuItem::about(
                app,
                Some("About Peregrine"),
                Some(AboutMetadata {
                    name: Some(info.name.clone()),
                    version: Some(info.version.to_string()),
                    comments: Some("A keyboard-first, local-first email client.".into()),
                    ..Default::default()
                }),
            )
        }
        "services" => PredefinedMenuItem::services(app, None),
        "hide" => PredefinedMenuItem::hide(app, Some("Hide Peregrine")),
        "hideOthers" => PredefinedMenuItem::hide_others(app, None),
        "showAll" => PredefinedMenuItem::show_all(app, None),
        "closeWindow" => PredefinedMenuItem::close_window(app, None),
        "undo" => PredefinedMenuItem::undo(app, None),
        "redo" => PredefinedMenuItem::redo(app, None),
        "cut" => PredefinedMenuItem::cut(app, None),
        "copy" => PredefinedMenuItem::copy(app, None),
        "paste" => PredefinedMenuItem::paste(app, None),
        "selectAll" => PredefinedMenuItem::select_all(app, None),
        "fullscreen" => PredefinedMenuItem::fullscreen(app, None),
        "minimize" => PredefinedMenuItem::minimize(app, None),
        "zoom" => PredefinedMenuItem::maximize(app, Some("Zoom")),
        "bringAllToFront" => PredefinedMenuItem::bring_all_to_front(app, None),
        other => Err(tauri::Error::AssetNotFound(format!("menu.json: unknown native item {other}"))),
    }
}

/// Build the menu bar from the spec and set it as the app menu.
pub fn install<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Handles<R>> {
    let spec = spec();
    let mut handles = Handles { commands: HashMap::new() };
    let menu = Menu::new(app)?;
    for m in &spec.menus {
        let id = match m.role.as_deref() {
            Some("window") => tauri::menu::WINDOW_SUBMENU_ID.to_string(),
            Some("help") => tauri::menu::HELP_SUBMENU_ID.to_string(),
            _ => format!("menu:{}", m.title),
        };
        let sub = Submenu::with_id(app, id, &m.title, true)?;
        for it in &m.items {
            if it.sep {
                sub.append(&PredefinedMenuItem::separator(app)?)?;
            } else if it.native.as_deref() == Some("quit") {
                // See QUIT_ID: ⌘Q must raise ExitRequested, so not the predefined item.
                sub.append(&MenuItem::with_id(app, QUIT_ID, "Quit Peregrine", true, Some("Cmd+Q"))?)?;
            } else if let Some(n) = &it.native {
                sub.append(&native(app, n)?)?;
            } else if let Some(cmd) = &it.command {
                let (title, accel) = present(it, &it.keys);
                let item = MenuItem::with_id(app, format!("{CMD_PREFIX}{cmd}"), title, true, accel.as_deref())?;
                sub.append(&item)?;
                handles.commands.entry(cmd.clone()).or_default().push((item, it.clone()));
            } else if let Some(act) = &it.action {
                let base = it.title.clone().unwrap_or_default();
                let title = match &it.hint {
                    Some(h) => format!("{base} ({})", display(h)),
                    None => base,
                };
                let accel = it.accel.as_deref().and_then(accelerator);
                sub.append(&MenuItem::with_id(app, format!("{ACT_PREFIX}{act}"), title, true, accel.as_deref())?)?;
            }
        }
        menu.append(&sub)?;
    }
    app.set_menu(menu)?;
    Ok(handles)
}

/// The UI's view of the menu commands: which are live now, and their current keys.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MenuState {
    pub enabled: HashMap<String, bool>,
    pub keys: HashMap<String, Vec<String>>,
}

impl<R: Runtime> Handles<R> {
    pub fn apply(&self, st: &MenuState) {
        for (cmd, items) in &self.commands {
            for (item, spec) in items {
                if let Some(on) = st.enabled.get(cmd) {
                    let _ = item.set_enabled(*on);
                }
                if let Some(keys) = st.keys.get(cmd) {
                    let (title, accel) = present(spec, keys);
                    let _ = item.set_text(title);
                    let _ = item.set_accelerator(accel.as_deref());
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spec_parses_and_items_are_well_formed() {
        let s = spec();
        assert_eq!(s.menus.first().map(|m| m.title.as_str()), Some("Peregrine"));
        let mut native_names = Vec::new();
        for m in &s.menus {
            for it in &m.items {
                let kinds = [it.sep, it.native.is_some(), it.command.is_some(), it.action.is_some()];
                assert_eq!(kinds.iter().filter(|k| **k).count(), 1, "{it:?}");
                if let Some(n) = &it.native {
                    native_names.push(n.clone());
                }
                if it.command.is_some() {
                    assert!(it.title.is_some() && !it.keys.is_empty(), "{it:?}");
                }
                if let Some(a) = &it.accel {
                    assert!(accelerator(a).is_some(), "accel {a} is not a usable key equivalent");
                    assert!(!WEBVIEW_CHORDS.contains(&a.as_str()));
                    if it.command.is_some() {
                        assert!(it.keys.contains(a), "accel {a} is not one of the command's keys");
                    }
                }
            }
        }
        for n in ["about", "quit", "closeWindow", "undo", "copy", "paste", "selectAll", "minimize", "zoom", "fullscreen"] {
            assert!(native_names.iter().any(|x| x == n), "{n} missing");
        }
    }

    #[test]
    fn only_the_app_quit_item_requests_a_quit() {
        assert_eq!(action_for(QUIT_ID), Some(MenuAction::RequestQuit));
        assert_eq!(action_for("tray.quit"), None, "the tray's own Quit is handled by the tray");
        assert_eq!(action_for("cmd:compose.new"), None);
        assert_eq!(action_for("act:mail.check"), None);
    }

    #[test]
    fn accelerators_never_take_typing_or_webview_keys() {
        assert_eq!(accelerator("mod+n").as_deref(), Some("Cmd+N"));
        assert_eq!(accelerator("mod+shift+n").as_deref(), Some("Cmd+Shift+N"));
        assert_eq!(accelerator("ctrl+alt+m").as_deref(), Some("Ctrl+Alt+M"));
        for no in ["r", "shift+s", "#", "enter", "g i", "mod+k", "mod+b", "mod+backslash", "mod+shift+backslash", "mod+,", "mod+j", "mod+f", "mod+a", "mod+c", "mod+z"] {
            assert_eq!(accelerator(no), None, "{no}");
        }
    }

    #[test]
    fn titles_show_keys_and_follow_remaps() {
        let it = |cmd: &str, title: &str, keys: &[&str], accel: Option<&str>| ItemSpec {
            command: Some(cmd.into()),
            title: Some(title.into()),
            keys: keys.iter().map(|s| s.to_string()).collect(),
            accel: accel.map(String::from),
            ..Default::default()
        };
        let k = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let reply = it("compose.reply", "Reply", &["r"], None);
        assert_eq!(present(&reply, &k(&["r"])), ("Reply (R)".into(), None));
        assert_eq!(present(&reply, &k(&["shift+r"])), ("Reply (⇧R)".into(), None));
        assert_eq!(present(&reply, &[]), ("Reply".into(), None));
        let new = it("compose.new", "New Email", &["c", "mod+n"], Some("mod+n"));
        assert_eq!(present(&new, &k(&["c", "mod+n"])), ("New Email".into(), Some("Cmd+N".into())));
        // ⌘N removed from compose.new in Settings: no key equivalent any more.
        assert_eq!(present(&new, &k(&["c"])), ("New Email (C)".into(), None));
        assert_eq!(display("g i"), "G I");
        assert_eq!(display("mod+backslash"), "⌘\\");
        assert_eq!(display("mod+b"), "⌘B");
        assert_eq!(display("mod+shift+backslash"), "⌘⇧\\");
        assert_eq!(display("mod+shift+l"), "⌘⇧L");
        assert_eq!(display("enter"), "↵");
    }

    #[test]
    fn view_menu_has_the_sidebar_and_reading_pane_items_without_key_equivalents() {
        let s = spec();
        let view = s.menus.iter().find(|m| m.title == "View").expect("View menu");
        let item = |cmd: &str| view.items.iter().find(|i| i.command.as_deref() == Some(cmd)).unwrap_or_else(|| panic!("{cmd}"));
        let side = item("layout.toggleSidebar");
        assert_eq!(side.keys, vec!["mod+b".to_string(), "mod+backslash".to_string()]);
        assert!(side.accel.is_none());
        let pane = item("layout.toggleReadingPane");
        assert_eq!(pane.title.as_deref(), Some("Reading Pane"));
        assert!(pane.accel.is_none());
        assert!(WEBVIEW_CHORDS.contains(&"mod+b"));
        assert_eq!(present(side, &side.keys), ("Toggle Sidebar (⌘B)".into(), None));
    }
}
