//! `mailto:` and `peregrine://` URLs handed to the app by macOS (`application:openURLs:`,
//! `RunEvent::Opened`). Pure parsing with strict limits: a URL only ever becomes one of the
//! intents below (open a composer with text in it, open a conversation, run a search). Nothing
//! in a URL can send mail, attach a file, run a command or reach the network.
//!
//! - `mailto:a@b.com,c@d.com?cc=…&bcc=…&subject=…&body=…` (RFC 6068; `to=` adds recipients).
//!   Other headers (`attach`, `in-reply-to`, `from`…) are ignored.
//! - `peregrine://compose?to=&cc=&bcc=&subject=&body=` — the same fields as mailto.
//! - `peregrine://open?thread=<id>` — open a conversation by id.
//! - `peregrine://search?q=<text>` — search mail.

use serde::Serialize;
use url::Url;

/// At most this many recipients across To, Cc and Bcc.
pub const MAX_RECIPIENTS: usize = 50;
pub const MAX_ADDRESS: usize = 320;
pub const MAX_SUBJECT: usize = 998;
/// Characters of body text kept (longer bodies are cut, never refused).
pub const MAX_BODY: usize = 100_000;
pub const MAX_QUERY: usize = 500;
pub const MAX_THREAD_ID: usize = 128;
/// Longest URL accepted at all.
pub const MAX_URL: usize = 200_000;

/// A new email to open in the composer. Nothing is sent: the user reviews and sends it.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ComposeFields {
    pub to: Vec<String>,
    pub cc: Vec<String>,
    pub bcc: Vec<String>,
    pub subject: Option<String>,
    /// Plain text (the UI escapes it into paragraphs).
    pub body: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UrlIntent {
    Compose(ComposeFields),
    OpenThread(String),
    Search(String),
}

/// What a URL asks for, or None for anything not understood or outside the limits.
pub fn parse(raw: &str) -> Option<UrlIntent> {
    if raw.len() > MAX_URL {
        return None;
    }
    let url = Url::parse(raw.trim()).ok()?;
    match url.scheme() {
        "mailto" => parse_mailto(&url).map(UrlIntent::Compose),
        "peregrine" => parse_peregrine(&url),
        _ => None,
    }
}

fn parse_mailto(url: &Url) -> Option<ComposeFields> {
    let mut f = ComposeFields::default();
    // The path is the To list, percent-encoded ("a@b.com,c%40d.com").
    add_addresses(&mut f.to, &pct_decode(url.path())?)?;
    // RFC 6068: "+" is a literal plus (ana+tag@x.io), not a space.
    let pairs: Vec<(String, String)> = match url.query() {
        Some(q) => q
            .split('&')
            .filter(|p| !p.is_empty())
            .map(|p| {
                let (k, v) = p.split_once('=').unwrap_or((p, ""));
                Some((pct_decode(k)?, pct_decode(v)?))
            })
            .collect::<Option<_>>()?,
        None => Vec::new(),
    };
    fields_from_pairs(pairs, &mut f)?;
    finish(f)
}

fn parse_peregrine(url: &Url) -> Option<UrlIntent> {
    // `peregrine://compose?…`: the action is the host; a trailing "/" is allowed.
    let action = url.host_str()?.to_ascii_lowercase();
    if !matches!(url.path(), "" | "/") {
        return None;
    }
    match action.as_str() {
        "compose" => {
            let mut f = ComposeFields::default();
            // Form encoding ("+" = space), as URLSearchParams and most tools write it.
            fields_from_pairs(url.query_pairs().map(|(k, v)| (k.into_owned(), v.into_owned())).collect(), &mut f)?;
            finish(f).map(UrlIntent::Compose)
        }
        "open" => {
            let id = single(url, "thread")?;
            valid_thread_id(&id).then_some(UrlIntent::OpenThread(id))
        }
        "search" => {
            let q = single(url, "q")?;
            let q = q.trim();
            (!q.is_empty() && q.chars().count() <= MAX_QUERY && !q.chars().any(char::is_control))
                .then(|| UrlIntent::Search(q.to_string()))
        }
        _ => None,
    }
}

/// The one value of `key` (None when missing or repeated).
fn single(url: &Url, key: &str) -> Option<String> {
    let mut vals = url.query_pairs().filter(|(k, _)| k.eq_ignore_ascii_case(key)).map(|(_, v)| v.into_owned());
    let v = vals.next()?;
    vals.next().is_none().then_some(v)
}

