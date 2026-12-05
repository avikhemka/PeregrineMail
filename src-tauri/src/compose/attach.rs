//! Attachment staging: copies under the engine's `files/<id>/` tree (engine-protocol §1.3),
//! where `SendDraftTask` reads them (`localFilename` names the copy, as Mailspring does).

use std::path::Path;

use sha2::{Digest, Sha256};

use super::ids::{engine_filename_on_disk, file_path, new_id, safe_filename};
use super::inline::CID_SUFFIX;
use super::load::{SourceFile, SourceMessage};
use super::{ComposeError, MAX_ATTACHMENT_BYTES, Result, StoredFile};

pub fn guess_content_type(name: &str) -> &'static str {
    let ext = name.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()).unwrap_or_default();
    match ext.as_str() {
        "pdf" => "application/pdf",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "heic" => "image/heic",
        "svg" => "image/svg+xml",
        "txt" => "text/plain",
        "csv" => "text/csv",
        "html" | "htm" => "text/html",
        "ics" => "text/calendar",
        "zip" => "application/zip",
        "doc" => "application/msword",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xls" => "application/vnd.ms-excel",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "ppt" => "application/vnd.ms-powerpoint",
        "pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "mp4" => "video/mp4",
        "mov" => "video/quicktime",
        "mp3" => "audio/mpeg",
        "eml" => "message/rfc822",
        _ => "application/octet-stream",
    }
}

/// Copy a user file into `files/<new id>/<safe name>`.
pub fn stage(files_root: &Path, src: &Path, inline: bool) -> Result<StoredFile> {
    let meta = std::fs::metadata(src)
        .map_err(|e| ComposeError::Invalid(format!("cannot read {}: {e}", src.display())))?;
    if meta.is_dir() {
        return Err(ComposeError::Invalid(format!(
            "{} is a folder; compress it and attach the archive",
            src.display()
        )));
    }
    if meta.len() > MAX_ATTACHMENT_BYTES {
        return Err(ComposeError::Invalid(format!(
            "{} is larger than 25 MB",
            src.display()
        )));
    }
    let filename = src
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "Unnamed Attachment".into());
    let local = safe_filename(&filename);
    let id = new_id();
    let dest = file_path(files_root, &id, &local);
    std::fs::create_dir_all(dest.parent().expect("file path has a parent"))?;
    std::fs::copy(src, &dest)?; // clonefile on APFS
    Ok(StoredFile {
        content_type: guess_content_type(&filename).into(),
        filename,
        size: meta.len(),
        content_id: inline.then(|| format!("{}@peregrine", new_id())),
        local_filename: Some(local),
        part_id: None,
        message_id: None,
        path: Some(dest.to_string_lossy().into_owned()),
        owned: true,
        id,
    })
}

/// CMP-6 paste / file-picker bytes: write `bytes` as `files/<new id>/<safe name>`. `filename`
/// is a bare name (a pasted file's `File.name`): one with a path separator, NUL or nothing in
/// it is refused rather than guessed at.
pub fn stage_bytes(files_root: &Path, filename: &str, bytes: &[u8], inline: bool) -> Result<StoredFile> {
    let name = filename.trim();
    // Control characters (CR / LF among them) never belong in a name that ends up in a MIME
    // header; a name longer than a file system takes is refused, not cut.
    if name.is_empty()
        || name == "."
        || name == ".."
        || name.len() > 255
        || name.contains(['/', '\\'])
        || name.chars().any(char::is_control)
    {
        return Err(ComposeError::Invalid(format!("not a file name: {filename:?}")));
    }
    if bytes.len() as u64 > MAX_ATTACHMENT_BYTES {
        return Err(ComposeError::Invalid(format!("{name} is larger than 25 MB")));
    }
    let local = safe_filename(name);
    let id = new_id();
    let dest = file_path(files_root, &id, &local);
    std::fs::create_dir_all(dest.parent().expect("file path has a parent"))?;
    std::fs::write(&dest, bytes)?;
    Ok(StoredFile {
        content_type: guess_content_type(name).into(),
        filename: name.to_string(),
        size: bytes.len() as u64,
        content_id: inline.then(|| format!("{}@peregrine", new_id())),
        local_filename: Some(local),
        part_id: None,
        message_id: None,
        path: Some(dest.to_string_lossy().into_owned()),
        owned: true,
        id,
    })
}

/// Forward: give the draft its own copy of each original attachment. An original that is not
/// on disk yet (body not fetched) is carried as-is: it sends only once the engine has it.
pub fn copy_for_forward(files_root: &Path, files: &[SourceFile]) -> Vec<StoredFile> {
    files
        .iter()
        .map(|f| {
            let on_disk = f
                .local_filename
                .clone()
                .unwrap_or_else(|| engine_filename_on_disk(&f.filename));
            let src = file_path(files_root, &f.id, &on_disk);
            let carried = StoredFile {
                id: f.id.clone(),
                filename: f.filename.clone(),
                size: f.size,
                content_type: f.content_type.clone(),
                content_id: f.content_id.clone(),
                local_filename: f.local_filename.clone(),
                part_id: f.part_id.clone(),
                message_id: f.message_id.clone(),
                path: None,
                owned: false,
            };
            if !src.is_file() {
                return carried;
            }
            let id = new_id();
            let local = safe_filename(&f.filename);
            let dest = file_path(files_root, &id, &local);
            let ok = dest
                .parent()
                .map(std::fs::create_dir_all)
                .transpose()
                .and_then(|_| std::fs::copy(&src, &dest));
            match ok {
                Ok(_) => StoredFile {
                    id,
                    local_filename: Some(local),
                    part_id: None,
                    message_id: None,
                    path: Some(dest.to_string_lossy().into_owned()),
                    owned: true,
                    ..carried
                },
                Err(e) => {
                    log::warn!("compose: could not copy a forwarded attachment: {e}");
                    carried
                }
            }
        })
        .collect()
}

