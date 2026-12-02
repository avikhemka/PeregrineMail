//! Exit classification for a `--mode sync` engine (docs/engine-protocol.md §1.5). Port of
//! tools/m0/run_engine.py `classify_exit`: classify by signal + the last `*** {json}`
//! exception on stderr (or in the engine log), never by exit code alone.

use std::sync::LazyLock;

use regex::Regex;
use serde_json::Value;

use crate::types::SyncState;

#[derive(Debug, Clone, PartialEq)]
pub enum ExitClass {
    /// We asked it to stop (SIGTERM on shutdown / removal).
    Stopped,
    /// exit 1 or missing client config: launch configuration refused. No restart.
    Config(String),
    /// exit 2: unpatched engine (argv[0] check). No restart.
    Unpatched,
    /// exit 141: lost stdin for > 30 s. Restart.
    Orphaned,
    /// Refresh token refused (invalid_grant / 401 / 403 / OAuth error) or IMAP login refused
    /// after the engine's own retries. No restart; the user must sign in again.
    NeedsAuth(String),
    /// TLS / certificate failure (captive portal, proxy). Restart with backoff; not auth.
    Network(String),
    /// Abort in the stdin loop: we sent a malformed packet. Restart (packet is not resent).
    BadPacket,
    /// Any other abort. Restart with backoff.
    Fatal(String),
    /// SIGSEGV / SIGBUS. Restart with backoff.
    Crash,
    Signal(i32),
    Exit(i32),
}

impl ExitClass {
    /// The same class with its text scrubbed. `classify_exit` reads raw engine output (a
    /// literal secret must not break the exception JSON it looks for), so the detail it
    /// quotes is scrubbed here before anyone sees it.
    pub fn scrubbed(self, scrub: &super::scrub::Scrubber) -> Self {
        match self {
            ExitClass::Config(s) => ExitClass::Config(scrub.scrub(&s)),
            ExitClass::NeedsAuth(s) => ExitClass::NeedsAuth(scrub.scrub(&s)),
            ExitClass::Network(s) => ExitClass::Network(scrub.scrub(&s)),
            ExitClass::Fatal(s) => ExitClass::Fatal(scrub.scrub(&s)),
            other => other,
        }
    }

    pub fn restart(&self) -> bool {
        !matches!(
            self,
            ExitClass::Stopped
                | ExitClass::Config(_)
                | ExitClass::Unpatched
                | ExitClass::NeedsAuth(_)
        )
    }

    /// Account state to show after this exit (before any restart).
    pub fn state(&self) -> SyncState {
        match self {
            ExitClass::Stopped => SyncState::Stopped,
            ExitClass::NeedsAuth(_) => SyncState::NeedsAuth,
            ExitClass::Network(_) => SyncState::Offline,
            _ => SyncState::Error,
        }
    }

    pub fn detail(&self) -> Option<String> {
        Some(match self {
            ExitClass::Stopped => return None,
            ExitClass::Config(s)
            | ExitClass::NeedsAuth(s)
            | ExitClass::Network(s)
            | ExitClass::Fatal(s) => s.clone(),
            ExitClass::Unpatched => "engine binary is not the patched build (exit 2)".into(),
            ExitClass::Orphaned => "engine lost its stdin (exit 141)".into(),
            ExitClass::BadPacket => "engine aborted on a malformed stdin packet".into(),
            ExitClass::Crash => "engine crashed".into(),
            ExitClass::Signal(s) => format!("engine killed by signal {s}"),
            ExitClass::Exit(c) => format!("engine exited {c}"),
        })
    }
}

static EXC_LINE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\*\*\* (\{.*\})\s*$").unwrap());
static TOKEN_URL_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(oauth2/v\d(\.\d)?/token|googleapis\.com/oauth2/v4/token|oauth2\.googleapis\.com/token|/token\b)").unwrap()
});
static HTTP_CODE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^Invalid Response Code: (\d{3})").unwrap());

/// The `SyncException::toJSON` object in a stderr `*** {...}` line.
pub fn parse_exception_line(line: &str) -> Option<Value> {
    let caps = EXC_LINE_RE.captures(line.trim())?;
    let v: Value = serde_json::from_str(caps.get(1)?.as_str()).ok()?;
    v.get("key")?;
    Some(v)
}

