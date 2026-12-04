//! Default mail app (Settings → General). Peregrine declares `mailto:` in its Info.plist
//! (src-tauri/Info.plist), so macOS lists it as a mail app; it only becomes the default when the
//! user clicks "Make default" (Launch Services `LSSetDefaultHandlerForURLScheme`). Nothing
//! changes the default on its own.

use serde::Serialize;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MailAppStatus {
    /// Peregrine (this bundle) handles mailto: links now.
    pub is_default: bool,
    /// Bundle id of the current handler, if any.
    pub current: Option<String>,
    /// False when the running app is not a bundle with an identifier (e.g. `tauri dev`).
    pub can_set: bool,
}

pub fn status(bundle_id: &str) -> MailAppStatus {
    let current = imp::default_handler("mailto");
    MailAppStatus {
        is_default: current.as_deref().is_some_and(|c| c.eq_ignore_ascii_case(bundle_id)),
        current,
        can_set: imp::running_as_bundle(),
    }
}

pub fn make_default(bundle_id: &str) -> Result<MailAppStatus, String> {
    if !imp::running_as_bundle() {
        return Err("Only the installed Peregrine.app can be the default mail app.".into());
    }
    imp::set_default_handler("mailto", bundle_id).map_err(|code| format!("macOS refused (error {code})."))?;
    Ok(status(bundle_id))
}

#[cfg(target_os = "macos")]
mod imp {
    use core_foundation::base::TCFType;
    use core_foundation::string::{CFString, CFStringRef};

    #[link(name = "CoreServices", kind = "framework")]
    unsafe extern "C" {
        fn LSCopyDefaultHandlerForURLScheme(scheme: CFStringRef) -> CFStringRef;
        fn LSSetDefaultHandlerForURLScheme(scheme: CFStringRef, handler: CFStringRef) -> i32;
    }

    pub fn default_handler(scheme: &str) -> Option<String> {
        let s = CFString::new(scheme);
        // SAFETY: LSCopy… follows the Create rule; a null result is handled.
        unsafe {
            let r = LSCopyDefaultHandlerForURLScheme(s.as_concrete_TypeRef());
            if r.is_null() { None } else { Some(CFString::wrap_under_create_rule(r).to_string()) }
        }
    }

    pub fn set_default_handler(scheme: &str, bundle_id: &str) -> Result<(), i32> {
        let (s, b) = (CFString::new(scheme), CFString::new(bundle_id));
        // SAFETY: both CFStrings outlive the call.
        let code = unsafe { LSSetDefaultHandlerForURLScheme(s.as_concrete_TypeRef(), b.as_concrete_TypeRef()) };
        if code == 0 { Ok(()) } else { Err(code) }
    }

    /// Running from inside a `.app` bundle (not `cargo run` / `tauri dev`).
    pub fn running_as_bundle() -> bool {
        std::env::current_exe().ok().is_some_and(|p| p.to_string_lossy().contains(".app/Contents/MacOS/"))
    }
}

#[cfg(not(target_os = "macos"))]
mod imp {
    pub fn default_handler(_: &str) -> Option<String> {
        None
    }
    pub fn set_default_handler(_: &str, _: &str) -> Result<(), i32> {
        Err(-1)
    }
    pub fn running_as_bundle() -> bool {
        false
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn reads_the_current_handler_without_changing_it() {
        // Read-only: never calls the setter (tests must not change this Mac's default).
        let s = super::status("com.peregrine.app.unit-test-never-default");
        assert!(!s.is_default);
        assert!(!s.can_set, "cargo test does not run from a bundle");
        assert!(super::make_default("com.peregrine.app.unit-test-never-default").is_err());
    }
}
