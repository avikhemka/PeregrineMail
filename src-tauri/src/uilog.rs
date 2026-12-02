//! UI log forwarding: the webview's console errors and warnings, uncaught errors and
//! unhandled promise rejections arrive here (src/lib/logForward.ts) and go to the same
//! log as the core, under the target `ui`. Release builds have no devtools, so this is
//! how a debug session (scripts/debug-app.sh) sees UI failures.

const MAX_CHARS: usize = 4000;

#[tauri::command]
pub fn ui_log(level: String, message: String) {
    let mut msg: String = message.chars().take(MAX_CHARS).collect();
    if msg.len() < message.len() {
        msg.push_str(" …");
    }
    match level.as_str() {
        "error" => log::error!(target: "ui", "{msg}"),
        "warn" => log::warn!(target: "ui", "{msg}"),
        "debug" => log::debug!(target: "ui", "{msg}"),
        _ => log::info!(target: "ui", "{msg}"),
    }
}
