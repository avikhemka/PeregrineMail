//! Provider constants, scope sets, authorize URLs and scope checks.
//! Mirrors tools/m0/m0common.py and tools/m0/oauth.py exactly (which mirror Mailspring's
//! onboarding-constants.ts / onboarding-helpers.ts). Change them together.

use url::Url;

pub const GOOGLE_AUTH_URL: &str = "https://accounts.google.com/o/oauth2/v2/auth";
pub const GOOGLE_TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
pub const GOOGLE_USERINFO_URL: &str = "https://openidconnect.googleapis.com/v1/userinfo";
pub const GRAPH_ME_URL: &str = "https://graph.microsoft.com/v1.0/me";

/// Mailspring GMAIL_SCOPES (m0common GOOGLE_MAIL_SCOPES + GOOGLE_CALCONTACTS_SCOPES).
pub const GOOGLE_SCOPES: &[&str] = &[
    "openid",
    "email",
    "profile",
    "https://mail.google.com/",
    "https://www.googleapis.com/auth/contacts",
    "https://www.googleapis.com/auth/calendar",
];
pub const GOOGLE_MAIL_SCOPE: &str = "https://mail.google.com/";

/// m0common MS_BASE_SCOPES.
pub const MS_BASE_SCOPES: &[&str] = &["openid", "email", "profile", "offline_access", "User.Read"];
/// m0common MS_CALCONTACTS_SCOPES.
pub const MS_CALCONTACTS_SCOPES: &[&str] = &[
    "Contacts.ReadWrite",
    "Contacts.ReadWrite.Shared",
    "Calendars.ReadWrite",
    "Calendars.ReadWrite.Shared",
];
/// m0common MS_OUTLOOK_SCOPES: what the engine asks for on every Mail-audience refresh.
pub const MS_OUTLOOK_SCOPES: &[&str] = &[
    "https://outlook.office.com/IMAP.AccessAsUser.All",
    "https://outlook.office.com/SMTP.Send",
];
/// m0common MS_GRAPH_SEND_SCOPES.
pub const MS_GRAPH_SEND_SCOPES: &[&str] = &["Mail.ReadWrite", "Mail.Send"];

pub const MS_DEFAULT_TENANT: &str = "organizations";

pub fn microsoft_authority(tenant: &str) -> String {
    format!("https://login.microsoftonline.com/{tenant}/oauth2/v2.0")
}

pub fn microsoft_token_url(tenant: &str) -> String {
    format!("{}/token", microsoft_authority(tenant))
}

/// Authorize scopes: m0common microsoft_scopes(mail_only=False, graph_send=True).
pub fn microsoft_scopes() -> Vec<&'static str> {
    let mut s: Vec<&str> = MS_BASE_SCOPES.to_vec();
    s.extend_from_slice(MS_CALCONTACTS_SCOPES);
    s.extend_from_slice(MS_OUTLOOK_SCOPES);
    s.extend_from_slice(MS_GRAPH_SEND_SCOPES);
    s
}

/// The code exchange may only name one resource: everything except outlook.office.com.
pub fn microsoft_exchange_scopes(scopes: &[&str]) -> Vec<String> {
    scopes
        .iter()
        .filter(|s| !s.starts_with("https://outlook.office.com"))
        .map(|s| s.to_string())
        .collect()
}

/// Google Desktop clients accept any port on 127.0.0.1.
pub fn google_redirect_uri(port: u16) -> String {
    format!("http://127.0.0.1:{port}")
}

/// Entra matches `http://localhost` on any port (127.0.0.1 is not documented as port-agnostic
/// and the portal refuses it), so like the M0 reference we use localhost and listen on both
/// 127.0.0.1 and [::1] on the same port.
pub fn microsoft_redirect_uri(port: u16) -> String {
    format!("http://localhost:{port}")
}

/// `login_hint`: re-authentication of a known account (ACC-5) names the mailbox, so the
/// provider pre-selects it instead of showing the account chooser.
pub fn google_auth_url(
    client_id: &str,
    redirect_uri: &str,
    challenge: &str,
    state: &str,
    login_hint: Option<&str>,
) -> String {
    let mut u = Url::parse(GOOGLE_AUTH_URL).expect("static url");
    u.query_pairs_mut()
        .append_pair("client_id", client_id)
        .append_pair("redirect_uri", redirect_uri)
        .append_pair("response_type", "code")
        .append_pair("scope", &GOOGLE_SCOPES.join(" "))
        .append_pair("access_type", "offline")
        .append_pair("code_challenge", challenge)
        .append_pair("code_challenge_method", "S256")
        .append_pair("state", state);
    match login_hint.map(str::trim).filter(|h| !h.is_empty()) {
        // consent: always return a refresh token. With a hint the chooser is skipped.
        Some(hint) => {
            u.query_pairs_mut().append_pair("prompt", "consent").append_pair("login_hint", hint);
        }
        None => {
            u.query_pairs_mut().append_pair("prompt", "select_account consent");
        }
    }
    u.into()
}