fn fields_from_pairs(pairs: Vec<(String, String)>, f: &mut ComposeFields) -> Option<()> {
    for (k, v) in pairs {
        match k.to_ascii_lowercase().as_str() {
            "to" => add_addresses(&mut f.to, &v)?,
            "cc" => add_addresses(&mut f.cc, &v)?,
            "bcc" => add_addresses(&mut f.bcc, &v)?,
            "subject" => {
                let s: String = v.chars().filter(|c| !c.is_control()).collect();
                if s.chars().count() > MAX_SUBJECT {
                    return None;
                }
                f.subject = Some(s);
            }
            "body" => {
                // Keep line breaks and tabs; drop other control characters.
                let b: String = v
                    .replace("\r\n", "\n")
                    .chars()
                    .filter(|c| !c.is_control() || matches!(c, '\n' | '\t'))
                    .take(MAX_BODY)
                    .collect();
                f.body = Some(b);
            }
            // attach, from, in-reply-to, references…: never honoured.
            _ => {}
        }
    }
    Some(())
}

fn finish(mut f: ComposeFields) -> Option<ComposeFields> {
    if f.to.len() + f.cc.len() + f.bcc.len() > MAX_RECIPIENTS {
        return None;
    }
    if f.subject.as_deref().is_some_and(|s| s.trim().is_empty()) {
        f.subject = None;
    }
    if f.body.as_deref().is_some_and(|s| s.trim().is_empty()) {
        f.body = None;
    }
    Some(f)
}

