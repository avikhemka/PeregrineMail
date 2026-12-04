//! M6 settings (PRD §5.11 SET-1..5). The app DB `settings` table stays the one source of
//! truth that compose / splits / snooze / ai already read; this module adds
//!
//! - a registry of user keys with defaults and validation (`registry.rs`),
//! - `settings.json` in the support dir: a readable mirror (pretty JSON, documented keys,
//!   identities and From rules, no secrets) rewritten after every change, and imported on
//!   launch so a hand-edited or restored file takes effect (SET-5). Invalid values are
//!   ignored with a warning; the file is then rewritten with what was actually applied,
//! - identity / From-rule editing for the settings UI (SET-1).

pub mod commands;
pub mod registry;
#[cfg(test)]
mod tests;

use std::path::{Path, PathBuf};
use std::sync::Arc;

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::appdb::{AppDb, Identity, NewIdentity, ReplySigChoice, SigChoice, Signature, SOURCE_MANUAL};

pub const FILE_NAME: &str = "settings.json";
/// 2: `reading.remoteImages` default "block" → "trusted" (`registry::former_default`).
/// 3: signature library: `signatures` list; identities name theirs (`signature`,
///    `replySignature`) instead of carrying `signatureHtml`.
pub const FILE_VERSION: u32 = 3;
/// Same limit as before the library: a signature is sent with every email.
pub const MAX_SIGNATURE: usize = 100_000;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FileIdentity {
    pub account_id: String,
    pub email: String,
    pub name: String,
    /// Files before version 3: the identity's one signature.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signature_html: Option<String>,
    /// Library id for new emails; `none` = none by choice; null = never chosen.
    #[serde(default)]
    pub signature: Option<String>,
    /// `same` (as new emails) | `none` | a library id.
    #[serde(default = "same")]
    pub reply_signature: String,
}

