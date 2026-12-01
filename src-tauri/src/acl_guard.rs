//! SEC-7.5 guard: the Tauri command allow-list stays in step with the code.
//!
//! Fails when
//! - a command is in `generate_handler!` but not in build.rs `COMMANDS` (it would
//!   get no `allow-`/`deny-` permission), or the other way round;
//! - the `ui-commands` permission set grants a command that is not registered, or a
//!   registered command is neither granted nor listed in `NOT_EXPOSED`;
//! - the UI (`src/**/*.ts(x)`, mocks and tests excluded) invokes a command the set
//!   does not grant (it would be rejected at runtime);
//! - the main-window capability stops referencing the set, or grants broad opener
//!   permissions (`opener:default`, reveal, open-path) the UI does not use.

use std::collections::BTreeSet;
use std::path::Path;

use regex::Regex;

const LIB_RS: &str = include_str!("lib.rs");
const BUILD_RS: &str = include_str!("../build.rs");
const UI_SET: &str = include_str!("../permissions/ui.toml");
const CAPABILITY: &str = include_str!("../capabilities/default.json");

/// Registered for Rust-side or future use, with no UI caller: denied to webviews.
const NOT_EXPOSED: &[&str] = &["follow_up_cancel", "follow_ups_list", "unsubscribe_info"];

fn registered() -> Vec<String> {
    let start = LIB_RS.find("generate_handler![").expect("generate_handler! in lib.rs");
    let block = &LIB_RS[start..];
    let block = &block[..block.find("])").expect("end of generate_handler!")];
    Regex::new(r"::(\w+),")
        .unwrap()
        .captures_iter(block)
        .map(|c| c[1].to_string())
        .collect()
}

