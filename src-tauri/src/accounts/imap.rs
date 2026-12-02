//! ACC-9: generic IMAP/SMTP accounts with a password.
//!
//! - `imap_account_add`: validate the form, build the engine account JSON (provider `imap`,
//!   `engine_json::build_password_account_json`), run the engine's own `--mode test`
//!   (`Supervisor::test_account`). Only when it passes are the password stored in the Keychain
//!   (`<id>:password`) and the record in accounts.json, and the engine started.
//! - `imap_password_update`: re-auth for a password account (the server refused the stored
//!   password, or the user changed it): same test with the new password, then replace the
//!   Keychain item and restart the engine.
//! - The password is never logged, never written to a file and never put in an error text;
//!   the test output is reduced to a scrubbed `TestReport`.
//!
//! Folder roles, the Sent copy and the snooze folder on a generic server are the engine's
//! (Mailspring's IMAP path): folders only, no labels, so the UI treats the account like
//! Microsoft 365 (`provider !== "google"`).

use tauri::State;

use super::NewPasswordAccount;
use super::engine_json::build_password_account_json;
use crate::engine::test_mode::TestReport;
use crate::state::AppState;
use crate::types::{AccountSummary, CmdError, CmdResult, ImapAccountInput, Provider, ServerConfig, ServerSecurity};

/// A form problem, keyed by field (the UI shows it next to that field).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FieldError {
    pub field: &'static str,
    pub message: String,
}

fn bad(field: &'static str, message: impl Into<String>) -> FieldError {
    FieldError { field, message: message.into() }
}

/// Plausible email address: one `@`, something on each side, a dot in the domain, no blanks.
pub fn email_ok(email: &str) -> bool {
    let Some((local, domain)) = email.split_once('@') else { return false };
    !local.is_empty()
        && !domain.is_empty()
        && !domain.contains('@')
        && domain.contains('.')
        && !domain.starts_with('.')
        && !domain.ends_with('.')
        && !email.chars().any(|c| c.is_whitespace() || c.is_control())
}

/// A host name or IP literal: letters, digits, `.`, `-`, `_`, or a bracketed IPv6 address.
pub fn host_ok(host: &str) -> bool {
    if host.is_empty() || host.len() > 253 {
        return false;
    }
    if let Some(inner) = host.strip_prefix('[').and_then(|h| h.strip_suffix(']')) {
        return inner.parse::<std::net::Ipv6Addr>().is_ok();
    }
    host.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
        && !host.starts_with(['.', '-'])
        && !host.ends_with(['.', '-'])
}

/// Trims every field and lower-cases the hosts. The password is left exactly as typed.
pub fn normalize(mut input: ImapAccountInput) -> ImapAccountInput {
    input.email = input.email.trim().to_string();
    input.display_name = input.display_name.trim().to_string();
    let s = &mut input.server;
    s.imap_host = s.imap_host.trim().to_ascii_lowercase();
    s.smtp_host = s.smtp_host.trim().to_ascii_lowercase();
    s.imap_username = s.imap_username.trim().to_string();
    s.smtp_username = s.smtp_username.trim().to_string();
    input
}

/// Validates a normalized form. Mirrored in `src/features/onboarding/imap.ts`.
pub fn validate(input: &ImapAccountInput) -> Vec<FieldError> {
    let mut errs = Vec::new();
    let s = &input.server;
    if input.email.is_empty() {
        errs.push(bad("email", "Enter the email address."));
    } else if !email_ok(&input.email) {
        errs.push(bad("email", "That doesn't look like an email address."));
    }
    if input.display_name.chars().count() > 200 {
        errs.push(bad("displayName", "Use a shorter name."));
    }
    for (field, host, what) in [("imapHost", &s.imap_host, "IMAP"), ("smtpHost", &s.smtp_host, "SMTP")] {
        if host.is_empty() {
            errs.push(bad(field, format!("Enter the {what} server.")));
        } else if !host_ok(host) {
            errs.push(bad(field, "Use a host name such as mail.example.com (no https:// or spaces)."));
        }
    }
    for (field, port) in [("imapPort", s.imap_port), ("smtpPort", s.smtp_port)] {
        if port == 0 {
            errs.push(bad(field, "Use a port from 1 to 65535."));
        }
    }
    for (field, user) in [("imapUsername", &s.imap_username), ("smtpUsername", &s.smtp_username)] {
        if user.is_empty() {
            errs.push(bad(field, "Enter the user name (often the email address)."));
        } else if user.chars().any(char::is_control) {
            errs.push(bad(field, "The user name contains an invalid character."));
        }
    }
    errs.extend(password_problem(&input.password));
    errs
}