fn same() -> String {
    "same".into()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FileSignature {
    pub id: String,
    pub name: String,
    pub html: String,
    #[serde(default = "manual")]
    pub source: String,
}

fn manual() -> String {
    SOURCE_MANUAL.into()
}

/// The reply choice as the UI and settings.json spell it.
pub fn reply_choice(s: &str) -> ReplySigChoice {
    match s {
        "" | "same" => ReplySigChoice::SameAsNew,
        "none" => ReplySigChoice::None,
        id => ReplySigChoice::Entry(id.to_string()),
    }
}

fn reply_word(i: &Identity) -> String {
    match (&i.reply_signature_id, i.reply_same_as_new) {
        (_, true) => "same".into(),
        (Some(id), false) => id.clone(),
        (None, false) => "none".into(),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FileFromRule {
    pub domain: String,
    /// Identity address (readable; ids are opaque).
    pub identity: String,
}

/// What `settings_get_all` returns.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsSnapshot {
    /// Every registered key with its effective value (defaults filled in).
    pub values: Map<String, Value>,
    pub defaults: Map<String, Value>,
    pub path: String,
    /// Problems found when `settings.json` was imported at launch.
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FromRuleView {
    pub domain: String,
    pub identity_id: String,
}

#[derive(Debug, thiserror::Error)]
pub enum SettingsError {
    #[error("{0}")]
    Invalid(String),
    #[error("{0}")]
    NotFound(String),
    #[error("settings: {0}")]
    Db(#[from] crate::appdb::AppDbError),
    #[error("settings file: {0}")]
    Io(#[from] std::io::Error),
    /// `app.launchAtLogin`: the LaunchAgent could not be written or removed.
    #[error("Could not change the login item: {0}")]
    LoginItem(std::io::Error),
}

impl SettingsError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::Invalid(_) => "invalid",
            Self::NotFound(_) => "not-found",
            Self::Db(_) => "app-db",
            Self::Io(_) | Self::LoginItem(_) => "io",
        }
    }
}

pub type Result<T> = std::result::Result<T, SettingsError>;

pub struct Settings {
    appdb: Arc<AppDb>,
    path: PathBuf,
    warnings: Mutex<Vec<String>>,
    /// Serialises file writes (the hook can fire from several threads).
    write_lock: Mutex<()>,
}

impl Settings {
    /// Import `<dir>/settings.json` (if present), then write the mirror and keep it current
    /// through the appdb setting hook.
    pub fn start(appdb: Arc<AppDb>, dir: &Path) -> Arc<Self> {
        let s = Arc::new(Self {
            appdb: appdb.clone(),
            path: dir.join(FILE_NAME),
            warnings: Mutex::new(Vec::new()),
            write_lock: Mutex::new(()),
        });
        let warnings = s.import_file();
        for w in &warnings {
            log::warn!("settings.json: {w}");
        }
        *s.warnings.lock() = warnings;
        s.export_logged();
        let weak = Arc::downgrade(&s);
        appdb.set_setting_hook(Some(Arc::new(move |key: &str| {
            if registry::get(key).is_some()
                && let Some(s) = weak.upgrade()
            {
                s.export_logged();
            }
        })));
        s
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    // ── values ────────────────────────────────────────────────────────

    pub fn snapshot(&self) -> Result<SettingsSnapshot> {
        let stored: Map<String, Value> = self.appdb.setting_all()?.into_iter().collect();
        let mut values = Map::new();
        let mut defaults = Map::new();
        for k in registry::KEYS {
            let d = (k.default)();
            // A stored value that no longer validates (older build, manual DB edit) reads as default.
            let v = stored.get(k.key).and_then(|v| (k.validate)(v).ok()).unwrap_or_else(|| d.clone());
            values.insert(k.key.into(), v);
            defaults.insert(k.key.into(), d);
        }
        Ok(SettingsSnapshot {
            values,
            defaults,
            path: self.path.display().to_string(),
            warnings: self.warnings.lock().clone(),
        })
    }

    /// Validate and store one key. Returns the normalised value. `null` (or the key's
    /// default where that is `null`) deletes the row, so readers see "unset".
    pub fn set(&self, key: &str, value: &Value) -> Result<Value> {
        let def = registry::get(key).ok_or_else(|| SettingsError::Invalid(format!("Unknown setting “{key}”")))?;
        let v = (def.validate)(value).map_err(|why| SettingsError::Invalid(format!("{key} {why}")))?;
        if key == "compose.defaultIdentityId"
            && let Some(id) = v.as_str()
        {
            self.appdb.identity_get(id).map_err(|_| SettingsError::NotFound(format!("No identity {id}")))?;
        }
        if v.is_null() {
            self.appdb.setting_delete(key)?;
        } else {
            self.appdb.setting_set(key, &v)?;
        }
        Ok(v)
    }

    /// ACC-7: the `BODY_SYNC_MAX_AGE_DAYS` value for the engines (`all` when unset).
    pub fn body_window_env(&self) -> String {
        let v = self.appdb.setting_get::<Value>(registry::SYNC_BODY_WINDOW_KEY).ok().flatten();
        crate::engine::process::body_window_env(v.as_ref())
    }

    /// One stored value (None when unset or no longer valid).
    pub fn get_value(&self, key: &str) -> Option<Value> {
        let def = registry::get(key)?;
        self.appdb.setting_get::<Value>(key).ok().flatten().and_then(|v| (def.validate)(&v).ok())
    }

    /// `app.newEmailHotkey`: validate, register the global shortcut (`apply`), then store. If
    /// macOS refuses the shortcut nothing is stored and the old one stays.
    pub fn set_new_email_hotkey(&self, value: &Value, apply: impl FnOnce(Option<&str>) -> std::result::Result<(), String>) -> Result<Value> {
        let key = crate::native::hotkey::SETTING_KEY;
        let chord = crate::native::hotkey::validate(value).map_err(|why| SettingsError::Invalid(format!("{key} {why}")))?;
        apply(chord.as_deref()).map_err(SettingsError::Invalid)?;
        self.set(key, &chord.map(Value::String).unwrap_or(Value::Null))
    }

    /// `app.launchAtLogin` (default off).
    pub fn launch_at_login(&self) -> bool {
        self.appdb
            .setting_get::<bool>(crate::autostart::SETTING_KEY)
            .ok()
            .flatten()
            .unwrap_or(false)
    }

    /// Validate, apply to the system (LaunchAgent `label`), then store. If the system change
    /// fails the stored value is left as it was and the error is returned.
    pub fn set_launch_at_login(&self, value: &Value, label: &str) -> Result<Value> {
        let li = crate::autostart::LoginItem::for_current_exe(label).map_err(SettingsError::LoginItem)?;
        self.set_launch_at_login_with(value, &li)
    }

    pub fn set_launch_at_login_with(&self, value: &Value, li: &crate::autostart::LoginItem) -> Result<Value> {
        let key = crate::autostart::SETTING_KEY;
        let def = registry::get(key).expect("registered");
        let v = (def.validate)(value).map_err(|why| SettingsError::Invalid(format!("{key} {why}")))?;
        let on = v.as_bool().unwrap_or(false);
        li.apply(on, true).map_err(SettingsError::LoginItem)?;
        self.set(key, &v).inspect_err(|_| {
            // Storing failed: put the system back so it keeps matching the stored value.
            if let Err(e) = li.apply(self.launch_at_login(), true) {
                log::warn!("launch at login: rollback failed: {e}");
            }
        })
    }

    // ── identities and From rules (SET-1) ─────────────────────────────

    /// Add an alias identity (`id` None) or rename an existing one. `signature_html` (older
    /// callers, settings.json before version 3): also make that HTML (saved in the library)
    /// the identity's signature for new emails and replies.
    pub fn identity_save(&self, id: Option<&str>, account_id: &str, email: &str, name: &str, signature_html: Option<&str>) -> Result<Identity> {
        let name = name.trim();
        if name.len() > 200 {
            return Err(SettingsError::Invalid("Name is too long".into()));
        }
        if signature_html.is_some_and(|s| s.len() > MAX_SIGNATURE) {
            return Err(SettingsError::Invalid("Signature is too long (100 KB max)".into()));
        }
        let sig = signature_html.map(clean_signature);
        let out = match id {
            Some(id) => match &sig {
                Some(sig) => self.appdb.identity_update(id, name, sig)?,
                None => self.appdb.identity_rename(id, name)?,
            },
            None => {
                let email = registry::normalize_sender(email)
                    .filter(|e| e.contains('@'))
                    .ok_or_else(|| SettingsError::Invalid(format!("“{email}” is not an email address")))?;
                let existing = self.appdb.identity_list(Some(account_id))?;
                if existing.is_empty() {
                    return Err(SettingsError::NotFound(format!("No account {account_id}")));
                }
                if existing.iter().any(|i| i.email.eq_ignore_ascii_case(&email)) {
                    return Err(SettingsError::Invalid(format!("{email} is already an identity of this account")));
                }
                self.appdb.identity_add(NewIdentity {
                    account_id: account_id.into(),
                    email,
                    name: name.into(),
                    signature_html: sig.unwrap_or_default(),
                    is_default: false,
                })?
            }
        };
        self.export_logged();
        Ok(out)
    }

    /// An identity's default signatures: `signature_id` for new emails (None = none),
    /// `reply` = `same` | `none` | a library id for replies and forwards. `keep_new`: change
    /// only the reply choice (`signature_id` ignored), so "never chosen" stays as it is.
    pub fn identity_set_signatures(&self, id: &str, signature_id: Option<&str>, reply: &str, keep_new: bool) -> Result<Identity> {
        let new = match signature_id {
            None | Some("") => SigChoice::None,
            Some(s) => SigChoice::Entry(s.into()),
        };
        let out = self.appdb.identity_set_signatures(id, (!keep_new).then_some(&new), &reply_choice(reply)).map_err(|e| match e {
            crate::appdb::AppDbError::NotFound { kind, id } => SettingsError::NotFound(format!("No {kind} {id}")),
            e => e.into(),
        })?;
        self.export_logged();
        Ok(out)
    }

    // ── signature library ─────────────────────────────────────────────

    pub fn signatures(&self) -> Result<Vec<Signature>> {
        Ok(self.appdb.signature_list()?)
    }

    fn signature_name(name: &str) -> Result<String> {
        let n = name.trim();
        if n.chars().count() > 200 {
            return Err(SettingsError::Invalid("Name is too long".into()));
        }
        Ok(if n.is_empty() { "Untitled signature".into() } else { n.into() })
    }

    /// Create (`id` None) or edit a saved signature. `html` None keeps the HTML (rename).
    pub fn signature_save(&self, id: Option<&str>, name: Option<&str>, html: Option<&str>) -> Result<Signature> {
        if html.is_some_and(|h| h.len() > MAX_SIGNATURE) {
            return Err(SettingsError::Invalid("Signature is too long (100 KB max)".into()));
        }
        let html = html.map(clean_signature);
        let name = name.map(Self::signature_name).transpose()?;
        let out = match id {
            Some(id) => self
                .appdb
                .signature_update(id, name.as_deref(), html.as_deref())
                .map_err(|_| SettingsError::NotFound(format!("No signature {id}")))?,
            None => self.appdb.signature_add(
                name.as_deref().unwrap_or("Untitled signature"),
                html.as_deref().unwrap_or(""),
                SOURCE_MANUAL,
            )?,
        };
        self.export_logged();
        Ok(out)
    }

    /// A manual copy named “<name> copy”.
    pub fn signature_duplicate(&self, id: &str) -> Result<Signature> {
        let cur = self.appdb.signature_get(id).map_err(|_| SettingsError::NotFound(format!("No signature {id}")))?;
        let name: String = format!("{} copy", cur.name).chars().take(200).collect();
        let out = self.appdb.signature_add(&name, &cur.html, SOURCE_MANUAL)?;
        self.export_logged();
        Ok(out)
    }

    /// Delete; identities using it fall back to none. Returns those identities' ids.
    pub fn signature_delete(&self, id: &str) -> Result<Vec<String>> {
        let users = self.appdb.signature_delete(id).map_err(|e| match e {
            crate::appdb::AppDbError::NotFound { .. } => SettingsError::NotFound(format!("No signature {id}")),
            e => e.into(),
        })?;
        self.export_logged();
        Ok(users)
    }

    /// Delete an alias. An account's own address can't be deleted (remove the account instead).
    pub fn identity_delete(&self, id: &str, account_emails: &[String]) -> Result<()> {
        let cur = self.appdb.identity_get(id).map_err(|_| SettingsError::NotFound(format!("No identity {id}")))?;
        if account_emails.iter().any(|e| e.eq_ignore_ascii_case(&cur.email)) {
            return Err(SettingsError::Invalid("An account's own address can't be removed; remove the account instead".into()));
        }
        self.appdb.identity_delete(id)?;
        if self.appdb.setting_get::<String>("compose.defaultIdentityId")?.as_deref() == Some(id) {
            self.appdb.setting_delete("compose.defaultIdentityId")?;
        }
        self.export_logged();
        Ok(())
    }

    /// Global default (setting `compose.defaultIdentityId`) and that account's default.
    pub fn identity_set_default(&self, id: &str) -> Result<()> {
        self.appdb.identity_set_default(id).map_err(|_| SettingsError::NotFound(format!("No identity {id}")))?;
        self.set("compose.defaultIdentityId", &json!(id))?;
        Ok(())
    }

    pub fn from_rules(&self) -> Result<Vec<FromRuleView>> {
        Ok(self
            .appdb
            .from_rule_list()?
            .into_iter()
            .map(|r| FromRuleView { domain: r.domain, identity_id: r.identity_id })
            .collect())
    }

    pub fn from_rule_set(&self, domain: &str, identity_id: &str) -> Result<FromRuleView> {
        let d = registry::normalize_domain(domain)
            .ok_or_else(|| SettingsError::Invalid(format!("“{domain}” is not a domain")))?;
        self.appdb.identity_get(identity_id).map_err(|_| SettingsError::NotFound(format!("No identity {identity_id}")))?;
        let r = self.appdb.from_rule_set(&d, identity_id)?;
        self.export_logged();
        Ok(FromRuleView { domain: r.domain, identity_id: r.identity_id })
    }

    pub fn from_rule_remove(&self, domain: &str) -> Result<bool> {
        let d = registry::normalize_domain(domain).unwrap_or_else(|| domain.trim().to_ascii_lowercase());
        let r = self.appdb.from_rule_remove(&d)?;
        self.export_logged();
        Ok(r)
    }

    // ── the file (SET-5) ──────────────────────────────────────────────

    pub fn render_file(&self) -> Result<String> {
        let snap = self.snapshot()?;
        let ids = self.appdb.identity_list(None)?;
        let email_of = |id: &str| ids.iter().find(|i| i.id == id).map(|i| i.email.clone());
        let docs: Map<String, Value> = registry::KEYS.iter().map(|k| (k.key.to_string(), json!(k.doc))).collect();
        let file = json!({
            "$comment": "Peregrine settings. Rewritten by the app on every change; edits made here are \
                         applied at the next launch (invalid values are ignored with a warning). \
                         No secrets are stored here: account tokens and the AI keys (OpenRouter, Claude API) stay in the Keychain. \
                         Keys: docs/m1-design.md \"M6 Settings\".",
            "version": FILE_VERSION,
            "settings": snap.values,
            "signatures": self.appdb.signature_list()?.into_iter().map(|s| FileSignature {
                id: s.id,
                name: s.name,
                html: s.html,
                source: s.source,
            }).collect::<Vec<_>>(),
            "identities": ids.iter().map(|i| FileIdentity {
                account_id: i.account_id.clone(),
                email: i.email.clone(),
                name: i.name.clone(),
                signature_html: None,
                signature: match (&i.signature_id, i.signature_chosen) {
                    (Some(id), _) => Some(id.clone()),
                    (None, true) => Some("none".into()),
                    (None, false) => None,
                },
                reply_signature: reply_word(i),
            }).collect::<Vec<_>>(),
            "fromRules": self.appdb.from_rule_list()?.into_iter().filter_map(|r| Some(FileFromRule {
                identity: email_of(&r.identity_id)?,
                domain: r.domain,
            })).collect::<Vec<_>>(),
            "$keys": docs,
        });
        let mut s = serde_json::to_string_pretty(&file).expect("json");
        s.push('\n');
        Ok(s)
    }

    /// Write the mirror atomically (tmp + rename). Skips the write when nothing changed.
    pub fn export(&self) -> Result<()> {
        let _g = self.write_lock.lock();
        let text = self.render_file()?;
        if std::fs::read_to_string(&self.path).ok().as_deref() == Some(text.as_str()) {
            return Ok(());
        }
        if let Some(dir) = self.path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let tmp = self.path.with_extension("json.tmp");
        std::fs::write(&tmp, &text)?;
        std::fs::rename(&tmp, &self.path)?;
        Ok(())
    }

    fn export_logged(&self) {
        if let Err(e) = self.export() {
            log::warn!("settings: could not write {}: {e}", self.path.display());
        }
    }

    /// Apply `settings.json` to the app DB. Returns warnings (one per ignored entry).
    pub fn import_file(&self) -> Vec<String> {
        let text = match std::fs::read_to_string(&self.path) {
            Ok(t) => t,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Vec::new(),
            Err(e) => return vec![format!("could not read the file: {e}")],
        };
        let root: Value = match serde_json::from_str(&text) {
            Ok(v) => v,
            Err(e) => return vec![format!("not valid JSON ({e}); nothing imported, the file will be rewritten")],
        };
        self.import_value(&root)
    }

    pub fn import_value(&self, root: &Value) -> Vec<String> {
        let mut warn = Vec::new();
        let Some(obj) = root.as_object() else {
            return vec!["the file is not a JSON object; nothing imported".into()];
        };
        let file_version = obj.get("version").and_then(Value::as_u64);
        if let Some(v) = file_version
            && v > FILE_VERSION as u64
        {
            warn.push(format!("written by a newer Peregrine (version {v}); reading what this build knows"));
        }

        if let Some(settings) = obj.get("settings") {
            match settings.as_object() {
                None => warn.push("\"settings\" must be an object".into()),
                Some(map) => {
                    for (k, v) in map {
                        let Some(def) = registry::get(k) else {
                            warn.push(format!("unknown setting “{k}” ignored"));
                            continue;
                        };
                        match (def.validate)(v) {
                            Err(why) => warn.push(format!("{k} {why}; kept the current value")),
                            Ok(nv) => {
                                let cur = self.appdb.setting_get::<Value>(k).ok().flatten();
                                // One-shot migration: a mirror written before a default changed
                                // still says the old default for keys never set; that is not a
                                // choice. A file written by this build (or hand-written without
                                // a version) is imported like any other.
                                let old_default = registry::former_default(k)
                                    .filter(|(before, _)| file_version.is_some_and(|v| v < *before as u64))
                                    .map(|(_, v)| v);
                                let unchanged = cur.as_ref() == Some(&nv)
                                    || (cur.is_none() && (nv == (def.default)() || old_default.as_ref() == Some(&nv)));
                                if unchanged {
                                    continue;
                                }
                                if let Err(e) = self.set(k, &nv) {
                                    warn.push(format!("{k}: {e}; kept the current value"));
                                }
                            }
                        }
                    }
                }
            }
        }

        if let Some(list) = obj.get("signatures") {
            match serde_json::from_value::<Vec<FileSignature>>(list.clone()) {
                Err(e) => warn.push(format!("\"signatures\" ignored: {e}")),
                Ok(list) => {
                    for fs in list {
                        if let Err(w) = self.import_signature(&fs) {
                            warn.push(w);
                        }
                    }
                }
            }
        }

        if let Some(list) = obj.get("identities") {
            match serde_json::from_value::<Vec<FileIdentity>>(list.clone()) {
                Err(e) => warn.push(format!("\"identities\" ignored: {e}")),
                Ok(list) => {
                    for fi in list {
                        if let Err(w) = self.import_identity(&fi) {
                            warn.push(w);
                        }
                    }
                }
            }
        }

        if let Some(list) = obj.get("fromRules") {
            match serde_json::from_value::<Vec<FileFromRule>>(list.clone()) {
                Err(e) => warn.push(format!("\"fromRules\" ignored: {e}")),
                Ok(list) => self.import_rules(&list, &mut warn),
            }
        }
        warn
    }

    /// Add or update one saved signature (entries missing from the file are kept).
    fn import_signature(&self, fs: &FileSignature) -> std::result::Result<(), String> {
        if fs.html.len() > MAX_SIGNATURE {
            return Err(format!("signature “{}” ignored: over 100 KB", fs.name));
        }
        let html = clean_signature(&fs.html);
        let name = Self::signature_name(&fs.name).map_err(|e| format!("signature “{}” ignored: {e}", fs.name))?;
        match self.appdb.signature_get(&fs.id) {
            Ok(cur) if cur.name == name && cur.html == html && cur.source == fs.source => Ok(()),
            Ok(cur) => {
                if cur.name != name || cur.html != html {
                    self.appdb.signature_update(&fs.id, Some(&name), Some(&html)).map_err(|e| format!("signature “{name}”: {e}"))?;
                }
                if cur.source != fs.source {
                    self.appdb.signature_set_source(&fs.id, &fs.source, None).map_err(|e| format!("signature “{name}”: {e}"))?;
                }
                Ok(())
            }
            Err(_) if fs.id.trim().is_empty() => Err(format!("signature “{name}” ignored: no id")),
            Err(_) => self
                .appdb
                .signature_insert(&fs.id, &name, &html, &fs.source)
                .map(|_| ())
                .map_err(|e| format!("signature “{name}” ignored: {e}")),
        }
    }

    fn import_identity(&self, fi: &FileIdentity) -> std::result::Result<(), String> {
        let existing = self.appdb.identity_list(Some(&fi.account_id)).map_err(|e| e.to_string())?;
        if existing.is_empty() {
            return Err(format!("identity {} ignored: no account {}", fi.email, fi.account_id));
        }
        let cur = match existing.iter().find(|i| i.email.eq_ignore_ascii_case(fi.email.trim())) {
            Some(cur) => cur.clone(),
            None => self
                .identity_save(None, &fi.account_id, &fi.email, &fi.name, fi.signature_html.as_deref())
                .map_err(|e| format!("identity {} ignored: {e}", fi.email))?,
        };
        if cur.name != fi.name.trim() {
            self.appdb.identity_rename(&cur.id, fi.name.trim()).map_err(|e| format!("identity {}: {e}", fi.email))?;
        }
        // Before version 3 the identity carried its signature HTML.
        if let Some(html) = &fi.signature_html {
            let sig = clean_signature(html);
            if cur.signature_html != sig || cur.reply_signature_html != sig {
                self.appdb
                    .identity_update(&cur.id, fi.name.trim(), &sig)
                    .map_err(|e| format!("identity {}: {e}", fi.email))?;
            }
            return Ok(());
        }
        let new = match fi.signature.as_deref() {
            None => None, // never chosen
            Some("" | "none") => Some(SigChoice::None),
            Some(id) => Some(SigChoice::Entry(id.into())),
        };
        let cur_new = match (&cur.signature_id, cur.signature_chosen) {
            (Some(id), _) => Some(SigChoice::Entry(id.clone())),
            (None, true) => Some(SigChoice::None),
            (None, false) => None,
        };
        if new == cur_new && fi.reply_signature == reply_word(&cur) {
            return Ok(());
        }
        // Unset in the file and here: leave it unset (a Gmail import may still fill it).
        if new.is_none() && cur_new.is_none() && fi.reply_signature == "same" {
            return Ok(());
        }
        // Null in the file: never chosen; only the reply choice is applied.
        self.appdb
            .identity_set_signatures(&cur.id, new.as_ref(), &reply_choice(&fi.reply_signature))
            .map(|_| ())
            .map_err(|e| format!("identity {}: signature not applied: {e}", fi.email))
    }

    /// The file's list replaces the stored rules; invalid entries are skipped (and an
    /// existing rule for that domain is kept).
    fn import_rules(&self, list: &[FileFromRule], warn: &mut Vec<String>) {
        let Ok(ids) = self.appdb.identity_list(None) else { return };
        let Ok(current) = self.appdb.from_rule_list() else { return };
        let mut keep: Vec<String> = Vec::new();
        for r in list {
            let Some(d) = registry::normalize_domain(&r.domain) else {
                warn.push(format!("From rule “{}” ignored: not a domain", r.domain));
                if let Some(c) = current.iter().find(|c| c.domain.eq_ignore_ascii_case(r.domain.trim())) {
                    keep.push(c.domain.clone());
                }
                continue;
            };
            let Some(ident) = ids.iter().find(|i| i.email.eq_ignore_ascii_case(r.identity.trim())) else {
                warn.push(format!("From rule {d} ignored: no identity {}", r.identity));
                keep.push(d);
                continue;
            };
            keep.push(d.clone());
            if !current.iter().any(|c| c.domain == d && c.identity_id == ident.id)
                && let Err(e) = self.appdb.from_rule_set(&d, &ident.id)
            {
                warn.push(format!("From rule {d}: {e}"));
            }
        }
        for c in current {
            if !keep.contains(&c.domain) {
                let _ = self.appdb.from_rule_remove(&c.domain);
            }
        }
    }
}

thread_local! {
    static SIG_POLICY: ammonia::Builder<'static> = {
        let mut b = ammonia::Builder::default();
        b.add_generic_attributes(["style", "align", "dir"])
            .add_tag_attributes("img", ["src", "alt", "width", "height"])
            .add_tag_attributes("font", ["color", "face", "size"])
            .add_tags(["font"])
            .add_url_schemes(["data"])
            .attribute_filter(|element, attribute, value| {
                // data: URLs only as embedded raster images (CMP-6: they become cid: inline
                // parts when the signature lands in a draft); never in links or elsewhere.
                // Decided on the value as a URL parser reads it (leading controls/space
                // dropped, tab/CR/LF removed anywhere), so `da&#9;ta:` or `&#1;data:` can't
                // slip a non-image data: URL past the check.
                let n = url_normalised(value);
                if n.get(..5).is_some_and(|p| p.eq_ignore_ascii_case("data:")) {
                    return if element == "img" && attribute == "src" { inline_image(&n).map(Into::into) } else { None };
                }
                Some(value.into())
            })
            .link_rel(Some("noopener noreferrer"));
        b
    };
}

/// An attribute URL as the WHATWG URL parser sees it: leading C0 controls and spaces
/// stripped, ASCII tab / LF / CR removed anywhere.
fn url_normalised(v: &str) -> String {
    v.trim_start_matches(|c: char| c <= ' ').chars().filter(|c| !matches!(c, '\t' | '\n' | '\r')).collect()
}

/// `data:image/(png|jpeg|gif|webp);base64,…` (already `url_normalised`) → the same image in
/// the canonical form `compose::inline::extract` turns into a cid: part
/// (`data:image/<type>;base64,<payload without whitespace>`); anything else → None.
fn inline_image(v: &str) -> Option<String> {
    let comma = v.find(',')?;
    let (head, payload) = (v[..comma].to_ascii_lowercase(), &v[comma + 1..]);
    let ty = head.strip_prefix("data:image/")?.strip_suffix(";base64")?;
    let ty = match ty {
        "png" | "jpeg" | "gif" | "webp" => ty,
        "jpg" => "jpeg",
        _ => return None,
    };
    let payload: String = payload.chars().filter(|c| !c.is_ascii_whitespace()).collect();
    if payload.is_empty() || !payload.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'=')) {
        return None;
    }
    Some(format!("data:image/{ty};base64,{payload}"))
}

