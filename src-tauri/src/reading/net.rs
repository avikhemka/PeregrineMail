//! Outbound HTTP guards for content that comes from mail (image proxy, one-click unsubscribe):
//! only `http(s)` to public addresses. Private, loopback, link-local, CGNAT, ULA, multicast and
//! documentation ranges are refused so a message cannot make the app probe the local network.
//! (The name is resolved once before the request; DNS rebinding between the check and the
//! connect is not covered in v1.)

use std::net::IpAddr;

use anyhow::{Result, bail};

pub fn ip_is_public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v) => {
            let o = v.octets();
            !(v.is_private()
                || v.is_loopback()
                || v.is_link_local()
                || v.is_unspecified()
                || v.is_broadcast()
                || v.is_multicast()
                || v.is_documentation()
                || o[0] == 0
                || (o[0] == 100 && (64..128).contains(&o[1]))
                || (o[0] == 198 && (o[1] == 18 || o[1] == 19))
                || o[0] >= 240)
        }
        IpAddr::V6(v) => {
            if let Some(v4) = v.to_ipv4_mapped() {
                return ip_is_public(IpAddr::V4(v4));
            }
            let s = v.segments();
            !(v.is_loopback()
                || v.is_unspecified()
                || v.is_multicast()
                || (s[0] & 0xfe00) == 0xfc00
                || (s[0] & 0xffc0) == 0xfe80
                || s[0] == 0x2001 && s[1] == 0x0db8)
        }
    }
}

fn host_is_obviously_local(host: &str) -> bool {
    let h = host.trim_end_matches('.').to_ascii_lowercase();
    h == "localhost" || h.ends_with(".localhost") || h.ends_with(".local") || h.ends_with(".internal") || !h.contains('.')
}

/// Synchronous part of the check (scheme, IP literal, local names).
pub fn check_static(url: &url::Url) -> Result<()> {
    if !matches!(url.scheme(), "http" | "https") {
        bail!("only web addresses are allowed");
    }
    if !url.username().is_empty() || url.password().is_some() {
        bail!("addresses with credentials are not allowed");
    }
    match url.host() {
        Some(url::Host::Ipv4(ip)) if !ip_is_public(IpAddr::V4(ip)) => bail!("private address"),
        Some(url::Host::Ipv6(ip)) if !ip_is_public(IpAddr::V6(ip)) => bail!("private address"),
        Some(url::Host::Domain(d)) if host_is_obviously_local(d) => bail!("local host name"),
        None => bail!("no host"),
        _ => Ok(()),
    }
}

/// Full check: also resolves the name and refuses it if any address is not public.
pub async fn check_public(url: &url::Url) -> Result<()> {
    check_static(url)?;
    if let Some(url::Host::Domain(d)) = url.host() {
        let port = url.port_or_known_default().unwrap_or(443);
        let addrs: Vec<_> = tokio::net::lookup_host((d, port)).await?.collect();
        if addrs.is_empty() || addrs.iter().any(|a| !ip_is_public(a.ip())) {
            bail!("the host resolves to a private address");
        }
    }
    Ok(())
}

/// At most 3 redirects, each to a URL that passes `check_static`.
pub fn redirect_policy() -> reqwest::redirect::Policy {
    reqwest::redirect::Policy::custom(|attempt| {
        if attempt.previous().len() >= 3 {
            attempt.error("too many redirects")
        } else if check_static(attempt.url()).is_err() {
            attempt.stop()
        } else {
            attempt.follow()
        }
    })
}
