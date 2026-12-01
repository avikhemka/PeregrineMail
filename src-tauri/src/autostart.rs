//! Launch at login (PRD §5.11 settings; key `app.launchAtLogin`, default off).
//!
//! A per-user LaunchAgent, `~/Library/LaunchAgents/<bundle id>.plist`, the same mechanism
//! tauri-plugin-autostart uses in its LaunchAgent mode, written here directly (a dozen lines,
//! testable, no plugin, no webview permission). SMAppService was considered: its main-app login
//! item cannot pass arguments, so the app could not tell a login launch from a user launch and
//! start hidden; its agent form needs a plist inside the signed bundle. The LaunchAgent:
//!
//! - in a bundle, runs `/usr/bin/open -g -a <Peregrine.app> --args --hidden`, so the launch
//!   goes through LaunchServices (one instance, normal app identity) without taking focus
//!   (no `-j`: an app launched NSApp-hidden would need an unhide before the tray could show
//!   its window, and the window is created hidden anyway);
//!   outside a bundle (`tauri dev`), runs the executable with `--hidden`.
//! - `--hidden` keeps the main window hidden; the menu-bar helper (`tray`) and the Dock icon
//!   open it. Engines and the scheduler start as usual.
//! - `AssociatedBundleIdentifiers` makes System Settings › Login Items show it as Peregrine.
//!
//! The setting is the source of truth: `settings_set` applies a change at once, and launch
//! reconciles (writes a missing or stale plist when on; removes ours when off). A plist that
//! points at a different copy of the app that still exists (another build) is left alone by
//! the launch reconcile, on or off, so a dev instance with its own `PEREGRINE_HOME` can
//! neither remove nor take over the installed app's login item. A plist whose target is gone
//! (the app moved) is rewritten. Flipping the toggle always wins.

use std::io;
use std::path::{Path, PathBuf};

pub const SETTING_KEY: &str = "app.launchAtLogin";
pub const HIDDEN_ARG: &str = "--hidden";

/// Started by the login item: keep the main window hidden.
pub fn launched_hidden() -> bool {
    std::env::args().skip(1).any(|a| a == HIDDEN_ARG)
}

pub fn agents_dir() -> Option<PathBuf> {
    dirs::home_dir().map(|h| h.join("Library/LaunchAgents"))
}

/// `<x>.app` when `exe` is `<x>.app/Contents/MacOS/<bin>`.
pub fn bundle_of(exe: &Path) -> Option<PathBuf> {
    let macos = exe.parent()?;
    let contents = macos.parent()?;
    let app = contents.parent()?;
    (macos.file_name()? == "MacOS"
        && contents.file_name()? == "Contents"
        && app.extension().is_some_and(|e| e.eq_ignore_ascii_case("app")))
    .then(|| app.to_path_buf())
}

pub fn program_args(exe: &Path) -> Vec<String> {
    match bundle_of(exe) {
        Some(app) => vec![
            "/usr/bin/open".into(),
            "-g".into(),
            "-a".into(),
            app.display().to_string(),
            "--args".into(),
            HIDDEN_ARG.into(),
        ],
        None => vec![exe.display().to_string(), HIDDEN_ARG.into()],
    }
}

fn esc(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

pub fn plist_xml(label: &str, args: &[String]) -> String {
    let mut a = String::new();
    for x in args {
        a.push_str(&format!("\t\t<string>{}</string>\n", esc(x)));
    }
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n\
<plist version=\"1.0\">\n<dict>\n\
\t<key>Label</key>\n\t<string>{l}</string>\n\
\t<key>ProgramArguments</key>\n\t<array>\n{a}\t</array>\n\
\t<key>RunAtLoad</key>\n\t<true/>\n\
\t<key>KeepAlive</key>\n\t<false/>\n\
\t<key>ProcessType</key>\n\t<string>Interactive</string>\n\
\t<key>LimitLoadToSessionType</key>\n\t<string>Aqua</string>\n\
\t<key>AssociatedBundleIdentifiers</key>\n\t<array>\n\t\t<string>{l}</string>\n\t</array>\n\
</dict>\n</plist>\n",
        l = esc(label),
    )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    Unchanged,
    Written,
    Removed,
    /// The existing plist launches another copy of the app: left alone by the launch reconcile.
    KeptForeign,
}

