//! Native macOS integration: the menu bar, the Dock menu, the window's close / reopen
//! behaviour, `mailto:` and `peregrine://` URLs, the global "New Email" hotkey, the default mail
//! app, and notification actions. (The menu-bar icon and Dock badge live in `tray`.)
//!
//! Everything that should happen in the UI arrives there as an [`Intent`] on `native:intent`:
//! run a keymap command (the same handler its shortcut runs), open a composer, open a
//! conversation, search. Intents raised before the UI is listening (a `mailto:` link that
//! launched the app) wait until the UI calls `native_ready`.

pub mod dock;
pub mod hotkey;
pub mod mailapp;
pub mod menu;
pub mod notify;
pub mod urls;
pub mod window;

use parking_lot::Mutex;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, Runtime, State, Wry};

use crate::types::{CmdError, CmdResult};
pub use window::show_main;

pub const EVENT_INTENT: &str = "native:intent";
/// Peregrine Help (README, native features section).
pub const HELP_URL: &str = "https://github.com/avikhemka/PeregrineMail#readme";

/// Something the UI should do.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Intent {
    /// Run a keymap command by id ("compose.reply"), or "edit.find" (whatever ⌘F runs).
    Command { id: String },
    /// Open a composer with these fields (nothing is sent).
    Compose(urls::ComposeFields),
    OpenThread { thread_id: String },
    /// Reply to a conversation (notification action).
    Reply { thread_id: String },
    Search { q: String },
}

impl Intent {
    /// For logs (never the addresses, text or ids).
    pub fn kind(&self) -> &'static str {
        match self {
            Intent::Command { .. } => "command",
            Intent::Compose(_) => "compose",
            Intent::OpenThread { .. } => "openThread",
            Intent::Reply { .. } => "reply",
            Intent::Search { .. } => "search",
        }
    }
}

impl From<urls::UrlIntent> for Intent {
    fn from(u: urls::UrlIntent) -> Self {
        match u {
            urls::UrlIntent::Compose(f) => Intent::Compose(f),
            urls::UrlIntent::OpenThread(thread_id) => Intent::OpenThread { thread_id },
            urls::UrlIntent::Search(q) => Intent::Search { q },
        }
    }
}

pub struct Native {
    /// Some while the UI is not listening yet: intents wait here.
    pending: Mutex<Option<Vec<Intent>>>,
    menu: Mutex<Option<menu::Handles<Wry>>>,
}

impl Default for Native {
    fn default() -> Self {
        Self { pending: Mutex::new(Some(Vec::new())), menu: Mutex::new(None) }
    }
}

impl Native {
    /// Queue `intent` until the UI is ready, or hand it back to emit now.
    fn route(&self, intent: Intent) -> Option<Intent> {
        match self.pending.lock().as_mut() {
            Some(q) => {
                // A burst of links before launch finishes: keep the newest few.
                if q.len() >= 16 {
                    q.remove(0);
                }
                q.push(intent);
                None
            }
            None => Some(intent),
        }
    }

    /// The UI is listening: everything queued so far, and later intents are emitted directly.
    fn ready(&self) -> Vec<Intent> {
        self.pending.lock().take().unwrap_or_default()
    }
}

/// Bring the window forward and hand `intent` to the UI.
pub fn deliver<R: Runtime>(app: &AppHandle<R>, intent: Intent) {
    log::info!("native: intent {}", intent.kind());
    show_main(app);
    let Some(native) = app.try_state::<Native>() else { return };
    if let Some(intent) = native.route(intent)
        && let Err(e) = app.emit(EVENT_INTENT, intent)
    {
        log::warn!("native: emit intent: {e}");
    }
}

/// URLs macOS opened the app with (`RunEvent::Opened`).
pub fn open_urls<R: Runtime>(app: &AppHandle<R>, urls: &[url::Url]) {
    for u in urls {
        match urls::parse(u.as_str()) {
            Some(i) => deliver(app, i.into()),
            None => log::info!("native: ignored a {} URL that is not understood", u.scheme()),
        }
    }
    if urls.is_empty() {
        show_main(app);
    }
}

/// "Check Mail Now": wake every engine and re-run the scheduler (as after a system wake).
pub fn check_mail<R: Runtime>(app: &AppHandle<R>) {
    if crate::paths::engines_disabled() {
        return;
    }
    if let Some(s) = app.try_state::<crate::state::AppState>() {
        s.engine.wake_all();
    }
    if let Some(c) = app.try_state::<std::sync::Arc<crate::compose::Compose>>() {
        c.kick();
    }
}

fn help<R: Runtime>(app: &AppHandle<R>) {
    use tauri_plugin_opener::OpenerExt;
    let app = app.clone();
    std::thread::spawn(move || {
        if let Err(e) = app.opener().open_url(HELP_URL, None::<&str>) {
            log::warn!("native: open help: {e}");
        }
    });
}

