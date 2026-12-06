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

/// AI-6 `{accountId: text}`: each ≤ 2,000 characters, trimmed; blank entries dropped.
fn style_profiles(v: &Value) -> Result<Value, String> {
    const WHY: &str = "must be an object of account id → text";
    let obj = v.as_object().ok_or(WHY)?;
    let mut out = serde_json::Map::new();
    for (k, t) in obj {
        let t = t.as_str().ok_or(WHY)?.trim();
        if t.chars().count() > crate::ai::STYLE_MAX_CHARS {
            return Err(format!("for {k} must be at most {} characters", crate::ai::STYLE_MAX_CHARS));
        }
        if !t.is_empty() {
            out.insert(k.clone(), json!(t));
        }
    }
    Ok(Value::Object(out))
}

/// Per-job models `{job id: model id}` (`ai::jobs`): known jobs only; ids trimmed, ≤ 200
/// characters; blank entries dropped (that job uses the default model).
fn job_models(v: &Value) -> Result<Value, String> {
    const WHY: &str = "must be an object of job → model id";
    let obj = v.as_object().ok_or(WHY)?;
    let mut out = serde_json::Map::new();
    for (k, m) in obj {
        let Some(job) = crate::ai::jobs::Job::parse(k) else {
            let ids: Vec<&str> = crate::ai::jobs::Job::ALL.iter().map(|j| j.id()).collect();
            return Err(format!("has an unknown job \"{k}\" (jobs: {})", ids.join(", ")));
        };
        let m = match m {
            Value::Null => "",
            Value::String(s) => s.trim(),
            _ => return Err(WHY.into()),
        };
        if m.len() > crate::ai::jobs::MODEL_ID_MAX {
            return Err(format!("for {k}: model id too long"));
        }
        if !m.is_empty() {
            out.insert(job.id().to_string(), json!(m));
        }
    }
    Ok(Value::Object(out))
}

/// "HH:MM", 24-hour.
fn clock(v: &Value) -> Result<Value, String> {
    let s = v.as_str().map(str::trim).ok_or("must be a time like \"09:00\"")?;
    let ok = s.split_once(':').is_some_and(|(h, m)| {
        h.len() <= 2 && m.len() == 2 && h.parse::<u32>().is_ok_and(|h| h < 24) && m.parse::<u32>().is_ok_and(|m| m < 60)
    });
    if !ok {
        return Err("must be a time like \"09:00\"".into());
    }
    let (h, m) = s.split_once(':').unwrap();
    Ok(json!(format!("{:02}:{}", h.parse::<u32>().unwrap(), m)))
}

