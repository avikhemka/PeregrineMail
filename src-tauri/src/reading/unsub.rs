//! READ-6: List-Unsubscribe (RFC 2369) / List-Unsubscribe-Post (RFC 8058) → one method.
//!
//! Choice, in order:
//! 1. **one-click**: `List-Unsubscribe-Post: List-Unsubscribe=One-Click` and an `https:` URI →
//!    a POST from Rust (`one_click`), body `List-Unsubscribe=One-Click`, no cookies, no auth,
//!    no Referer, public hosts only. The UI confirms first.
//! 2. **mailto**: compose a new draft to the address (subject/body from the URI).
//! 3. **url**: an `https:`/`http:` link, opened in the browser after confirmation.

use std::time::Duration;

use anyhow::{Result, bail};

use crate::types::Unsubscribe;

/// The `<...>` URIs of a List-Unsubscribe header, in order.
pub fn uris(header: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut rest = header;
    while let Some(start) = rest.find('<') {
        let after = &rest[start + 1..];
        let Some(end) = after.find('>') else { break };
        let u: String = after[..end].chars().filter(|c| !c.is_whitespace()).collect();
        if !u.is_empty() {
            out.push(u);
        }
        rest = &after[end + 1..];
    }
    // Some senders omit the angle brackets.
    if out.is_empty() {
        out.extend(header.split(',').map(|s| s.trim().to_string()).filter(|s| s.contains(':')));
    }
    out
}

fn scheme(u: &str) -> String {
    u.split(':').next().unwrap_or("").to_ascii_lowercase()
}

pub fn is_one_click(post: Option<&str>) -> bool {
    post.is_some_and(|p| {
        let p: String = p.chars().filter(|c| !c.is_whitespace()).collect::<String>().to_ascii_lowercase();
        p.contains("list-unsubscribe=one-click")
    })
}

fn mailto(u: &str) -> Option<Unsubscribe> {
    let parsed = url::Url::parse(u).ok()?;
    let addr = percent_decode(parsed.path());
    let addr = addr.split(',').next().unwrap_or("").trim().to_string();
    if !addr.contains('@') || addr.contains(char::is_whitespace) {
        return None;
    }
    let mut subject = None;
    let mut body = None;
    for (k, v) in parsed.query_pairs() {
        match k.to_ascii_lowercase().as_str() {
            "subject" => subject = Some(v.into_owned()),
            "body" => body = Some(v.into_owned()),
            _ => {}
        }
    }
    Some(Unsubscribe { method: "mailto".into(), target: addr, subject, body })
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%'
            && i + 2 < b.len()
            && let Ok(v) = u8::from_str_radix(std::str::from_utf8(&b[i + 1..i + 3]).unwrap_or("zz"), 16)
        {
            out.push(v);
            i += 3;
            continue;
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn web(u: &str) -> Option<String> {
    let p = url::Url::parse(u).ok()?;
    matches!(p.scheme(), "https" | "http").then(|| p.host_str().is_some()).filter(|x| *x)?;
    Some(p.to_string())
}

/// The method to offer for a message, or None when the header has nothing usable.
pub fn pick(header: &str, post: Option<&str>) -> Option<Unsubscribe> {
    let all = uris(header);
    if is_one_click(post)
        && let Some(u) = all.iter().filter(|u| scheme(u) == "https").find_map(|u| web(u))
    {
        return Some(Unsubscribe { method: "one-click".into(), target: u, subject: None, body: None });
    }
    if let Some(m) = all.iter().filter(|u| scheme(u) == "mailto").find_map(|u| mailto(u)) {
        return Some(m);
    }
    let webs: Vec<String> = all.iter().filter_map(|u| web(u)).collect();
    webs.iter()
        .find(|u| u.starts_with("https:"))
        .or(webs.first())
        .map(|u| Unsubscribe { method: "url".into(), target: u.clone(), subject: None, body: None })
}

/// RFC 8058 one-click POST. `Ok(status)` for a 2xx/3xx answer.
pub async fn one_click(target: &str) -> Result<u16> {
    let url = url::Url::parse(target)?;
    if url.scheme() != "https" {
        bail!("one-click unsubscribe needs an https address");
    }
    super::net::check_public(&url).await?;
    let client = reqwest::Client::builder()
        .redirect(super::net::redirect_policy())
        .timeout(Duration::from_secs(20))
        .user_agent("Peregrine")
        .build()?;
    let res = client
        .post(url)
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body("List-Unsubscribe=One-Click")
        .send()
        .await?;
    let st = res.status();
    if st.is_success() || st.is_redirection() {
        Ok(st.as_u16())
    } else {
        bail!("the sender's server answered {st}")
    }
}
