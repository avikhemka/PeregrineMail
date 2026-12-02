//! READ-4: attachments. The engine writes every attachment of a message to
//! `files/<id[0:2]>/<id[2:4]>/<id>/<name>` when it fetches that message's body
//! (engine-protocol §1.3, `MailProcessor.cpp` "write them to disk"); there is no per-file
//! download command. So "download on demand" = send `need-bodies` for the file's message
//! (the engine refetches a stored body when a file of the message is missing on disk, patch
//! 0009 in `SyncWorker::idleCycleIteration`; with all files present it skips the fetch)
//! and wait for the file to appear, reporting `file:progress`.

use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use rusqlite::{Connection, OptionalExtension};
use serde::Deserialize;

/// What the UI needs to locate and present a stored attachment.
#[derive(Debug, Clone, PartialEq)]
pub struct FileInfo {
    pub id: String,
    pub account_id: String,
    pub message_id: String,
    pub filename: String,
    pub local_filename: Option<String>,
    pub size: u64,
    pub content_type: String,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct FileJson {
    #[serde(rename = "messageId")]
    message_id: String,
    filename: Option<String>,
    #[serde(rename = "localFilename")]
    local_filename: Option<String>,
    size: Option<f64>,
    #[serde(rename = "contentType")]
    content_type: Option<String>,
}

pub fn lookup(c: &Connection, file_id: &str) -> Result<Option<FileInfo>> {
    let row: Option<(Option<String>, Option<String>, Option<String>)> = c
        .prepare_cached("SELECT data, accountId, filename FROM File WHERE id = ?1")?
        .query_row([file_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .optional()?;
    let Some((data, account_id, col_name)) = row else { return Ok(None) };
    let f: FileJson = data.as_deref().and_then(|d| serde_json::from_str(d).ok()).unwrap_or_default();
    Ok(Some(FileInfo {
        id: file_id.to_string(),
        account_id: account_id.unwrap_or_default(),
        message_id: f.message_id,
        filename: f.filename.or(col_name).unwrap_or_else(|| "attachment".into()),
        local_filename: f.local_filename,
        size: f.size.unwrap_or(0.0).max(0.0) as u64,
        content_type: f.content_type.unwrap_or_else(|| "application/octet-stream".into()),
    }))
}

/// The engine's on-disk name (`File::filenameOnDisk`), made safe as a single path component.
pub fn disk_name(info: &FileInfo) -> String {
    let name = info.local_filename.clone().unwrap_or_else(|| {
        info.filename.chars().map(|c| if "\\/:|?*><\"#".contains(c) { '-' } else { c }).collect()
    });
    let name = name.replace(['/', '\\', '\0'], "-");
    if name.is_empty() || name == "." || name == ".." { "file".into() } else { name }
}

/// `files/<id[0:2]>/<id[2:4]>/<id>/<name>`; None for ids that are not plain identifiers.
pub fn local_path(files_root: &Path, info: &FileInfo) -> Option<PathBuf> {
    let id = info.id.to_lowercase();
    if id.len() < 4 || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return None;
    }
    Some(files_root.join(&id[0..2]).join(&id[2..4]).join(&id).join(disk_name(info)))
}

/// The file is on disk (size 0 is accepted only when the File says 0 bytes).
pub fn is_present(p: &Path, info: &FileInfo) -> bool {
    std::fs::metadata(p).is_ok_and(|m| m.is_file() && (m.len() > 0 || info.size == 0))
}

/// A name for "Save as…" that cannot escape the chosen directory.
pub fn save_name(info: &FileInfo) -> String {
    let n: String = info
        .filename
        .chars()
        .map(|c| if c == '/' || c == '\\' || c == ':' || c.is_control() { '-' } else { c })
        .collect();
    let n = n.trim().trim_start_matches('.').to_string();
    if n.is_empty() { "attachment".into() } else { n }
}

/// Inline (`cid:`) images handed to the frame as data URLs: raster images ≤ 10 MB.
pub const MAX_INLINE_BYTES: u64 = 10 * 1024 * 1024;

pub fn read_data_url(p: &Path, info: &FileInfo) -> Result<String> {
    let meta = std::fs::metadata(p).context("file not on disk")?;
    if meta.len() > MAX_INLINE_BYTES {
        bail!("inline image too large");
    }
    let bytes = std::fs::read(p)?;
    let mime = super::images::sniff(&bytes)
        .or_else(|| {
            let ct = info.content_type.to_ascii_lowercase();
            (ct.starts_with("image/") && !ct.contains("svg")).then_some("application/octet-stream")
        })
        .filter(|m| m.starts_with("image/"))
        .context("not a supported image")?;
    Ok(super::images::data_url(mime, &bytes))
}