/// Delete a copy this app wrote (its whole `files/<id>/` directory). Never touches engine files.
pub fn remove_owned(files_root: &Path, f: &StoredFile) {
    if !f.owned {
        return;
    }
    let Some(local) = &f.local_filename else { return };
    let p = file_path(files_root, &f.id, local);
    if let Some(dir) = p.parent()
        && dir.starts_with(files_root)
        && dir.file_name().is_some_and(|n| n.to_string_lossy() == f.id.to_lowercase())
    {
        let _ = std::fs::remove_dir_all(dir);
    }
}

/// Forward (§3.5 step 2): a body image of the original stays in the quote as an inline part;
/// any other part with a Content-ID is forwarded as a normal attachment (no unreferenced
/// inline part is ever sent). A referenced image copy gets the Content-ID the editor's own
/// pasted images use (`<hash>@peregrine.inline`), so it shows in the editor (`inline::for_ui`),
/// leaves the draft when deleted from the body (`inline::extract`), and the editor's next save
/// maps to the same part. Returns the body with the `cid:` references renamed.
pub fn forward_inline(body: &str, files: &mut [StoredFile]) -> String {
    let mut out = body.to_string();
    for f in files.iter_mut() {
        let Some(cid) = f.content_id.clone() else { continue };
        let needle = format!("cid:{cid}");
        let image = f.content_type.to_ascii_lowercase().starts_with("image/");
        let bytes = (f.owned && image && out.contains(&needle)).then(|| f.path.as_deref().and_then(|p| std::fs::read(p).ok())).flatten();
        match bytes {
            Some(b) => {
                let hash = Sha256::digest(&b);
                let hex: String = hash[..16].iter().map(|x| format!("{x:02x}")).collect();
                let new = format!("{hex}{CID_SUFFIX}");
                out = out.replace(&needle, &format!("cid:{new}"));
                f.content_id = Some(new);
            }
            None => f.content_id = None,
        }
    }
    // References to parts we don't have (not downloaded, or not an image) can't render.
    strip_dangling_cid(&out, files)
}

/// Remove `<img src="cid:…">` whose part isn't in `files`.
fn strip_dangling_cid(body: &str, files: &[StoredFile]) -> String {
    static IMG: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r#"(?is)<img\b[^>]*\bsrc\s*=\s*["']?\s*cid:([^"'\s>]+)[^>]*>"#).expect("regex")
    });
    IMG.replace_all(body, |c: &regex::Captures| {
        let cid = &c[1];
        if files.iter().any(|f| f.content_id.as_deref() == Some(cid)) { c[0].to_string() } else { String::new() }
    })
    .into_owned()
}

/// A body image of its own message, not a file the sender attached: an image with a
/// Content-ID (signature logos, pasted screenshots).
pub fn looks_inline(f: &SourceFile) -> bool {
    f.content_id.is_some() && f.content_type.to_ascii_lowercase().starts_with("image/")
}

/// The files on messages other than `except`, newest copy of each name first, body images
/// left out (§3.5 step 4).
pub fn earlier_files<'a>(messages: &'a [SourceMessage], except: &str) -> Vec<&'a SourceFile> {
    let mut seen = std::collections::HashSet::new();
    let mut groups = Vec::new();
    for m in messages.iter().rev().filter(|m| m.id != except && !m.draft) {
        let g: Vec<&SourceFile> = m.files.iter().filter(|f| !looks_inline(f) && seen.insert(f.filename.to_lowercase())).collect();
        groups.push(g);
    }
    // Message order, then file order.
    groups.into_iter().rev().flatten().collect()
}

/// What the "+ N from earlier messages" chip says; None when there is nothing to offer.
pub fn earlier_summary(messages: &[SourceMessage], except: &str) -> Option<crate::types::EarlierFiles> {
    let fs = earlier_files(messages, except);
    (!fs.is_empty()).then(|| crate::types::EarlierFiles {
        count: fs.len() as u32,
        names: fs.iter().map(|f| f.filename.clone()).collect(),
        size: fs.iter().map(|f| f.size).sum(),
    })
}

/// The file the engine reads for `f` at send: our copy, or the engine's own file for a
/// forwarded original carried as-is.
pub fn on_disk(files_root: &Path, f: &StoredFile) -> bool {
    if f.owned {
        return f.path.as_deref().is_some_and(|p| Path::new(p).is_file());
    }
    let name = f.local_filename.clone().unwrap_or_else(|| engine_filename_on_disk(&f.filename));
    file_path(files_root, &f.id, &name).is_file()
}

/// A carried original that is on disk now: give the draft its own copy (as at creation).
pub fn adopt_downloaded(files_root: &Path, f: &StoredFile) -> Option<StoredFile> {
    if f.owned || !on_disk(files_root, f) {
        return None;
    }
    let src = SourceFile {
        id: f.id.clone(),
        filename: f.filename.clone(),
        size: f.size,
        content_type: f.content_type.clone(),
        content_id: f.content_id.clone(),
        local_filename: f.local_filename.clone(),
        part_id: f.part_id.clone(),
        message_id: f.message_id.clone(),
    };
    copy_for_forward(files_root, std::slice::from_ref(&src)).into_iter().find(|c| c.owned)
}
