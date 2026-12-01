//! DNS-rebinding and redirect tests for the guarded client, against a local fake HTTP server and
//! a fake resolver. The fake server listens on 127.0.0.1; the tests' `allow` predicate treats
//! exactly that address as "public" so everything else keeps the production rules.

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use parking_lot::Mutex;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

use super::{images, net};

const PNG: &[u8] = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR";
const SERVER_IP: IpAddr = IpAddr::V4(Ipv4Addr::LOCALHOST);

fn allow_test(ip: IpAddr) -> bool {
    ip == SERVER_IP || net::ip_is_public(ip)
}

/// Fake HTTP/1.1 server: `/img.png` answers a PNG, `/to?<url>` redirects to `<url>`,
/// `/loop` redirects to itself. Records the `Host` header of every request.
struct Fake {
    port: u16,
    hosts: Arc<Mutex<Vec<String>>>,
}

async fn fake_server() -> Fake {
    let l = TcpListener::bind((SERVER_IP, 0)).await.unwrap();
    let port = l.local_addr().unwrap().port();
    let hosts = Arc::new(Mutex::new(Vec::new()));
    let h2 = hosts.clone();
    tokio::spawn(async move {
        loop {
            let Ok((mut s, _)) = l.accept().await else { return };
            let hosts = h2.clone();
            tokio::spawn(async move {
                let mut buf = Vec::new();
                let mut tmp = [0u8; 1024];
                while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
                    match s.read(&mut tmp).await {
                        Ok(0) | Err(_) => return,
                        Ok(n) => buf.extend_from_slice(&tmp[..n]),
                    }
                }
                let req = String::from_utf8_lossy(&buf).to_string();
                let path = req.split_whitespace().nth(1).unwrap_or("/").to_string();
                let host = req
                    .lines()
                    .find_map(|l| l.strip_prefix("host: ").or_else(|| l.strip_prefix("Host: ")))
                    .unwrap_or("")
                    .trim()
                    .to_string();
                hosts.lock().push(host);
                let head = |status: &str, extra: &str, len: usize| {
                    format!("HTTP/1.1 {status}\r\n{extra}Content-Length: {len}\r\nConnection: close\r\n\r\n")
                };
                let mut out = Vec::new();
                if path == "/img.png" {
                    out.extend(head("200 OK", "Content-Type: image/png\r\n", PNG.len()).into_bytes());
                    out.extend_from_slice(PNG);
                } else if let Some(to) = path.strip_prefix("/to?") {
                    out.extend(head("302 Found", &format!("Location: {to}\r\n"), 0).into_bytes());
                } else if path == "/loop" {
                    out.extend(head("302 Found", "Location: /loop\r\n", 0).into_bytes());
                } else {
                    out.extend(head("404 Not Found", "", 0).into_bytes());
                }
                let _ = s.write_all(&out).await;
                let _ = s.shutdown().await;
            });
        }
    });
    Fake { port, hosts }
}

/// Fake resolver: a fixed answer per name, or a sequence (one entry per lookup, last repeats).
#[derive(Clone, Default)]
struct FakeDns {
    answers: Arc<Mutex<HashMap<String, Vec<Vec<IpAddr>>>>>,
    calls: Arc<AtomicUsize>,
}

impl FakeDns {
    fn set(&self, host: &str, seq: Vec<Vec<&str>>) {
        let seq = seq.into_iter().map(|a| a.into_iter().map(|s| s.parse().unwrap()).collect()).collect();
        self.answers.lock().insert(host.to_string(), seq);
    }
    fn client(&self) -> reqwest::Client {
        let me = self.clone();
        let lookup: net::Lookup = Arc::new(move |host: String| -> net::LookupFuture {
            me.calls.fetch_add(1, Ordering::SeqCst);
            let mut map = me.answers.lock();
            let res = match map.get_mut(&host) {
                Some(seq) if seq.len() > 1 => Ok(seq.remove(0)),
                Some(seq) => Ok(seq[0].clone()),
                None => Err(std::io::Error::new(std::io::ErrorKind::NotFound, "no such host")),
            };
            Box::pin(async move { res })
        });
        net::guarded_builder_with(net::GuardedResolver::with(lookup, allow_test))
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap()
    }
}

#[tokio::test]
async fn connects_to_the_validated_ip_with_the_original_host() {
    let srv = fake_server().await;
    let dns = FakeDns::default();
    // A name that does not exist in real DNS: the only way to reach the server is the pinned IP.
    dns.set("img.peregrine-test.example", vec![vec!["127.0.0.1"]]);
    let url = format!("http://img.peregrine-test.example:{}/img.png", srv.port);
    let out = images::fetch_with(&dns.client(), &url).await.unwrap();
    assert!(out.starts_with("data:image/png;base64,"));
    assert_eq!(*srv.hosts.lock(), vec![format!("img.peregrine-test.example:{}", srv.port)]);
    assert_eq!(dns.calls.load(Ordering::SeqCst), 1, "resolved exactly once");
}