pub fn microsoft_auth_url(
    client_id: &str,
    tenant: &str,
    redirect_uri: &str,
    challenge: &str,
    state: &str,
    login_hint: Option<&str>,
) -> String {
    let mut u = Url::parse(&format!("{}/authorize", microsoft_authority(tenant))).expect("valid tenant");
    u.query_pairs_mut()
        .append_pair("client_id", client_id)
        .append_pair("redirect_uri", redirect_uri)
        .append_pair("response_type", "code")
        .append_pair("scope", &microsoft_scopes().join(" "))
        .append_pair("response_mode", "query")
        .append_pair("code_challenge", challenge)
        .append_pair("code_challenge_method", "S256")
        .append_pair("state", state);
    match login_hint.map(str::trim).filter(|h| !h.is_empty()) {
        Some(hint) => {
            u.query_pairs_mut().append_pair("login_hint", hint);
        }
        None => {
            u.query_pairs_mut().append_pair("prompt", "select_account");
        }
    }
    u.into()
}

/// Port of onboarding-helpers.ts grantsGraphSend.
pub fn grants_graph_send(scope: &str) -> bool {
    let granted: Vec<String> = scope
        .split(' ')
        .filter(|s| !s.is_empty() && !s.starts_with("https://outlook.office.com/"))
        .map(|s| s.rsplit('/').next().unwrap_or(s).to_ascii_lowercase())
        .collect();
    granted.iter().any(|s| s == "mail.send") && granted.iter().any(|s| s == "mail.readwrite")
}

/// Outlook (IMAP/SMTP) scopes missing from a Mail-audience token response's `scope`.
pub fn missing_outlook_scopes(granted: &str) -> Vec<&'static str> {
    let have: Vec<String> = granted
        .split_whitespace()
        .map(|s| s.rsplit('/').next().unwrap_or(s).to_ascii_lowercase())
        .collect();
    MS_OUTLOOK_SCOPES
        .iter()
        .copied()
        .filter(|s| {
            let short = s.rsplit('/').next().unwrap_or(s).to_ascii_lowercase();
            !have.contains(&short)
        })
        .collect()
}

pub fn google_grants_mail(granted: &str) -> bool {
    granted.split_whitespace().any(|s| s == GOOGLE_MAIL_SCOPE)
}

/// Tenant ids/domains go into a URL path: allow only GUID/domain characters.
pub fn valid_tenant(t: &str) -> bool {
    !t.is_empty()
        && t.len() <= 255
        && t.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'.')
        && !t.starts_with('.')
}

