//! Global "New Email" hotkey (Settings → General, off by default). The chord is stored in
//! keymap syntax ("mod+alt+n") under `app.newEmailHotkey`; it must hold two of ⌘, ⌃ and ⌥ and end
//! in a letter, digit or Space. One modifier is never enough for a system-wide chord: ⌘+key and
//! ⌘⇧+key are other apps' own shortcuts (⌘N, ⌘S, ⌘T…), ⌥+key types characters (⌥N is the ñ
//! dead key) and ⌃+key moves the caret in every text field (⌃A, ⌃E, ⌃N). Pressing it anywhere opens or
//! raises Peregrine with a new composer. Registered through tauri-plugin-global-shortcut
//! (Carbon `RegisterEventHotKey`), only while the setting holds a chord.

use std::sync::atomic::{AtomicU32, Ordering};

use parking_lot::Mutex;
use serde_json::Value;
use tauri::{AppHandle, Runtime};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut};

pub const SETTING_KEY: &str = "app.newEmailHotkey";

/// The chord registered now (keymap syntax). Held by `apply` across the plugin's calls, which
/// wait for the main thread, so the shortcut handler (main thread) must never lock it: it reads
/// `CURRENT_ID` instead.
static CURRENT: Mutex<Option<String>> = Mutex::new(None);
/// The registered shortcut's id (0: none), for the handler.
static CURRENT_ID: AtomicU32 = AtomicU32::new(0);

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
    if mods.iter().filter(|m| matches!(**m, "mod" | "ctrl" | "alt")).count() < 2 {
        return Err("needs two of ⌘, ⌃ and ⌥, so it never takes a key you type or another app's shortcut".into());
    }
    let key_ok = (key.len() == 1 && key.chars().all(|c| c.is_ascii_alphanumeric())) || *key == "space";
    if !key_ok {
        return Err("ends in a letter, a digit or Space".into());
    }
    let mut ms: Vec<&str> = order.iter().copied().filter(|m| mods.contains(m)).collect();
    ms.push(key);
    Ok(Some(ms.join("+")))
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
    CURRENT_ID.store(0, Ordering::SeqCst);
    let Some(new) = chord else {
        *cur = None;
        return Ok(());
    };
    match shortcut(new).and_then(|s| gs.register(s).map(|()| s.id()).map_err(|e| e.to_string())) {
        Ok(id) => {
            *cur = Some(new.to_string());
            CURRENT_ID.store(id, Ordering::SeqCst);
            Ok(())
        }
        Err(e) => {
            if let Some(old) = cur.as_deref()
                && let Ok(s) = shortcut(old)
            {
                match gs.register(s) {
                    Ok(()) => CURRENT_ID.store(s.id(), Ordering::SeqCst),
                    Err(e2) => {
                        log::warn!("hotkey: could not restore the previous shortcut: {e2}");
                        *cur = None;
                    }
                }
            }
            log::warn!("hotkey: register {new}: {e}");
            Err("macOS would not take that shortcut; another app may be using it. Pick another.".into())
        }
    }
}

/// Is `s` the registered "New Email" shortcut?
/// Runs on the main thread (the plugin's handler): lock-free, so it can never wait on `apply`,
/// which itself waits for the main thread.
pub fn is_new_email(s: &Shortcut) -> bool {
    matches_id(CURRENT_ID.load(Ordering::SeqCst), s)
}

fn matches_id(current: u32, s: &Shortcut) -> bool {
    current != 0 && current == s.id()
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
        assert_eq!(validate(&json!("ctrl+alt+space")), Ok(Some("ctrl+alt+space".into())));
        assert_eq!(validate(&json!("shift+ctrl+mod+m")), Ok(Some("mod+ctrl+shift+m".into())));
        for bad in [json!("n"), json!("shift+n"), json!("g i"), json!("mod+q"), json!("mod+w"), json!("mod+f1x"), json!("hyper+n"), json!(3), json!("mod+enter")] {
            assert!(validate(&bad).is_err(), "{bad}");
        }
        // One modifier is never enough system-wide: other apps' ⌘ shortcuts (⌘N, ⌘S, ⌘T, ⌘⇧N),
        // ⌥ typing characters (⌥N = ñ), ⌃ caret moves in text fields (⌃A, ⌃N).
        for bad in [json!("mod+n"), json!("mod+s"), json!("mod+t"), json!("mod+shift+n"), json!("alt+n"), json!("alt+shift+n"), json!("ctrl+n"), json!("ctrl+shift+space")] {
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

    #[test]
    fn handler_matches_by_id_without_locking() {
        let s = shortcut("ctrl+alt+n").unwrap();
        assert!(matches_id(s.id(), &s));
        assert!(!matches_id(0, &s));
        assert!(!matches_id(shortcut("ctrl+alt+m").unwrap().id(), &s));
        // Even while `apply` holds CURRENT (it does across the plugin's main-thread calls), the
        // handler's check returns at once.
        let _held = CURRENT.lock();
        assert!(!is_new_email(&s));
    }
}
