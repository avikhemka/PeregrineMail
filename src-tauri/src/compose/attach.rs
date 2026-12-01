//! Attachment staging: copies under the engine's `files/<id>/` tree (engine-protocol §1.3),
//! where `SendDraftTask` reads them (`localFilename` names the copy, as Mailspring does).

use std::path::Path;

use super::ids::{engine_filename_on_disk, file_path, new_id, safe_filename};
use super::load::SourceFile;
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
