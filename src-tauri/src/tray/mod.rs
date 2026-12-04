//! Menu-bar helper (PRD SND-4) and Dock badge (NAV-7).
//!
//! - A tray icon with "Open Peregrine", the number of scheduled sends, and "Quit Peregrine".
//! - Closing the main window hides it; the process (engines, compose/snooze scheduler) keeps
//!   running. Quit (tray, app menu or Cmd+Q) really exits; `RunEvent::Exit` stops the engines.
//! - Dock badge (NAV-7) = unread conversations in the splits chosen for notifications
//!   (`notify.splits`; "inbox" = the whole inbox), none when notifications are off. Refreshed on
//!   `mail:changed`, on `settings:changed` for the notify keys and on `splits:changed`.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Listener, Manager, Runtime, Window, WindowEvent};

use crate::appdb::{AppDb, OutboxState};
use crate::db::Db;

pub const MAIN_WINDOW: &str = "main";
static QUITTING: AtomicBool = AtomicBool::new(false);
static BADGE_PENDING: AtomicBool = AtomicBool::new(false);

/// The app is exiting for real (window close must not be intercepted any more).
pub fn set_quitting() {
    QUITTING.store(true, Ordering::SeqCst);
}

/// A quit was stopped (R10 quit warning): window closes hide again.
pub fn clear_quitting() {
    QUITTING.store(false, Ordering::SeqCst);
}

/// `Builder::on_window_event`: closing the main window hides it instead of quitting.
pub fn on_window_event<R: Runtime>(w: &Window<R>, e: &WindowEvent) {
    if let WindowEvent::CloseRequested { api, .. } = e
        && w.label() == MAIN_WINDOW
        && !QUITTING.load(Ordering::SeqCst)
    {
        api.prevent_close();
        if let Err(err) = w.hide() {
            log::warn!("tray: hide main window: {err}");
        }
    }
}

