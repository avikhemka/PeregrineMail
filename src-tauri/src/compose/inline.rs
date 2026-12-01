//! CMP-6 inline images. The editor pastes images as `data:` URIs, which Gmail and Outlook do
//! not display in received mail. On every save the body's `data:image/...;base64,` sources
//! become inline parts: the bytes are staged like an attachment (with a Content-ID) and the
//! `src` is rewritten to `cid:<Content-ID>`. The Content-ID is the content hash, so the same
//! image pasted again (or the editor re-sending its data: URI on the next autosave) maps to
//! the part already staged. Parts whose `cid:` is no longer in the body are dropped.
//! `for_ui` reverses the rewrite for the editor (a webview cannot show `cid:`).

use std::path::Path;
use std::sync::LazyLock;

use base64::Engine as _;
use regex::Regex;
use sha2::{Digest, Sha256};

use super::ids::{file_path, new_id};
use super::{Result, StoredFile, attach};

/// Content-ID suffix of the parts this module creates.
pub const CID_SUFFIX: &str = "@peregrine.inline";

static DATA_SRC: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)src\s*=\s*"data:(image/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)""#).expect("regex")
});

fn ext_for(ct: &str) -> &'static str {
    match ct.to_ascii_lowercase().as_str() {
        "image/png" => "png",
        "image/jpeg" | "image/jpg" => "jpg",
        "image/gif" => "gif",
        "image/webp" => "webp",
        "image/svg+xml" => "svg",
        "image/heic" => "heic",
        _ => "img",
    }
}

fn is_ours(f: &StoredFile) -> bool {
    f.owned && f.content_id.as_deref().is_some_and(|c| c.ends_with(CID_SUFFIX))
}

/// Rewrite data: images to cid: parts. Returns the new body and the draft's new file list
/// (existing files kept, new parts staged, our parts no longer referenced removed).
pub fn extract(files_root: &Path, body: &str, files: &[StoredFile]) -> Result<(String, Vec<StoredFile>)> {
    let mut out_files: Vec<StoredFile> = files.to_vec();
    let mut out = String::with_capacity(body.len());
    let mut last = 0;
    for caps in DATA_SRC.captures_iter(body) {
        let whole = caps.get(0).expect("match");
        let ct = caps[1].to_ascii_lowercase();
        let b64: String = caps[2].chars().filter(|c| !c.is_whitespace()).collect();
        let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(b64.as_bytes()) else {
            continue; // not valid base64: leave it as it is
        };
        let hash = Sha256::digest(&bytes);
        let hex: String = hash[..16].iter().map(|b| format!("{b:02x}")).collect();
        let cid = format!("{hex}{CID_SUFFIX}");
        if !out_files.iter().any(|f| f.content_id.as_deref() == Some(cid.as_str())) {
            let id = new_id();
            let name = format!("image-{}.{}", &hex[..8], ext_for(&ct));
            let dest = file_path(files_root, &id, &name);
            std::fs::create_dir_all(dest.parent().expect("file path has a parent"))?;
            std::fs::write(&dest, &bytes)?;
            out_files.push(StoredFile {
                id,
                filename: name.clone(),
                size: bytes.len() as u64,
                content_type: ct.clone(),
                content_id: Some(cid.clone()),
                local_filename: Some(name),
                part_id: None,
                message_id: None,
                path: Some(dest.to_string_lossy().into_owned()),
                owned: true,
            });
        }
        out.push_str(&body[last..whole.start()]);
        out.push_str(&format!("src=\"cid:{cid}\""));
        last = whole.end();
    }
    out.push_str(&body[last..]);
    // Drop our parts the body no longer shows (the image was deleted in the editor).
    out_files.retain(|f| {
        if is_ours(f) && !out.contains(&format!("cid:{}", f.content_id.as_deref().unwrap_or_default())) {
            attach::remove_owned(files_root, f);
            false
        } else {
            true
        }
    });
    Ok((out, out_files))
}

/// The body for the editor: our cid: parts back to data: URIs.
pub fn for_ui(body: &str, files: &[StoredFile]) -> String {
    if !body.contains("cid:") {
        return body.to_string();
    }
    let mut s = body.to_string();
    for f in files.iter().filter(|f| is_ours(f)) {
        let cid = f.content_id.as_deref().unwrap_or_default();
        let needle = format!("cid:{cid}");
        if !s.contains(&needle) {
            continue;
        }
        let Some(bytes) = f.path.as_deref().and_then(|p| std::fs::read(p).ok()) else { continue };
        let data = format!(
            "data:{};base64,{}",
            f.content_type,
            base64::engine::general_purpose::STANDARD.encode(bytes)
        );
        s = s.replace(&needle, &data);
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    const PNG: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

    #[test]
    fn data_images_become_cid_parts_and_back() {
        let dir = tempfile::tempdir().unwrap();
        let body = format!(r#"<p>Look</p><img src="data:image/png;base64,{PNG}" alt="x"><p>and again <img src="data:image/png;base64,{PNG}"></p>"#);
        let (b, files) = extract(dir.path(), &body, &[]).unwrap();
        assert!(!b.contains("data:"), "{b}");
        assert_eq!(files.len(), 1, "same image → one part");
        let cid = files[0].content_id.clone().unwrap();
        assert!(cid.ends_with(CID_SUFFIX));
        assert_eq!(b.matches(&format!("cid:{cid}")).count(), 2);
        assert_eq!(files[0].content_type, "image/png");
        assert!(std::path::Path::new(files[0].path.as_ref().unwrap()).exists());

        // The editor sends its data: URI again on the next autosave: nothing new is staged.
        let (b2, files2) = extract(dir.path(), &body, &files).unwrap();
        assert_eq!((b2.as_str(), files2.len()), (b.as_str(), 1));
        assert_eq!(files2[0].id, files[0].id);

        // Back to data: for the editor.
        let ui = for_ui(&b, &files);
        assert_eq!(ui.matches(&format!("data:image/png;base64,{PNG}")).count(), 2);

        // Image deleted in the editor: the part and its file go.
        let p = files[0].path.clone().unwrap();
        let (b3, files3) = extract(dir.path(), "<p>Look</p>", &files).unwrap();
        assert_eq!(b3, "<p>Look</p>");
        assert!(files3.is_empty());
        assert!(!std::path::Path::new(&p).exists());
    }

    #[test]
    fn other_files_and_bad_data_are_left_alone() {
        let dir = tempfile::tempdir().unwrap();
        let att = StoredFile {
            id: "f1".into(),
            filename: "a.pdf".into(),
            size: 1,
            content_type: "application/pdf".into(),
            content_id: None,
            local_filename: Some("a.pdf".into()),
            part_id: None,
            message_id: None,
            path: None,
            owned: true,
        };
        let body = r#"<img src="data:image/png;base64,@@@notb64"><img src="https://x/y.png">"#;
        let (b, files) = extract(dir.path(), body, std::slice::from_ref(&att)).unwrap();
        assert_eq!(b, body);
        assert_eq!(files, vec![att]);
    }
}