/// Plain-language hints for provider error codes (tools/m0/oauth.py _hint_for_error).
pub fn hint_for_error(text: &str) -> Option<&'static str> {
    const HINTS: &[(&str, &str)] = &[
        ("AADSTS50194", "The Entra app is single-tenant: enter the Directory (tenant) ID in the Microsoft client settings."),
        ("AADSTS50011", "Redirect URI mismatch: add http://localhost under 'Mobile and desktop applications' in the app registration."),
        ("AADSTS65001", "Consent is missing: an admin must grant consent for the app's delegated permissions, including SMTP.Send."),
        ("AADSTS90014", "The request was missing a field: check the app is a public client (Allow public client flows = Yes)."),
        ("AADSTS7000218", "The app expects a client secret: enable 'Allow public client flows' in the app registration."),
        ("AADSTS700016", "Unknown client ID for this tenant: check the Microsoft client ID and tenant."),
        ("AADSTS9002327", "The redirect URI is registered as a SPA: it must be under 'Mobile and desktop applications'."),
        ("admin_policy_enforced", "Your Workspace admin blocks this app: mark it trusted in Admin console > Security > API controls."),
        ("org_internal", "The consent screen is Internal: sign in with an account from that Workspace organisation."),
        ("invalid_client", "Wrong client ID or secret (Google: use a Desktop app client and its secret)."),
        ("redirect_uri_mismatch", "Google: the OAuth client must be of type 'Desktop app' (loopback redirects are only allowed there)."),
        ("access_denied", "Consent was declined in the browser."),
    ];
    HINTS.iter().find(|(k, _)| text.contains(k)).map(|(_, h)| *h)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn query(url: &str) -> std::collections::HashMap<String, String> {
        Url::parse(url).unwrap().query_pairs().into_owned().collect()
    }

    #[test]
    fn google_url() {
        let u = google_auth_url("cid.apps.googleusercontent.com", "http://127.0.0.1:5555", "CHAL", "ST", None);
        assert!(u.starts_with("https://accounts.google.com/o/oauth2/v2/auth?"));
        let q = query(&u);
        assert_eq!(q["client_id"], "cid.apps.googleusercontent.com");
        assert_eq!(q["redirect_uri"], "http://127.0.0.1:5555");
        assert_eq!(q["response_type"], "code");
        assert_eq!(
            q["scope"],
            "openid email profile https://mail.google.com/ https://www.googleapis.com/auth/contacts https://www.googleapis.com/auth/calendar"
        );
        assert_eq!(q["access_type"], "offline");
        assert_eq!(q["code_challenge"], "CHAL");
        assert_eq!(q["code_challenge_method"], "S256");
        assert_eq!(q["state"], "ST");
        assert_eq!(q["prompt"], "select_account consent");
        assert!(!q.contains_key("response_mode"));
        assert!(!q.contains_key("login_hint"));
    }

    /// ACC-5: re-auth of a known account names it; Google still forces consent (refresh token).
    #[test]
    fn google_url_with_login_hint() {
        let u = google_auth_url("cid", "http://127.0.0.1:5555", "CHAL", "ST", Some("owner@example.com"));
        let q = query(&u);
        assert_eq!(q["login_hint"], "owner@example.com");
        assert_eq!(q["prompt"], "consent");
        // A blank hint is no hint.
        let q = query(&google_auth_url("cid", "http://127.0.0.1:5555", "CHAL", "ST", Some("  ")));
        assert!(!q.contains_key("login_hint"));
        assert_eq!(q["prompt"], "select_account consent");
    }

    #[test]
    fn microsoft_url_with_login_hint() {
        let u = microsoft_auth_url("app-id", "organizations", "http://localhost:4444", "CHAL", "ST", Some("b@contoso.com"));
        let q = query(&u);
        assert_eq!(q["login_hint"], "b@contoso.com");
        assert!(!q.contains_key("prompt"));
    }

    #[test]
    fn microsoft_url_and_exchange_scopes() {
        let u = microsoft_auth_url("app-id", "contoso.onmicrosoft.com", "http://localhost:4444", "CHAL", "ST", None);
        assert!(u.starts_with("https://login.microsoftonline.com/contoso.onmicrosoft.com/oauth2/v2.0/authorize?"));
        let q = query(&u);
        assert_eq!(q["client_id"], "app-id");
        assert_eq!(q["redirect_uri"], "http://localhost:4444");
        assert_eq!(q["response_mode"], "query");
        assert_eq!(q["prompt"], "select_account");
        assert!(!q.contains_key("login_hint"));
        assert_eq!(q["code_challenge_method"], "S256");
        assert_eq!(
            q["scope"],
            "openid email profile offline_access User.Read Contacts.ReadWrite Contacts.ReadWrite.Shared \
             Calendars.ReadWrite Calendars.ReadWrite.Shared https://outlook.office.com/IMAP.AccessAsUser.All \
             https://outlook.office.com/SMTP.Send Mail.ReadWrite Mail.Send"
        );
        let ex = microsoft_exchange_scopes(&microsoft_scopes()).join(" ");
        assert_eq!(
            ex,
            "openid email profile offline_access User.Read Contacts.ReadWrite Contacts.ReadWrite.Shared \
             Calendars.ReadWrite Calendars.ReadWrite.Shared Mail.ReadWrite Mail.Send"
        );
        assert_eq!(
            microsoft_token_url("t1"),
            "https://login.microsoftonline.com/t1/oauth2/v2.0/token"
        );
    }

    #[test]
    fn graph_send_detection() {
        assert!(grants_graph_send(
            "https://graph.microsoft.com/Mail.Send https://graph.microsoft.com/Mail.ReadWrite User.Read"
        ));
        assert!(grants_graph_send("mail.send Mail.ReadWrite"));
        assert!(!grants_graph_send("https://graph.microsoft.com/Mail.Send User.Read"));
        // Outlook-resource scopes never count.
        assert!(!grants_graph_send(
            "https://outlook.office.com/Mail.Send https://outlook.office.com/Mail.ReadWrite"
        ));
        assert!(!grants_graph_send(""));
    }

    #[test]
    fn outlook_scope_check() {
        assert!(missing_outlook_scopes(
            "https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send"
        )
        .is_empty());
        assert!(missing_outlook_scopes("IMAP.AccessAsUser.All smtp.send").is_empty());
        assert_eq!(
            missing_outlook_scopes("https://outlook.office.com/IMAP.AccessAsUser.All"),
            vec!["https://outlook.office.com/SMTP.Send"]
        );
        assert_eq!(missing_outlook_scopes("").len(), 2);
    }

    #[test]
    fn google_mail_check() {
        assert!(google_grants_mail("openid https://mail.google.com/ email"));
        assert!(!google_grants_mail("openid email profile"));
    }

    #[test]
    fn tenant_validation() {
        assert!(valid_tenant("organizations"));
        assert!(valid_tenant("contoso.onmicrosoft.com"));
        assert!(valid_tenant("72f988bf-86f1-41af-91ab-2d7cd011db47"));
        assert!(!valid_tenant(""));
        assert!(!valid_tenant("evil.com/x"));
        assert!(!valid_tenant("a?b"));
        assert!(!valid_tenant("..x"));
    }

    #[test]
    fn hints() {
        assert!(hint_for_error("AADSTS65001: consent").unwrap().contains("SMTP.Send"));
        assert!(hint_for_error("nothing").is_none());
    }
}