/// Signatures go out in mail: scripts, handlers, frames and `javascript:` URLs are removed;
/// inline styles, links and images stay (hosted images as their URL, pasted ones as
/// `data:image/...;base64` sources).
pub fn clean_signature(html: &str) -> String {
    if html.trim().is_empty() {
        return String::new();
    }
    SIG_POLICY.with(|p| p.clean(html).to_string()).trim().to_string()
}

/// ACC-6: after the account's identities are deleted, drop the settings that name it (its
/// `ai.accountEnabled` and `ai.styleProfiles` entries; `compose.defaultIdentityId` when that identity is gone) and
/// rewrite `settings.json` so it no longer lists its identities.
impl crate::accounts::purge::AccountDataOwner for Settings {
    fn account_removed(&self, account_id: &str) {
        let r = (|| -> Result<()> {
            for key in ["ai.accountEnabled", crate::ai::S_STYLE_PROFILES] {
                if let Some(mut m) = self.appdb.setting_get::<Map<String, Value>>(key)?
                    && m.remove(account_id).is_some()
                {
                    self.appdb.setting_set(key, &m)?;
                }
            }
            // Gmail signature import bookkeeping (not a user setting).
            self.appdb.setting_delete(&crate::gmailsig::state_key(account_id))?;
            if let Some(id) = self.appdb.setting_get::<String>("compose.defaultIdentityId")?
                && self.appdb.identity_get(&id).is_err()
            {
                self.appdb.setting_delete("compose.defaultIdentityId")?;
            }
            Ok(())
        })();
        if let Err(e) = r {
            log::warn!("settings: entries of removed account {account_id} not cleared: {e}");
        }
        self.export_logged();
    }
}
