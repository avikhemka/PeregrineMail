//! Loopback redirect receiver (RFC 8252 §7.3), a port of tools/m0/oauth.py `_Receiver`.
//!
//! - Binds 127.0.0.1 on a random port, plus [::1] on the same port when the redirect host is
//!   `localhost` (Microsoft), because the browser may resolve it to either.
//! - Answers only `GET /` carrying this sign-in's `state`; everything else gets 400/404/405 and
//!   is ignored, so a web page probing loopback ports or another local process cannot end or
//!   forge the sign-in. The first valid response wins; later ones get 409.
//! - Each connection must deliver its request head within `CONNECTION_TIMEOUT`.
//! - Never logs the request (it carries the authorization code).

use std::collections::HashMap;
use std::io;
use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use parking_lot::Mutex;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::oneshot;
use tokio::task::JoinHandle;

use super::pkce::ct_eq;

pub const CONNECTION_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_HEAD: usize = 8 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Callback {
    Code(String),
    Error { error: String, description: String },
}

#[derive(Debug, PartialEq, Eq)]
pub enum WaitError {
    Timeout,
}

struct Shared {
    expected_state: String,
    tx: Mutex<Option<oneshot::Sender<Callback>>>,
    ignored: AtomicUsize,
}

pub struct Receiver {
    pub port: u16,
    rx: oneshot::Receiver<Callback>,
    shared: Arc<Shared>,
    tasks: Vec<JoinHandle<()>>,
}

impl Drop for Receiver {
    fn drop(&mut self) {
        for t in &self.tasks {
            t.abort();
        }
    }
}

impl Receiver {
    /// Bind the listener(s). `also_ipv6`: also listen on [::1] with the same port.
    pub async fn bind(expected_state: String, also_ipv6: bool) -> io::Result<Self> {
        let listeners = bind_pair(also_ipv6).await?;
        let port = listeners[0].local_addr()?.port();
        let (tx, rx) = oneshot::channel();
        let shared = Arc::new(Shared {
            expected_state,
            tx: Mutex::new(Some(tx)),
            ignored: AtomicUsize::new(0),
        });
        let tasks = listeners
            .into_iter()
            .map(|l| tokio::spawn(accept_loop(l, shared.clone())))
            .collect();
        Ok(Self { port, rx, shared, tasks })
    }

    /// Requests that were answered and ignored (no/wrong state, wrong path...).
    pub fn ignored(&self) -> usize {
        self.shared.ignored.load(Ordering::Relaxed)
    }

    /// Wait for the first valid redirect. Listeners stop when the receiver is dropped.
    pub async fn wait(&mut self, timeout: Duration) -> Result<Callback, WaitError> {
        match tokio::time::timeout(timeout, &mut self.rx).await {
            Ok(Ok(cb)) => Ok(cb),
            // Sender dropped can't happen while `shared` lives; treat like a timeout.
            Ok(Err(_)) | Err(_) => Err(WaitError::Timeout),
        }
    }
}

async fn bind_pair(also_ipv6: bool) -> io::Result<Vec<TcpListener>> {
    let mut last: Option<io::Error> = None;
    for _ in 0..20 {
        let v4 = TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0))).await?;
        if !also_ipv6 {
            return Ok(vec![v4]);
        }
        let port = v4.local_addr()?.port();
        match TcpListener::bind(SocketAddr::from((Ipv6Addr::LOCALHOST, port))).await {
            Ok(v6) => return Ok(vec![v4, v6]),
            // No IPv6 loopback at all: nobody can listen there either, IPv4 alone is safe.
            Err(e) if matches!(e.kind(), io::ErrorKind::AddrNotAvailable | io::ErrorKind::Unsupported) => {
                return Ok(vec![v4]);
            }
            // [::1]:port taken by someone else: a browser preferring IPv6 would hand them the
            // code, so give this port up and try another.
            Err(e) => last = Some(e),
        }
    }
    Err(io::Error::other(format!(
        "could not bind 127.0.0.1 and [::1] on a common free port ({})",
        last.map(|e| e.to_string()).unwrap_or_default()
    )))
}

