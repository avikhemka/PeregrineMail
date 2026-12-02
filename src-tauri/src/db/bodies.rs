//! B5: an LRU of sanitised message bodies, so re-opening a long HTML conversation (J back,
//! a refetch after `mail:changed`, the prefetch then the open) does not run the sanitiser
//! again (about 45 µs/KB: 10 × 100 KB is ~45 ms).
//!
//! The sanitiser stays the security boundary: only its output is stored, and the key holds
//! everything that output depends on — the message id, a keyed hash and the length of the
//! raw body, the plaintext flag and the remote-image mode (`RenderOpts::load_remote`, the
//! outcome of the per-message READ-3 decision, `RemotePolicy::reason`). A policy change ("Load
//! images", the allow / block lists, the global setting, "people you know" trusting or no
//! longer trusting a sender) therefore looks up a different key and can never be served HTML
//! rendered under another decision (db/tests.rs `thread_get_trusted_policy_*`); a body the
//! engine rewrites (a draft, a re-download) hashes differently. The hash is SipHash with a
//! per-process random key, so bodies cannot be crafted offline to collide.
//!
//! Bounded by bytes of sanitised HTML (`MAX_BYTES`) and entries (`MAX_ENTRIES`); eviction
//! drops the least recently used quarter at once. In memory only: nothing reaches disk.

use std::collections::HashMap;
use std::collections::hash_map::RandomState;
use std::hash::BuildHasher;
use std::sync::Arc;

use parking_lot::Mutex;

use super::sanitize::{self, RenderOpts, Sanitized};

const MAX_BYTES: usize = 48 << 20;
const MAX_ENTRIES: usize = 4096;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct Key {
    message_id: String,
    hash: u64,
    len: usize,
    plaintext: bool,
    load_remote: bool,
}

struct Entry {
    value: Arc<Sanitized>,
    used: u64,
}

#[derive(Default)]
struct Inner {
    map: HashMap<Key, Entry>,
    tick: u64,
    bytes: usize,
}

pub struct BodyCache {
    state: RandomState,
    inner: Mutex<Inner>,
    max_bytes: usize,
    max_entries: usize,
}

impl Default for BodyCache {
    fn default() -> Self {
        Self::with_limits(MAX_BYTES, MAX_ENTRIES)
    }
}

/// What a body costs the cache: its HTML plus a fixed overhead for the key and entry.
fn cost(message_id: &str, s: &Sanitized) -> usize {
    s.html.len() + message_id.len() + 96
}

impl BodyCache {
    pub fn with_limits(max_bytes: usize, max_entries: usize) -> Self {
        Self { state: RandomState::new(), inner: Mutex::new(Inner::default()), max_bytes, max_entries: max_entries.max(1) }
    }

    fn key(&self, message_id: &str, body: &str, plaintext: bool, opts: RenderOpts) -> Key {
        Key {
            message_id: message_id.to_string(),
            hash: self.state.hash_one(body),
            len: body.len(),
            plaintext,
            load_remote: opts.load_remote,
        }
    }

    /// `sanitize::render_body_with(body, plaintext, opts)`, from the cache when this exact
    /// body was rendered under the same options before.
    pub fn render(&self, message_id: &str, body: &str, plaintext: bool, opts: RenderOpts) -> Arc<Sanitized> {
        let key = self.key(message_id, body, plaintext, opts);
        if let Some(hit) = self.get(&key) {
            return hit;
        }
        // Sanitise outside the lock: other threads keep reading meanwhile.
        let value = Arc::new(sanitize::render_body_with(body, plaintext, opts));
        self.put(key, value.clone());
        value
    }

    fn get(&self, key: &Key) -> Option<Arc<Sanitized>> {
        let mut g = self.inner.lock();
        g.tick += 1;
        let tick = g.tick;
        let e = g.map.get_mut(key)?;
        e.used = tick;
        Some(e.value.clone())
    }

    fn put(&self, key: Key, value: Arc<Sanitized>) {
        let size = cost(&key.message_id, &value);
        if size > self.max_bytes / 4 {
            return; // one huge body would flush everything else
        }
        let mut g = self.inner.lock();
        g.tick += 1;
        let tick = g.tick;
        if let Some(old) = g.map.insert(key.clone(), Entry { value, used: tick }) {
            g.bytes -= cost(&key.message_id, &old.value);
        }
        g.bytes += size;
        if g.bytes > self.max_bytes || g.map.len() > self.max_entries {
            Self::evict(&mut g, self.max_bytes * 3 / 4, self.max_entries * 3 / 4);
        }
    }

