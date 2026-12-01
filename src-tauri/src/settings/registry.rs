//! Every user setting: key, default, validation. One table, used by `settings_set`, the
//! `settings.json` import and the export. Internal state that also lives in the appdb
//! `settings` table (`compose.pendingDestroys`, `workflow.*`, `ai.modelsCache`, …) is not
//! listed here, so it never reaches the file and can't be set from the UI.
//!
//! Keys are documented in docs/m1-design.md "M6 Settings". Owners read them through the
//! existing appdb keys (compose: `undoSendSeconds`; splits: `internalDomains`; …).

use serde_json::{Value, json};

pub struct KeyDef {
    pub key: &'static str,
    pub doc: &'static str,
    pub default: fn() -> Value,
    /// Returns the normalised value, or a user-facing reason.
    pub validate: fn(&Value) -> Result<Value, String>,
}

fn int_range(v: &Value, lo: i64, hi: i64, unit: &str) -> Result<Value, String> {
    let n = v
        .as_i64()
        .or_else(|| v.as_f64().filter(|f| f.fract() == 0.0).map(|f| f as i64))
        .ok_or_else(|| format!("must be a whole number of {unit}"))?;
    if n < lo || n > hi {
        return Err(format!("must be between {lo} and {hi} {unit}"));
    }
    Ok(json!(n))
}

fn boolean(v: &Value) -> Result<Value, String> {
    v.as_bool().map(Value::Bool).ok_or_else(|| "must be true or false".into())
}

fn one_of(v: &Value, allowed: &[&str]) -> Result<Value, String> {
    match v.as_str() {
        Some(s) if allowed.contains(&s) => Ok(json!(s)),
        _ => Err(format!("must be one of {}", allowed.join(", "))),
    }
}

/// `b.com`, `@b.com`, ` B.COM. ` → `b.com`. Rejects anything that is not a dotted hostname.
pub fn normalize_domain(s: &str) -> Option<String> {
    let d = s.trim().trim_start_matches('@').trim_end_matches('.').to_ascii_lowercase();
    let ok = d.len() <= 253
        && d.contains('.')
        && d.split('.').all(|l| {
            !l.is_empty()
                && l.len() <= 63
                && !l.starts_with('-')
                && !l.ends_with('-')
                && l.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
        });
    ok.then_some(d)
}

/// An address `a@b.com` or a domain (`b.com` / `@b.com`), lower-cased.
pub fn normalize_sender(s: &str) -> Option<String> {
    let t = s.trim().to_ascii_lowercase();
    match t.rsplit_once('@') {
        Some((local, dom)) if !local.is_empty() => {
            let d = normalize_domain(dom)?;
            (!local.contains(char::is_whitespace)).then(|| format!("{local}@{d}"))
        }
        _ => normalize_domain(&t),
    }
}

/// `a@b.com` only (lower-cased).
pub fn normalize_address(s: &str) -> Option<String> {
    normalize_sender(s).filter(|x| x.contains('@'))
}

fn snippets(v: &Value) -> Result<Value, String> {
    let arr = v.as_array().ok_or("must be a list of snippets")?;
    for (i, s) in arr.iter().enumerate() {
        let o = s.as_object().ok_or_else(|| format!("snippet {} must be an object", i + 1))?;
        for f in ["id", "name", "trigger", "body"] {
            if !o.get(f).is_some_and(Value::is_string) {
                return Err(format!("snippet {} needs a text “{f}”", i + 1));
            }
        }
    }
    Ok(v.clone())
}

fn string_list(v: &Value, norm: fn(&str) -> Option<String>, what: &str, max: usize) -> Result<Value, String> {
    let arr = v.as_array().ok_or_else(|| format!("must be a list of {what}s"))?;
    if arr.len() > max {
        return Err(format!("at most {max} entries"));
    }
    let mut out: Vec<String> = Vec::with_capacity(arr.len());
    for item in arr {
        let s = item.as_str().ok_or_else(|| format!("must be a list of {what}s"))?;
        let n = norm(s).ok_or_else(|| format!("“{s}” is not a valid {what}"))?;
        if !out.contains(&n) {
            out.push(n);
        }
    }
    Ok(json!(out))
}