/// Menu bar, Dock menu and global hotkey wiring. Call from `setup`, on the main thread.
pub fn init(app: &AppHandle<Wry>) {
    app.manage(Native::default());
    match menu::install(app) {
        Ok(h) => *app.state::<Native>().menu.lock() = Some(h),
        Err(e) => log::warn!("native: menu bar: {e}"),
    }
    app.on_menu_event(|app, e| {
        let id = e.id().as_ref();
        if menu::action_for(id) == Some(menu::MenuAction::RequestQuit) {
            // Not a direct terminate: `exit` raises ExitRequested, where the R10 warning is decided.
            app.exit(0);
        } else if let Some(cmd) = id.strip_prefix(menu::CMD_PREFIX) {
            deliver(app, Intent::Command { id: cmd.to_string() });
        } else if let Some(act) = id.strip_prefix(menu::ACT_PREFIX) {
            match act {
                "mail.check" => check_mail(app),
                "edit.find" => deliver(app, Intent::Command { id: "edit.find".into() }),
                "help.docs" => help(app),
                other => log::debug!("native: unknown menu action {other}"),
            }
        }
    });
    {
        let handle = app.clone();
        dock::install(move |a| match a {
            dock::DockAction::NewEmail => deliver(&handle, Intent::Command { id: "compose.new".into() }),
            dock::DockAction::OpenInbox => deliver(&handle, Intent::Command { id: "go.inbox".into() }),
            // A background action: syncs without raising the window.
            dock::DockAction::CheckMail => check_mail(&handle),
        });
    }
    window::install(app);
    #[cfg(debug_assertions)]
    window::selftest(app);
    // Global "New Email" hotkey: only when the setting holds a chord (off by default).
    let chord = app
        .try_state::<std::sync::Arc<crate::settings::Settings>>()
        .and_then(|s| s.get_value(hotkey::SETTING_KEY))
        .and_then(|v| hotkey::validate(&v).ok().flatten());
    if let Some(c) = chord {
        // Off the main thread: registering waits for the main thread.
        let handle = app.clone();
        std::thread::spawn(move || {
            if let Err(e) = hotkey::apply(&handle, Some(&c)) {
                log::warn!("native: new-email hotkey {c}: {e}");
            }
        });
    }
}

/// The global-shortcut plugin's handler.
pub fn on_global_shortcut<R: Runtime>(app: &AppHandle<R>, s: &tauri_plugin_global_shortcut::Shortcut, pressed: bool) {
    if pressed && hotkey::is_new_email(s) {
        deliver(app, Intent::Command { id: "compose.new".into() });
    }
}

// ── commands ─────────────────────────────────────────────────────────

/// The UI is listening for `native:intent`: returns what arrived before (e.g. the mailto: link
/// that launched the app).
#[tauri::command]
pub fn native_ready(native: State<'_, Native>) -> Vec<Intent> {
    native.ready()
}

/// Which menu commands are live and their current keys (sent by the UI when they change).
#[tauri::command]
pub fn native_menu_state(native: State<'_, Native>, state: menu::MenuState) {
    if let Some(h) = native.menu.lock().as_ref() {
        h.apply(&state);
    }
}

#[tauri::command]
pub async fn native_mail_app_status(app: AppHandle) -> CmdResult<mailapp::MailAppStatus> {
    let id = app.config().identifier.clone();
    tauri::async_runtime::spawn_blocking(move || mailapp::status(&id)).await.map_err(|e| CmdError::new("internal", e.to_string()))
}

/// Make Peregrine the default mail app (only ever on the user's click in Settings).
#[tauri::command]
pub async fn native_mail_app_make_default(app: AppHandle) -> CmdResult<mailapp::MailAppStatus> {
    let id = app.config().identifier.clone();
    tauri::async_runtime::spawn_blocking(move || mailapp::make_default(&id))
        .await
        .map_err(|e| CmdError::new("internal", e.to_string()))?
        .map_err(|e| CmdError::new("mail-app", e))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn intents_wait_for_the_ui_then_flow() {
        let n = Native::default();
        let a = Intent::Command { id: "compose.new".into() };
        let b = Intent::OpenThread { thread_id: "t1".into() };
        assert_eq!(n.route(a.clone()), None);
        assert_eq!(n.route(b.clone()), None);
        assert_eq!(n.ready(), vec![a.clone(), b]);
        // Ready: emitted directly, nothing queued; a second ready (webview reload) is empty.
        assert_eq!(n.route(a.clone()), Some(a));
        assert!(n.ready().is_empty());
    }

    #[test]
    fn queue_keeps_the_newest() {
        let n = Native::default();
        for i in 0..20 {
            n.route(Intent::Search { q: format!("q{i}") });
        }
        let got = n.ready();
        assert_eq!(got.len(), 16);
        assert_eq!(got[0], Intent::Search { q: "q4".into() });
    }

    #[test]
    fn intent_json_matches_the_ui() {
        let j = |i: Intent| serde_json::to_value(i).unwrap();
        assert_eq!(j(Intent::Command { id: "x".into() }), serde_json::json!({"kind": "command", "id": "x"}));
        assert_eq!(j(Intent::OpenThread { thread_id: "t".into() }), serde_json::json!({"kind": "openThread", "threadId": "t"}));
        assert_eq!(j(Intent::Reply { thread_id: "t".into() }), serde_json::json!({"kind": "reply", "threadId": "t"}));
        let c = j(Intent::Compose(urls::ComposeFields { to: vec!["a@b.co".into()], subject: Some("Hi".into()), ..Default::default() }));
        assert_eq!(c, serde_json::json!({"kind": "compose", "to": ["a@b.co"], "cc": [], "bcc": [], "subject": "Hi", "body": null}));
    }
}