pub fn show_main<R: Runtime>(app: &AppHandle<R>) {
    if let Some(w) = app.get_webview_window(MAIN_WINDOW) {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

/// Label of the count item: scheduled sends, including ones held as late (SND-5).
pub fn scheduled_label(n: usize, late: usize) -> String {
    let base = match n {
        0 => "No scheduled sends".to_string(),
        1 => "1 scheduled send".to_string(),
        n => format!("{n} scheduled sends"),
    };
    if late > 0 { format!("{base} ({late} waiting for you)") } else { base }
}

fn scheduled_counts(appdb: &AppDb) -> (usize, usize) {
    match appdb.outbox_list(&[OutboxState::Scheduled]) {
        Ok(rows) => (rows.len(), rows.iter().filter(|r| r.send_at.is_none()).count()),
        Err(e) => {
            log::warn!("tray: outbox count: {e}");
            (0, 0)
        }
    }
}

/// Unread inbox threads across accounts (ThreadCounts of every inbox-role category).
pub fn unread_inbox(mail: &Db) -> i64 {
    mail.with_conn(|c| {
        Ok(c.prepare_cached(
            "SELECT IFNULL(SUM(unread), 0) FROM ThreadCounts WHERE categoryId IN
               (SELECT id FROM Folder WHERE role = 'inbox' UNION ALL SELECT id FROM Label WHERE role = 'inbox')",
        )?
        .query_row([], |r| r.get::<_, i64>(0))?)
    })
    .ok()
    .flatten()
    .unwrap_or(0)
}

/// Emitted by `settings_set` (payload: the key) and by split edits (`splits:changed`).
pub const EVENT_SETTINGS_CHANGED: &str = "settings:changed";
pub const EVENT_SPLITS_CHANGED: &str = "splits:changed";

/// NAV-7 badge number. `inbox_unread` is only consulted when "inbox" is chosen; otherwise the
/// unread counts of the chosen splits are summed (splits partition the inbox, SPL-3).
pub fn badge_count(enabled: bool, wanted: &[String], inbox_unread: impl FnOnce() -> i64, splits: &[crate::splits::SplitSummary]) -> i64 {
    if !enabled || wanted.iter().all(|w| w.trim().is_empty()) {
        return 0;
    }
    if wanted.iter().any(|w| w.trim().eq_ignore_ascii_case("inbox")) {
        return inbox_unread();
    }
    splits
        .iter()
        .filter(|s| crate::reading::notify::split_selected(Some((&s.id, &s.name)), true, wanted))
        .map(|s| s.unread as i64)
        .sum()
}

/// What the Dock shows now.
pub struct Badge {
    pub appdb: Arc<AppDb>,
    pub mail: Arc<Db>,
    pub splits: Arc<crate::splits::SplitEngine>,
}

impl Badge {
    pub fn count(&self) -> i64 {
        use crate::reading::{KEY_NOTIFY_ENABLED, KEY_NOTIFY_SPLITS, default_notify_splits};
        let enabled = self.appdb.setting_get::<bool>(KEY_NOTIFY_ENABLED).ok().flatten().unwrap_or(true);
        let wanted: Vec<String> =
            self.appdb.setting_get(KEY_NOTIFY_SPLITS).ok().flatten().unwrap_or_else(default_notify_splits);
        let needs_splits = enabled && !wanted.iter().any(|w| w.trim().eq_ignore_ascii_case("inbox"));
        let splits = if needs_splits {
            self.splits.list(&self.mail).unwrap_or_else(|e| {
                log::debug!("tray: badge splits: {e}");
                Vec::new()
            })
        } else {
            Vec::new()
        };
        badge_count(enabled, &wanted, || unread_inbox(&self.mail), &splits)
    }
}

fn set_badge<R: Runtime>(app: &AppHandle<R>, badge: &Badge) {
    let n = badge.count();
    if let Some(w) = app.get_webview_window(MAIN_WINDOW)
        && let Err(e) = w.set_badge_count((n > 0).then_some(n))
    {
        log::debug!("tray: badge: {e}");
    }
}

pub fn init(app: &AppHandle, appdb: Arc<AppDb>, mail: Arc<Db>, splits: Arc<crate::splits::SplitEngine>) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "Open Peregrine", true, None::<&str>)?;
    let (n, late) = scheduled_counts(&appdb);
    let count = MenuItem::with_id(app, "scheduled", scheduled_label(n, late), true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit Peregrine", true, Some("CmdOrCtrl+Q"))?;
    let menu = Menu::with_items(app, &[&open, &count, &PredefinedMenuItem::separator(app)?, &quit])?;

    let mut b = TrayIconBuilder::with_id("peregrine")
        .tooltip("Peregrine")
        .menu(&menu)
        .show_menu_on_left_click(true)
        .on_menu_event(|app, e| match e.id().as_ref() {
            // The count item opens the app too (the Scheduled view lives there).
            "open" | "scheduled" => show_main(app),
            "quit" => {
                set_quitting();
                app.exit(0);
            }
            _ => {}
        });
    // The Peregrine mark as a macOS template image: monochrome, so the menu bar tints it for
    // light, dark and the selected state. 44 px tall for Retina (shown at 22 pt).
    match tauri::image::Image::from_bytes(include_bytes!("../../icons/tray-template@2x.png")) {
        Ok(icon) => b = b.icon(icon).icon_as_template(true),
        Err(e) => {
            log::warn!("tray: template icon: {e}");
            if let Some(icon) = app.default_window_icon().cloned() {
                b = b.icon(icon);
            }
        }
    }
    b.build(app)?;

    // Keep the count current.
    let db = appdb.clone();
    let item = count.clone();
    app.listen_any(crate::compose::EVENT_OUTBOX_UPDATE, move |_| {
        let db = db.clone();
        let item = item.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let (n, late) = scheduled_counts(&db);
            if let Err(e) = item.set_text(scheduled_label(n, late)) {
                log::debug!("tray: count label: {e}");
            }
        });
    });

    // Dock badge (NAV-7): at launch, on every mail change and when the chosen splits change.
    let badge = Arc::new(Badge { appdb: appdb.clone(), mail, splits });
    // Off the main thread: with splits chosen the count needs split membership (tens to
    // hundreds of ms on a large mailbox), and `setup` blocks the window's first load (B4).
    {
        let (handle, badge) = (app.clone(), badge.clone());
        tauri::async_runtime::spawn_blocking(move || {
            // After the launch read: building membership now would hold up page 0 (B4).
            crate::bootstrap::wait_for_launch_read(std::time::Duration::from_secs(5));
            set_badge(&handle, &badge);
        });
    }
    let refresh = {
        let handle = app.clone();
        move || {
            // Coalesce bursts (initial sync flushes every 30 ms): one refresh per 500 ms.
            if BADGE_PENDING.swap(true, Ordering::SeqCst) {
                return;
            }
            let handle = handle.clone();
            let badge = badge.clone();
            tauri::async_runtime::spawn_blocking(move || {
                std::thread::sleep(std::time::Duration::from_millis(500));
                BADGE_PENDING.store(false, Ordering::SeqCst);
                set_badge(&handle, &badge);
            });
        }
    };
    let r = refresh.clone();
    app.listen_any(crate::engine::EVENT_MAIL_CHANGED, move |_| r());
    let r = refresh.clone();
    app.listen_any(EVENT_SETTINGS_CHANGED, move |e| {
        let key = serde_json::from_str::<String>(e.payload()).unwrap_or_default();
        if key.starts_with("notify.") {
            r();
        }
    });
    app.listen_any(EVENT_SPLITS_CHANGED, move |_| refresh());
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;
    use std::sync::Arc;

    use super::{Badge, badge_count, scheduled_label, unread_inbox};
    use crate::appdb::AppDb;
    use crate::db::Db;
    use crate::splits::{SplitEngine, SplitSummary};

    fn s(id: &str, name: &str, unread: u32) -> SplitSummary {
        SplitSummary { id: id.into(), name: name.into(), unread, total: unread + 3, rules: None, error: None }
    }
    fn w(v: &[&str]) -> Vec<String> {
        v.iter().map(|x| x.to_string()).collect()
    }

    #[test]
    fn badge_counts_only_chosen_splits() {
        let splits = [s("s1", "Important", 4), s("s2", "News", 7), s("other", "Other", 2)];
        let inbox = || 13;
        assert_eq!(badge_count(true, &w(&["inbox"]), inbox, &splits), 13);
        assert_eq!(badge_count(true, &w(&["s1"]), inbox, &splits), 4);
        // By name (case-insensitive), as notify::split_selected matches.
        assert_eq!(badge_count(true, &w(&["news"]), inbox, &splits), 7);
        assert_eq!(badge_count(true, &w(&["other"]), inbox, &splits), 2);
        assert_eq!(badge_count(true, &w(&["s1", "s2"]), inbox, &splits), 11);
        assert_eq!(badge_count(true, &w(&[]), inbox, &splits), 0);
        assert_eq!(badge_count(true, &w(&["gone"]), inbox, &splits), 0);
        // Notifications off: no badge.
        assert_eq!(badge_count(false, &w(&["inbox"]), inbox, &splits), 0);
        // "inbox" never needs the split list.
        assert_eq!(badge_count(true, &w(&["inbox", "s1"]), || 5, &[]), 5);
    }

    #[test]
    fn badge_on_the_fixture_mailbox_follows_settings() {
        let dir = tempfile::tempdir().unwrap();
        let mail = dir.path().join("small.db");
        std::fs::copy(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../tests/fixtures/db/small.db"), &mail).unwrap();
        let appdb = Arc::new(AppDb::open(&dir.path().join("peregrine.db")).unwrap());
        let me = || vec!["alex@acme-workspace.test".to_string(), "alex.rivera@contoso-corp.test".to_string()];
        let splits = Arc::new(SplitEngine::new(appdb.clone(), Box::new(me)));
        let db = Arc::new(Db::new(mail));
        db.set_split_source(splits.clone());
        let b = Badge { appdb: appdb.clone(), mail: db.clone(), splits: splits.clone() };
        let list = splits.list(&db).unwrap();
        let unread = |name: &str| list.iter().find(|x| x.name == name).unwrap().unread as i64;
        let set = |v: serde_json::Value| appdb.setting_set(crate::reading::KEY_NOTIFY_SPLITS, &v).unwrap();

        // Default: the Important split only.
        assert_eq!(b.count(), unread("Important"));
        set(serde_json::json!(["inbox"]));
        assert_eq!(b.count(), unread_inbox(&db));
        assert!(b.count() > 0);
        let news = list.iter().find(|x| x.name == "News").unwrap().id.clone();
        set(serde_json::json!([news]));
        assert_eq!(b.count(), unread("News"));
        set(serde_json::json!([news, "other"]));
        assert_eq!(b.count(), unread("News") + unread("Other"));
        set(serde_json::json!([]));
        assert_eq!(b.count(), 0);
        set(serde_json::json!(["inbox"]));
        appdb.setting_set(crate::reading::KEY_NOTIFY_ENABLED, &false).unwrap();
        assert_eq!(b.count(), 0);
    }

    #[test]
    fn labels() {
        assert_eq!(scheduled_label(0, 0), "No scheduled sends");
        assert_eq!(scheduled_label(1, 0), "1 scheduled send");
        assert_eq!(scheduled_label(3, 1), "3 scheduled sends (1 waiting for you)");
    }
}