fn id_list(v: &Value) -> Result<Value, String> {
    string_list(v, |s| (!s.trim().is_empty() && s.len() <= 200).then(|| s.trim().to_string()), "split id", 100)
}

/// `{commandId: ["mod+k", "g i"]}`: overrides of the default keymap (SET-4). An empty list
/// unbinds a command. Command ids are checked by the UI (it owns the command registry); here
/// only the shape is.
fn key_bindings(v: &Value) -> Result<Value, String> {
    let obj = v.as_object().ok_or("must be an object of command id → shortcut list")?;
    let mut out = serde_json::Map::new();
    for (id, keys) in obj {
        if id.is_empty() || id.len() > 64 || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_') {
            return Err(format!("“{id}” is not a command id"));
        }
        let arr = keys.as_array().ok_or_else(|| format!("{id}: must be a list of shortcuts"))?;
        if arr.len() > 4 {
            return Err(format!("{id}: at most 4 shortcuts"));
        }
        let mut list = Vec::new();
        for k in arr {
            let s = k.as_str().map(str::trim).filter(|s| !s.is_empty() && s.len() <= 40);
            let s = s.ok_or_else(|| format!("{id}: shortcuts must be short strings like \"mod+k\""))?;
            if s.split_whitespace().count() > 3 {
                return Err(format!("{id}: “{s}” has more than 3 steps"));
            }
            list.push(json!(s.to_ascii_lowercase()));
        }
        out.insert(id.clone(), Value::Array(list));
    }
    Ok(Value::Object(out))
}

/// ACC-7 offline window: `"all"` or a whole number of days, 1–73000.
fn body_window(v: &Value) -> Result<Value, String> {
    const WHY: &str = "must be \"all\" or a whole number of days from 1 to 73000";
    if v.as_str() == Some("all") {
        return Ok(json!("all"));
    }
    if v.is_string() {
        return Err(WHY.into());
    }
    int_range(v, 1, crate::engine::process::BODY_WINDOW_MAX_DAYS, "days").map_err(|_| WHY.into())
}

fn account_flags(v: &Value) -> Result<Value, String> {
    let obj = v.as_object().ok_or("must be an object of account id → true/false")?;
    if obj.values().all(Value::is_boolean) {
        Ok(v.clone())
    } else {
        Err("must be an object of account id → true/false".into())
    }
}

fn opt_string(v: &Value, max: usize) -> Result<Value, String> {
    match v {
        Value::Null => Ok(Value::Null),
        Value::String(s) if s.trim().is_empty() => Ok(Value::Null),
        Value::String(s) if s.len() <= max => Ok(json!(s.trim())),
        _ => Err("must be text or null".into()),
    }
}

/// ACC-7: `BODY_SYNC_MAX_AGE_DAYS` for every account's engine.
pub const SYNC_BODY_WINDOW_KEY: &str = "sync.bodyWindowDays";