async fn accept_loop(listener: TcpListener, shared: Arc<Shared>) {
    loop {
        match listener.accept().await {
            Ok((stream, _)) => {
                tokio::spawn(handle_conn(stream, shared.clone()));
            }
            Err(e) => {
                log::debug!("oauth loopback accept error: {e}");
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        }
    }
}

async fn handle_conn(mut stream: TcpStream, shared: Arc<Shared>) {
    let _ = tokio::time::timeout(CONNECTION_TIMEOUT, async {
        let head = match read_head(&mut stream).await {
            Some(h) => h,
            None => return,
        };
        let (status, page) = match parse_request(&head) {
            Ok(q) => {
                let (status, title, body) = offer(&shared, &q);
                (status, Some(done_page(title, &body)))
            }
            Err(status) => {
                shared.ignored.fetch_add(1, Ordering::Relaxed);
                (status, None)
            }
        };
        let _ = write_response(&mut stream, status, page.as_deref().unwrap_or("")).await;
    })
    .await;
}

async fn read_head(stream: &mut TcpStream) -> Option<String> {
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];
    loop {
        let n = stream.read(&mut chunk).await.ok()?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..n]);
        if buf.windows(4).any(|w| w == b"\r\n\r\n") || buf.len() >= MAX_HEAD {
            break;
        }
    }
    if buf.is_empty() {
        return None;
    }
    Some(String::from_utf8_lossy(&buf).into_owned())
}

/// Parse the request line. Ok(query parameters) for `GET /?…`; Err(HTTP status) otherwise.
pub fn parse_request(head: &str) -> Result<HashMap<String, String>, u16> {
    let line = head.lines().next().unwrap_or("");
    let mut parts = line.split(' ');
    let (method, target) = (parts.next().unwrap_or(""), parts.next().unwrap_or(""));
    if method != "GET" {
        return Err(405);
    }
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    if path != "/" {
        return Err(404); // favicon.ico and anything else
    }
    let mut q = HashMap::new();
    for (k, v) in url::form_urlencoded::parse(query.as_bytes()) {
        q.entry(k.into_owned()).or_insert_with(|| v.into_owned());
    }
    Ok(q)
}

fn offer(shared: &Shared, q: &HashMap<String, String>) -> (u16, &'static str, String) {
    let ignore = |status, title, body: &str| {
        shared.ignored.fetch_add(1, Ordering::Relaxed);
        (status, title, body.to_string())
    };
    let Some(state) = q.get("state").filter(|s| !s.is_empty()) else {
        return ignore(400, "Not a sign-in response", "This request carried no OAuth state.");
    };
    if !ct_eq(state, &shared.expected_state) {
        return ignore(400, "Sign-in response rejected", "State mismatch: this response was not for this sign-in.");
    }
    let (result, title, body) = if let Some(error) = q.get("error") {
        let description = q.get("error_description").cloned().unwrap_or_default();
        let shown = safe_text(if description.is_empty() { error } else { &description });
        (
            Callback::Error { error: error.clone(), description },
            "Sign-in failed",
            shown,
        )
    } else if let Some(code) = q.get("code").filter(|c| !c.is_empty()) {
        (
            Callback::Code(code.clone()),
            "Signed in",
            "Peregrine received the authorization code and is finishing setup.".to_string(),
        )
    } else {
        return ignore(400, "Not a sign-in response", "The response had neither a code nor an error.");
    };
    match shared.tx.lock().take() {
        Some(tx) => {
            let _ = tx.send(result);
            (200, title, body)
        }
        None => (409, "Already handled", "This sign-in already received its response.".to_string()),
    }
}

/// Strip control and bidi characters from provider text before showing it.
pub fn safe_text(s: &str) -> String {
    s.chars()
        .filter(|c| {
            !(c.is_control() && *c != '\t'
                || matches!(*c, '\u{2028}' | '\u{2029}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}'))
        })
        .take(500)
        .collect()
}

fn html_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#x27;"),
            _ => out.push(c),
        }
    }
    out
}

fn done_page(title: &str, body: &str) -> String {
    format!(
        "<!doctype html><meta charset=\"utf-8\"><title>Peregrine</title>\
         <body style=\"font:16px -apple-system,sans-serif;margin:4em auto;max-width:32em;color-scheme:light dark\">\
         <h2>{}</h2><p>{}</p><p>You can close this tab and return to Peregrine.</p></body>",
        html_escape(title),
        html_escape(body)
    )
}