fn password_problem(password: &str) -> Option<FieldError> {
    if password.is_empty() {
        Some(bad("password", "Enter the password."))
    } else if password.contains(['\r', '\n', '\0']) {
        Some(bad("password", "The password contains a line break or NUL character."))
    } else {
        None
    }
}

fn invalid(errs: &[FieldError]) -> CmdError {
    let first = &errs[0];
    CmdError::new("invalid", first.message.clone()).with_field(first.field)
}

fn service_name(service: Option<&str>) -> &'static str {
    match service {
        Some("smtp") => "SMTP",
        _ => "IMAP",
    }
}

fn security_name(s: ServerSecurity) -> &'static str {
    match s {
        ServerSecurity::Ssl => "SSL/TLS",
        ServerSecurity::Starttls => "STARTTLS",
        ServerSecurity::None => "no encryption",
    }
}

/// The user-facing error of a failed `--mode test`. Code `imap-test-failed`; `field` names
/// the form field to look at. Never contains the password (the report is scrubbed).
pub fn test_error(r: &TestReport, s: &ServerConfig) -> CmdError {
    let smtp = r.service.as_deref() == Some("smtp");
    let svc = service_name(r.service.as_deref());
    let (host, port, security, host_field, user_field) = if smtp {
        (&s.smtp_host, s.smtp_port, s.smtp_security, "smtpHost", "smtpUsername")
    } else {
        (&s.imap_host, s.imap_port, s.imap_security, "imapHost", "imapUsername")
    };
    let code = r.error.as_deref().unwrap_or("");
    let (field, mut msg) = match code {
        "ErrorAuthentication" => (
            "password",
            if smtp {
                format!("IMAP accepted the password, but the SMTP server {host} refused user name “{}” with it.", s.smtp_username)
            } else {
                format!("The IMAP server {host} refused user name “{}” with this password.", s.imap_username)
            },
        ),
        "ErrorConnection" if r.offline => (host_field, "This Mac seems to be offline. Connect and try again.".to_string()),
        "ErrorConnection" => (
            host_field,
            format!("Could not connect to the {svc} server {host} on port {port}. Check the host name and port."),
        ),
        "ErrorCertificate" => (
            host_field,
            format!("The {svc} server {host} presented a certificate macOS does not trust. Peregrine does not accept untrusted certificates."),
        ),
        "ErrorTLSNotAvailable" | "ErrorStartTLSNotAvailable" => (
            host_field,
            format!(
                "The {svc} server {host}:{port} did not accept {}. Port 993 (IMAP) and 465 (SMTP) normally use SSL/TLS; 143 and 587 use STARTTLS.",
                security_name(security)
            ),
        ),
        "ErrorInvalidAccount" => ("imapHost", "Signed in, but the IMAP server has no Inbox folder.".to_string()),
        "ErrorNoImplementedAuthMethods" => (
            user_field,
            format!("The {svc} server {host} offers no password sign-in Peregrine can use."),
        ),
        "ErrorGmailApplicationSpecificPasswordRequired" | "ErrorOutlookLoginViaWebBrowser" | "ErrorGmailIMAPNotEnabled" => (
            "password",
            "This provider refuses plain password sign-in. Use an app password, or add it as Google Workspace / Microsoft 365 instead.".to_string(),
        ),
        "ErrorParse" => (
            host_field,
            format!("The {svc} server {host}:{port} answered in a way Peregrine could not read. Check the port and security."),
        ),
        _ => (host_field, format!("The {svc} check failed ({}).", if code.is_empty() { "unknown error" } else { code })),
    };
    if let Some(a) = r.advice.as_deref().filter(|a| !a.trim().is_empty()) {
        msg.push(' ');
        msg.push_str(a.trim());
    }
    CmdError::new("imap-test-failed", msg).with_field(field)
}

/// Runs `--mode test` for `json` and turns a failure into the user-facing error.
async fn run_test(state: &AppState, json: &serde_json::Value, server: &ServerConfig) -> CmdResult<()> {
    let report = state
        .engine
        .test_account(json)
        .await
        .map_err(|e| CmdError::new("imap-test-failed", format!("Could not run the server check: {e:#}")))?;
    if report.ok { Ok(()) } else { Err(test_error(&report, server)) }
}

