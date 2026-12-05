//! Safe opening of attachments (docs/attachments.md §3.4). Preview, open and drag-out act on a
//! copy in the app cache, never on the engine's own file under `files/`:
//!
//! - `materialize` clones the engine's file to `<cache>/<file id>/<name>` (`std::fs::copy` is an
//!   APFS clone on macOS: instant, no extra disk), marks it read-only and sets
//!   `com.apple.quarantine`, so an edit can never land in the mail store and macOS runs its own
//!   Gatekeeper check on anything that executes.
//! - `save_into` copies into a folder (Downloads by default) under a name that never overwrites
//!   (`Invoice (1).pdf`), also quarantined.
//! - `is_program` names the types that can run code: Open asks first for those.
//! - `sweep` drops cached copies older than a week (at launch).
//!
//! The mail DB and the engine's `files/` tree are only ever read here.

use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use anyhow::{Context, Result};

use super::files::{FileInfo, save_name};

/// Cached copies older than this are removed by `sweep`.
pub const CACHE_MAX_AGE: Duration = Duration::from_secs(7 * 24 * 3600);

/// Extensions that run code or open something that can (a web page, a link file).
const PROGRAM_EXTS: &[&str] = &[
    "app", "command", "terminal", "tool", "sh", "zsh", "bash", "csh", "scpt", "scptd", "applescript", "workflow",
    "action", "pkg", "mpkg", "dmg", "jar", "jnlp", "exe", "bat", "cmd", "com", "msi", "ps1", "vbs", "html", "htm",
    "xhtml", "svg", "webloc", "inetloc", "fileloc", "url", "py", "pl", "rb", "js", "mobileconfig", "prefpane",
    "saver", "shortcut", "hta", "scr", "lnk", "xlsm", "docm", "pptm", "xltm", "dotm", "potm", "ppsm", "xlam", "ppam",
];

/// True for a file Open should confirm first: a program by its extension, or (on disk) a file
/// with an executable bit.
pub fn is_program(name: &str, path: Option<&Path>) -> bool {
    let ext = name.rsplit_once('.').map(|(_, e)| e.trim().to_ascii_lowercase()).unwrap_or_default();
    if PROGRAM_EXTS.contains(&ext.as_str()) {
        return true;
    }
    #[cfg(unix)]
    if let Some(p) = path {
        use std::os::unix::fs::PermissionsExt;
        if std::fs::metadata(p).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0) {
            return true;
        }
    }
    let _ = path;
    false
}

/// The value macOS writes for a downloaded file: flags 0081 (downloaded, not yet approved),
/// the time in hex, the agent's name.
fn quarantine_value() -> String {
    let secs = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    format!("0081;{secs:08x};Peregrine;")
}

