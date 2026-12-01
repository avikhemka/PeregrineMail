//! Identifiers: engine draft ids, header Message-IDs, attachment file ids and paths.

use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

const B58: &[u8] = b"123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/// Bitcoin-alphabet base58 (engine `MailUtils::toBase58`).
pub fn base58(bytes: &[u8]) -> String {
    let zeroes = bytes.iter().take_while(|b| **b == 0).count();
    let mut digits: Vec<u8> = Vec::with_capacity(bytes.len() * 138 / 100 + 1);
    for &b in &bytes[zeroes..] {
        let mut carry = b as u32;
        for d in digits.iter_mut() {
            carry += (*d as u32) << 8;
            *d = (carry % 58) as u8;
            carry /= 58;
        }
        while carry > 0 {
            digits.push((carry % 58) as u8);
            carry /= 58;
        }
    }
    let mut out = String::with_capacity(zeroes + digits.len());
    out.extend(std::iter::repeat_n('1', zeroes));
    out.extend(digits.iter().rev().map(|d| B58[*d as usize] as char));
    out
}

/// `base58(sha256(aid + ":" + hMsgId)[0..30])` (engine `MailUtils::idForDraftHeaderMessageId`).
pub fn engine_draft_id(account_id: &str, header_message_id: &str) -> String {
    let h = Sha256::digest(format!("{account_id}:{header_message_id}").as_bytes());
    base58(&h[..30])
}

/// A new, fixed-for-life Message-ID: `<UUID>@<domain of the first From>`.
pub fn new_header_message_id(from_email: &str) -> String {
    let domain = from_email
        .rsplit_once('@')
        .map(|(_, d)| d.trim().trim_end_matches('>').to_ascii_lowercase())
        .filter(|d| !d.is_empty() && d.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-'))
        .unwrap_or_else(|| "peregrine.local".into());
    format!("{}@{domain}", uuid::Uuid::new_v4().to_string().to_uppercase())
}

pub fn new_id() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

/// Name a draft attachment is written under (Mailspring `File.safeDisplayName`): control and
/// bidi characters dropped, path-illegal characters replaced, trailing dots/spaces removed.
pub fn safe_filename(name: &str) -> String {
    let mut s: String = name
        .chars()
        .filter(|c| {
            let u = *c as u32;
            !(u < 0x20 || (0x7f..=0x9f).contains(&u))
                && !matches!(u, 0x061C | 0x200E | 0x200F | 0x202A..=0x202E | 0x2066..=0x2069)
        })
        .map(|c| if "\\/:|?*><\"#".contains(c) { '-' } else { c })
        .collect();
    while s.ends_with('.') || s.ends_with(' ') {
        s.pop();
    }
    if s.is_empty() || s == "." || s == ".." {
        "Unnamed Attachment".into()
    } else {
        s
    }
}

/// The engine's own on-disk name for a file it downloaded (`File::filenameOnDisk`).
pub fn engine_filename_on_disk(filename: &str) -> String {
    filename
        .chars()
        .map(|c| if "\\/:|?*><\"#".contains(c) { '-' } else { c })
        .collect()
}

/// `files/<id[0:2]>/<id[2:4]>/<id>/<name>` under the engine config dir (engine-protocol §1.3).
pub fn file_path(files_root: &Path, file_id: &str, name: &str) -> PathBuf {
    let id = file_id.to_lowercase();
    let a: String = id.chars().take(2).collect();
    let b: String = id.chars().skip(2).take(2).collect();
    files_root.join(a).join(b).join(&id).join(name)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn engine_ids_match_real_engine() {
        // Folder ids use the same derivation; vector from a real engine run
        // (build/harness-runs-0004/draft-syncback-send-dovecot-qresync).
        let h = Sha256::digest(b"c0ffee-harness:Archive");
        assert_eq!(base58(&h[..30]), "TDUUHxYgAtfHBGZUscVrWCD33KFuFuqkqSCmdBEQW");
        assert_eq!(base58(&[0, 0, 1]), "112");
        assert_eq!(base58(&[]), "");
        assert!(engine_draft_id("a", "h").len() >= 40);
    }

    #[test]
    fn header_ids_and_names() {
        let h = new_header_message_id("Owner <owner@MSInp.com>");
        assert!(h.ends_with("@msinp.com"), "{h}");
        assert!(new_header_message_id("bogus").ends_with("@peregrine.local"));
        assert_eq!(safe_filename("a/b:c?.pdf. "), "a-b-c-.pdf");
        assert_eq!(safe_filename("report\u{202E}gpj.exe"), "reportgpj.exe");
        assert_eq!(safe_filename(".."), "Unnamed Attachment");
        let p = file_path(Path::new("/r"), "ABcdEF", "x.pdf");
        assert_eq!(p, Path::new("/r/ab/cd/abcdef/x.pdf"));
    }
}
