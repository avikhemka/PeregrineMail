//! Outbound HTTP guards for content that comes from mail (image proxy, one-click unsubscribe):
//! only `http(s)` to public addresses. Private, loopback, link-local (incl. the 169.254.169.254
//! metadata address), CGNAT (incl. 100.100.100.200), ULA (incl. fd00:ec2::254), multicast,
//! unspecified, benchmarking, reserved and documentation ranges are refused, also when embedded
//! in IPv6 (IPv4-mapped, IPv4-compatible, NAT64, 6to4); other IPv6 must be global unicast
//! (2000::/3, minus 2001::/23 and documentation), so a message cannot make the app probe the
//! local network.
//!
//! DNS rebinding: the client from [`guarded_builder`] resolves each host exactly once per
//! connection inside a custom reqwest resolver ([`GuardedResolver`]), refuses the name if any
//! address is not public, and hands reqwest exactly those validated addresses, so the socket
//! connects to the IP that was checked. The URL keeps its host name, so SNI, certificate
//! checks and `Host` are unchanged. Redirects are re-checked on every hop (static check in the
//! redirect policy, then resolution through the same resolver when the hop connects) and capped
//! at [`MAX_REDIRECTS`]. System proxies are disabled so the resolver is never bypassed.

use std::future::Future;
use std::io;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::pin::Pin;
use std::sync::Arc;

use anyhow::{Result, bail};

pub const MAX_REDIRECTS: usize = 3;

fn v4_is_public(v: Ipv4Addr) -> bool {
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
        || (o[0] == 192 && o[1] == 0 && o[2] == 0)
        || (o[0] == 198 && (o[1] == 18 || o[1] == 19))
        || o[0] >= 240)
}

pub fn ip_is_public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v) => v4_is_public(v),
        IpAddr::V6(v) => {
            let s = v.segments();
            let embedded = |hi: u16, lo: u16| Ipv4Addr::new((hi >> 8) as u8, hi as u8, (lo >> 8) as u8, lo as u8);
            if let Some(v4) = v.to_ipv4_mapped() {
                return v4_is_public(v4);
            }
            // ::/96: unspecified, loopback, IPv4-compatible (deprecated).
            if s[..6].iter().all(|&x| x == 0) {
                return false;
            }
            // NAT64: well-known prefix 64:ff9b::/96 is judged by the embedded IPv4 address;
            // the local-use 64:ff9b:1::/48 is refused.
            if s[0] == 0x0064 && s[1] == 0xff9b {
                return s[2..6].iter().all(|&x| x == 0) && v4_is_public(embedded(s[6], s[7]));
            }
            // 6to4 2002::/16 carries the IPv4 address in segments 1-2.
            if s[0] == 0x2002 {
                return v4_is_public(embedded(s[1], s[2]));
            }
            // Everything else must be global unicast (2000::/3). That alone refuses ULA
            // (fc00::/7, incl. fd00:ec2::254), link-local, site-local, multicast, discard-only
            // 100::/64, IPv4-translated ::ffff:0:0:0/96 and any unassigned space.
            (s[0] & 0xe000) == 0x2000
                && !(s[0] == 0x2001 && s[1] < 0x0200) // 2001::/23 IETF special (Teredo, benchmarking, ORCHID)
                && !(s[0] == 0x2001 && s[1] == 0x0db8) // documentation
                && !(s[0] == 0x3fff && s[1] < 0x1000) // documentation 3fff::/20 (RFC 9637)
        }
    }
}

fn host_is_obviously_local(host: &str) -> bool {
    let h = host.trim_end_matches('.').to_ascii_lowercase();
    h == "localhost" || h.ends_with(".localhost") || h.ends_with(".local") || h.ends_with(".internal") || !h.contains('.')
}

/// Synchronous part of the check (scheme, credentials, IP literal, local names).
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

pub type LookupFuture = Pin<Box<dyn Future<Output = io::Result<Vec<IpAddr>>> + Send>>;
/// Name lookup used by [`GuardedResolver`]: the system resolver in production, a fake in tests.
pub type Lookup = Arc<dyn Fn(String) -> LookupFuture + Send + Sync>;

/// reqwest resolver that validates every address before reqwest may connect to it.
pub struct GuardedResolver {
    lookup: Lookup,
    allow: fn(IpAddr) -> bool,
}

impl GuardedResolver {
    pub fn system() -> Self {
        Self::with(
            Arc::new(|host: String| -> LookupFuture {
                Box::pin(async move { Ok(tokio::net::lookup_host((host.as_str(), 0)).await?.map(|a| a.ip()).collect()) })
            }),
            ip_is_public,
        )
    }

    /// `allow` decides which resolved addresses are acceptable (`ip_is_public` outside tests).
    pub fn with(lookup: Lookup, allow: fn(IpAddr) -> bool) -> Self {
        Self { lookup, allow }
    }
}

/// Resolve once and refuse the whole name if any address fails `allow` (a mixed answer is
/// treated as hostile). Returns the validated addresses with port 0 (reqwest fills it in).
pub async fn resolve_checked(lookup: &Lookup, allow: fn(IpAddr) -> bool, host: &str) -> io::Result<Vec<SocketAddr>> {
    let host = host.trim_start_matches('[').trim_end_matches(']');
    let ips = match host.parse::<IpAddr>() {
        Ok(ip) => vec![ip],
        Err(_) => (lookup)(host.to_string()).await?,
    };
    if ips.is_empty() {
        return Err(io::Error::new(io::ErrorKind::NotFound, "the host has no addresses"));
    }
    if ips.iter().any(|ip| !allow(*ip)) {
        return Err(io::Error::new(io::ErrorKind::PermissionDenied, "the host resolves to a private address"));
    }
    Ok(ips.into_iter().map(|ip| SocketAddr::new(ip, 0)).collect())
}

impl reqwest::dns::Resolve for GuardedResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let lookup = self.lookup.clone();
        let allow = self.allow;
        let host = name.as_str().to_string();
        Box::pin(async move {
            let addrs = resolve_checked(&lookup, allow, &host).await?;
            Ok(Box::new(addrs.into_iter()) as reqwest::dns::Addrs)
        })
    }
}

/// At most [`MAX_REDIRECTS`] redirects, each to a URL that passes `check_static` (its name is
/// then resolved and validated by the client's resolver when the hop connects).
pub fn redirect_policy() -> reqwest::redirect::Policy {
    reqwest::redirect::Policy::custom(|attempt| {
        // `previous()` holds the original URL plus every hop already followed.
        if attempt.previous().len() > MAX_REDIRECTS {
            attempt.error("too many redirects")
        } else if let Err(e) = check_static(attempt.url()) {
            attempt.error(format!("redirect refused: {e}"))
        } else {
            attempt.follow()
        }
    })
}

/// Client builder for mail-originated requests: guarded resolver, redirect policy, no proxy.
/// Callers add timeouts and a user agent.
pub fn guarded_builder() -> reqwest::ClientBuilder {
    guarded_builder_with(GuardedResolver::system())
}

pub fn guarded_builder_with(resolver: GuardedResolver) -> reqwest::ClientBuilder {
    reqwest::Client::builder().no_proxy().redirect(redirect_policy()).dns_resolver(Arc::new(resolver))
}
