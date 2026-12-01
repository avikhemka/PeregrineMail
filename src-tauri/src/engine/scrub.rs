//! Removes secrets from engine output before it is logged. Port of tools/m0/m0common.py
//! `Scrubber`: known secret values are replaced literally; values under sensitive JSON / form
//! keys and anything shaped like a Google / Microsoft / JWT token are replaced by pattern.

use std::sync::LazyLock;

use regex::Regex;

pub const REDACTED: &str = "*********";

const SENSITIVE_KEYS: &[&str] = &[
    "refresh_token",
    "access_token",
    "id_token",
    "client_secret",
    "imap_password",
    "smtp_password",
    "code_verifier",
    "token",
    "password",
];

static JSON_KEY_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r#"("(?:{})"\s*:\s*")(?:\\.|[^"\\])+(")"#,
        SENSITIVE_KEYS.join("|")
    ))
    .unwrap()
});
static FORM_KEY_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"\b((?:refresh_token|access_token|id_token|client_secret|code_verifier|code)=)[^&\s"']+"#,
    )
    .unwrap()
});
/// (pattern, keeps group 1 as prefix)
static TOKEN_PATTERNS: LazyLock<Vec<(Regex, bool)>> = LazyLock::new(|| {
    vec![
        (
            Regex::new(r"(?i)(Bearer\s+)[A-Za-z0-9\-._~+/=!*$]{8,}").unwrap(),
            true,
        ),
        (
            Regex::new(r"(?i)((?:AUTHENTICATE|AUTH)\s+XOAUTH2\s+)[A-Za-z0-9+/=]{8,}").unwrap(),
            true,
        ),
        (Regex::new(r"\bya29\.[A-Za-z0-9\-._]{10,}").unwrap(), false),
        (Regex::new(r"\b1//[A-Za-z0-9\-_]{20,}").unwrap(), false),
        (Regex::new(r"\bGOCSPX-[A-Za-z0-9\-_]{10,}").unwrap(), false),
        (
            Regex::new(r"\beyJ[A-Za-z0-9\-_]{8,}\.[A-Za-z0-9\-_]{8,}\.[A-Za-z0-9\-_]*").unwrap(),
            false,
        ),
        (
            Regex::new(r"\b(?:0|1)\.A[A-Za-z0-9\-_.*!$]{60,}").unwrap(),
            false,
        ),
        (Regex::new(r"\bEw[A-Za-z0-9+/]{100,}={0,2}").unwrap(), false),
    ]
});

#[derive(Debug, Default, Clone)]
pub struct Scrubber {
    known: Vec<String>,
}

impl Scrubber {
    pub fn new<I: IntoIterator<Item = S>, S: Into<String>>(known: I) -> Self {
        let mut s = Self::default();
        for k in known {
            s.add(k.into());
        }
        s
    }

    /// Adds a literal secret (ignored when shorter than 6 chars, as in the reference).
    pub fn add(&mut self, value: impl Into<String>) {
        let v = value.into();
        if v.len() >= 6 && !self.known.contains(&v) {
            self.known.push(v);
            self.known.sort_by_key(|k| std::cmp::Reverse(k.len()));
        }
    }

    pub fn scrub(&self, text: &str) -> String {
        if text.is_empty() {
            return String::new();
        }
        let mut out = text.to_string();
        for k in &self.known {
            if out.contains(k.as_str()) {
                out = out.replace(k.as_str(), REDACTED);
            }
        }
        out = JSON_KEY_RE
            .replace_all(&out, format!("${{1}}{REDACTED}${{2}}"))
            .into_owned();
        out = FORM_KEY_RE
            .replace_all(&out, format!("${{1}}{REDACTED}"))
            .into_owned();
        for (re, keep) in TOKEN_PATTERNS.iter() {
            out = if *keep {
                re.replace_all(&out, format!("${{1}}{REDACTED}"))
                    .into_owned()
            } else {
                re.replace_all(&out, REDACTED).into_owned()
            };
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scrubs_known_keys_and_shapes() {
        let s = Scrubber::new(["my-literal-secret"]);
        let input = r#"{"refresh_token":"abc\"def","x":1} token=zzz refresh_token=qqq&a=1 Bearer abcdefghijk ya29.abcdefghijklmnop 1//0abcdefghijklmnopqrstuvwxyz GOCSPX-abcdefghijkl my-literal-secret"#;
        let out = s.scrub(input);
        for leak in [
            "abc\\\"def",
            "qqq",
            "abcdefghijk",
            "ya29.",
            "1//0abc",
            "GOCSPX-",
            "my-literal-secret",
        ] {
            assert!(!out.contains(leak), "{leak} leaked in {out}");
        }
        assert!(out.contains(r#""refresh_token":"*********""#));
        assert!(out.contains(r#""x":1"#));
    }

    #[test]
    fn short_known_values_ignored() {
        let s = Scrubber::new(["abc"]);
        assert_eq!(s.scrub("abc"), "abc");
    }
}