/// Percent-decode (RFC 3986); None for a broken escape or text that is not UTF-8.
fn pct_decode(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            let hex = b.get(i + 1..i + 3)?;
            if !hex.iter().all(u8::is_ascii_hexdigit) {
                return None;
            }
            out.push(u8::from_str_radix(std::str::from_utf8(hex).ok()?, 16).ok()?);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Split "a@b.com, Name <c@d.com>" on commas / semicolons and add each valid address.
/// An invalid one fails the whole URL (it is not what the sender of the link meant).
fn add_addresses(out: &mut Vec<String>, list: &str) -> Option<()> {
    for part in list.split([',', ';']) {
        let p = part.trim();
        if p.is_empty() {
            continue;
        }
        let addr = match (p.rfind('<'), p.ends_with('>')) {
            (Some(i), true) => &p[i + 1..p.len() - 1],
            _ => p,
        };
        let addr = addr.trim();
        if !valid_address(addr) {
            return None;
        }
        if !out.iter().any(|a| a.eq_ignore_ascii_case(addr)) {
            out.push(addr.to_string());
        }
        if out.len() > MAX_RECIPIENTS {
            return None;
        }
    }
    Some(())
}

/// `local@domain.tld`: one "@", no spaces, quotes, angle brackets or control characters.
pub fn valid_address(a: &str) -> bool {
    if a.is_empty() || a.len() > MAX_ADDRESS {
        return false;
    }
    let Some((local, domain)) = a.rsplit_once('@') else { return false };
    let bad = |c: char| c.is_whitespace() || c.is_control() || matches!(c, '<' | '>' | '"' | '(' | ')' | ',' | ';' | '\\' | '[' | ']');
    !local.is_empty()
        && !local.contains('@')
        && domain.contains('.')
        && !domain.starts_with('.')
        && !domain.ends_with('.')
        && !a.chars().any(bad)
}

/// Engine thread ids: letters, digits and `-_:.`, at most 128 characters.
pub fn valid_thread_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= MAX_THREAD_ID && id.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | ':' | '.'))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn compose(raw: &str) -> ComposeFields {
        match parse(raw) {
            Some(UrlIntent::Compose(f)) => f,
            other => panic!("{raw}: {other:?}"),
        }
    }

    #[test]
    fn mailto_fields() {
        let f = compose("mailto:ana@x.io");
        assert_eq!(f.to, vec!["ana@x.io"]);
        assert_eq!((f.subject, f.body), (None, None));

        let f = compose("mailto:ana@x.io,ben%40y.com?cc=c@z.org&bcc=d@z.org;e@z.org&subject=Hello%20there&body=Line%201%0D%0ALine%202");
        assert_eq!(f.to, vec!["ana@x.io", "ben@y.com"]);
        assert_eq!(f.cc, vec!["c@z.org"]);
        assert_eq!(f.bcc, vec!["d@z.org", "e@z.org"]);
        assert_eq!(f.subject.as_deref(), Some("Hello there"));
        assert_eq!(f.body.as_deref(), Some("Line 1\nLine 2"));

        // No address, only fields; `to=` adds; case-insensitive keys; duplicates dropped.
        let f = compose("mailto:?To=ana@x.io&TO=ANA@x.io&Subject=Hi");
        assert_eq!(f.to, vec!["ana@x.io"]);
        assert_eq!(f.subject.as_deref(), Some("Hi"));
        // "Name <addr>" forms.
        assert_eq!(compose("mailto:?to=Ana%20Ruiz%20%3Cana@x.io%3E").to, vec!["ana@x.io"]);
        // A "+" in an address is kept (not a space).
        assert_eq!(compose("mailto:ana+tag@x.io").to, vec!["ana+tag@x.io"]);
        // RFC 6068: "+" in a mailto body is a plus; a peregrine:// query is form-encoded.
        assert_eq!(compose("mailto:a@b.co?body=1+1").body.as_deref(), Some("1+1"));
        assert_eq!(compose("peregrine://compose?subject=a+b").subject.as_deref(), Some("a b"));
        assert_eq!(parse("mailto:a@b.co?subject=%zz"), None);
        assert_eq!(parse("mailto:a@b.co?subject=%+1"), None);
        // Blank subject/body are dropped.
        let f = compose("mailto:a@b.co?subject=%20&body=");
        assert_eq!((f.subject, f.body), (None, None));
    }

    #[test]
    fn mailto_ignores_dangerous_headers_and_rejects_junk() {
        let f = compose("mailto:a@b.co?attach=/etc/passwd&from=evil@x.io&in-reply-to=%3Cx%3E");
        assert_eq!(f, ComposeFields { to: vec!["a@b.co".into()], ..Default::default() });
        // Control characters are stripped from the subject; the body keeps line breaks only.
        let f = compose("mailto:a@b.co?subject=a%07b%0Ac&body=x%00y%09z");
        assert_eq!(f.subject.as_deref(), Some("abc"));
        assert_eq!(f.body.as_deref(), Some("xy\tz"));
        for bad in [
            "mailto:not-an-address",
            "mailto:a@b",
            "mailto:a b@c.com",
            "mailto:a@b.co?cc=%22x%22@y.com",
            "mailto:@b.co",
            "mailto:a@.co",
        ] {
            assert_eq!(parse(bad), None, "{bad}");
        }
        let many: Vec<String> = (0..=MAX_RECIPIENTS).map(|i| format!("u{i}@x.io")).collect();
        assert_eq!(parse(&format!("mailto:{}", many.join(","))), None);
        let long_subject = "s".repeat(MAX_SUBJECT + 1);
        assert_eq!(parse(&format!("mailto:a@b.co?subject={long_subject}")), None);
        // A long body is cut, not refused.
        let body = "b".repeat(MAX_BODY + 10);
        assert_eq!(compose(&format!("mailto:a@b.co?body={body}")).body.unwrap().len(), MAX_BODY);
    }

    #[test]
    fn peregrine_urls() {
        let f = compose("peregrine://compose?to=a@b.co&subject=Hi&body=Yo");
        assert_eq!((f.to, f.subject.as_deref(), f.body.as_deref()), (vec!["a@b.co".to_string()], Some("Hi"), Some("Yo")));
        assert_eq!(compose("peregrine://compose/"), ComposeFields::default());
        assert_eq!(parse("peregrine://open?thread=t:abc-123_x.y"), Some(UrlIntent::OpenThread("t:abc-123_x.y".into())));
        assert_eq!(parse("PEREGRINE://Open?thread=abc"), Some(UrlIntent::OpenThread("abc".into())));
        assert_eq!(parse("peregrine://search?q=from%3Aana%20invoice"), Some(UrlIntent::Search("from:ana invoice".into())));
        for bad in [
            "peregrine://open",
            "peregrine://open?thread=",
            "peregrine://open?thread=a/b",
            "peregrine://open?thread=a%20b",
            "peregrine://open?thread=a&thread=b",
            "peregrine://search?q=",
            "peregrine://search?q=a%0Ab",
            "peregrine://run?cmd=rm",
            "peregrine://compose/../x",
            "peregrine://settings",
            "https://example.com",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "",
        ] {
            assert_eq!(parse(bad), None, "{bad}");
        }
        assert_eq!(parse(&format!("peregrine://open?thread={}", "a".repeat(MAX_THREAD_ID + 1))), None);
        assert_eq!(parse(&format!("peregrine://search?q={}", "a".repeat(MAX_QUERY + 1))), None);
    }
}
