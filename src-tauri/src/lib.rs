//! Peregrine core. Module ownership and contracts: docs/m1-design.md.

mod accounts;
mod ai;
mod appdb;
mod compose;
mod db;
mod engine;
mod identity;
mod keychain;
mod oauth;
mod paths;
mod search;
mod splits;
mod state;
mod types;
mod wake;

use std::sync::Arc;

use tauri::{Manager, RunEvent};

use crate::accounts::AccountStore;
use crate::db::Db;
use crate::engine::Supervisor;
use crate::state::AppState;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("info")).init();

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            paths::ensure_dirs()?;
            let accounts = Arc::new(AccountStore::load()?);
            let engine = Arc::new(Supervisor::new(app.handle().clone(), accounts.clone()));
            let db = Arc::new(Db::new(paths::mail_db_path()));
            // App DB (outbox, drafts, identities): opened before any engine spawns so its
            // startup recovery (sending → confirm-pending) runs first.
            let appdb = Arc::new(appdb::AppDb::open_default()?);
            app.manage(ai::AiService::new_default(appdb.clone()));
            // Split inbox (M4): serves View::Split pages through the db snapshot cache.
            let split_engine = Arc::new(splits::SplitEngine::new(
                appdb.clone(),
                splits::SplitEngine::me_from(accounts.clone(), appdb.clone()),
            )
            .with_cache_path(paths::support_dir().join("splits-features.json")));
            db.set_split_source(split_engine.clone());
            app.manage(split_engine);
            let compose = compose::Compose::new(
                appdb,
                db.clone(),
                accounts.clone(),
                engine.clone(),
                Arc::new(compose::TauriEvents(app.handle().clone())),
                paths::engine_config_dir().join("files"),
            );
            compose.listen(app.handle());
            compose.start();
            app.manage(compose);
            app.manage(AppState { accounts, engine: engine.clone(), db });
            if !paths::engines_disabled() {
                engine.start_all();
                // System wake / network change → wake-workers (debounced).
                let e = engine.clone();
                wake::start(move || e.wake_all());
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            accounts::commands::accounts_list,
            accounts::commands::account_remove,
            engine::commands::bodies_request,
            engine::commands::engine_wake,
            engine::commands::tasks_queue,
            oauth::commands::oauth_config_get,
            oauth::commands::oauth_config_set,
            oauth::commands::oauth_sign_in,
            oauth::commands::oauth_cancel,
            db::commands::mailboxes_list,
            db::commands::threads_page,
            db::commands::thread_get,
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
            compose::commands::draft_update,
            compose::commands::draft_attach,
            compose::commands::draft_detach,
            compose::commands::draft_send,
            compose::commands::draft_discard,
            compose::commands::send_undo,
            compose::commands::outbox_list,
            compose::commands::outbox_retry,
            compose::commands::contacts_search,
            ai::commands::ai_key_set,
            ai::commands::ai_status,
            ai::commands::ai_settings_set,
            ai::commands::ai_models,
            ai::commands::ai_preview,
            ai::commands::ai_draft,
            ai::commands::ai_edit,
            ai::commands::ai_summarize,
            ai::commands::ai_cancel,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|handle, event| {
        if let RunEvent::Exit = event {
            if let Some(state) = handle.try_state::<AppState>() {
                state.engine.shutdown();
            }
        }
    });
}