#[tokio::test]
async fn private_answers_are_refused_before_connecting() {
    let srv = fake_server().await;
    let dns = FakeDns::default();
    dns.set("evil.peregrine-test.example", vec![vec!["10.0.0.5"]]);
    dns.set("meta.peregrine-test.example", vec![vec!["169.254.169.254"]]);
    dns.set("mapped.peregrine-test.example", vec![vec!["::ffff:192.168.1.1"]]);
    dns.set("cgnat.peregrine-test.example", vec![vec!["100.100.100.200"]]);
    // Mixed answer: one usable, one private. Refused as a whole.
    dns.set("mixed.peregrine-test.example", vec![vec!["127.0.0.1", "192.168.0.10"]]);
    let c = dns.client();
    for h in ["evil", "meta", "mapped", "cgnat", "mixed"] {
        let url = format!("http://{h}.peregrine-test.example:{}/img.png", srv.port);
        assert!(images::fetch_with(&c, &url).await.is_err(), "{h}");
    }
    assert!(srv.hosts.lock().is_empty(), "no request reached the server");
}

#[tokio::test]
async fn rebinding_after_first_lookup_is_caught_on_the_next_connection() {
    let srv = fake_server().await;
    let dns = FakeDns::default();
    // First answer public, then the attacker's DNS flips to loopback-ish private space.
    dns.set("flip.peregrine-test.example", vec![vec!["127.0.0.1"], vec!["10.1.2.3"]]);
    let c = dns.client();
    let url = format!("http://flip.peregrine-test.example:{}/img.png", srv.port);
    assert!(images::fetch_with(&c, &url).await.is_ok());
    // The server closes each connection, so the next fetch resolves again and is refused.
    assert!(images::fetch_with(&c, &url).await.is_err());
    assert_eq!(srv.hosts.lock().len(), 1);
}

#[tokio::test]
async fn redirect_hops_are_revalidated() {
    let srv = fake_server().await;
    let dns = FakeDns::default();
    dns.set("a.peregrine-test.example", vec![vec!["127.0.0.1"]]);
    dns.set("b.peregrine-test.example", vec![vec!["127.0.0.1"]]);
    dns.set("evil.peregrine-test.example", vec![vec!["10.0.0.5"]]);
    let c = dns.client();
    let p = srv.port;

    // Public -> public: followed.
    let ok = format!("http://a.peregrine-test.example:{p}/to?http://b.peregrine-test.example:{p}/img.png");
    assert!(images::fetch_with(&c, &ok).await.is_ok());
    assert_eq!(srv.hosts.lock().last().unwrap(), &format!("b.peregrine-test.example:{p}"));
    srv.hosts.lock().clear();

    // Public -> name resolving to a private address: refused at the hop's connect.
    let bad = format!("http://a.peregrine-test.example:{p}/to?http://evil.peregrine-test.example:{p}/img.png");
    assert!(images::fetch_with(&c, &bad).await.is_err());
    assert_eq!(srv.hosts.lock().len(), 1);
    srv.hosts.lock().clear();

    // Public -> private IP literal (the very server): refused by the redirect policy.
    let lit = format!("http://a.peregrine-test.example:{p}/to?http://127.0.0.1:{p}/img.png");
    assert!(images::fetch_with(&c, &lit).await.is_err());
    assert_eq!(srv.hosts.lock().len(), 1);
    srv.hosts.lock().clear();

    // Public -> localhost name: refused statically.
    let local = format!("http://a.peregrine-test.example:{p}/to?http://localhost:{p}/img.png");
    assert!(images::fetch_with(&c, &local).await.is_err());
    assert_eq!(srv.hosts.lock().len(), 1);
}

#[tokio::test]
async fn redirects_are_capped() {
    let srv = fake_server().await;
    let dns = FakeDns::default();
    dns.set("loop.peregrine-test.example", vec![vec!["127.0.0.1"]]);
    let url = format!("http://loop.peregrine-test.example:{}/loop", srv.port);
    assert!(images::fetch_with(&dns.client(), &url).await.is_err());
    assert_eq!(srv.hosts.lock().len(), 1 + net::MAX_REDIRECTS);
}

#[test]
fn embedded_and_metadata_ranges_are_private() {
    for ip in [
        "169.254.169.254",
        "100.100.100.200",
        "192.0.0.192",
        "198.18.0.1",
        "224.0.0.1",
        "255.255.255.255",
        "::",
        "::127.0.0.1",
        "::ffff:10.0.0.1",
        "::ffff:169.254.169.254",
        "64:ff9b::a00:1",
        "64:ff9b:1::1",
        "2002:a00:1::1",
        "2002:7f00:1::1",
        "2001:0:4136:e378::1",
        "fd00:ec2::254",
        "fec0::1",
        "ff02::1",
        "100::1",
        "::ffff:0:a00:1",
        "2001:2::1",
        "2001:20::1",
        "3fff::1",
        "4000::1",
        "fe80::1",
    ] {
        assert!(!net::ip_is_public(ip.parse().unwrap()), "{ip}");
    }
    for ip in ["::ffff:8.8.8.8", "64:ff9b::808:808", "2002:808:808::1", "2a00:1450:4001::1"] {
        assert!(net::ip_is_public(ip.parse().unwrap()), "{ip}");
    }
}