async fn write_response(stream: &mut TcpStream, status: u16, body: &str) -> io::Result<()> {
    let reason = match status {
        200 => "OK",
        400 => "Bad Request",
        404 => "Not Found",
        405 => "Method Not Allowed",
        409 => "Conflict",
        _ => "Error",
    };
    let head = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\n\
         Cache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n",
        body.len()
    );
    stream.write_all(head.as_bytes()).await?;
    stream.write_all(body.as_bytes()).await?;
    stream.shutdown().await
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn get(port: u16, target: &str) -> (u16, String) {
        let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        s.write_all(format!("GET {target} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n").as_bytes())
            .await
            .unwrap();
        let mut out = String::new();
        s.read_to_string(&mut out).await.unwrap();
        let status = out.split(' ').nth(1).unwrap().parse().unwrap();
        (status, out)
    }

    #[test]
    fn parse_redirects() {
        let q = parse_request("GET /?code=a%2Fb&state=xyz&scope=a+b HTTP/1.1\r\nHost: x\r\n\r\n").unwrap();
        assert_eq!(q["code"], "a/b");
        assert_eq!(q["state"], "xyz");
        assert_eq!(q["scope"], "a b");
        assert_eq!(parse_request("GET /favicon.ico HTTP/1.1\r\n\r\n"), Err(404));
        assert_eq!(parse_request("GET /callback?code=1 HTTP/1.1\r\n\r\n"), Err(404));
        assert_eq!(parse_request("POST /?code=1 HTTP/1.1\r\n\r\n"), Err(405));
        assert_eq!(parse_request(""), Err(405));
        assert!(parse_request("GET / HTTP/1.1\r\n\r\n").unwrap().is_empty());
        // First value wins on duplicates.
        assert_eq!(parse_request("GET /?state=a&state=b HTTP/1.1").unwrap()["state"], "a");
    }

    #[test]
    fn safe_text_strips_controls() {
        assert_eq!(safe_text("a\x1b[2Jb\u{202e}c\td"), "a[2Jbc\td");
    }

    #[tokio::test]
    async fn stray_and_wrong_state_are_ignored_then_code_accepted_once() {
        let mut r = Receiver::bind("good-state".into(), false).await.unwrap();
        let port = r.port;
        assert_eq!(get(port, "/favicon.ico").await.0, 404);
        assert_eq!(get(port, "/").await.0, 400);
        assert_eq!(get(port, "/?code=evil&state=bad-state").await.0, 400);
        assert_eq!(get(port, "/?state=good-state").await.0, 400);
        // A silent connection must not block others.
        let _idle = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let (status, page) = get(port, "/?code=the-code&state=good-state").await;
        assert_eq!(status, 200);
        assert!(page.contains("You can close this tab"));
        assert!(!page.contains("the-code"));
        assert_eq!(get(port, "/?code=second&state=good-state").await.0, 409);
        assert_eq!(r.wait(Duration::from_secs(1)).await, Ok(Callback::Code("the-code".into())));
        assert_eq!(r.ignored(), 4);
    }

    #[tokio::test]
    async fn provider_error_is_delivered_and_escaped() {
        let mut r = Receiver::bind("s".into(), false).await.unwrap();
        let (status, page) =
            get(r.port, "/?error=access_denied&error_description=%3Cscript%3Ex%3C%2Fscript%3E&state=s").await;
        assert_eq!(status, 200);
        assert!(page.contains("&lt;script&gt;"));
        assert!(!page.contains("<script>"));
        assert_eq!(
            r.wait(Duration::from_secs(1)).await,
            Ok(Callback::Error { error: "access_denied".into(), description: "<script>x</script>".into() })
        );
    }

    #[tokio::test]
    async fn times_out_without_a_valid_response() {
        let mut r = Receiver::bind("s".into(), false).await.unwrap();
        assert_eq!(get(r.port, "/?code=x&state=nope").await.0, 400);
        assert_eq!(r.wait(Duration::from_millis(200)).await, Err(WaitError::Timeout));
    }

    #[tokio::test]
    async fn listeners_close_on_drop() {
        let r = Receiver::bind("s".into(), false).await.unwrap();
        let port = r.port;
        drop(r);
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(TcpStream::connect(("127.0.0.1", port)).await.is_err());
    }

    #[tokio::test]
    async fn dual_stack_binds_same_port() {
        let r = Receiver::bind("s".into(), true).await.unwrap();
        assert_eq!(get(r.port, "/x").await.0, 404);
        if let Ok(mut s) = TcpStream::connect(("::1", r.port)).await {
            s.write_all(b"GET /x HTTP/1.1\r\n\r\n").await.unwrap();
            let mut out = String::new();
            s.read_to_string(&mut out).await.unwrap();
            assert!(out.starts_with("HTTP/1.1 404"));
        }
    }
}