/// Starts the engine of a just-saved account, or restarts it when it already runs (re-add or
/// password change). Rotations of the old process are ignored (credentials generation).
fn start_or_restart(state: &AppState, id: &str) {
    state.engine.credentials_replaced(id);
    if state.engine.is_running(id) {
        let engine = state.engine.clone();
        let rid = id.to_string();
        tauri::async_runtime::spawn(async move { engine.restart_account(&rid).await });
    } else {
        state.engine.start_account(id);
    }
}

/// ACC-9: add a generic IMAP/SMTP account (or update one with the same servers and user
/// names). Errors: `invalid` (form; `field` set), `imap-test-failed` (the server check;
/// `field` set), `account` (saving), `not-found` (removed meanwhile).
#[tauri::command]
pub async fn imap_account_add(
    state: State<'_, AppState>,
    ai: State<'_, std::sync::Arc<crate::ai::AiService>>,
    input: ImapAccountInput,
) -> CmdResult<AccountSummary> {
    let input = normalize(input);
    let errs = validate(&input);
    if !errs.is_empty() {
        return Err(invalid(&errs));
    }
    let new = NewPasswordAccount {
        email: input.email.clone(),
        display_name: input.display_name.clone(),
        server: input.server.clone(),
        password: input.password,
    };
    let rec = state
        .accounts
        .prepare_password_record(&new)
        .map_err(|e| CmdError::new("invalid", format!("{e:#}")).with_field("email"))?;
    if state.engine.is_removing(&rec.id) {
        return Err(CmdError::new("invalid", "This account is being removed; try again in a moment."));
    }
    let json = build_password_account_json(&rec, &new.password).map_err(|e| CmdError::new("internal", format!("{e:#}")))?;
    run_test(&state, &json, &new.server).await?;
    drop(json);
    if state.engine.is_removing(&rec.id) {
        return Err(CmdError::new("not-found", "This account was removed during the check. Nothing was saved."));
    }
    let accounts = state.accounts.clone();
    let password = new.password;
    let is_new = state.accounts.get(&rec.id).is_none();
    let record = tokio::task::spawn_blocking(move || accounts.add_password_account(rec, &password))
        .await
        .map_err(|e| CmdError::new("internal", e.to_string()))?
        .map_err(|e| CmdError::new("account", format!("The server check passed, but the account could not be saved: {e:#}")))?;
    log::info!("imap: added password account {}", record.id);
    if is_new {
        // Before its engine starts: with automatic AI on, a new mailbox starts with AI off.
        crate::ai::commands::new_account_ai_default(ai.inner(), &record.id).await;
    }
    start_or_restart(&state, &record.id);
    let (s, d) = state.engine.state_of(&record.id);
    Ok(record.summary(s, d))
}