pub static KEYS: &[KeyDef] = &[
    KeyDef {
        key: "undoSendSeconds",
        doc: "Undo-send window in seconds, 0–30 (SND-1). 0 sends at once.",
        default: || json!(10),
        validate: |v| int_range(v, 0, 30, "seconds"),
    },
    KeyDef {
        key: "sendLateThresholdMinutes",
        doc: "A scheduled send more than this many minutes late (Mac was off) waits for you (SND-5).",
        default: || json!(60),
        validate: |v| int_range(v, 1, 10080, "minutes"),
    },
    KeyDef {
        key: "compose.sendAndMarkDone",
        doc: "Replies start with “Send and mark done” ticked (CMP-8).",
        default: || json!(true),
        validate: boolean,
    },
    KeyDef {
        key: "compose.defaultIdentityId",
        doc: "Identity used when no rule or thread picks one. null = first Google account.",
        default: || Value::Null,
        validate: |v| opt_string(v, 200),
    },
    KeyDef {
        key: "internalDomains",
        doc: "Your organisation's domains: the Team split and the “from my organisation” rule.",
        default: || json!(["msinp.com", "msi.com.np"]),
        validate: |v| string_list(v, normalize_domain, "domain", 50),
    },
    // Reading / notification keys are owned by `reading/` (m1-design "Reading"); same shapes here.
    KeyDef {
        key: "reading.remoteImages",
        doc: "Remote images: \"block\" (default; also blocks tracking pixels) or \"allow\" (READ-3).",
        default: || json!("block"),
        validate: |v| one_of(v, &["block", "allow"]),
    },
    KeyDef {
        key: "reading.imageAllowSenders",
        doc: "Sender addresses whose remote images always load (READ-3 \"Always load from …\").",
        default: || json!([]),
        validate: |v| string_list(v, normalize_address, "email address", 5000),
    },
    KeyDef {
        key: "notify.enabled",
        doc: "Show macOS notifications for new mail (NAV-7).",
        default: || json!(true),
        validate: boolean,
    },
    KeyDef {
        key: "notify.splits",
        doc: "Which inbox splits notify (NAV-7): split ids or names, \"other\", or \"inbox\" for all. [] = none.",
        default: || json!(["important"]),
        validate: id_list,
    },
    KeyDef {
        key: "compose.snippets",
        doc: "Snippets (CMP-11): [{id, name, trigger, body}]; type ;trigger in the composer.",
        default: || json!([]),
        validate: snippets,
    },
    KeyDef {
        key: "appearance.theme",
        doc: "\"system\" (follow macOS), \"light\" or \"dark\" (SET-3).",
        default: || json!("system"),
        validate: |v| one_of(v, &["system", "light", "dark"]),
    },
    KeyDef {
        key: "app.launchAtLogin",
        doc: "Open Peregrine at login, hidden in the menu bar (LaunchAgent). Applied on change and at launch.",
        default: || json!(false),
        validate: boolean,
    },
    KeyDef {
        key: SYNC_BODY_WINDOW_KEY,
        doc: "Offline mail (ACC-7): message bodies kept on this Mac. \"all\" (default) keeps every body offline; \
              a number of days (30, 90, 180, 365…) keeps only newer bodies and saves disk space, older ones are \
              fetched when opened. Changing it restarts sync.",
        default: || json!("all"),
        validate: body_window,
    },
    KeyDef {
        key: "keys.bindings",
        doc: "Shortcut overrides, {commandId: [\"mod+k\"]}; [] unbinds (SET-4). Defaults are not listed.",
        default: || json!({}),
        validate: key_bindings,
    },
    KeyDef {
        key: "ai.provider",
        doc: "AI provider: \"openrouter\" or \"anthropic\" (the Claude API). Each has its own Keychain key.",
        default: || json!("openrouter"),
        validate: |v| one_of(v, &["openrouter", "anthropic"]),
    },
    KeyDef {
        key: "ai.defaultModel",
        doc: "OpenRouter model id used by AI actions. The key itself is in the Keychain.",
        default: || Value::Null,
        validate: |v| opt_string(v, 200),
    },
    KeyDef {
        key: "ai.anthropic.defaultModel",
        doc: "Claude API model id used by AI actions (null = claude-opus-5-5). The key itself is in the Keychain.",
        default: || Value::Null,
        validate: |v| opt_string(v, 200),
    },
    KeyDef {
        key: "ai.accountEnabled",
        doc: "{accountId: false} turns AI off for an account (AI-5). Missing = on.",
        default: || json!({}),
        validate: account_flags,
    },
];

pub fn get(key: &str) -> Option<&'static KeyDef> {
    KEYS.iter().find(|k| k.key == key)
}