pub fn last_exception(text: &str) -> Option<Value> {
    text.lines().rev().find_map(parse_exception_line)
}

fn s<'a>(v: &'a Value, k: &str) -> &'a str {
    v.get(k).and_then(Value::as_str).unwrap_or("")
}

/// A token-endpoint refusal: (http code, body, retryable).
pub struct TokenRefusal {
    pub code: u16,
    pub body: String,
    pub retryable: bool,
}

pub fn token_refusal(exc: &Value) -> Option<TokenRefusal> {
    let code: u16 = HTTP_CODE_RE
        .captures(s(exc, "key"))?
        .get(1)?
        .as_str()
        .parse()
        .ok()?;
    let debug = s(exc, "debuginfo");
    let (url, body) = debug.split_once(" RETURNED ").unwrap_or((debug, ""));
    if !(400..500).contains(&code) || !TOKEN_URL_RE.is_match(url) {
        return None;
    }
    Some(TokenRefusal {
        code,
        body: body.to_string(),
        retryable: exc
            .get("retryable")
            .and_then(Value::as_bool)
            .unwrap_or(false),
    })
}

const CLIENT_ERRORS: &[&str] = &[
    "invalid_client",
    "unauthorized_client",
    "AADSTS700016",
    "AADSTS7000218",
];

fn short(body: &str) -> String {
    if let Ok(v) = serde_json::from_str::<Value>(body)
        && v.is_object()
    {
        let d: String = s(&v, "error_description").chars().take(200).collect();
        return format!("{}: {d}", s(&v, "error"));
    }
    body.chars().take(200).collect()
}

/// `code`/`signal` from the child's ExitStatus. The texts are raw engine output; pass the
/// result through `ExitClass::scrubbed` before showing or logging it.
pub fn classify_exit(
    code: Option<i32>,
    signal: Option<i32>,
    stderr: &str,
    log: &str,
    stopping: bool,
) -> ExitClass {
    if stopping
        && (code == Some(0) || matches!(signal, Some(libc::SIGTERM | libc::SIGINT | libc::SIGKILL)))
    {
        return ExitClass::Stopped;
    }
    match (code, signal) {
        (Some(0), _) if stopping => ExitClass::Stopped,
        (Some(1), _) => ExitClass::Config(format!(
            "engine refused its launch configuration (exit 1){}",
            last_exception(stderr)
                .map(|e| format!(": {}", s(&e, "key")))
                .unwrap_or_default()
        )),
        (Some(2), _) => ExitClass::Unpatched,
        (Some(141), _) => ExitClass::Orphaned,
        (Some(134), _) | (_, Some(libc::SIGABRT)) => classify_abort(stderr, log),
        (Some(139 | 138), _) | (_, Some(libc::SIGSEGV | libc::SIGBUS)) => ExitClass::Crash,
        (_, Some(sig)) => ExitClass::Signal(sig),
        (Some(c), _) => ExitClass::Exit(c),
        (None, None) => ExitClass::Exit(-1),
    }
}

