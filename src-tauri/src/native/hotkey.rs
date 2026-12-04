//! Global "New Email" hotkey (Settings → General, off by default). The chord is stored in
//! keymap syntax ("mod+alt+n") under `app.newEmailHotkey`; it must hold ⌘, ⌃ or ⌥ and end in a
//! letter, digit or Space, so it can never be a plain typing key. Pressing it anywhere opens or
//! raises Peregrine with a new composer. Registered through tauri-plugin-global-shortcut
//! (Carbon `RegisterEventHotKey`), only while the setting holds a chord.

use parking_lot::Mutex;
use serde_json::Value;
use tauri::{AppHandle, Runtime};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut};

pub const SETTING_KEY: &str = "app.newEmailHotkey";

/// The chord registered now (keymap syntax).
static CURRENT: Mutex<Option<String>> = Mutex::new(None);

/// Setting value → normalised chord (None = off). Err: a sentence for Settings.
pub fn validate(v: &Value) -> Result<Option<String>, String> {
    let s = match v {
        Value::Null => return Ok(None),
        Value::String(s) if s.trim().is_empty() => return Ok(None),
        Value::String(s) => s.trim().to_ascii_lowercase(),
        _ => return Err("a shortcut like \"mod+alt+n\", or null for none".into()),
    };
    if s.contains(' ') {
        return Err("one key combination, not a sequence".into());
    }
    let parts: Vec<&str> = s.split('+').collect();
    let (key, mods) = parts.split_last().ok_or("empty shortcut")?;
    let order = ["mod", "ctrl", "alt", "shift"];
    if mods.iter().any(|m| !order.contains(m)) {
        return Err("modifiers are mod (⌘), ctrl, alt and shift".into());
    }
    if !mods.iter().any(|m| matches!(*m, "mod" | "ctrl" | "alt")) {
        return Err("needs ⌘, ⌃ or ⌥, so it never takes a key you type".into());
    }
    let key_ok = (key.len() == 1 && key.chars().all(|c| c.is_ascii_alphanumeric())) || *key == "space";
    if !key_ok {
        return Err("ends in a letter, a digit or Space".into());
    }
    let mut ms: Vec<&str> = order.iter().copied().filter(|m| mods.contains(m)).collect();
    ms.push(key);
    let chord = ms.join("+");
    // ⌘Q, ⌘W, ⌘H, ⌘M, ⌘C… belong to every app: a global one would break them everywhere.
    if mods == ["mod"] && matches!(*key, "q" | "w" | "h" | "m" | "c" | "v" | "x" | "a" | "z" | "space" | "tab") {
        return Err("that shortcut belongs to macOS and every app".into());
    }
    Ok(Some(chord))
}

/// Keymap chord → plugin shortcut text ("mod+alt+n" → "Cmd+Alt+N").
pub fn to_plugin(chord: &str) -> String {
    chord
        .split('+')
        .map(|p| match p {
            "mod" => "Cmd".to_string(),
            "ctrl" => "Ctrl".to_string(),
            "alt" => "Alt".to_string(),
            "shift" => "Shift".to_string(),
            "space" => "Space".to_string(),
            k => k.to_uppercase(),
        })
        .collect::<Vec<_>>()
        .join("+")
}

fn shortcut(chord: &str) -> Result<Shortcut, String> {
    to_plugin(chord).parse::<Shortcut>().map_err(|e| format!("{e}"))
}

/// Register `chord` (None: none), replacing the current one. On failure (another app holds the
/// shortcut) the previous one stays registered and the error says so.
pub fn apply<R: Runtime>(app: &AppHandle<R>, chord: Option<&str>) -> Result<(), String> {
    let gs = app.global_shortcut();
    let mut cur = CURRENT.lock();
    if cur.as_deref() == chord {
        return Ok(());
    }
    if let Some(old) = cur.as_deref()
        && let Ok(s) = shortcut(old)
    {
        let _ = gs.unregister(s);
    }
    let Some(new) = chord else {
        *cur = None;
        return Ok(());
    };
    match shortcut(new).and_then(|s| gs.register(s).map_err(|e| e.to_string())) {
        Ok(()) => {
            *cur = Some(new.to_string());
            Ok(())
        }
        Err(e) => {
            if let Some(old) = cur.as_deref()
                && let Ok(s) = shortcut(old)
                && let Err(e2) = gs.register(s)
            {
                log::warn!("hotkey: could not restore the previous shortcut: {e2}");
                *cur = None;
            }
            log::warn!("hotkey: register {new}: {e}");
            Err("macOS would not take that shortcut; another app may be using it. Pick another.".into())
        }
    }
}

/// Is `s` the registered "New Email" shortcut?
pub fn is_new_email(s: &Shortcut) -> bool {
    CURRENT.lock().as_deref().and_then(|c| shortcut(c).ok()).is_some_and(|c| c.id() == s.id())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn validates_and_normalises_chords() {
        assert_eq!(validate(&json!(null)), Ok(None));
        assert_eq!(validate(&json!("")), Ok(None));
        assert_eq!(validate(&json!("Alt+Mod+N")), Ok(Some("mod+alt+n".into())));
        assert_eq!(validate(&json!("ctrl+shift+space")), Ok(Some("ctrl+shift+space".into())));
        assert_eq!(validate(&json!("mod+shift+m")), Ok(Some("mod+shift+m".into())));
        for bad in [json!("n"), json!("shift+n"), json!("g i"), json!("mod+q"), json!("mod+w"), json!("mod+f1x"), json!("hyper+n"), json!(3), json!("mod+enter")] {
            assert!(validate(&bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn converts_to_plugin_syntax() {
        assert_eq!(to_plugin("mod+alt+n"), "Cmd+Alt+N");
        assert_eq!(to_plugin("ctrl+shift+space"), "Ctrl+Shift+Space");
        for c in ["mod+alt+n", "ctrl+shift+space", "mod+shift+7"] {
            assert!(shortcut(c).is_ok(), "{c}");
        }
        assert_ne!(shortcut("mod+alt+n").unwrap().id(), shortcut("mod+alt+m").unwrap().id());
    }
}