    /// Drop the least recently used entries until under both limits.
    fn evict(g: &mut Inner, bytes: usize, entries: usize) {
        let mut order: Vec<(u64, Key)> = g.map.iter().map(|(k, e)| (e.used, k.clone())).collect();
        order.sort_unstable_by_key(|(u, _)| *u);
        for (_, k) in order {
            if g.bytes <= bytes && g.map.len() <= entries {
                break;
            }
            if let Some(e) = g.map.remove(&k) {
                g.bytes -= cost(&k.message_id, &e.value);
            }
        }
    }

    /// Forget everything (tests and benches: measure the sanitiser again).
    #[cfg(test)]
    pub fn clear(&self) {
        let mut g = self.inner.lock();
        g.map.clear();
        g.bytes = 0;
    }

    #[cfg(test)]
    pub(crate) fn len(&self) -> usize {
        self.inner.lock().map.len()
    }

    #[cfg(test)]
    pub(crate) fn bytes(&self) -> usize {
        self.inner.lock().bytes
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const REMOTE: &str = r#"<p>hi <img src="https://t.example.test/a.png" width="300"></p><script>x()</script>"#;

    #[test]
    fn same_output_as_the_sanitiser_and_served_from_the_cache() {
        let c = BodyCache::default();
        for (plain, load) in [(false, false), (false, true), (true, false)] {
            let opts = RenderOpts { load_remote: load };
            let a = c.render("m1", REMOTE, plain, opts);
            assert_eq!(*a, sanitize::render_body_with(REMOTE, plain, opts));
            let b = c.render("m1", REMOTE, plain, opts);
            assert!(Arc::ptr_eq(&a, &b), "second render is a hit");
        }
        assert_eq!(c.len(), 3, "one entry per (plaintext, policy)");
    }

    #[test]
    fn policy_change_never_serves_the_other_render() {
        let c = BodyCache::default();
        let blocked = c.render("m1", REMOTE, false, RenderOpts { load_remote: false });
        assert!(!blocked.html.contains("data-pg-remote") && !blocked.html.contains("t.example.test"));
        let loaded = c.render("m1", REMOTE, false, RenderOpts { load_remote: true });
        assert!(loaded.remote_loaded && loaded.html.contains("data-pg-remote"));
        // And back: the blocked render again, not the one with the remote URL.
        let again = c.render("m1", REMOTE, false, RenderOpts { load_remote: false });
        assert!(Arc::ptr_eq(&blocked, &again));
        assert!(!again.html.contains("t.example.test"));
        assert!(!loaded.html.contains("<script"), "the cached value is sanitised output");
    }

    #[test]
    fn changed_body_or_other_message_is_a_miss() {
        let c = BodyCache::default();
        let opts = RenderOpts::default();
        let a = c.render("m1", "<p>one</p>", false, opts);
        let b = c.render("m1", "<p>two</p>", false, opts);
        assert!(a.html.contains("one") && b.html.contains("two"));
        let other = c.render("m2", "<p>one</p>", false, opts);
        assert!(!Arc::ptr_eq(&a, &other));
        assert_eq!(c.len(), 3);
    }

    #[test]
    fn bounded_by_bytes_and_entries_lru_first() {
        let c = BodyCache::with_limits(64 * 1024, 1000);
        let body = format!("<p>{}</p>", "x".repeat(8 * 1024));
        let opts = RenderOpts::default();
        let first = c.render("m0", &body, false, opts);
        for i in 1..20 {
            // m0 stays the most recently used.
            assert!(Arc::ptr_eq(&first, &c.render("m0", &body, false, opts)));
            c.render(&format!("m{i}"), &body, false, opts);
        }
        assert!(c.bytes() <= 64 * 1024, "{}", c.bytes());
        assert!(Arc::ptr_eq(&first, &c.render("m0", &body, false, opts)), "recently used kept");
        let c = BodyCache::with_limits(1 << 20, 4);
        for i in 0..10 {
            c.render(&format!("m{i}"), "<p>a</p>", false, opts);
        }
        assert!(c.len() <= 4);
        // Too big to keep at all.
        let c = BodyCache::with_limits(16 * 1024, 10);
        c.render("big", &format!("<p>{}</p>", "y".repeat(20 * 1024)), false, opts);
        assert_eq!(c.len(), 0);
    }
}