/// Set `com.apple.quarantine` on `p` (macOS; a no-op elsewhere).
pub fn quarantine(p: &Path) -> Result<()> {
    #[cfg(target_os = "macos")]
    {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;
        let path = CString::new(p.as_os_str().as_bytes()).context("path with a NUL")?;
        let name = CString::new("com.apple.quarantine").expect("static");
        let v = quarantine_value();
        // SAFETY: valid C strings and a buffer of the given length.
        let r = unsafe { libc::setxattr(path.as_ptr(), name.as_ptr(), v.as_ptr().cast(), v.len(), 0, 0) };
        if r != 0 {
            return Err(std::io::Error::last_os_error()).context("could not mark the file as downloaded");
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (p, quarantine_value());
    Ok(())
}

/// The quarantine attribute's value, if set (tests and checks).
#[cfg_attr(not(test), allow(dead_code))]
pub fn quarantine_of(p: &Path) -> Option<String> {
    #[cfg(target_os = "macos")]
    {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;
        let path = CString::new(p.as_os_str().as_bytes()).ok()?;
        let name = CString::new("com.apple.quarantine").ok()?;
        let mut buf = vec![0u8; 256];
        // SAFETY: the buffer is as long as we say.
        let n = unsafe { libc::getxattr(path.as_ptr(), name.as_ptr(), buf.as_mut_ptr().cast(), buf.len(), 0, 0) };
        if n < 0 {
            return None;
        }
        buf.truncate(n as usize);
        String::from_utf8(buf).ok()
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = p;
        None
    }
}

fn set_read_only(p: &Path) -> std::io::Result<()> {
    let mut perm = std::fs::metadata(p)?.permissions();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        // r--r--r--: no write, and no execute bit carried over from the mail.
        perm.set_mode(0o444);
    }
    #[cfg(not(unix))]
    perm.set_readonly(true);
    std::fs::set_permissions(p, perm)
}

/// `<cache>/<file id>/<name>`. The id is a plain identifier (checked by `files::local_path`).
fn cache_path(cache_root: &Path, info: &FileInfo) -> PathBuf {
    cache_root.join(info.id.to_lowercase()).join(save_name(info))
}

/// The read-only, quarantined copy of `src` (the engine's file) that preview and open act on.
/// Reused while its size still matches the source's and it is not older than the source.
pub fn materialize(cache_root: &Path, info: &FileInfo, src: &Path) -> Result<PathBuf> {
    let dest = cache_path(cache_root, info);
    let src_meta = std::fs::metadata(src).context("the attachment is not on disk")?;
    if let Ok(m) = std::fs::metadata(&dest)
        && m.len() == src_meta.len()
        && m.modified().ok() >= src_meta.modified().ok()
    {
        return Ok(dest);
    }
    let dir = dest.parent().expect("cache path has a parent");
    std::fs::create_dir_all(dir)?;
    if dest.exists() {
        // A stale copy is read-only: make it writable so it can be replaced.
        let _ = std::fs::remove_file(&dest);
    }
    std::fs::copy(src, &dest).context("could not copy the attachment")?;
    // The flag first: a read-only file takes no new extended attribute.
    quarantine(&dest)?;
    set_read_only(&dest)?;
    Ok(dest)
}

/// `name` → `name (1)`, `name (2)`, … before the extension, until nothing exists at that path.
pub fn free_name(dir: &Path, name: &str) -> PathBuf {
    let first = dir.join(name);
    if !first.exists() {
        return first;
    }
    let (stem, ext) = match name.rsplit_once('.') {
        Some((s, e)) if !s.is_empty() => (s.to_string(), format!(".{e}")),
        _ => (name.to_string(), String::new()),
    };
    for n in 1..10_000 {
        let p = dir.join(format!("{stem} ({n}){ext}"));
        if !p.exists() {
            return p;
        }
    }
    dir.join(format!("{stem} ({}){ext}", crate::appdb::now_unix()))
}

/// Copy `src` into `dir` under the attachment's name (never overwriting) and quarantine it.
pub fn save_into(dir: &Path, info: &FileInfo, src: &Path) -> Result<PathBuf> {
    std::fs::create_dir_all(dir).with_context(|| format!("could not open the folder {}", dir.display()))?;
    let dest = free_name(dir, &save_name(info));
    std::fs::copy(src, &dest).with_context(|| format!("could not save into {}", dir.display()))?;
    // The copy keeps the source's permission bits: drop any execute bit.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(m) = std::fs::metadata(&dest) {
            let mut perm = m.permissions();
            perm.set_mode(perm.mode() & !0o111 | 0o600);
            let _ = std::fs::set_permissions(&dest, perm);
        }
    }
    quarantine(&dest)?;
    Ok(dest)
}

/// Remove cached copies whose folder is older than `max_age`. Returns how many went.
pub fn sweep(cache_root: &Path, max_age: Duration) -> usize {
    let Ok(rd) = std::fs::read_dir(cache_root) else { return 0 };
    let now = SystemTime::now();
    let mut n = 0;
    for e in rd.flatten() {
        let p = e.path();
        let old = e.metadata().ok().and_then(|m| m.modified().ok()).and_then(|t| now.duration_since(t).ok()).is_some_and(|age| age >= max_age);
        if old && p.is_dir() {
            // Copies are read-only files; their folder is writable, so remove_dir_all works.
            if std::fs::remove_dir_all(&p).is_ok() {
                n += 1;
            }
        }
    }
    n
}

#[cfg(test)]
mod tests {
    use super::*;

    fn info(id: &str, name: &str) -> FileInfo {
        FileInfo {
            id: id.into(),
            account_id: "a".into(),
            message_id: "m".into(),
            filename: name.into(),
            local_filename: None,
            size: 5,
            content_type: "application/pdf".into(),
        }
    }