fn classify_abort(stderr: &str, log: &str) -> ExitClass {
    let exc = last_exception(stderr)
        .or_else(|| last_exception(log))
        .unwrap_or(Value::Null);
    let key = s(&exc, "key");
    let debug = s(&exc, "debuginfo");
    if let Some(t) = token_refusal(&exc) {
        if CLIENT_ERRORS.iter().any(|k| t.body.contains(k)) {
            return ExitClass::Config(format!(
                "OAuth client rejected by the provider (HTTP {}: {})",
                t.code,
                short(&t.body)
            ));
        }
        if t.body.contains("AADSTS65001") {
            return ExitClass::NeedsAuth(format!(
                "consent missing for a required scope ({})",
                short(&t.body)
            ));
        }
        if t.code == 401 || t.code == 403 || t.body.contains("invalid_grant") {
            return ExitClass::NeedsAuth(format!(
                "sign-in expired or revoked (HTTP {}: {})",
                t.code,
                short(&t.body)
            ));
        }
        return ExitClass::Config(format!(
            "token endpoint answered HTTP {} ({})",
            t.code,
            short(&t.body)
        ));
    }
    match key {
        "invalid-xoauth2-resp" => {
            if debug.contains("no longer does server-side token refresh") {
                ExitClass::Config("account has no OAuth client id (refresh_client_id)".into())
            } else if CLIENT_ERRORS.iter().any(|k| debug.contains(k)) {
                ExitClass::Config("OAuth client rejected by the provider".into())
            } else {
                ExitClass::NeedsAuth(
                    "provider returned an OAuth error instead of an access token".into(),
                )
            }
        }
        "ErrorAuthentication" => ExitClass::NeedsAuth("mail server refused the sign-in".into()),
        "ErrorCertificate" => ExitClass::Network(
            "mail server certificate not trusted (captive portal or proxy?)".into(),
        ),
        "ErrorTLSNotAvailable" => {
            ExitClass::Network("TLS could not be negotiated with the mail server".into())
        }
        _ => {
            let all = format!("{stderr}\n{log}");
            if s(&exc, "what").contains("type_error") || all.contains("runListenOnMainThread") {
                return ExitClass::BadPacket;
            }
            // No parseable exception: fall back to Mailspring's text markers.
            if exc.is_null() {
                if [
                    "Response Code: 401",
                    "Response Code: 403",
                    "invalid_grant",
                    "ErrorAuthentication",
                ]
                .iter()
                .any(|m| all.contains(m))
                {
                    return ExitClass::NeedsAuth("sign-in refused".into());
                }
                return ExitClass::Fatal("engine aborted".into());
            }
            ExitClass::Fatal(format!("engine aborted: {key}"))
        }
    }
}

/// Backoff before restart n (0-based): 1, 2, 5, 10, 30, 60, 60, ... seconds.
pub fn backoff(attempt: usize) -> std::time::Duration {
    const STEPS: [u64; 6] = [1, 2, 5, 10, 30, 60];
    std::time::Duration::from_secs(STEPS[attempt.min(STEPS.len() - 1)])
}

/// A run at least this long resets the backoff.
pub const HEALTHY_RUN: std::time::Duration = std::time::Duration::from_secs(300);

#[cfg(test)]
mod tests {
    use super::*;

    fn exc(key: &str, debug: &str) -> String {
        format!(
            "*** Mailspring Sync\n*** {}\n*** MailSync/main.cpp:200 foo\n",
            serde_json::json!({"what": "x", "key": key, "debuginfo": debug, "retryable": false, "offline": false})
        )
    }

    /// ACC-9: exits are classified on raw output and scrubbed afterwards, so a password that
    /// is a word of the exception JSON cannot hide a refused sign-in, and no secret reaches
    /// the detail text.
    #[test]
    fn classified_raw_then_scrubbed() {
        use crate::engine::scrub::Scrubber;
        for pw in ["key", "Error", "a"] {
            let scrub = Scrubber::for_account(
                &serde_json::json!({"settings": {"imap_username": "o", "imap_password": pw}}),
                Vec::<String>::new(),
            );
            let raw = exc("ErrorAuthentication", "");
            // What the old order (scrub, then parse) saw: no ErrorAuthentication.
            assert!(
                last_exception(&scrub.scrub(&raw)).is_none_or(|e| e["key"] != "ErrorAuthentication"),
                "{pw}"
            );
            let c = abrt(&raw).scrubbed(&scrub);
            assert_eq!(c.state(), SyncState::NeedsAuth, "{pw}");
        }
        let scrub = Scrubber::new(["literal-secret-value"]);
        let body = r#"{"error":"invalid_grant","error_description":"literal-secret-value"}"#;
        let raw = exc("Invalid Response Code: 400", &format!("https://oauth2.googleapis.com/token RETURNED {body}"));
        let c = abrt(&raw).scrubbed(&scrub);
        assert!(matches!(c, ExitClass::NeedsAuth(_)), "{c:?}");
        assert!(!c.detail().unwrap().contains("literal-secret-value"), "{c:?}");
    }

    fn abrt(stderr: &str) -> ExitClass {
        classify_exit(None, Some(libc::SIGABRT), stderr, "", false)
    }