fn manifest() -> Vec<String> {
    let start = BUILD_RS.find("const COMMANDS").expect("COMMANDS in build.rs");
    let block = &BUILD_RS[start..];
    let block = &block[..block.find("];").expect("end of COMMANDS")];
    Regex::new(r#""(\w+)""#)
        .unwrap()
        .captures_iter(block)
        .map(|c| c[1].to_string())
        .collect()
}

fn granted() -> BTreeSet<String> {
    let start = UI_SET.find("permissions = [").expect("permissions list in ui.toml");
    let block = &UI_SET[start..];
    let block = &block[..block.find(']').expect("end of permissions list")];
    Regex::new(r#""allow-([a-z0-9-]+)""#)
        .unwrap()
        .captures_iter(block)
        .map(|c| c[1].replace('-', "_"))
        .collect()
}

fn ui_sources(dir: &Path, out: &mut Vec<(String, String)>) {
    for entry in std::fs::read_dir(dir).expect("read src dir").flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        if path.is_dir() {
            ui_sources(&path, out);
        } else if (name.ends_with(".ts") || name.ends_with(".tsx"))
            && !name.contains(".test.")
            && !name.to_ascii_lowercase().contains("mock")
        {
            out.push((path.display().to_string(), std::fs::read_to_string(&path).unwrap()));
        }
    }
}

fn ui_invoked() -> BTreeSet<String> {
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("../src");
    let mut files = Vec::new();
    ui_sources(&src, &mut files);
    assert!(files.len() > 20, "expected to find the UI sources under {}", src.display());
    // `invoke("x"`, `invoke<T>("x"`, `call<T>("x"` — the wrappers every feature api uses.
    let re = Regex::new(r#"\b(?:invoke|call)\s*(?:<[^()]*?>)?\(\s*"([a-z_]+)""#).unwrap();
    files
        .iter()
        .flat_map(|(_, text)| re.captures_iter(text).map(|c| c[1].to_string()).collect::<Vec<_>>())
        .collect()
}

#[test]
fn every_registered_command_has_a_manifest_entry() {
    let reg = registered();
    let man = manifest();
    assert!(reg.len() > 50, "parsed only {} commands from generate_handler!", reg.len());
    let reg_set: BTreeSet<_> = reg.iter().cloned().collect();
    let man_set: BTreeSet<_> = man.iter().cloned().collect();
    assert_eq!(reg.len(), reg_set.len(), "duplicate command in generate_handler!");
    let missing: Vec<_> = reg_set.difference(&man_set).collect();
    let extra: Vec<_> = man_set.difference(&reg_set).collect();
    assert!(missing.is_empty(), "registered without a permission (add to build.rs COMMANDS): {missing:?}");
    assert!(extra.is_empty(), "build.rs COMMANDS lists unregistered commands: {extra:?}");
}

#[test]
fn ui_set_is_exactly_registered_minus_not_exposed() {
    let reg: BTreeSet<_> = registered().into_iter().collect();
    let granted = granted();
    for c in NOT_EXPOSED {
        assert!(reg.contains(*c), "NOT_EXPOSED names an unregistered command: {c}");
        assert!(!granted.contains(*c), "{c} is NOT_EXPOSED but granted in ui.toml");
    }
    let unknown: Vec<_> = granted.difference(&reg).collect();
    assert!(unknown.is_empty(), "ui.toml grants unregistered commands: {unknown:?}");
    let ungoverned: Vec<_> = reg
        .iter()
        .filter(|c| !granted.contains(*c) && !NOT_EXPOSED.contains(&c.as_str()))
        .collect();
    assert!(
        ungoverned.is_empty(),
        "registered commands neither granted in permissions/ui.toml nor listed in NOT_EXPOSED: {ungoverned:?}"
    );
}

#[test]
fn every_ui_invoke_is_granted() {
    let invoked = ui_invoked();
    assert!(invoked.len() > 50, "found only {} invoked commands in src/", invoked.len());
    let granted = granted();
    let denied: Vec<_> = invoked.difference(&granted).collect();
    assert!(denied.is_empty(), "the UI invokes commands the capability does not grant: {denied:?}");
    // NOT_EXPOSED must really have no UI caller.
    for c in NOT_EXPOSED {
        assert!(!invoked.contains(*c), "{c} has a UI caller now; grant it in ui.toml");
    }
}

#[test]
fn main_capability_is_narrow() {
    let cap: serde_json::Value = serde_json::from_str(CAPABILITY).expect("capability json");
    assert_eq!(cap["windows"], serde_json::json!(["main"]));
    let perms = cap["permissions"].as_array().expect("permissions array");
    let ids: Vec<String> = perms
        .iter()
        .map(|p| p.as_str().map(str::to_string).unwrap_or_else(|| p["identifier"].as_str().unwrap().to_string()))
        .collect();
    assert!(ids.contains(&"ui-commands".to_string()), "capability must grant the ui-commands set");
    for broad in ["opener:default", "opener:allow-reveal-item-in-dir", "opener:allow-open-path", "opener:allow-default-urls"] {
        assert!(!ids.iter().any(|i| i == broad), "capability grants {broad}; the UI only opens web/mailto links");
    }
    // No app command granted one by one around the set.
    assert!(!ids.iter().any(|i| i.starts_with("allow-")), "grant app commands through permissions/ui.toml");
    // Opener URLs: only http(s) and mailto.
    let opener = perms
        .iter()
        .find(|p| p["identifier"] == "opener:allow-open-url")
        .expect("scoped opener:allow-open-url");
    let urls: BTreeSet<&str> = opener["allow"].as_array().unwrap().iter().map(|u| u["url"].as_str().unwrap()).collect();
    assert_eq!(urls, BTreeSet::from(["http://*", "https://*", "mailto:*"]));
}

/// The ACL really is enforced at runtime: with the app's generated context (its
/// capability + command manifest), a granted command reaches its handler and a
/// registered-but-not-granted one is rejected before it runs.
mod runtime {
    use tauri::ipc::{CallbackFn, InvokeBody};
    use tauri::test::{get_ipc_response, mock_builder, INVOKE_KEY};
    use tauri::webview::InvokeRequest;
    use tauri::WebviewWindowBuilder;

    // Stand-ins with the real names; only the ACL decision is under test.
    #[tauri::command]
    fn accounts_list() -> &'static str {
        "ran accounts_list"
    }
    #[tauri::command]
    fn follow_ups_list() -> &'static str {
        "ran follow_ups_list"
    }
    #[tauri::command]
    fn not_in_manifest() -> &'static str {
        "ran not_in_manifest"
    }

    fn request(cmd: &str, url: &str) -> InvokeRequest {
        InvokeRequest {
            cmd: cmd.into(),
            callback: CallbackFn(0),
            error: CallbackFn(1),
            url: url.parse().unwrap(),
            body: InvokeBody::default(),
            headers: Default::default(),
            invoke_key: INVOKE_KEY.to_string(),
        }
    }

    #[test]
    fn granted_runs_ungranted_is_rejected() {
        let app = mock_builder()
            .invoke_handler(tauri::generate_handler![accounts_list, follow_ups_list, not_in_manifest])
            .build(tauri::generate_context!(test = true))
            .expect("build mock app");
        let main = WebviewWindowBuilder::new(&app, "main", Default::default()).build().unwrap();
        let url = main.url().unwrap().to_string();

        let ok = get_ipc_response(&main, request("accounts_list", &url))
            .map(|b| b.deserialize::<String>().unwrap());
        assert_eq!(ok, Ok("ran accounts_list".to_string()));

        for denied in ["follow_ups_list", "not_in_manifest"] {
            let res = get_ipc_response(&main, request(denied, &url));
            assert!(res.is_err(), "{denied} should be rejected by the ACL, got {res:?}");
        }

        // A window the capability does not name gets nothing.
        let other = WebviewWindowBuilder::new(&app, "other", Default::default()).build().unwrap();
        let res = get_ipc_response(&other, request("accounts_list", &url));
        assert!(res.is_err(), "accounts_list from a non-main window should be rejected, got {res:?}");
    }
}
