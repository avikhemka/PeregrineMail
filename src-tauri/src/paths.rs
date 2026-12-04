//! Filesystem locations. See docs/m1-design.md "Runtime paths".

use std::path::PathBuf;

const DEFAULT_KEYCHAIN_SERVICE: &str = "com.peregrine.app";

/// Keychain service of every Peregrine item: "com.peregrine.app", or `$PEREGRINE_KEYCHAIN_SERVICE`
/// (a throwaway service for a test bundle, so it never reads or prompts for the real items).
pub fn keychain_service() -> &'static str {
    static S: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    S.get_or_init(|| {
        std::env::var("PEREGRINE_KEYCHAIN_SERVICE").ok().filter(|s| !s.trim().is_empty()).unwrap_or_else(|| DEFAULT_KEYCHAIN_SERVICE.to_string())
    })
}

/// `~/Library/Application Support/Peregrine`, or `$PEREGRINE_HOME`.
pub fn support_dir() -> PathBuf {
    if let Some(p) = std::env::var_os("PEREGRINE_HOME") {
        return PathBuf::from(p);
    }
    dirs::data_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("Peregrine")
}

/// Engine `CONFIG_DIR_PATH`: holds the shared `edgehill.db` and engine logs.
pub fn engine_config_dir() -> PathBuf {
    support_dir().join("engine")
}

pub fn mail_db_path() -> PathBuf {
    engine_config_dir().join("edgehill.db")
}

pub fn accounts_file() -> PathBuf {
    support_dir().join("accounts.json")
}

pub fn oauth_clients_file() -> PathBuf {
    support_dir().join("oauth-clients.json")
}

/// Absolute path of the `mailsync` binary.
/// `$PEREGRINE_ENGINE`, else `<repo>/build/engine/mailsync` (debug), else the bundle's Resources.
pub fn engine_binary() -> PathBuf {
    if let Some(p) = std::env::var_os("PEREGRINE_ENGINE") {
        return PathBuf::from(p);
    }
    let repo_build = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("build/engine/mailsync");
    if cfg!(debug_assertions) && repo_build.exists() {
        return repo_build.canonicalize().unwrap_or(repo_build);
    }
    std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(|d| d.join("../Resources/engine/mailsync")))
        .and_then(|p| p.canonicalize().ok())
        .unwrap_or(repo_build)
}

/// ICU tz data shipped next to the engine binary.
pub fn engine_tzdata_dir() -> PathBuf {
    engine_binary()
        .parent()
        .map(|d| d.join("icu-tzdata"))
        .unwrap_or_default()
}

/// `PEREGRINE_NO_ENGINE=1` disables spawning engines (UI work against a synthetic DB).
pub fn engines_disabled() -> bool {
    std::env::var("PEREGRINE_NO_ENGINE").map(|v| v == "1").unwrap_or(false)
}

pub fn ensure_dirs() -> std::io::Result<()> {
    std::fs::create_dir_all(engine_config_dir())
}
