//! Shared application state handed to every command via `tauri::State<AppState>`.

use std::sync::Arc;

use crate::accounts::AccountStore;
use crate::db::Db;
use crate::engine::Supervisor;

pub struct AppState {
    pub accounts: Arc<AccountStore>,
    pub engine: Arc<Supervisor>,
    pub db: Arc<Db>,
}