/// An IANA zone name ("Asia/Kathmandu") or null for the system zone.
fn zone(v: &Value) -> Result<Value, String> {
    match v {
        Value::Null => Ok(Value::Null),
        Value::String(s) if s.trim().is_empty() => Ok(Value::Null),
        Value::String(s)
            if s.len() <= 64 && s.chars().all(|c| c.is_ascii_alphanumeric() || "/_+-".contains(c)) =>
        {
            Ok(json!(s.trim()))
        }
        _ => Err("must be a time zone like \"Asia/Kathmandu\" or null".into()),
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

/// A folder path: absolute, `~` or `~/…` (a relative path would resolve against wherever the
/// app happened to start); empty = the default.
fn folder(v: &Value) -> Result<Value, String> {
    match opt_string(v, 1024)? {
        Value::String(s) if s == "~" || s.starts_with("~/") || s.starts_with('/') => Ok(json!(s)),
        Value::String(_) => Err("must be a full folder path, like ~/Documents/Mail or /Users/me/Mail".into()),
        other => Ok(other),
    }
}

/// A key's earlier default, when a release changed it: (the settings.json `version` that
/// introduced the new default, the old default). The mirror writes every effective value,
/// defaults included, so a file written before the change still says the old default;
/// importing that for a key the user never set (no app-DB row) would pin them to it.
/// `import_value` treats it as "unchanged" only for files older than that version (a one-shot
/// migration: the export at that launch rewrites the file at the current version, and from
/// then on a hand edit to the old value imports normally). A user who chose the old value in
/// the app has a row and keeps it.
pub fn former_default(key: &str) -> Option<(u32, Value)> {
    match key {
        // wave 3, file version 2: "block" → "trusted" (load images for people you know).
        "reading.remoteImages" => Some((2, json!("block"))),
        _ => None,
    }
}

/// ACC-7: `BODY_SYNC_MAX_AGE_DAYS` for every account's engine.
pub const SYNC_BODY_WINDOW_KEY: &str = "sync.bodyWindowDays";

pub static KEYS: &[KeyDef] = &[
    // Natural-language scheduling (0.2.11; docs/m1-design.md "Send later and Remind").
    // Read by the UI's time parser (src/lib/when); the backend stores instants only.
    KeyDef { key: "when.morning", doc: "“tom”, weekdays, dates and “morn” default to this time.", default: || json!("09:00"), validate: clock },
    KeyDef { key: "when.afternoon", doc: "Time for “aft” / “afternoon”.", default: || json!("14:00"), validate: clock },
    KeyDef { key: "when.evening", doc: "Time for “eve” / “evening”; “later” stops here when it is sooner.", default: || json!("18:00"), validate: clock },
    KeyDef { key: "when.night", doc: "Time for “night” and “tonight”.", default: || json!("21:00"), validate: clock },
    KeyDef { key: "when.workStart", doc: "Working hours start: a bare hour (“tom 8”) prefers this range.", default: || json!("07:00"), validate: clock },
    KeyDef { key: "when.workEnd", doc: "Working hours end (inclusive).", default: || json!("20:00"), validate: clock },
    KeyDef { key: "when.laterHours", doc: "“later” adds this many hours.", default: || json!(3), validate: |v| int_range(v, 1, 12, "hours") },
    KeyDef { key: "when.laterStepMinutes", doc: "“later” rounds up to this many minutes.", default: || json!(15), validate: |v| int_range(v, 1, 60, "minutes") },
    KeyDef { key: "when.laterLimit", doc: "“later” past this time becomes tomorrow morning.", default: || json!("22:00"), validate: clock },
    KeyDef { key: "when.dateOrder", doc: "Numeric dates: dmy (5/6 = 5 June) or mdy.", default: || json!("dmy"), validate: |v| one_of(v, &["dmy", "mdy"]) },
    KeyDef { key: "when.weekStart", doc: "First day of the week for “next week” (0 = Sunday, 1 = Monday).", default: || json!(1), validate: |v| int_range(v, 0, 6, "days") },
    KeyDef { key: "when.weekendDay", doc: "Day for “weekend” (0 = Sunday … 6 = Saturday).", default: || json!(6), validate: |v| int_range(v, 0, 6, "days") },
    KeyDef { key: "when.weekendTime", doc: "Time for “weekend”.", default: || json!("09:00"), validate: clock },
    KeyDef { key: "when.homeZone", doc: "The zone days are named in (“tom” is tomorrow here); null = the Mac's zone.", default: || Value::Null, validate: zone },
    KeyDef { key: "remind.defaultMode", doc: "Reminders start as “if no reply” or “regardless”.", default: || json!("ifNoReply"), validate: |v| one_of(v, &["ifNoReply", "regardless"]) },
    KeyDef { key: "remind.auto", doc: "Default reminders: off, or on every message to someone outside my domains.", default: || json!("off"), validate: |v| one_of(v, &["off", "external"]) },
    KeyDef { key: "remind.autoDays", doc: "Default reminders wait this many days.", default: || json!(3), validate: |v| int_range(v, 1, 7, "days") },
    KeyDef { key: "remind.weekdaysOnly", doc: "A default reminder due on Saturday or Sunday moves to Monday.", default: || json!(true), validate: boolean },
    KeyDef { key: "attachments.saveFolder", doc: "Folder ⌘S and ⇧⌘S save attachments into; null = Downloads.", default: || Value::Null, validate: folder },
    KeyDef { key: "attachments.quickLook", doc: "Space previews attachments in Quick Look inside Peregrine; off opens them in their own app. Audio and video always open in their own app.", default: || json!(true), validate: boolean },
    KeyDef { key: "focus.order", doc: "Focus mode's order: smart (what needs you first, then today's and this week's mail, then the backlog month by month), newest or oldest first.", default: || json!("smart"), validate: |v| one_of(v, &["smart", "newest", "oldest"]) },
    KeyDef { key: "delight.level", doc: "Progress and celebration: full, quiet (no motion, no messages) or off (nothing shown or recorded beyond navigation).", default: || json!("full"), validate: |v| one_of(v, &["full", "quiet", "off"]) },
    KeyDef { key: "delight.baseline", doc: "Time bought back compares with: the mouse in a typical web mail client, keyboard shortcuts, or no estimate.", default: || json!("mouse"), validate: |v| one_of(v, &["mouse", "shortcuts", "none"]) },
    KeyDef { key: "delight.today", doc: "Show the sidebar's Today line (what you got through today).", default: || json!(true), validate: boolean },
    KeyDef { key: "insights.enabled", doc: "The Insights page (G Y). Off: no page, no reading of your mail history for it, and its derived history is deleted.", default: || json!(true), validate: boolean },
    KeyDef { key: "insights.people", doc: "Insights: show who fills your inbox and who you write to (computed on this Mac when the page opens, never saved).", default: || json!(true), validate: boolean },
    KeyDef { key: "insights.recap", doc: "Insights: the 'Last week' line on the first open of a new week.", default: || json!(true), validate: boolean },
    KeyDef { key: "insights.range", doc: "Insights' range: week, month, year or all.", default: || json!("month"), validate: |v| one_of(v, &["week", "month", "year", "all"]) },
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
        doc: "⌘↵ on a reply sends and marks the conversation done; ⌘⇧↵ just sends. Off: the other way round (CMP-8).",
        default: || json!(true),
        validate: boolean,
    },
    KeyDef {
        key: "compose.font",
        doc: "Message font recipients see: \"arial\" (default), \"helvetica\", \"system\", \"verdana\", \"georgia\" or \"mono\" (Menlo).",
        default: || json!("arial"),
        validate: |v| one_of(v, &["arial", "helvetica", "system", "verdana", "georgia", "mono"]),
    },
    KeyDef {
        key: "compose.fontSize",
        doc: "Message font size in px, 12–20 (default 14).",
        default: || json!(14),
        validate: |v| int_range(v, 12, 20, "px"),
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
        doc: "Remote images (READ-3): \"trusted\" (default: load for people you know, see reading.trust*), \"block\" or \"allow\". Tracking pixels are always removed.",
        default: || json!("trusted"),
        validate: |v| one_of(v, &["trusted", "block", "allow"]),
    },
    KeyDef {
        key: "reading.trustOrganization",
        doc: "With \"trusted\": load images from your organisation (your account / alias domains and internalDomains, public mail providers excluded).",
        default: || json!(true),
        validate: boolean,
    },
    KeyDef {
        key: "reading.trustFrequent",
        doc: "With \"trusted\": load images from people you have emailed at least reading.trustFrequentMin times.",
        default: || json!(true),
        validate: boolean,
    },
    KeyDef {
        key: "reading.trustFrequentMin",
        doc: "Sent messages to an address before it counts as a frequent correspondent, 1–10.",
        default: || json!(2),
        validate: |v| int_range(v, 1, 10, "messages"),
    },
    KeyDef {
        key: "reading.imageAllowSenders",
        doc: "Sender addresses whose remote images always load (READ-3 \"Always load from …\").",
        default: || json!([]),
        validate: |v| string_list(v, normalize_address, "email address", 5000),
    },
    KeyDef {
        key: "reading.imageBlockSenders",
        doc: "Sender addresses whose remote images never load (\"Never load images from …\"); overrides every other rule.",
        default: || json!([]),
        validate: |v| string_list(v, normalize_address, "email address", 5000),
    },
    KeyDef {
        key: "reading.markReadOnOpen",
        doc: "Mark a conversation read when it is opened (P1; U marks it unread again).",
        default: || json!(true),
        validate: boolean,
    },
    KeyDef {
        key: "reading.paneMarkReadAfter",
        doc: "Reading pane: a conversation shown beside the list counts as read after this many seconds on screen \
              (0, 1, 2 or 5; default 2); null = only when opened with Enter. reading.markReadOnOpen off turns it off too.",
        default: || json!(2),
        validate: |v| match v {
            Value::Null => Ok(Value::Null),
            Value::Number(n) if matches!(n.as_i64(), Some(0 | 1 | 2 | 5)) && n.is_i64() => Ok(v.clone()),
            _ => Err("must be 0, 1, 2 or 5 seconds, or null (only when opened)".into()),
        },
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
        key: "layout.sidebarCollapsed",
        doc: "Collapse the sidebar to an icon rail (⌘\\ or the palette's \"Toggle sidebar\").",
        default: || json!(false),
        validate: boolean,
    },
    KeyDef {
        key: "layout.readingPane",
        doc: "Reading pane: \"right\" shows the conversation beside the list (⌘⇧\\, View › Reading Pane); \"off\" (default) opens it full width.",
        default: || json!("off"),
        validate: |v| one_of(v, &["off", "right"]),
    },
    KeyDef {
        key: "layout.paneListWidth",
        doc: "Reading pane: the list column's width in px, 300–1200 (default 380; the divider sets it).",
        default: || json!(380),
        validate: |v| int_range(v, 300, 1200, "px"),
    },
    KeyDef {
        key: "app.launchAtLogin",
        doc: "Open Peregrine at login, hidden in the menu bar (LaunchAgent). Applied on change and at launch.",
        default: || json!(false),
        validate: boolean,
    },
    KeyDef {
        key: crate::native::hotkey::SETTING_KEY,
        doc: "Global \"New Email\" shortcut, in keymap syntax (\"mod+alt+n\"); null = none (default). Works from any app: \
              opens Peregrine with a new composer. Needs ⌘, ⌃ or ⌥.",
        default: || Value::Null,
        validate: |v| crate::native::hotkey::validate(v).map(|c| c.map(Value::String).unwrap_or(Value::Null)),
    },
    KeyDef {
        key: "app.lastSeenVersion",
        doc: "The Peregrine version whose What's New was last seen; set by the app at launch (null = first run).",
        default: || Value::Null,
        validate: |v| opt_string(v, 40),
    },
    KeyDef {
        key: "app.showWhatsNew",
        doc: "After an update, show a quiet \"Updated to <version> · What's new\" note once (Settings › What's New).",
        default: || json!(true),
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
        key: "ai.models",
        doc: "OpenRouter model per job, {job: model id}; a job left out uses ai.defaultModel. Jobs: draft, edit, \
              summarize, ask, style, auto-summary, auto-category, translate. A model OpenRouter no longer offers falls back \
              to the default.",
        default: || json!({}),
        validate: job_models,
    },
    KeyDef {
        key: "ai.anthropic.models",
        doc: "Claude API model per job, {job: model id}; a job left out uses ai.anthropic.defaultModel. Same jobs \
              as ai.models.",
        default: || json!({}),
        validate: job_models,
    },
    KeyDef {
        key: "ai.accountEnabled",
        doc: "{accountId: false} turns AI off for an account (AI-5). Missing = on.",
        default: || json!({}),
        validate: account_flags,
    },
    KeyDef {
        key: crate::ai::S_STYLE_PROFILES,
        doc: "AI-6 {accountId: text}: your writing style per account (≤ 2,000 characters), sent with an AI draft \
              when \u{201c}Write in my style\u{201d} is on. Edit it in Settings → AI.",
        default: || json!({}),
        validate: style_profiles,
    },
    KeyDef {
        key: "ai.useWritingStyle",
        doc: "AI-6: an AI draft is written in your style (your writing-style notes plus up to 12 of your own sent \
              emails go with the request). On by default; the composer's AI bar follows it.",
        default: || json!(true),
        validate: boolean,
    },
    // Languages (owner request, 4 Dec 2026): summaries and translations are written in these.
    KeyDef {
        key: SUMMARY_LANGUAGE_KEY,
        doc: "The language AI summaries (by hand and automatic) and Ask-your-inbox answers are written in, \
              whatever language the mail is in. Default English.",
        default: || json!("English"),
        validate: language,
    },
    KeyDef {
        key: TRANSLATE_TO_KEY,
        doc: "The language Translate (⇧T) translates a conversation into. Default English.",
        default: || json!("English"),
        validate: language,
    },
    KeyDef {
        key: OFFER_TRANSLATION_KEY,
        doc: "Offer to translate a conversation that is not in the Translate-to language (detected on this Mac; \
              nothing is sent until you press Translate). On by default.",
        default: || json!(true),
        validate: boolean,
    },
    // Automatic AI (AI-5, AI-8, SPL-6): off by default; when on, mail content of the newest
    // inbox conversations is sent to the active provider in the background.
    KeyDef {
        key: AUTO_SUMMARIES_KEY,
        doc: "AI-8: write a one-line summary of long inbox conversations in the background (sends their \
              text to the AI provider). Off by default.",
        default: || json!(false),
        validate: boolean,
    },
    KeyDef {
        key: AUTO_CATEGORIZE_KEY,
        doc: "SPL-6: sort inbox conversations into your AI categories in the background (sends their text \
              to the AI provider). Off by default.",
        default: || json!(false),
        validate: boolean,
    },
    KeyDef {
        key: AUTO_MAX_REQUESTS_KEY,
        doc: "Automatic AI: at most this many requests a day (local time), 1–5000.",
        default: || json!(200),
        validate: |v| int_range(v, 1, 5000, "requests"),
    },
    KeyDef {
        key: AUTO_MAX_TOKENS_KEY,
        doc: "Automatic AI: at most this many tokens (prompt + reply) a day, 1000–10000000.",
        default: || json!(300_000),
        validate: |v| int_range(v, 1000, 10_000_000, "tokens"),
    },
    KeyDef {
        key: AUTO_PAUSE_BATTERY_KEY,
        doc: "Automatic AI pauses while the Mac runs on battery at 20% or less.",
        default: || json!(true),
        validate: boolean,
    },
    KeyDef {
        key: CHIPS_ENABLED_KEY,
        doc: "Answer chips: when you summarise a conversation (⇧S), also suggest replies. One extra request; it includes a \
              few short excerpts of your own earlier replies.",
        default: || json!(true),
        validate: boolean,
    },
    KeyDef {
        key: CHIPS_PREPARE_KEY,
        doc: "Answer chips: write and check the most likely reply right away so it opens instantly.",
        default: || json!(true),
        validate: boolean,
    },
    KeyDef {
        key: CHIPS_AUTO_KEY,
        doc: "Answer chips: for conversations the automatic summaries mark as needing you, suggest and prepare replies in \
              the background (needs automatic summaries). Off by default.",
        default: || json!(false),
        validate: boolean,
    },
    KeyDef {
        key: CHIPS_AUTO_PER_DAY_KEY,
        doc: "Answer chips: at most this many background preparations a day, 1–200.",
        default: || json!(10),
        validate: |v| int_range(v, 1, 200, "replies"),
    },
    KeyDef {
        key: CHIPS_LEARN_KEY,
        doc: "Answer chips: learn from your picks and edits. Kept on this Mac, never sent.",
        default: || json!(true),
        validate: boolean,
    },
    KeyDef {
        key: AI_CATEGORIES_KEY,
        doc: "SPL-6 AI categories: a list of objects with an id, a name and a short text saying what belongs \
              in it. Split rules use {\"aiCategory\": [id]}. Editing a category re-sorts its conversations.",
        default: || json!([]),
        validate: ai_categories,
    },
];

pub const SUMMARY_LANGUAGE_KEY: &str = "ai.summaryLanguage";
pub const TRANSLATE_TO_KEY: &str = "ai.translateTo";
pub const OFFER_TRANSLATION_KEY: &str = "ai.offerTranslation";

/// A language name ("English", "Nepali", "Brazilian Portuguese"): 2-40 letters, spaces,
/// hyphens or brackets. It goes into a prompt, so nothing else is allowed.
fn language(v: &Value) -> Result<Value, String> {
    let s = v.as_str().map(str::trim).ok_or("must be a language name")?;
    let ok = (2..=40).contains(&s.chars().count())
        && s.chars().all(|c| c.is_alphabetic() || matches!(c, ' ' | '-' | '(' | ')'));
    if !ok {
        return Err("must be a language name such as \"English\"".into());
    }
    Ok(json!(s.split_whitespace().collect::<Vec<_>>().join(" ")))
}

pub const AUTO_SUMMARIES_KEY: &str = "ai.auto.summaries";
pub const AUTO_CATEGORIZE_KEY: &str = "ai.auto.categorize";
pub const AUTO_MAX_REQUESTS_KEY: &str = "ai.auto.maxRequestsPerDay";
pub const AUTO_MAX_TOKENS_KEY: &str = "ai.auto.maxTokensPerDay";
pub const AUTO_PAUSE_BATTERY_KEY: &str = "ai.auto.pauseOnLowBattery";
pub const AI_CATEGORIES_KEY: &str = "ai.categories";
pub const CHIPS_ENABLED_KEY: &str = "ai.chips.enabled";
pub const CHIPS_PREPARE_KEY: &str = "ai.chips.prepare";
pub const CHIPS_AUTO_KEY: &str = "ai.chips.auto";
pub const CHIPS_AUTO_PER_DAY_KEY: &str = "ai.chips.autoPerDay";
pub const CHIPS_LEARN_KEY: &str = "ai.chips.learn";
pub const MAX_AI_CATEGORIES: usize = 20;

/// `[{id, name, description}]`: ids are `[a-z0-9-]`, 1–40 long, unique and not `none`;
/// names 1–40 characters; descriptions up to 300. Ids are derived from the name when missing.
fn ai_categories(v: &Value) -> Result<Value, String> {
    let arr = v.as_array().ok_or("must be a list of categories")?;
    if arr.len() > MAX_AI_CATEGORIES {
        return Err(format!("at most {MAX_AI_CATEGORIES} categories"));
    }
    let mut out: Vec<Value> = Vec::with_capacity(arr.len());
    let mut ids: Vec<String> = Vec::new();
    for (i, c) in arr.iter().enumerate() {
        let o = c.as_object().ok_or_else(|| format!("category {} must be an object", i + 1))?;
        let name = o.get("name").and_then(Value::as_str).map(str::trim).unwrap_or("");
        if name.is_empty() || name.chars().count() > 40 {
            return Err(format!("category {} needs a name of 1–40 characters", i + 1));
        }
        let desc = o.get("description").and_then(Value::as_str).map(str::trim).unwrap_or("");
        if desc.chars().count() > 300 {
            return Err(format!("category “{name}”: the description is longer than 300 characters"));
        }
        let id = match o.get("id").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
            Some(id) => id.to_string(),
            None => category_slug(name),
        };
        if id.len() > 40 || !id.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-') || id.is_empty() {
            return Err(format!("category “{name}”: id “{id}” must be 1–40 of a–z, 0–9 and -"));
        }
        if id == "none" {
            return Err("“none” is reserved (it means no category fits)".into());
        }
        if ids.contains(&id) {
            return Err(format!("two categories share the id “{id}”"));
        }
        ids.push(id.clone());
        out.push(json!({ "id": id, "name": name, "description": desc }));
    }
    Ok(Value::Array(out))
}

/// "Receipts & invoices" → "receipts-invoices".
pub fn category_slug(name: &str) -> String {
    let mut s = String::new();
    for c in name.trim().to_ascii_lowercase().chars() {
        if c.is_ascii_alphanumeric() {
            s.push(c);
        } else if !s.ends_with('-') && !s.is_empty() {
            s.push('-');
        }
    }
    let s: String = s.trim_end_matches('-').chars().take(40).collect();
    let s = s.trim_end_matches('-').to_string();
    if s.is_empty() || s == "none" { format!("cat-{}", name.len()) } else { s }
}

pub fn get(key: &str) -> Option<&'static KeyDef> {
    KEYS.iter().find(|k| k.key == key)
}
