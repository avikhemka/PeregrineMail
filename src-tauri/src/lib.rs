//! Peregrine core. Module ownership and contracts: docs/m1-design.md.

mod accounts;
#[cfg(test)]
mod acl_guard;
mod ai;
mod appdb;
mod autostart;
mod bootstrap;
mod compose;
mod db;
mod engine;
mod focus;
mod gmailsig;
mod identity;
mod insights;
mod keychain;
mod links;
mod native;
mod oauth;
mod paths;
mod reading;
mod search;
mod settings;
mod snooze;
mod splits;
mod state;
mod tray;
mod types;
mod uilog;
mod wake;

use std::sync::Arc;

use tauri::{Manager, RunEvent};

use crate::accounts::AccountStore;
use crate::db::Db;
use crate::engine::Supervisor;
use crate::state::AppState;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let started = std::time::Instant::now();
    let _ = bootstrap::STARTED.set(started);
    env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("info")).init();

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        // Global "New Email" hotkey (Settings → General; nothing registered unless set).
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, s, e| {
                    native::on_global_shortcut(app, s, e.state == tauri_plugin_global_shortcut::ShortcutState::Pressed)
                })
                .build(),
        )
        .setup(move |app| {
            let setup_at = started.elapsed();
            // The main window (hidden until shown below): built here rather than by Tauri from
            // the config so it carries the link handlers (READ-2, links.rs).
            links::create_main_window(app.handle())?;
            paths::ensure_dirs()?;
            let accounts = Arc::new(AccountStore::load()?);
            let engine = Arc::new(Supervisor::new(app.handle().clone(), accounts.clone()));
            let db = Arc::new(Db::new(paths::mail_db_path()));
            // App DB (outbox, drafts, identities): opened before any engine spawns so its
            // startup recovery (sending → confirm-pending) runs first.
            let appdb = Arc::new(appdb::AppDb::open_default()?);
            // Settings (M6, SET-5): import `<support>/settings.json` before anything reads a
            // setting, then keep the file mirrored on every change.
            let settings = settings::Settings::start(appdb.clone(), &paths::support_dir());
            // Launch at login: make the LaunchAgent match the setting (it may have been
            // changed in settings.json, or the app moved). Off the main thread: file I/O only.
            {
                let on = settings.launch_at_login();
                let label = app.config().identifier.clone();
                std::thread::spawn(move || autostart::reconcile(&label, on));
            }
            // ACC-7: the offline body window, before any engine spawns.
            engine.set_body_window(&settings.body_window_env());
            // Gmail signature import (Settings → Identities): background only, results in the
            // app DB; never-imported Google accounts are imported a few seconds after launch.
            let sigimport = gmailsig::SigImport::new(
                appdb.clone(),
                settings.clone(),
                Arc::new(gmailsig::StoreSource(accounts.clone())),
                Arc::new(gmailsig::ReqwestHttp::new()),
                Arc::new(gmailsig::TauriImportEvents(app.handle().clone())),
            );
            if !paths::engines_disabled() {
                sigimport.start_at_launch(gmailsig::LAUNCH_DELAY);
            }
            app.manage(sigimport);
            app.manage(settings);
            // Local search (M3, SRC-1..5): result cache + recent searches in the app DB.
            let search_svc = Arc::new(search::SearchService::new(Some(appdb.clone())));
            // B9: keystrokes during sync are served from the previous base while it rebuilds.
            search_svc.set_background_db(db.clone());
            {
                let handle = app.handle().clone();
                search_svc.set_on_base_ready(Arc::new(move || {
                    use tauri::Emitter;
                    if let Err(e) = handle.emit(search::commands::EVENT_SEARCH_BASE, ()) {
                        log::warn!("emit search:base: {e}");
                    }
                }));
            }
            // Server search (SRC-4): engine results update it and reach the UI as `search:remote`.
            {
                let svc = search_svc.clone();
                let handle = app.handle().clone();
                engine.set_search_listener(Arc::new(move |r| {
                    if let Some(status) = svc.remote.on_result(r) {
                        use tauri::Emitter;
                        if let Err(e) = handle.emit(search::commands::EVENT_SEARCH_REMOTE, status) {
                            log::warn!("emit search:remote: {e}");
                        }
                    }
                }));
            }
            app.manage(search_svc);
            let ai_svc = ai::AiService::new_default(appdb.clone());
            app.manage(ai_svc.clone());
            // Split inbox (M4): serves View::Split pages through the db snapshot cache.
            let split_engine = Arc::new(splits::SplitEngine::new(
                appdb.clone(),
                splits::SplitEngine::me_from(accounts.clone(), appdb.clone()),
            )
            .with_cache_path(paths::support_dir().join("splits-features.json")));
            db.set_split_source(split_engine.clone());
            // Automatic AI (AI-5, AI-8, SPL-6): off until switched on in Settings; its own
            // thread. Classifications go to the split engine.
            {
                let auto = ai::auto::AutoAi::new(
                    ai_svc.clone(),
                    ai::auto::http_transport(ai::client::http_client()),
                    Arc::new(ai::auto::pmset_low_battery),
                    Arc::new(ai::auto::TauriAutoSink { app: app.handle().clone(), splits: split_engine.clone() }),
                );
                use tauri::Listener;
                let a = auto.clone();
                app.listen_any(crate::tray::EVENT_SETTINGS_CHANGED, move |e| {
                    if e.payload().contains("ai.") {
                        a.nudge(true);
                    }
                });
                let a = auto.clone();
                app.listen_any(crate::engine::EVENT_MAIL_CHANGED, move |_| a.nudge(false));
                auto.start(Arc::new(ai::AppMail { db: db.clone(), accounts: accounts.clone(), search: None }));
                app.manage(auto);
            }
            // Answer chips (docs/answer-chips.md §6): the local reply memory, built in the
            // background from sent mail (no network; its own thread).
            ai::reply::memory::start(ai_svc.clone(), Arc::new(ai::AppMail { db: db.clone(), accounts: accounts.clone(), search: None }));
            app.manage(split_engine);
            // Focus mode's sessions (docs/delight-and-focus.md §3): frozen captures, LRU of 4.
            app.manage(Arc::new(focus::Focus::default()));
            app.manage(Arc::new(insights::Insights::default()));
            let compose = compose::Compose::new(
                appdb.clone(),
                db.clone(),
                accounts.clone(),
                engine.clone(),
                Arc::new(compose::TauriEvents(app.handle().clone())),
                paths::engine_config_dir().join("files"),
            );
            compose.listen(app.handle());
            // Workflow (M4: snooze, follow-up): runs as the compose scheduler's post-pass hook,
            // so one timer serves sends, snoozes and follow-ups (m1-design "Workflow (M4)").
            let workflow = snooze::Workflow::new(
                appdb.clone(),
                db.clone(),
                accounts.clone(),
                engine.clone(),
                Arc::new(snooze::TauriWorkflowEvents(app.handle().clone())),
            );
            db.set_pin_source(workflow.clone());
            {
                let c = compose.clone();
                workflow.set_kick(Arc::new(move || c.kick()));
                let w = workflow.clone();
                compose.set_tick_hook(Arc::new(move |now| w.tick(now)));
            }
            workflow.listen(app.handle());
            // R16: with no engines nothing will ever report a sync pass.
            workflow.set_assume_synced(paths::engines_disabled());
            workflow.startup(appdb::now_unix());
            compose.start();
            // Menu-bar helper (SND-4) + Dock badge; closing the window only hides it.
            let tray_ok = match tray::init(
                app.handle(),
                appdb.clone(),
                db.clone(),
                app.state::<Arc<splits::SplitEngine>>().inner().clone(),
            ) {
                Ok(()) => true,
                Err(e) => {
                    log::warn!("tray: not available: {e}");
                    false
                }
            };
            // Menu bar, Dock menu, URL intents, global hotkey (native/mod.rs).
            native::init(app.handle());
            // The window is created hidden (tauri.conf.json); a login launch (`--hidden`) leaves
            // it to the menu-bar helper, unless there is no helper to open it from.
            if !autostart::launched_hidden() || !tray_ok {
                tray::show_main(app.handle());
            }
            // Reading (READ-3/4/6, NAV-7, ACT-6, CMP-11): attachments, image proxy, notifications.
            let reading = reading::Reading::new(
                app.handle().clone(),
                appdb.clone(),
                db.clone(),
                engine.clone(),
                accounts.clone(),
                app.state::<Arc<splits::SplitEngine>>().inner().clone(),
                paths::engine_config_dir().join("files"),
            );
            reading.listen(app.handle());
            reading.sweep_cache();
            reading.prewarm_quicklook();
            #[cfg(all(target_os = "macos", debug_assertions))]
            reading::quicklook::selftest::run(&reading);
            let trust = reading.clone();
            app.manage(reading);
            let wf_wake = workflow.clone();
            app.manage(workflow);
            let kick = compose.clone();
            app.manage(compose);
            // B4 + Q1: read the first frame's data (start view page 0, splits, mailboxes) off
            // the main thread while the webview loads, then warm the rest (after the pin
            // source is set: pins are part of the inbox order). `bootstrap` hands it over.
            let boot = Arc::new(bootstrap::Boot::default());
            bootstrap::start(
                boot.clone(),
                db.clone(),
                app.state::<Arc<splits::SplitEngine>>().inner().clone(),
                accounts.list().into_iter().map(|a| a.email).collect(),
                // READ-3: the frequent-correspondent set, after the launch warm-up.
                move || trust.start_trust(),
            );
            app.manage(boot);
            app.manage(AppState { accounts, engine: engine.clone(), db });
            if !paths::engines_disabled() {
                engine.start_all();
                // System wake / network change → wake-workers (debounced).
                // Also re-arms the scheduler: overdue sends / snoozes / follow-ups run on
                // wake (SND-5, SNZ-3); its timer is monotonic and does not count sleep.
                let e = engine.clone();
                wake::start(move || {
                    e.wake_all();
                    // R16: reminders wait for a fresh sync pass after sleep.
                    wf_wake.on_wake();
                    kick.kick();
                });
            }
            log::info!(
                "launch: setup {:.0}-{:.0} ms after start",
                setup_at.as_secs_f64() * 1e3,
                started.elapsed().as_secs_f64() * 1e3
            );
            Ok(())
        })
        .on_window_event(|w, e| {
            tray::on_window_event(w, e);
            // P6: back to the app after a quiet minute → check for new mail now.
            if let tauri::WindowEvent::Focused(true) = e
                && !paths::engines_disabled()
                && let Some(s) = w.try_state::<AppState>()
            {
                wake::on_focus(&s.engine);
            }
        })
        // SEC-7.5: each command here must also be in build.rs COMMANDS and, if the UI
        // calls it, granted in permissions/ui.toml (enforced by acl_guard tests).
        .invoke_handler(tauri::generate_handler![
            bootstrap::bootstrap,
            accounts::commands::accounts_list,
            accounts::commands::account_remove,
            accounts::imap::imap_account_add,
            accounts::imap::imap_password_update,
            engine::commands::bodies_request,
            engine::commands::engine_wake,
            engine::commands::engine_sync_states,
            engine::commands::tasks_queue,
            oauth::commands::oauth_config_get,
            oauth::commands::oauth_config_set,
            oauth::commands::oauth_sign_in,
            oauth::commands::oauth_cancel,
            db::commands::mailboxes_list,
            db::commands::threads_pages,
            db::bulk::bulk_select,
            db::bulk::bulk_queue,
            db::bulk::bulk_rows,
            db::bulk::bulk_drop,
            db::commands::thread_get,
            search::commands::search_threads,
            search::commands::search_recent,
            search::commands::search_recent_add,
            search::commands::search_recent_clear,
            search::commands::search_remote_start,
            search::commands::search_remote_cancel,
            search::commands::search_remote_status,
            splits::commands::splits_list,
            splits::commands::split_create,
            splits::commands::split_update,
            splits::commands::split_delete,
            splits::commands::split_reorder,
            splits::commands::split_preview,
            compose::commands::identities_list,
            compose::commands::draft_create,
            compose::commands::draft_get,
            compose::commands::drafts_list,
            compose::commands::draft_resume,
            compose::commands::draft_update,
            compose::commands::draft_attach,
            compose::commands::draft_attach_bytes,
            compose::commands::attach_pick_files,
            compose::commands::draft_detach,
            compose::commands::draft_refresh_files,
            compose::commands::draft_add_thread_files,
            compose::commands::draft_send,
            compose::commands::draft_discard,
            compose::commands::send_undo,
            compose::commands::outbox_list,
            compose::commands::outbox_retry,
            compose::commands::outbox_send_now,
            compose::commands::outbox_reschedule,
            snooze::commands::remind_set,
            snooze::commands::remind_edit,
            snooze::commands::remind_cancel,
            snooze::commands::remind_restore,
            snooze::commands::reminders_list,
            snooze::commands::snooze_set,
            snooze::commands::snooze_cancel,
            snooze::commands::snoozes_list,
            snooze::commands::snooze_edit,
            snooze::commands::snooze_returned_list,
            snooze::commands::snooze_returned_clear,
            snooze::commands::follow_up_set,
            snooze::commands::follow_up_cancel,
            snooze::commands::follow_ups_list,
            snooze::commands::think_later_set,
            snooze::commands::think_later_remove,
            snooze::commands::think_later_list,
            snooze::commands::think_later_restore,
            focus::focus_queue,
            focus::focus_end,
            focus::focus_counts,
            focus::activity_bump,
            focus::activity_summary,
            focus::activity_clear,
            insights::insights_snapshot,
            insights::insights_refresh,
            insights::insights_close,
            insights::insights_people,
            insights::insights_note,
            insights::insights_reset,
            insights::insights_ai,
            compose::commands::contacts_search,
            ai::commands::ai_key_set,
            ai::commands::ai_status,
            ai::commands::ai_settings_set,
            ai::commands::ai_models,
            ai::commands::ai_spend,
            ai::commands::ai_spend_clear,
            ai::commands::ai_openrouter_usage,
            ai::commands::ai_draft,
            ai::commands::ai_edit,
            ai::commands::ai_rewrite,
            ai::commands::ai_summarize,
            ai::commands::ai_ask,
            ai::commands::ai_cancel,
            ai::commands::ai_style_get,
            ai::commands::ai_style_set,
            ai::commands::ai_style_generate,
            ai::commands::ai_cached_summary,
            ai::commands::ai_translate,
            ai::commands::ai_thread_languages,
            ai::commands::ai_thread_extras,
            ai::reply_commands::ai_chips_request,
            ai::reply_commands::ai_reply_draft,
            ai::reply_commands::ai_reply_warm,
            ai::reply_commands::ai_reply_feedback,
            ai::reply_commands::ai_reply_keep,
            ai::reply_commands::ai_reply_local,
            ai::reply_commands::ai_reply_memory_status,
            ai::reply_commands::ai_reply_memory_rebuild,
            ai::reply_commands::ai_reply_memory_forget,
            ai::reply_commands::ai_reply_lesson_set,
            ai::commands::ai_auto_status,
            ai::commands::ai_auto_summaries,
            reading::commands::image_allow_sender,
            reading::commands::image_block_sender,
            reading::commands::image_trust_info,
            reading::commands::remote_image,
            reading::commands::file_ensure,
            reading::commands::file_open,
            reading::commands::file_save,
            reading::commands::file_save_to,
            reading::commands::file_reveal,
            reading::commands::file_preview,
            reading::commands::file_preview_close,
            reading::commands::file_data_url,
            reading::commands::unsubscribe_info,
            reading::commands::unsubscribe_one_click,
            reading::commands::thread_mute,
            reading::commands::muted_list,
            reading::commands::snippets_list,
            reading::commands::snippets_save,
            settings::commands::settings_get_all,
            settings::commands::settings_set,
            settings::commands::settings_reveal_file,
            settings::commands::identity_save,
            settings::commands::identity_delete,
            settings::commands::identity_set_default,
            settings::commands::from_rules_list,
            settings::commands::from_rule_set,
            settings::commands::from_rule_remove,
            gmailsig::commands::signatures_import,
            gmailsig::commands::signatures_import_status,
            settings::commands::signatures_list,
            settings::commands::signature_save,
            settings::commands::signature_duplicate,
            settings::commands::signature_delete,
            settings::commands::identity_set_signatures,
            native::native_ready,
            native::native_menu_state,
            native::native_mail_app_status,
            native::native_mail_app_make_default,
            uilog::ui_log,
            crate::app_quit,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application");
    log::info!("launch: built {:.0} ms after start", started.elapsed().as_secs_f64() * 1e3);

    app.run(|handle, event| match event {
        RunEvent::Exit => {
            // The Quick Look panel lets go of us before the main thread's state is torn down.
            #[cfg(target_os = "macos")]
            reading::quicklook::shutdown();
            if let Some(state) = handle.try_state::<AppState>() {
                state.engine.shutdown();
            }
        }
        // ⌘Q / Peregrine › Quit (native/menu.rs QUIT_ID) / tray Quit: a real quit, so window
        // closes are not hidden. R10: the first quit with sends due in the next 24 h asks
        // instead (once).
        RunEvent::ExitRequested { api, .. } => {
            if let Some(c) = handle.try_state::<Arc<compose::Compose>>()
                && let Some(ev) = quit_warning(&c, appdb::now_unix())
            {
                api.prevent_exit();
                tray::clear_quitting();
                tray::show_main(handle);
                use tauri::Emitter;
                if let Err(e) = handle.emit(EVENT_QUIT_WARNING, ev) {
                    log::warn!("emit {EVENT_QUIT_WARNING}: {e}");
                }
                return;
            }
            tray::set_quitting()
        }
        // Dock icon clicked, or the app opened again (Finder, Spotlight, `open -a`), while the
        // window is hidden (closing only hides it): bring the same window back.
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { has_visible_windows: false, .. } => tray::show_main(handle),
        // mailto: and peregrine:// links (Info.plist CFBundleURLTypes).
        #[cfg(target_os = "macos")]
        RunEvent::Opened { urls } => native::open_urls(handle, &urls),
        _ => {}
    });
}

/// R10: quitting with sends due soon asks once; the answer is `app_quit`.
pub const EVENT_QUIT_WARNING: &str = "app:quit-warning";
static QUIT_WARNED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
/// How far ahead a due send makes quitting ask (R10).
pub const QUIT_WARN_WINDOW_SECS: i64 = 24 * 3600;

/// The warning to show for this quit, or None to quit now. Asks at most once per run.
fn quit_warning(c: &compose::Compose, now: i64) -> Option<types::QuitWarningEvent> {
    use std::sync::atomic::Ordering;
    if QUIT_WARNED.load(Ordering::SeqCst) {
        return None;
    }
    let (count, next_at) = c.sends_due_within(now, QUIT_WARN_WINDOW_SECS).ok()?;
    if count == 0 {
        return None;
    }
    QUIT_WARNED.store(true, Ordering::SeqCst);
    Some(types::QuitWarningEvent { count, next_at })
}

/// The answer to the quit warning: quit now.
#[tauri::command]
fn app_quit(app: tauri::AppHandle) {
    QUIT_WARNED.store(true, std::sync::atomic::Ordering::SeqCst);
    tray::set_quitting();
    app.exit(0);
}

/// Answer chips' offline eval entry point (`src/bin/chips_eval.rs`); recorded outputs only.
pub fn chips_eval(args: &[String]) -> i32 {
    ai::reply::eval::cli(args)
}
