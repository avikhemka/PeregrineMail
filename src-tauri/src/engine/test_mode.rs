//! `mailsync --mode test` (engine-protocol §1.4): the engine's own account check, used to
//! validate an IMAP/SMTP password account before it is saved (ACC-9). It connects to IMAP,
//! lists folders (an Inbox must exist), then logs in to SMTP (with `smtp_verification:
//! "login"` no test message is sent) and prints one JSON line:
//! `{"error":null|"<code>","error_service":"imap"|"smtp",...,"log":"...","account":{...}|null}`.
//!
//! The line echoes the whole account JSON, password included, and `log` is a protocol
//! transcript, so only the fields below are kept, scrubbed; the rest is dropped unread.

use serde_json::Value;

use super::scrub::Scrubber;

/// What Peregrine keeps from a `--mode test` run.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct TestReport {
    pub ok: bool,
    /// Engine error code (`ErrorAuthentication`, `ErrorConnection`, ...), scrubbed.
    pub error: Option<String>,
    /// `imap` or `smtp`: which half failed.
    pub service: Option<String>,
    /// The engine's TLS advice (`error_advice`), scrubbed.
    pub advice: Option<String>,
    /// The engine judged the machine offline (`error_offline`).
    pub offline: bool,
    /// The run was skipped (`PEREGRINE_NO_ENGINE=1`).
    pub skipped: bool,
}

/// Builds the report from the exit code and the last JSON line of stdout.
pub fn parse_test_output(code: Option<i32>, last_json: Option<&Value>, scrub: &Scrubber) -> TestReport {
    let Some(j) = last_json else {
        return TestReport {
            ok: false,
            error: Some(format!("engine printed no result (exit {code:?})")),
            ..Default::default()
        };
    };
    let text = |k: &str| j.get(k).and_then(Value::as_str).map(|s| scrub.scrub(s)).filter(|s| !s.is_empty());
    // An engine error code (`ErrorAuthentication`, ...) is kept as it is: scrubbing a literal
    // password out of it (a password can be `Error`) would lose the code. Any other text
    // (`ex.what()` of an unclassified exception) is scrubbed.
    let error = match j.get("error") {
        Some(Value::Null) | None => None,
        Some(Value::String(s)) if is_error_code(s) => Some(s.clone()),
        Some(Value::String(s)) => Some(scrub.scrub(s)),
        Some(other) => Some(scrub.scrub(&other.to_string())),
    };
    let ok = code == Some(0) && error.is_none();
    TestReport {
        ok,
        error: if ok { None } else { error.or_else(|| Some(format!("exit {code:?}"))) },
        service: j
            .get("error_service")
            .and_then(Value::as_str)
            .filter(|s| matches!(*s, "imap" | "smtp"))
            .map(str::to_string),
        advice: text("error_advice"),
        offline: j.get("error_offline").and_then(Value::as_bool).unwrap_or(false),
        skipped: false,
    }
}

/// `Error` + letters: one of mailcore's `ErrorCode` names, as `--mode test` prints them.
fn is_error_code(s: &str) -> bool {
    s.len() <= 64
        && s.strip_prefix("Error")
            .is_some_and(|r| !r.is_empty() && r.chars().all(|c| c.is_ascii_alphabetic()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::process::last_json_line;
    use serde_json::json;

    fn scrubber() -> Scrubber {
        Scrubber::for_account(
            &json!({"settings": {"imap_username": "owner", "imap_password": "s3cret-pw", "smtp_username": "owner", "smtp_password": "s3cret-pw"}}),
            Vec::<String>::new(),
        )
    }

    /// Canned stdout of a successful run (log noise, then the JSON line echoing the account).
    #[test]
    fn success_is_ok_and_keeps_nothing_secret() {
        let stdout = format!(
            "Waiting for Account JSON:\nWaiting for Identity JSON:\n{}\n",
            json!({"error": null, "error_service": "smtp", "log": "* OK Dovecot ready\nC: a1 LOGIN owner s3cret-pw\n", "account": {"settings": {"imap_password": "s3cret-pw"}}})
        );
        let r = parse_test_output(Some(0), last_json_line(&stdout).as_ref(), &scrubber());
        assert_eq!(r, TestReport { ok: true, service: Some("smtp".into()), ..Default::default() });
        assert!(!format!("{r:?}").contains("s3cret-pw"));
    }

    #[test]
    fn auth_failure_reports_code_and_service() {
        let stdout = json!({"error": "ErrorAuthentication", "error_service": "imap", "log": "NO [AUTHENTICATIONFAILED] s3cret-pw", "account": null}).to_string();
        let r = parse_test_output(Some(1), last_json_line(&stdout).as_ref(), &scrubber());
        assert!(!r.ok);
        assert_eq!(r.error.as_deref(), Some("ErrorAuthentication"));
        assert_eq!(r.service.as_deref(), Some("imap"));
        assert!(!r.offline);
    }

    #[test]
    fn exception_path_offline_and_tls_advice() {
        let stdout = json!({"error": "ErrorConnection", "error_service": "smtp", "error_offline": true, "log": "", "account": null}).to_string();
        let r = parse_test_output(Some(1), last_json_line(&stdout).as_ref(), &scrubber());
        assert_eq!(r.error.as_deref(), Some("ErrorConnection"));
        assert!(r.offline);
        let stdout = json!({"error": "ErrorTLSNotAvailable", "error_service": "imap", "error_advice": "Try STARTTLS on 143 (s3cret-pw)", "log": ""}).to_string();
        let r = parse_test_output(Some(1), last_json_line(&stdout).as_ref(), &scrubber());
        assert_eq!(r.advice.as_deref(), Some("Try STARTTLS on 143 (*********)"));
    }

    /// A password that is part of the engine's own vocabulary does not hide the result.
    #[test]
    fn password_that_looks_like_output_keeps_the_code() {
        for pw in ["Error", "imap", "Authentication", "e"] {
            let scrub = Scrubber::for_account(
                &json!({"settings": {"imap_username": "owner", "imap_password": pw, "smtp_username": "owner", "smtp_password": pw}}),
                Vec::<String>::new(),
            );
            let stdout = json!({"error": "ErrorAuthentication", "error_service": "imap", "log": "", "account": null}).to_string();
            let r = parse_test_output(Some(1), last_json_line(&stdout).as_ref(), &scrub);
            assert_eq!(r.error.as_deref(), Some("ErrorAuthentication"), "{pw}");
            assert_eq!(r.service.as_deref(), Some("imap"), "{pw}");
        }
        // Free text is still scrubbed, and an unknown service is dropped.
        let stdout = json!({"error": "bad thing s3cret-pw", "error_service": "s3cret-pw"}).to_string();
        let r = parse_test_output(Some(1), last_json_line(&stdout).as_ref(), &scrubber());
        assert_eq!(r.error.as_deref(), Some("bad thing *********"));
        assert_eq!(r.service, None);
    }

    #[test]
    fn no_json_or_inconsistent_exit_is_a_failure() {
        let r = parse_test_output(Some(134), None, &scrubber());
        assert!(!r.ok);
        assert!(r.error.unwrap().contains("134"));
        // error null but a non-zero exit: still a failure.
        let r = parse_test_output(Some(1), Some(&json!({"error": null})), &scrubber());
        assert!(!r.ok);
        assert!(r.error.is_some());
    }
}
