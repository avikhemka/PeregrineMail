//! Links (READ-2): where a URL the webview wants to open goes.
//!
//! Message HTML renders in a sandboxed iframe without `allow-scripts` (MailFrame.tsx). In
//! WebKit — the engine the app runs in — script listeners the parent attaches to that frame
//! never run, so a link click cannot be intercepted in JS. Instead every link in a message
//! carries `target="_blank"` (the sanitiser forces it, and the frame has `<base target=_blank>`),
//! which WebKit turns into a new-window request (`WKUIDelegate createWebViewWith…`). The main
//! window's `on_new_window` handler sends those to the system: http(s) to the default browser,
//! mailto to the default mail app. The window never opens a second webview.
//!
//! `on_navigation` keeps the app's own document where it is: the app origin and the message
//! frames (`about:srcdoc`, `about:blank`) load; an external http(s)/mailto navigation (a frame
//! that somehow navigates itself) opens in the system instead and is cancelled; anything else
//! (file:, data:, javascript:, tel:, custom schemes) is refused.
//!
//! The decisions are pure functions so they are unit-tested; `window` wires them up.

use tauri::webview::NewWindowResponse;
use tauri::{AppHandle, Runtime, WebviewWindow, WebviewWindowBuilder};
use url::Url;

/// What to do with a URL the webview asked for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Decision {
    /// Load it in the webview (the app's own pages and the message frames).
    Allow,
    /// Hand it to the system (default browser / mail app) and cancel it in the webview.
    OpenExternal,
    /// Cancel it.
    Deny,
}

/// Schemes the system may open for a link in a message: web pages and mail addresses.
/// `Url` lowercases the scheme, so `HTTPS:` and `MailTo:` match too.
pub fn is_external(url: &Url) -> bool {
    match url.scheme() {
        "http" | "https" => url.host().is_some(),
        "mailto" => true,
        _ => false,
    }
}

/// A new-window request (a `target=_blank` link, ⌘-click, middle-click, `window.open`).
/// The app never opens a second window: external links go to the system, the rest is refused.
pub fn new_window(url: &Url) -> Decision {
    if is_external(url) { Decision::OpenExternal } else { Decision::Deny }
}

/// A navigation of the main document or of a frame in it. `app_origins` are the origins the
/// app's own UI is served from (`tauri://localhost`, the dev server in development).
pub fn navigation(url: &Url, app_origins: &[Url]) -> Decision {
    if url.scheme() == "about" && matches!(url.path(), "blank" | "srcdoc") {
        return Decision::Allow;
    }
    if app_origins.iter().any(|o| same_origin(o, url)) {
        return Decision::Allow;
    }
    if is_external(url) { Decision::OpenExternal } else { Decision::Deny }
}

fn same_origin(a: &Url, b: &Url) -> bool {
    a.scheme() == b.scheme() && a.host_str() == b.host_str() && a.port_or_known_default() == b.port_or_known_default()
}

/// The origins the app's UI loads from: Tauri's custom protocol in every form the platforms use,
/// and the dev server when running `tauri dev`.
pub fn app_origins(dev_url: Option<&Url>) -> Vec<Url> {
    let mut v: Vec<Url> = ["tauri://localhost", "http://tauri.localhost", "https://tauri.localhost"]
        .iter()
        .filter_map(|s| Url::parse(s).ok())
        .collect();
    if let Some(d) = dev_url {
        v.push(d.clone());
    }
    v
}

/// Hand a URL to the system, off the webview's thread (`open` spawns a process).
fn open_external<R: Runtime>(app: &AppHandle<R>, url: &Url) {
    use tauri_plugin_opener::OpenerExt;
    let app = app.clone();
    let url = url.to_string();
    std::thread::spawn(move || {
        if let Err(e) = app.opener().open_url(&url, None::<&str>) {
            log::warn!("links: open externally failed: {e}");
        }
    });
}

