//! Address normalisation for identity matching.

/// How loosely two addresses may match.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AddressOptions {
    /// Treat `user+tag@d` as `user@d`. Off by default: an account can own
    /// aliases that differ only by tag, and providers reject a tagged From that
    /// is not configured for sending.
    pub fold_plus_tags: bool,
    /// Ignore dots in the local part for consumer `gmail.com` / `googlemail.com`
    /// only. Google Workspace (custom domain) addresses are never dot-folded:
    /// `a.b@company.com` and `ab@company.com` can be different mailboxes.
    pub fold_consumer_gmail_dots: bool,
}

impl Default for AddressOptions {
    fn default() -> Self {
        Self {
            fold_plus_tags: false,
            fold_consumer_gmail_dots: true,
        }
    }
}

/// Split into (local, domain), both trimmed. Accepts `Name <a@b>` and `mailto:`.
/// Returns `None` when there is no `@` or either side is empty.
pub fn split_address(raw: &str) -> Option<(String, String)> {
    let mut s = raw.trim();
    if let (Some(open), Some(close)) = (s.rfind('<'), s.rfind('>'))
        && open < close
    {
        s = s[open + 1..close].trim();
    }
    if s.len() >= 7 && s[..7].eq_ignore_ascii_case("mailto:") {
        s = s[7..].trim();
    }
    let at = s.rfind('@')?;
    let (local, domain) = (s[..at].trim(), s[at + 1..].trim().trim_end_matches('.'));
    if local.is_empty() || domain.is_empty() {
        return None;
    }
    Some((local.to_string(), domain.to_string()))
}

/// Canonical form used for comparison. The whole address is lower-cased:
/// local parts are case-sensitive in theory but no provider in scope (Google,
/// Microsoft 365) treats them so, and users type them in any case.
/// Input without a valid `local@domain` is returned trimmed and lower-cased.
pub fn normalize_address(raw: &str, opts: AddressOptions) -> String {
    let Some((local, domain)) = split_address(raw) else {
        return raw.trim().to_lowercase();
    };
    let domain = domain.to_lowercase();
    let mut local = local.to_lowercase();
    if opts.fold_plus_tags
        && let Some(p) = local.find('+')
        && p > 0
    {
        local.truncate(p);
    }
    if opts.fold_consumer_gmail_dots && (domain == "gmail.com" || domain == "googlemail.com") {
        local.retain(|c| c != '.');
    }
    let domain = if domain == "googlemail.com" {
        "gmail.com".to_string()
    } else {
        domain
    };
    format!("{local}@{domain}")
}

pub fn same_address(a: &str, b: &str, opts: AddressOptions) -> bool {
    let (na, nb) = (normalize_address(a, opts), normalize_address(b, opts));
    !na.is_empty() && na == nb
}

/// Lower-cased domain of an address, if it has one.
pub(crate) fn domain_of(raw: &str) -> Option<String> {
    split_address(raw).map(|(_, d)| d.to_lowercase())
}

/// `domain` equals `rule` or is a subdomain of it (`mail.msinp.com` → `msinp.com`).
/// Never a bare suffix match: `notmsinp.com` does not match `msinp.com`.
pub(crate) fn domain_matches(domain: &str, rule: &str) -> bool {
    let rule = rule
        .trim()
        .trim_start_matches('@')
        .trim_start_matches('.')
        .to_lowercase();
    if rule.is_empty() {
        return false;
    }
    domain == rule || domain.ends_with(&format!(".{rule}"))
}