/// The LaunchAgent for one app copy.
pub struct LoginItem {
    pub dir: PathBuf,
    pub label: String,
    pub args: Vec<String>,
}

impl LoginItem {
    pub fn for_current_exe(label: &str) -> io::Result<Self> {
        let exe = std::env::current_exe()?;
        let dir = agents_dir().ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "no home directory"))?;
        Ok(Self { dir, label: label.into(), args: program_args(&exe) })
    }

    pub fn path(&self) -> PathBuf {
        self.dir.join(format!("{}.plist", self.label))
    }

    fn wanted(&self) -> String {
        plist_xml(&self.label, &self.args)
    }

    fn is_ours(&self, existing: &str) -> bool {
        target_of(existing).as_deref() == Some(launch_target(&self.args))
    }

    /// An existing plist that launches another copy of the app, one that is still installed.
    fn is_live_foreign(&self, existing: &str) -> bool {
        match target_of(existing) {
            Some(t) => t != launch_target(&self.args) && Path::new(&t).exists(),
            None => false,
        }
    }

    /// Make the system match `enabled`. `explicit` = the user just flipped the toggle, so
    /// "off" removes the item even when it points at another copy of the app.
    pub fn apply(&self, enabled: bool, explicit: bool) -> io::Result<Outcome> {
        let path = self.path();
        let existing = std::fs::read_to_string(&path).ok();
        if enabled {
            let want = self.wanted();
            if existing.as_deref() == Some(want.as_str()) {
                return Ok(Outcome::Unchanged);
            }
            if !explicit && existing.as_deref().is_some_and(|e| self.is_live_foreign(e)) {
                return Ok(Outcome::KeptForeign);
            }
            std::fs::create_dir_all(&self.dir)?;
            let tmp = path.with_extension("plist.tmp");
            std::fs::write(&tmp, want)?;
            std::fs::rename(&tmp, &path)?;
            Ok(Outcome::Written)
        } else {
            match existing {
                None => Ok(Outcome::Unchanged),
                Some(e) if !explicit && !self.is_ours(&e) => Ok(Outcome::KeptForeign),
                Some(_) => {
                    std::fs::remove_file(&path)?;
                    Ok(Outcome::Removed)
                }
            }
        }
    }
}

/// What a `ProgramArguments` array launches: the bundle after `open … -a`, else the executable.
fn launch_target(args: &[String]) -> &str {
    if args.first().map(String::as_str) == Some("/usr/bin/open")
        && let Some(i) = args.iter().position(|a| a == "-a")
        && let Some(t) = args.get(i + 1)
    {
        return t;
    }
    args.first().map(String::as_str).unwrap_or("")
}

fn unesc(s: &str) -> String {
    s.replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"").replace("&apos;", "'").replace("&amp;", "&")
}

/// Launch target of an existing plist (ours or another copy's), from its `ProgramArguments`.
fn target_of(plist: &str) -> Option<String> {
    let rest = &plist[plist.find("<key>ProgramArguments</key>")?..];
    let arr = &rest[rest.find("<array>")? + 7..rest.find("</array>")?];
    let args: Vec<String> = arr
        .split("<string>")
        .skip(1)
        .filter_map(|x| x.split_once("</string>").map(|(v, _)| unesc(v)))
        .collect();
    let t = launch_target(&args);
    (!t.is_empty()).then(|| t.to_string())
}

