//! READ-3 image proxy: remote `<img>` URLs kept by the sanitiser in load-remote mode are
//! fetched here and handed to the frame as `data:` URLs, so the message frame's CSP stays
//! `img-src data: cid:` and the webview itself never contacts the sender's server.
//! Requests carry no cookies, no Referer and a generic User-Agent; only public hosts, with
//! the resolved IP validated and pinned per connection and every redirect hop re-checked
//! (`net::guarded_builder`, DNS-rebinding safe); raster images only (SVG refused), ≤ 8 MB each; a small in-memory
//! cache (≤ 48 MB) serves repeats.

use std::collections::{HashMap, VecDeque};
use std::sync::OnceLock;
use std::time::Duration;

use anyhow::{Result, bail};
use base64::Engine;
use parking_lot::Mutex;

pub const MAX_IMAGE_BYTES: usize = 8 * 1024 * 1024;
const CACHE_BYTES: usize = 48 * 1024 * 1024;

/// Content type from the magic bytes (raster formats only).
pub fn sniff(b: &[u8]) -> Option<&'static str> {
    if b.starts_with(&[0x89, b'P', b'N', b'G']) {
        Some("image/png")
    } else if b.starts_with(&[0xff, 0xd8, 0xff]) {
        Some("image/jpeg")
    } else if b.starts_with(b"GIF87a") || b.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if b.len() > 12 && &b[0..4] == b"RIFF" && &b[8..12] == b"WEBP" {
        Some("image/webp")
    } else if b.starts_with(b"BM") {
        Some("image/bmp")
    } else if b.len() > 12 && &b[4..8] == b"ftyp" && (&b[8..12] == b"avif" || &b[8..12] == b"heic") {
        Some(if &b[8..12] == b"avif" { "image/avif" } else { "image/heic" })
    } else if b.starts_with(&[0, 0, 1, 0]) {
        Some("image/x-icon")
    } else {
        None
    }
}

pub fn data_url(mime: &str, bytes: &[u8]) -> String {
    format!("data:{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes))
}

#[derive(Default)]
struct Cache {
    map: HashMap<String, String>,
    order: VecDeque<String>,
    bytes: usize,
}

impl Cache {
    fn get(&self, k: &str) -> Option<String> {
        self.map.get(k).cloned()
    }
    fn put(&mut self, k: String, v: String) {
        if self.map.contains_key(&k) {
            return;
        }
        self.bytes += v.len();
        self.order.push_back(k.clone());
        self.map.insert(k, v);
        while self.bytes > CACHE_BYTES
            && let Some(old) = self.order.pop_front()
        {
            if let Some(v) = self.map.remove(&old) {
                self.bytes -= v.len();
            }
        }
    }
}

fn cache() -> &'static Mutex<Cache> {
    static C: OnceLock<Mutex<Cache>> = OnceLock::new();
    C.get_or_init(Default::default)
}

fn client() -> Result<&'static reqwest::Client> {
    static C: OnceLock<reqwest::Client> = OnceLock::new();
    if let Some(c) = C.get() {
        return Ok(c);
    }
    let c = super::net::guarded_builder()
        .timeout(Duration::from_secs(20))
        .connect_timeout(Duration::from_secs(8))
        .user_agent("Mozilla/5.0 (Macintosh) AppleWebKit (KHTML, like Gecko)")
        .build()?;
    Ok(C.get_or_init(|| c))
}

/// Fetch one remote image as a `data:` URL.
pub async fn fetch(raw: &str) -> Result<String> {
    if let Some(hit) = cache().lock().get(raw) {
        return Ok(hit);
    }
    let out = fetch_with(client()?, raw).await?;
    cache().lock().put(raw.to_string(), out.clone());
    Ok(out)
}

/// Uncached fetch through `client`, which must come from `net::guarded_builder*` (that is
/// where the resolved address is validated and pinned).
pub async fn fetch_with(client: &reqwest::Client, raw: &str) -> Result<String> {
    let mut url = url::Url::parse(raw.trim())?;
    url.set_fragment(None);
    super::net::check_static(&url)?;
    let mut res = client.get(url).header("Accept", "image/avif,image/webp,image/png,image/*;q=0.8").send().await?;
    if !res.status().is_success() {
        bail!("image server answered {}", res.status());
    }
    if res.content_length().is_some_and(|n| n as usize > MAX_IMAGE_BYTES) {
        bail!("image too large");
    }
    let mut buf: Vec<u8> = Vec::new();
    while let Some(chunk) = res.chunk().await? {
        buf.extend_from_slice(&chunk);
        if buf.len() > MAX_IMAGE_BYTES {
            bail!("image too large");
        }
    }
    let Some(mime) = sniff(&buf) else { bail!("not a supported image") };
    Ok(data_url(mime, &buf))
}