/// Create the main window from its `tauri.conf.json` entry (`create: false` there, so every
/// option — title bar overlay, sizes, hidden until shown — comes from the config) with the link
/// handlers above attached. Called first thing in `setup`, where Tauri would have created it.
pub fn create_main_window<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<WebviewWindow<R>> {
    let config = app
        .config()
        .app
        .windows
        .iter()
        .find(|w| w.label == crate::tray::MAIN_WINDOW)
        .cloned()
        .ok_or_else(|| tauri::Error::WindowNotFound)?;
    let dev_url = if tauri::is_dev() { app.config().build.dev_url.clone() } else { None };
    let origins = app_origins(dev_url.as_ref());
    let (nw_app, nav_app) = (app.clone(), app.clone());
    WebviewWindowBuilder::from_config(app, &config)?
        .on_new_window(move |url, _features| {
            match new_window(&url) {
                Decision::OpenExternal => open_external(&nw_app, &url),
                _ => log::debug!("links: new window refused ({})", url.scheme()),
            }
            NewWindowResponse::Deny
        })
        .on_navigation(move |url| match navigation(url, &origins) {
            Decision::Allow => true,
            Decision::OpenExternal => {
                open_external(&nav_app, url);
                false
            }
            Decision::Deny => {
                log::debug!("links: navigation refused ({})", url.scheme());
                false
            }
        })
        .build()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(s: &str) -> Url {
        Url::parse(s).unwrap()
    }

    fn origins() -> Vec<Url> {
        app_origins(Some(&u("http://localhost:1420")))
    }

    #[test]
    fn new_window_opens_web_and_mail_links() {
        for s in [
            "https://example.com/x",
            "http://example.com",
            "HTTPS://Example.COM/Path?q=1#f",
            "HtTp://example.com",
            "mailto:someone@example.com",
            "MAILTO:someone@example.com?subject=hi",
        ] {
            assert_eq!(new_window(&u(s)), Decision::OpenExternal, "{s}");
        }
    }

    #[test]
    fn new_window_refuses_everything_else() {
        for s in [
            "javascript:alert(1)",
            "JavaScript:alert(1)",
            "file:///etc/passwd",
            "data:text/html,<script>alert(1)</script>",
            "blob:https://example.com/0f0e",
            "tel:+15555550100",
            "sms:+15555550100",
            "ftp://example.com/f",
            "zoommtg://zoom.us/join?confno=1",
            "x-apple.systempreferences:com.apple.preference.security",
            "about:blank",
            "tauri://localhost/",
        ] {
            if let Ok(url) = Url::parse(s) {
                assert_eq!(new_window(&url), Decision::Deny, "{s}");
            }
        }
    }

    #[test]
    fn navigation_keeps_the_app_and_its_frames() {
        let o = origins();
        for s in [
            "tauri://localhost",
            "tauri://localhost/index.html",
            "http://tauri.localhost/",
            "https://tauri.localhost/x",
            "http://localhost:1420/",
            "http://localhost:1420/src/main.tsx",
            "about:blank",
            "about:srcdoc",
        ] {
            assert_eq!(navigation(&u(s), &o), Decision::Allow, "{s}");
        }
    }

    #[test]
    fn navigation_sends_external_pages_out() {
        let o = origins();
        for s in ["https://example.com/x", "http://localhost:1421/", "http://evil.localhost/", "mailto:a@b.example"] {
            assert_eq!(navigation(&u(s), &o), Decision::OpenExternal, "{s}");
        }
    }

    #[test]
    fn navigation_refuses_other_schemes() {
        let o = origins();
        for s in [
            "javascript:void(0)",
            "file:///Users/me/secret.txt",
            "data:text/html,hi",
            "tel:123",
            "zoommtg://zoom.us/join",
            "about:config",
            "tauri://other/",
        ] {
            assert_eq!(navigation(&u(s), &o), Decision::Deny, "{s}");
        }
    }

    #[test]
    fn dev_server_is_an_app_origin_only_when_given() {
        let release = app_origins(None);
        assert_eq!(navigation(&u("http://localhost:1420/"), &release), Decision::OpenExternal);
        assert_eq!(navigation(&u("tauri://localhost/"), &release), Decision::Allow);
    }
}
