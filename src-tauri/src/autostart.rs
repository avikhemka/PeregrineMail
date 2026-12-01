//! Launch at login (PRD §5.11 settings; key `app.launchAtLogin`, default off).
//!
//! A per-user LaunchAgent, `~/Library/LaunchAgents/<bundle id>.plist`, the same mechanism
//! tauri-plugin-autostart uses in its LaunchAgent mode, written here directly (a dozen lines,
//! testable, no plugin, no webview permission). SMAppService was considered: its main-app login
//! item cannot pass arguments, so the app could not tell a login launch from a user launch and
//! start hidden; its agent form needs a plist inside the signed bundle. The LaunchAgent:
//!
//! - in a bundle, runs `/usr/bin/open -j -g -a <Peregrine.app> --args --hidden`, so the launch
//!   goes through LaunchServices (one instance, normal app identity) without taking focus;
//!   outside a bundle (`tauri dev`), runs the executable with `--hidden`.
//! - `--hidden` keeps the main window hidden; the menu-bar helper (`tray`) and the Dock icon
//!   open it. Engines and the scheduler start as usual.
//! - `AssociatedBundleIdentifiers` makes System Settings › Login Items show it as Peregrine.
//!
//! The setting is the source of truth: `settings_set` applies a change at once, and launch
//! reconciles (writes a missing or stale plist when on; removes ours when off). A plist that
//! points at a different copy of the app (another build) is left alone when off, so a dev
//! instance with its own `PEREGRINE_HOME` cannot remove the installed app's login item.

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
            "-j".into(),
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
    /// Off, but the existing plist launches another copy of the app: left alone.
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
        // Our launch target (bundle path or executable) appears in the plist.
        let target = self.args.iter().find(|a| a.ends_with(".app")).unwrap_or(&self.args[0]);
        existing.contains(&format!("<string>{}</string>", esc(target)))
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
        assert_eq!(a, ["/usr/bin/open", "-j", "-g", "-a", "/Applications/Peregrine.app", "--args", "--hidden"]);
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
        let li = item(d.path(), "/Applications/Peregrine.app/Contents/MacOS/peregrine");
        assert_eq!(li.apply(false, false).unwrap(), Outcome::Unchanged);
        assert_eq!(li.apply(true, true).unwrap(), Outcome::Written);
        assert!(li.path().exists());
        assert_eq!(li.apply(true, false).unwrap(), Outcome::Unchanged);
        // App moved: the stale plist is rewritten at launch.
        let moved = item(d.path(), "/Users/me/Applications/Peregrine.app/Contents/MacOS/peregrine");
        assert_eq!(moved.apply(true, false).unwrap(), Outcome::Written);
        assert!(std::fs::read_to_string(moved.path()).unwrap().contains("/Users/me/Applications/Peregrine.app"));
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
}
