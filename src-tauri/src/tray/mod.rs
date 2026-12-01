//! Menu-bar helper (PRD SND-4) and Dock badge (NAV-7).
//!
//! - A tray icon with "Open Peregrine", the number of scheduled sends, and "Quit Peregrine".
//! - Closing the main window hides it; the process (engines, compose/snooze scheduler) keeps
//!   running. Quit (tray, app menu or Cmd+Q) really exits; `RunEvent::Exit` stops the engines.
//! - Dock badge = unread threads in the inbox across accounts, refreshed on `mail:changed`.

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

fn set_badge<R: Runtime>(app: &AppHandle<R>, mail: &Db) {
    let n = unread_inbox(mail);
    if let Some(w) = app.get_webview_window(MAIN_WINDOW)
        && let Err(e) = w.set_badge_count((n > 0).then_some(n))
    {
        log::debug!("tray: badge: {e}");
    }
}

pub fn init(app: &AppHandle, appdb: Arc<AppDb>, mail: Arc<Db>) -> tauri::Result<()> {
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
    if let Some(icon) = app.default_window_icon().cloned() {
        b = b.icon(icon);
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

    // Dock badge (NAV-7): at launch and on every mail change.
    set_badge(app, &mail);
    let handle = app.clone();
    app.listen_any(crate::engine::EVENT_MAIL_CHANGED, move |_| {
        // Coalesce bursts (initial sync flushes every 30 ms): one refresh per 500 ms.
        if BADGE_PENDING.swap(true, Ordering::SeqCst) {
            return;
        }
        let handle = handle.clone();
        let mail = mail.clone();
        tauri::async_runtime::spawn_blocking(move || {
            std::thread::sleep(std::time::Duration::from_millis(500));
            BADGE_PENDING.store(false, Ordering::SeqCst);
            set_badge(&handle, &mail);
        });
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::scheduled_label;

    #[test]
    fn labels() {
        assert_eq!(scheduled_label(0, 0), "No scheduled sends");
        assert_eq!(scheduled_label(1, 0), "1 scheduled send");
        assert_eq!(scheduled_label(3, 1), "3 scheduled sends (1 waiting for you)");
    }
}