    #[test]
    fn auth_failures_need_auth_and_do_not_restart() {
        for (key, debug) in [
            (
                "Invalid Response Code: 400",
                "https://oauth2.googleapis.com/token RETURNED {\"error\":\"invalid_grant\"}",
            ),
            (
                "Invalid Response Code: 401",
                "https://login.microsoftonline.com/t/oauth2/v2.0/token RETURNED {}",
            ),
            (
                "Invalid Response Code: 403",
                "https://www.googleapis.com/oauth2/v4/token RETURNED {}",
            ),
            (
                "Invalid Response Code: 400",
                "https://login.microsoftonline.com/t/oauth2/v2.0/token RETURNED {\"error\":\"invalid_grant\",\"error_description\":\"AADSTS65001: consent\"}",
            ),
            ("invalid-xoauth2-resp", "{\"error\":\"invalid_grant\"}"),
            ("ErrorAuthentication", ""),
        ] {
            let c = abrt(&exc(key, debug));
            assert!(matches!(c, ExitClass::NeedsAuth(_)), "{key}: {c:?}");
            assert!(!c.restart());
            assert_eq!(c.state(), SyncState::NeedsAuth);
        }
    }

    #[test]
    fn other_aborts_restart() {
        let c = abrt(&exc("ErrorCertificate", ""));
        assert!(matches!(c, ExitClass::Network(_)) && c.restart());
        let c = abrt(&exc("no-inbox", ""));
        assert_eq!(c, ExitClass::Fatal("engine aborted: no-inbox".into()));
        assert!(c.restart());
        let c = abrt("*** Mailspring Sync\n*** MailSync/main.cpp:1112 runListenOnMainThread\n");
        assert_eq!(c, ExitClass::BadPacket);
        // Exception only in the engine log.
        let c = classify_exit(Some(134), None, "", &exc("ErrorAuthentication", ""), false);
        assert!(matches!(c, ExitClass::NeedsAuth(_)));
        // Unparseable text falls back to markers.
        assert!(matches!(
            abrt("Invalid Response Code: 401 something"),
            ExitClass::NeedsAuth(_)
        ));
        assert!(matches!(abrt(""), ExitClass::Fatal(_)));
    }

    #[test]
    fn client_and_config_errors_do_not_restart() {
        let c = abrt(&exc(
            "Invalid Response Code: 401",
            "https://oauth2.googleapis.com/token RETURNED {\"error\":\"invalid_client\"}",
        ));
        assert!(matches!(c, ExitClass::Config(_)) && !c.restart());
        let c = abrt(&exc(
            "invalid-xoauth2-resp",
            "XOAuth2 token expired and Mailspring no longer does server-side token refresh",
        ));
        assert!(matches!(c, ExitClass::Config(_)));
        assert!(!classify_exit(Some(1), None, "", "", false).restart());
        assert_eq!(
            classify_exit(Some(2), None, "", "", false),
            ExitClass::Unpatched
        );
    }

    #[test]
    fn codes_and_signals() {
        assert_eq!(
            classify_exit(None, Some(libc::SIGTERM), "", "", true),
            ExitClass::Stopped
        );
        assert_eq!(
            classify_exit(Some(0), None, "", "", true),
            ExitClass::Stopped
        );
        assert_eq!(
            classify_exit(None, Some(libc::SIGTERM), "", "", false),
            ExitClass::Signal(libc::SIGTERM)
        );
        assert_eq!(
            classify_exit(Some(141), None, "", "", false),
            ExitClass::Orphaned
        );
        assert_eq!(
            classify_exit(None, Some(libc::SIGSEGV), "", "", false),
            ExitClass::Crash
        );
        assert!(ExitClass::Orphaned.restart());
        // Stopping overrides an abort only for our own signals.
        assert!(matches!(
            classify_exit(None, Some(libc::SIGABRT), "", "", true),
            ExitClass::Fatal(_)
        ));
    }

    #[test]
    fn backoff_schedule() {
        let secs: Vec<u64> = (0..8).map(|i| backoff(i).as_secs()).collect();
        assert_eq!(secs, vec![1, 2, 5, 10, 30, 60, 60, 60]);
    }
}