    #[test]
    fn materialize_makes_a_read_only_quarantined_copy_and_reuses_it() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("engine.pdf");
        std::fs::write(&src, b"%PDF-").unwrap();
        let cache = dir.path().join("cache");
        let p = materialize(&cache, &info("abcd1234", "Invoice.pdf"), &src).unwrap();
        assert_eq!(p, cache.join("abcd1234").join("Invoice.pdf"));
        assert_eq!(std::fs::read(&p).unwrap(), b"%PDF-");
        assert!(std::fs::metadata(&p).unwrap().permissions().readonly(), "copy is read-only");
        assert!(std::fs::write(&p, b"edited").is_err(), "an edit can't land in the copy");
        if cfg!(target_os = "macos") {
            let q = quarantine_of(&p).expect("quarantine flag set");
            assert!(q.starts_with("0081;") && q.ends_with(";Peregrine;"), "{q}");
        }
        // The engine's file is untouched (writable, no flag).
        assert!(!std::fs::metadata(&src).unwrap().permissions().readonly());
        assert!(quarantine_of(&src).is_none());
        // Reused while it matches.
        let t0 = std::fs::metadata(&p).unwrap().modified().unwrap();
        let p2 = materialize(&cache, &info("abcd1234", "Invoice.pdf"), &src).unwrap();
        assert_eq!(p2, p);
        assert_eq!(std::fs::metadata(&p2).unwrap().modified().unwrap(), t0);
        // A different source (size changed) replaces it.
        std::fs::write(&src, b"%PDF-1.7 longer").unwrap();
        let p3 = materialize(&cache, &info("abcd1234", "Invoice.pdf"), &src).unwrap();
        assert_eq!(std::fs::read(&p3).unwrap(), b"%PDF-1.7 longer");
    }

    #[test]
    fn programs_are_named_by_extension_or_executable_bit() {
        for n in ["update.command", "Setup.PKG", "x.app", "page.html", "a.svg", "link.webloc", "run.sh", "tool.jar", "VPN.mobileconfig", "Budget.xlsm", "Memo.DOCM", "x.scr", "a.lnk", "b.shortcut"] {
            assert!(is_program(n, None), "{n}");
        }
        for n in ["Invoice.pdf", "budget.xlsx", "photo.jpeg", "notes.md", "archive.zip", "noext"] {
            assert!(!is_program(n, None), "{n}");
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let dir = tempfile::tempdir().unwrap();
            let p = dir.path().join("readme");
            std::fs::write(&p, b"#!/bin/sh").unwrap();
            assert!(!is_program("readme", Some(&p)));
            std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
            assert!(is_program("readme", Some(&p)), "executable bit");
        }
    }

    #[test]
    fn save_never_overwrites_and_quarantines() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("src");
        std::fs::write(&src, b"one").unwrap();
        let out = dir.path().join("Downloads");
        let a = save_into(&out, &info("f1", "Invoice.pdf"), &src).unwrap();
        let b = save_into(&out, &info("f1", "Invoice.pdf"), &src).unwrap();
        let c = save_into(&out, &info("f1", "Invoice.pdf"), &src).unwrap();
        assert_eq!(a.file_name().unwrap(), "Invoice.pdf");
        assert_eq!(b.file_name().unwrap(), "Invoice (1).pdf");
        assert_eq!(c.file_name().unwrap(), "Invoice (2).pdf");
        let d = save_into(&out, &info("f2", "README"), &src).unwrap();
        let e = save_into(&out, &info("f2", "README"), &src).unwrap();
        assert_eq!((d.file_name().unwrap(), e.file_name().unwrap()), ("README".as_ref(), "README (1)".as_ref()));
        if cfg!(target_os = "macos") {
            assert!(quarantine_of(&a).is_some());
        }
        // A name that tries to leave the folder stays in it.
        let x = save_into(&out, &info("f3", "../../evil.pdf"), &src).unwrap();
        assert_eq!(x.parent().unwrap(), out);
    }

    #[test]
    fn sweep_removes_only_old_copies() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("src");
        std::fs::write(&src, b"x").unwrap();
        let cache = dir.path().join("cache");
        materialize(&cache, &info("old1", "a.pdf"), &src).unwrap();
        materialize(&cache, &info("new1", "b.pdf"), &src).unwrap();
        assert_eq!(sweep(&cache, Duration::from_secs(3600)), 0);
        assert_eq!(sweep(&cache, Duration::ZERO), 2, "read-only copies are removed too");
        assert!(!cache.join("old1").exists());
    }

    /// Bench (scripts/bench.sh): reading.export.materialize (a fresh 10 MB copy) and
    /// reading.preview_prepare (10 files already cached, reused).
    #[test]
    #[ignore]
    fn timing_materialize() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("big.pdf");
        std::fs::write(&src, vec![7u8; 10_000_000]).unwrap();
        let cache = dir.path().join("cache");
        let pct = |mut v: Vec<f64>, p: f64| {
            v.sort_by(|a, b| a.partial_cmp(b).unwrap());
            v[((v.len() - 1) as f64 * p).round() as usize]
        };
        let mut fresh = Vec::new();
        for i in 0..40 {
            let inf = info(&format!("fresh{i:04}"), "big.pdf");
            let t = std::time::Instant::now();
            materialize(&cache, &inf, &src).unwrap();
            fresh.push(t.elapsed().as_secs_f64() * 1000.0);
        }
        println!("BENCH reading.export.materialize p50 {:.3} ms p95 {:.3} ms max {:.3} ms", pct(fresh.clone(), 0.5), pct(fresh.clone(), 0.95), pct(fresh, 1.0));
        let set: Vec<FileInfo> = (0..10).map(|i| info(&format!("set{i:04}"), &format!("f{i}.pdf"))).collect();
        for f in &set {
            materialize(&cache, f, &src).unwrap();
        }
        let mut warm = Vec::new();
        for _ in 0..60 {
            let t = std::time::Instant::now();
            for f in &set {
                materialize(&cache, f, &src).unwrap();
            }
            warm.push(t.elapsed().as_secs_f64() * 1000.0);
        }
        println!("BENCH reading.preview_prepare p50 {:.3} ms p95 {:.3} ms max {:.3} ms", pct(warm.clone(), 0.5), pct(warm.clone(), 0.95), pct(warm, 1.0));
    }
}