/// ACC-9 re-auth: check `password` against the account's servers, then replace the stored
/// one and restart the engine. Errors as `imap_account_add`.
#[tauri::command]
pub async fn imap_password_update(
    state: State<'_, AppState>,
    account_id: String,
    password: String,
) -> CmdResult<AccountSummary> {
    let rec = state
        .accounts
        .get(&account_id)
        .ok_or_else(|| CmdError::new("not-found", format!("No account {account_id}")))?;
    if rec.provider != Provider::Imap {
        return Err(CmdError::new("invalid", format!("{} signs in through its provider, not with a password", rec.email)));
    }
    if let Some(e) = password_problem(&password) {
        return Err(invalid(&[e]));
    }
    let server = rec.server.clone().ok_or_else(|| CmdError::new("internal", "account has no server settings"))?;
    let json = build_password_account_json(&rec, &password).map_err(|e| CmdError::new("internal", format!("{e:#}")))?;
    run_test(&state, &json, &server).await?;
    drop(json);
    if state.accounts.get(&account_id).is_none() || state.engine.is_removing(&account_id) {
        return Err(CmdError::new("not-found", "This account was removed during the check. Nothing was saved."));
    }
    let accounts = state.accounts.clone();
    let id = account_id.clone();
    tokio::task::spawn_blocking(move || accounts.set_password(&id, &password))
        .await
        .map_err(|e| CmdError::new("internal", e.to_string()))?
        .map_err(|e| CmdError::new("keychain", format!("Could not store the password in the Keychain: {e:#}")))?;
    log::info!("imap: password replaced for {account_id}");
    start_or_restart(&state, &account_id);
    let (s, d) = state.engine.state_of(&account_id);
    Ok(rec.summary(s, d))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn input() -> ImapAccountInput {
        ImapAccountInput {
            email: "  Owner@Example.org ".into(),
            display_name: " Owner ".into(),
            server: ServerConfig {
                imap_host: " IMAP.Example.org ".into(),
                imap_port: 993,
                imap_security: ServerSecurity::Ssl,
                imap_username: " owner@example.org".into(),
                smtp_host: "smtp.example.org".into(),
                smtp_port: 587,
                smtp_security: ServerSecurity::Starttls,
                smtp_username: "owner@example.org ".into(),
            },
            password: " pass word ".into(),
        }
    }

    #[test]
    fn normalize_trims_and_lowercases_hosts_but_not_the_password() {
        let n = normalize(input());
        assert_eq!(n.email, "Owner@Example.org");
        assert_eq!(n.display_name, "Owner");
        assert_eq!(n.server.imap_host, "imap.example.org");
        assert_eq!(n.server.imap_username, "owner@example.org");
        assert_eq!(n.server.smtp_username, "owner@example.org");
        assert_eq!(n.password, " pass word ");
        assert!(validate(&n).is_empty(), "{:?}", validate(&n));
    }

    #[test]
    fn validation_names_each_bad_field() {
        let mut i = normalize(input());
        i.email = "owner".into();
        i.server.imap_host = "https://mail.example.org".into();
        i.server.smtp_host = String::new();
        i.server.imap_port = 0;
        i.server.smtp_username = String::new();
        i.password = String::new();
        let fields: Vec<_> = validate(&i).into_iter().map(|e| e.field).collect();
        assert_eq!(fields, vec!["email", "imapHost", "smtpHost", "imapPort", "smtpUsername", "password"]);
        let e = invalid(&validate(&i));
        assert_eq!(e.code, "invalid");
        assert_eq!(e.field.as_deref(), Some("email"));
        i.password = "a\nb".into();
        assert!(validate(&i).iter().any(|e| e.field == "password"));
    }

    #[test]
    fn hosts_and_emails() {
        for h in ["mail.example.com", "localhost", "127.0.0.1", "[::1]", "mx_1.example.com"] {
            assert!(host_ok(h), "{h}");
        }
        for h in ["", "mail example.com", "https://x", "x/y", ".x", "x-", "[nope]"] {
            assert!(!host_ok(h), "{h}");
        }
        assert!(email_ok("a@b.co"));
        for e in ["a@b", "@b.co", "a@", "a b@c.d", "a@@b.co", "a@.b", "a@b."] {
            assert!(!email_ok(e), "{e}");
        }
    }

    fn report(error: &str, service: &str) -> TestReport {
        TestReport { ok: false, error: Some(error.into()), service: Some(service.into()), ..Default::default() }
    }

    #[test]
    fn test_errors_are_specific_and_point_at_a_field() {
        let s = normalize(input()).server;
        let e = test_error(&report("ErrorAuthentication", "imap"), &s);
        assert_eq!(e.code, "imap-test-failed");
        assert_eq!(e.field.as_deref(), Some("password"));
        assert!(e.message.contains("imap.example.org") && e.message.contains("refused"), "{}", e.message);
        let e = test_error(&report("ErrorAuthentication", "smtp"), &s);
        assert!(e.message.contains("SMTP server smtp.example.org"), "{}", e.message);
        let e = test_error(&report("ErrorConnection", "smtp"), &s);
        assert_eq!(e.field.as_deref(), Some("smtpHost"));
        assert!(e.message.contains("port 587"), "{}", e.message);
        let mut off = report("ErrorConnection", "imap");
        off.offline = true;
        assert!(test_error(&off, &s).message.contains("offline"));
        let e = test_error(&report("ErrorTLSNotAvailable", "imap"), &s);
        assert!(e.message.contains("SSL/TLS"), "{}", e.message);
        let e = test_error(&report("ErrorInvalidAccount", "imap"), &s);
        assert!(e.message.contains("Inbox"));
        let mut adv = report("ErrorWeird", "imap");
        adv.advice = Some("Try port 143.".into());
        let e = test_error(&adv, &s);
        assert!(e.message.contains("ErrorWeird") && e.message.ends_with("Try port 143."), "{}", e.message);
    }
}