/// Launch-time reconcile; failures are logged, never fatal.
pub fn reconcile(label: &str, enabled: bool) {
    match LoginItem::for_current_exe(label).and_then(|li| li.apply(enabled, false)) {
        Ok(Outcome::Unchanged) => {}
        Ok(o) => log::info!("launch at login: {o:?}"),
        Err(e) => log::warn!("launch at login: {e}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(dir: &Path, exe: &str) -> LoginItem {
        LoginItem { dir: dir.to_path_buf(), label: "com.peregrine.app".into(), args: program_args(Path::new(exe)) }
    }

    #[test]
    fn bundle_launch_goes_through_open() {
        let a = program_args(Path::new("/Applications/Peregrine.app/Contents/MacOS/peregrine"));
        assert_eq!(a, ["/usr/bin/open", "-g", "-a", "/Applications/Peregrine.app", "--args", "--hidden"]);
        let dev = program_args(Path::new("/src/target/debug/peregrine"));
        assert_eq!(dev, ["/src/target/debug/peregrine", "--hidden"]);
        assert_eq!(bundle_of(Path::new("/x/Contents/MacOS/p")), None);
    }

    #[test]
    fn plist_shape_and_escaping() {
        let x = plist_xml("com.peregrine.app", &["/A & B/<p>".into(), "--hidden".into()]);
        assert!(x.contains("<key>Label</key>\n\t<string>com.peregrine.app</string>"));
        assert!(x.contains("<string>/A &amp; B/&lt;p&gt;</string>"));
        assert!(x.contains("<key>RunAtLoad</key>\n\t<true/>"));
        assert!(x.contains("<string>--hidden</string>"));
    }

    #[test]
    fn apply_writes_reconciles_and_removes() {
        let d = tempfile::tempdir().unwrap();
        // Paths that do not exist: the "moved" case below needs the old copy to be gone.
        let li = item(d.path(), "/nonexistent-peregrine-test/Peregrine.app/Contents/MacOS/peregrine");
        assert_eq!(li.apply(false, false).unwrap(), Outcome::Unchanged);
        assert_eq!(li.apply(true, true).unwrap(), Outcome::Written);
        assert!(li.path().exists());
        assert_eq!(li.apply(true, false).unwrap(), Outcome::Unchanged);
        // App moved: the stale plist is rewritten at launch.
        let moved = item(d.path(), "/nonexistent-peregrine-test/moved/Peregrine.app/Contents/MacOS/peregrine");
        assert_eq!(moved.apply(true, false).unwrap(), Outcome::Written);
        assert!(std::fs::read_to_string(moved.path()).unwrap().contains("/nonexistent-peregrine-test/moved/Peregrine.app"));
        assert_eq!(moved.apply(false, false).unwrap(), Outcome::Removed);
        assert!(!moved.path().exists());
    }

    #[test]
    fn launch_reconcile_leaves_another_copys_item() {
        let d = tempfile::tempdir().unwrap();
        let installed = item(d.path(), "/Applications/Peregrine.app/Contents/MacOS/peregrine");
        installed.apply(true, true).unwrap();
        let dev = item(d.path(), "/src/target/debug/peregrine");
        assert_eq!(dev.apply(false, false).unwrap(), Outcome::KeptForeign);
        assert!(installed.path().exists());
        // The user turning it off explicitly removes it whatever it points at.
        assert_eq!(dev.apply(false, true).unwrap(), Outcome::Removed);
    }

    #[test]
    fn launch_reconcile_does_not_take_over_a_live_copys_item() {
        let d = tempfile::tempdir().unwrap();
        // Another copy that exists on disk (a real directory stands in for the bundle).
        let other_app = d.path().join("Other Peregrine.app");
        std::fs::create_dir_all(other_app.join("Contents/MacOS")).unwrap();
        let other_exe = other_app.join("Contents/MacOS/peregrine");
        let other = item(d.path(), other_exe.to_str().unwrap());
        assert_eq!(other.apply(true, true).unwrap(), Outcome::Written);
        assert_eq!(target_of(&std::fs::read_to_string(other.path()).unwrap()).as_deref(), other_app.to_str());

        let dev = item(d.path(), "/src/target/debug/peregrine");
        assert_eq!(dev.apply(true, false).unwrap(), Outcome::KeptForeign);
        assert!(std::fs::read_to_string(dev.path()).unwrap().contains("Other Peregrine.app"));
        // Flipping the toggle on in the dev copy takes it over.
        assert_eq!(dev.apply(true, true).unwrap(), Outcome::Written);
        assert_eq!(target_of(&std::fs::read_to_string(dev.path()).unwrap()).as_deref(), Some("/src/target/debug/peregrine"));
    }

    #[test]
    fn target_parsing_round_trips_escapes() {
        let args = program_args(Path::new("/Apps/A & <B>.app/Contents/MacOS/p"));
        assert_eq!(target_of(&plist_xml("l", &args)).as_deref(), Some("/Apps/A & <B>.app"));
        assert_eq!(target_of("<plist/>"), None);
    }
}
