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
        // ACC-9 password logins, should a protocol transcript ever carry one: IMAP
        // `LOGIN <user> <password>` and SMTP/IMAP `AUTH PLAIN <base64>`. The command is
        // matched in upper case only (as mailcore sends it), on one line, and an unquoted
        // password ends at a quote, so prose such as "could not login to server" and the
        // JSON around it stay intact.
        (
            Regex::new(r#"(\bLOGIN[ \t]+(?:"(?:\\.|[^"\\])*"|[^\s"]+)[ \t]+)(?:"(?:\\.|[^"\\])*"|[^\s"]+)"#)
                .unwrap(),
            true,
        ),
        (
            Regex::new(r"(?i)(\bAUTH(?:ENTICATE)?\s+PLAIN\s+)[A-Za-z0-9+/=]{4,}").unwrap(),
            true,
        ),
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

    /// ACC-9: a password, whatever its length (a short one is still a secret), plus the
    /// forms it can take in engine output: JSON-escaped, and base64 (SMTP `AUTH LOGIN` sends
    /// it alone on a line).
    pub fn add_password(&mut self, password: &str) {
        use base64::Engine;
        if password.is_empty() {
            return;
        }
        let mut forms = vec![password.to_string()];
        let escaped = serde_json::to_string(password).unwrap_or_default();
        let escaped = escaped.trim_matches('"');
        if escaped != password {
            forms.push(escaped.to_string());
        }
        forms.push(base64::engine::general_purpose::STANDARD.encode(password));
        for v in forms {
            if !self.known.contains(&v) {
                self.known.push(v);
            }
        }
        self.known.sort_by_key(|k| std::cmp::Reverse(k.len()));
    }

    /// The scrubber for one engine process: `secrets` plus the account JSON's passwords
    /// (any length) and the base64 `AUTH PLAIN` blob of each user name and password.
    pub fn for_account(account_json: &serde_json::Value, secrets: impl IntoIterator<Item = String>) -> Self {
        use base64::Engine;
        let mut s = Self::new(secrets);
        let settings = &account_json["settings"];
        for (user_key, pw_key) in [("imap_username", "imap_password"), ("smtp_username", "smtp_password")] {
            let Some(pw) = settings.get(pw_key).and_then(|v| v.as_str()) else { continue };
            s.add_password(pw);
            let user = settings.get(user_key).and_then(|v| v.as_str()).unwrap_or("");
            s.add(base64::engine::general_purpose::STANDARD.encode(format!("\0{user}\0{pw}")));
        }
        s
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

    /// ACC-9: a password account's password is scrubbed in every form, however short.
    #[test]
    fn password_account_output_is_scrubbed() {
        use base64::Engine;
        let b64 = |s: &str| base64::engine::general_purpose::STANDARD.encode(s);
        let account = serde_json::json!({"settings": {
            "imap_username": "owner", "imap_password": "pw\"1",
            "smtp_username": "owner", "smtp_password": "pw\"1",
        }});
        let s = Scrubber::for_account(&account, Vec::<String>::new());
        let input = format!(
            "{}\nC: a1 LOGIN owner \"other\"\nC: AUTH PLAIN {}\nC: {}\nraw pw\"1 escaped pw\\\"1\nC: a2 LOGIN \"owner\" hunter2\n",
            serde_json::json!({"account": account}),
            b64("\0owner\0pw\"1"),
            b64("pw\"1"),
        );
        let out = s.scrub(&input);
        for leak in ["pw\"1", "pw\\\"1", &b64("pw\"1"), &b64("\0owner\0pw\"1"), "\"other\"", "hunter2"] {
            assert!(!out.contains(leak), "{leak} leaked in {out}");
        }
        assert!(out.contains("LOGIN owner *********"), "{out}");
        assert!(out.contains("AUTH PLAIN *********"), "{out}");
        // Prose and the JSON around it are left alone (the pattern is the upper-case command).
        let line = r#"*** {"what":"could not login to server","key":"ErrorAuthentication"}"#;
        assert_eq!(Scrubber::default().scrub(line), line);
        let line = r#"{"log":"1 LOGIN owner hunter2","error":null}"#;
        assert_eq!(Scrubber::default().scrub(line), r#"{"log":"1 LOGIN owner *********","error":null}"#);
        // OAuth accounts (no passwords) get the same scrubber as before.
        let oauth = Scrubber::for_account(&serde_json::json!({"settings": {"refresh_token": "x"}}), ["my-literal-secret".to_string()]);
        assert_eq!(oauth.scrub("a my-literal-secret b"), "a ********* b");
    }

    #[test]
    fn short_known_values_ignored() {
        let s = Scrubber::new(["abc"]);
        assert_eq!(s.scrub("abc"), "abc");
    }
}
