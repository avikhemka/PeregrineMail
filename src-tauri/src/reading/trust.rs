//! READ-3 "people you know": which senders' remote images load under the default policy
//! `reading.remoteImages = "trusted"`.
//!
//! - **Your organisation**: the sender's domain equals, or is a subdomain of, a domain of one
//!   of your accounts, identities / aliases or `internalDomains`, minus public mailbox
//!   providers (`PUBLIC_PROVIDERS`, the one list). A message whose Reply-To points outside
//!   those domains is not trusted by this rule (a cheap guard against a forged From; the
//!   engine does not store Authentication-Results / DMARC, docs/m1-design.md "Reading").
//! - **Frequent correspondents**: addresses you sent mail to (To / Cc / Bcc of your own sent
//!   messages, all accounts) at least `reading.trustFrequentMin` times.
//! - The allow list (`reading.imageAllowSenders`) and the block list
//!   (`reading.imageBlockSenders`, which overrides everything but "Load images" once).
//!
//! The expensive part, the per-address sent counts, is precomputed in the background (a full
//! build after the launch warm-up, then incrementally per `mail:changed`, coalesced) into an
//! immutable `TrustSet` behind an `Arc`. A `thread_get` takes that `Arc` (a pointer clone) and
//! each message's decision is a few hash lookups: no SQL on thread open.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use rusqlite::Connection;
use serde::Deserialize;

/// Public mailbox providers (free mail, ISPs, disposable): a shared domain says nothing about
/// who the sender is, so an account or alias there never makes it "your organisation". Exact
/// domains, plus `FAMILIES` (the provider's name followed by a country / generic suffix, such
/// as `hotmail.co.uk`, `yahoo.co.in`, `gmx.de`).
pub const PUBLIC_PROVIDERS: &[&str] = &[
    "gmail.com",
    "googlemail.com",
    "outlook.com",
    "msn.com",
    "icloud.com",
    "me.com",
    "mac.com",
    "aol.com",
    "proton.me",
    "protonmail.com",
    "pm.me",
    "zoho.com",
    "mail.com",
    "fastmail.com",
    "hey.com",
    "qq.com",
    "163.com",
    "web.de",
    "t-online.de",
    "freenet.de",
    "posteo.de",
    "mailbox.org",
    "mail.ru",
    "inbox.ru",
    "bk.ru",
    "list.ru",
    "rambler.ru",
    "ukr.net",
    "naver.com",
    "daum.net",
    "hanmail.net",
    "rediffmail.com",
    "comcast.net",
    "verizon.net",
    "att.net",
    "sbcglobal.net",
    "bellsouth.net",
    "charter.net",
    "cox.net",
    "earthlink.net",
    "btinternet.com",
    "sky.com",
    "virginmedia.com",
    "ntlworld.com",
    "talktalk.net",
    "orange.fr",
    "wanadoo.fr",
    "free.fr",
    "laposte.net",
    "sfr.fr",
    "libero.it",
    "virgilio.it",
    "tiscali.it",
    "alice.it",
    "seznam.cz",
    "wp.pl",
    "o2.pl",
    "interia.pl",
    "onet.pl",
    "tutanota.com",
    "tutanota.de",
    "tuta.io",
    "tuta.com",
    "126.com",
    "yeah.net",
    "sina.com",
    "sohu.com",
    "foxmail.com",
    "aliyun.com",
    "bigpond.com",
    "optusnet.com.au",
    "shaw.ca",
    "rogers.com",
    "sympatico.ca",
    "uol.com.br",
    "bol.com.br",
    "terra.com.br",
    "duck.com",
    "zohomail.com",
    "email.com",
    "usa.com",
    "post.com",
    "inbox.com",
    "yopmail.com",
    "mailinator.com",
    "guerrillamail.com",
    "wlink.com.np",
    "ntc.net.np",
    "mos.com.np",
];

/// `<name>.<suffix>`: any domain whose first label is one of these and whose remaining labels
/// are a short public suffix (`com`, `co.uk`, `de`, `com.np`, …).
pub const PROVIDER_FAMILIES: &[&str] = &["hotmail", "live", "yahoo", "gmx", "yandex", "outlook", "ymail", "rocketmail", "aol", "zoho", "rediffmail", "protonmail"];

/// Is `domain` (lower-case) a public mailbox provider?
pub fn is_public_provider(domain: &str) -> bool {
    let d = domain.trim_end_matches('.');
    if PUBLIC_PROVIDERS.contains(&d) {
        return true;
    }
    let Some((first, rest)) = d.split_once('.') else { return false };
    PROVIDER_FAMILIES.contains(&first) && !rest.is_empty() && rest.split('.').count() <= 2 && rest.split('.').all(|l| (2..=3).contains(&l.len()))
}

/// The domain of an address, lower-cased (None without an `@` or a dot).
pub fn domain_of(addr: &str) -> Option<String> {
    let (_, d) = addr.trim().rsplit_once('@')?;
    let d = d.trim().trim_end_matches('.').to_ascii_lowercase();
    (d.contains('.') && !d.starts_with('.')).then_some(d)
}

/// Does `domain` equal one of `org` or sit below one (`mail.msinp.com` under `msinp.com`)?
/// O(labels): each suffix of the domain is one set lookup.
pub fn domain_in(domain: &str, org: &HashSet<String>) -> bool {
    if org.is_empty() {
        return false;
    }
    let mut rest = domain;
    loop {
        if org.contains(rest) {
            return true;
        }
        match rest.split_once('.') {
            // Stop before a bare TLD ("com"): never an organisation domain.
            Some((_, r)) if r.contains('.') => rest = r,
            _ => return false,
        }
    }
}

/// Organisation domains from your addresses (accounts + identities) and `internalDomains`:
/// lower-cased, deduplicated, public providers removed. Sorted for display.
pub fn org_domains<'a>(addresses: impl IntoIterator<Item = &'a str>, internal: impl IntoIterator<Item = &'a str>) -> Vec<String> {
    let mut out: Vec<String> = addresses
        .into_iter()
        .filter_map(domain_of)
        .chain(internal.into_iter().filter_map(crate::settings::registry::normalize_domain))
        .filter(|d| !is_public_provider(d))
        .collect();
    out.sort();
    out.dedup();
    // A subdomain of a listed domain adds nothing (it already matches).
    let all: HashSet<String> = out.iter().cloned().collect();
    out.retain(|d| match d.split_once('.') {
        Some((_, parent)) if parent.contains('.') => !domain_in(parent, &all),
        _ => true,
    });
    out
}

/// What the background build produces: immutable, shared by every `thread_get`.
#[derive(Debug, Default, Clone, PartialEq)]
pub struct TrustSet {
    /// Lower-cased recipient address → how many of your sent messages went to it.
    pub sent_to: HashMap<String, u32>,
    /// Your own addresses at build time (never "frequent": that is you).
    pub me: HashSet<String>,
    /// The full build ran (false until the first one finishes).
    pub built: bool,
}

impl TrustSet {
    /// Addresses at or above `min` sends.
    pub fn frequent_count(&self, min: u32) -> usize {
        self.sent_to.values().filter(|&&n| n >= min.max(1)).count()
    }
}

/// What the decision knows about one message besides its sender (all from `Message.data`).
#[derive(Debug, Clone, Copy, Default)]
pub struct Placement<'a> {
    /// Every Reply-To address (as stored).
    pub reply_to: &'a [&'a str],
    /// A copy sits in a Spam / Junk or Trash folder: the provider's own verdict (the one
    /// authentication signal the engine keeps). People-you-know rules never apply.
    pub junk: bool,
    /// Positive Sent evidence: Gmail `\Sent` label or a copy in a Sent-role folder.
    pub sent: bool,
}

/// The per-`thread_get` image policy inputs for the "trusted" decision (see `RemotePolicy`).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Trust {
    /// Organisation domains (`org_domains`), when the organisation rule is on; else empty.
    pub org: Arc<HashSet<String>>,
    /// Your own addresses (accounts + identities): your mail is trusted only with Sent evidence.
    pub me: Arc<HashSet<String>>,
    /// Frequent-correspondent rule: (set, threshold), when on.
    pub frequent: Option<(Arc<TrustSet>, u32)>,
}

impl Trust {
    fn is_frequent(&self, addr: &str) -> bool {
        self.frequent.as_ref().is_some_and(|(set, min)| set.sent_to.get(addr).is_some_and(|&n| n >= (*min).max(1)) && !set.me.contains(addr) && !self.me.contains(addr))
    }

    /// "self" | "org" | "frequent" when the sender is someone you know; None otherwise.
    /// `from` is lower-cased and trimmed.
    ///
    /// Guards (the engine stores no Authentication-Results / DMARC, so From is unauthenticated):
    /// - a copy in Spam / Trash: never (the provider's spam verdict);
    /// - your own address as From: only with Sent evidence ("from yourself" spam has none);
    /// - every Reply-To must be the sender, inside your organisation or a frequent
    ///   correspondent: a forged From usually wants the answers elsewhere. This applies to both
    ///   rules.
    pub fn reason(&self, from: &str, p: &Placement) -> Option<&'static str> {
        if p.junk || from.is_empty() {
            return None;
        }
        if self.me.contains(from) {
            return p.sent.then_some("self");
        }
        let reply_ok = p.reply_to.iter().all(|r| {
            let r = r.trim().to_ascii_lowercase();
            r.is_empty() || r == from || domain_of(&r).is_some_and(|d| domain_in(&d, &self.org)) || self.is_frequent(&r)
        });
        if !reply_ok {
            return None;
        }
        if domain_of(from).is_some_and(|d| domain_in(&d, &self.org)) {
            return Some("org");
        }
        if self.is_frequent(from) {
            return Some("frequent");
        }
        None
    }
}

// ---- the build ------------------------------------------------------------------------------

#[derive(Deserialize, Default)]
#[serde(default)]
struct Contact {
    email: Option<String>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct SentData {
    from: Vec<Contact>,
    to: Vec<Contact>,
    cc: Vec<Contact>,
    bcc: Vec<Contact>,
    draft: bool,
    labels: Vec<String>,
    folders: HashMap<String, serde::de::IgnoredAny>,
    /// RFC Message-ID: the same send seen in two of your mailboxes counts once.
    #[serde(rename = "hMsgId")]
    h_msg_id: Option<String>,
}

fn lower(c: &Contact) -> Option<String> {
    c.email.as_deref().map(|e| e.trim().to_ascii_lowercase()).filter(|e| e.contains('@'))
}

/// "You sent this": positive Sent evidence only, the Gmail `\Sent` label or a copy in a Sent
/// mailbox. A From of one of your addresses is not enough (it is unauthenticated: an inbound
/// forgery "from you" would otherwise make its recipients frequent correspondents, and a send
/// that also lands in your other mailbox would count twice). Drafts never count.
fn sent_by_me(m: &SentData, sent_boxes: &HashSet<String>) -> bool {
    !m.draft && (m.labels.iter().any(|l| l == "\\Sent") || m.folders.keys().any(|f| sent_boxes.contains(f)))
}

/// First time this message is counted: by row id and by RFC Message-ID (one send can be stored
/// as two rows, one per account, or twice by Exchange).
fn first_time(counted: &mut HashSet<String>, id: &str, m: &SentData) -> bool {
    if !counted.insert(id.to_string()) {
        return false;
    }
    match m.h_msg_id.as_deref().map(str::trim).filter(|h| !h.is_empty()) {
        Some(h) => counted.insert(format!("\u{1}{h}")),
        None => true,
    }
}

/// Add one message's recipients (each address once per message, never yourself).
fn count(m: &SentData, me: &HashSet<String>, into: &mut HashMap<String, u32>) {
    let mut seen: HashSet<String> = HashSet::new();
    for c in m.to.iter().chain(&m.cc).chain(&m.bcc) {
        if let Some(a) = lower(c)
            && !me.contains(&a)
            && seen.insert(a.clone())
        {
            *into.entry(a).or_insert(0) += 1;
        }
    }
}

/// Sent mailbox ids of every account (Folder / Label with role `sent`).
fn sent_boxes(conn: &Connection) -> rusqlite::Result<Vec<String>> {
    let mut st = conn.prepare_cached("SELECT id FROM Folder WHERE role = 'sent' UNION ALL SELECT id FROM Label WHERE role = 'sent'")?;
    st.query_map([], |r| r.get::<_, String>(0))?.collect()
}

/// Result of a full build: the counts plus the ids counted (for incremental updates).
pub struct Built {
    pub set: TrustSet,
    pub counted: HashSet<String>,
}

/// Full build over the mail DB: every message in a thread that sits in a Sent mailbox, kept
/// when it carries Sent evidence (`sent_by_me`). Without any Sent mailbox yet (first sync) the
/// set is empty; the initial sync's `mail:changed` backlog schedules the next full build.
/// Read-only; runs on a background thread.
pub fn build(conn: &Connection, me: &HashSet<String>) -> rusqlite::Result<Built> {
    let boxes = sent_boxes(conn)?;
    let box_set: HashSet<String> = boxes.iter().cloned().collect();
    let mut sent_to = HashMap::new();
    let mut counted = HashSet::new();
    if !boxes.is_empty() {
        let ph = (1..=boxes.len()).map(|i| format!("?{i}")).collect::<Vec<_>>().join(",");
        let sql = format!(
            "SELECT id, data FROM Message WHERE threadId IN (SELECT id FROM ThreadCategory WHERE value IN ({ph})) AND id NOT LIKE 'deleted-%'"
        );
        let mut st = conn.prepare(&sql)?;
        let mut rows = st.query(rusqlite::params_from_iter(boxes.iter()))?;
        while let Some(r) = rows.next()? {
            let id: String = r.get(0)?;
            let data: Option<String> = r.get(1)?;
            let Some(m) = data.as_deref().and_then(|d| serde_json::from_str::<SentData>(d).ok()) else { continue };
            if sent_by_me(&m, &box_set) && first_time(&mut counted, &id, &m) {
                count(&m, me, &mut sent_to);
            }
        }
    }
    Ok(Built { set: TrustSet { sent_to, me: me.clone(), built: true }, counted })
}

/// Incremental update for changed messages (`mail:changed`): messages you sent (Sent evidence)
/// that are not counted yet add their recipients. Returns the new set and the addresses whose
/// count went up, or None when nothing changed. Removals are not subtracted (the next full
/// build settles them).
pub fn update(conn: &Connection, base: &TrustSet, counted: &mut HashSet<String>, ids: &[String]) -> rusqlite::Result<Option<(TrustSet, Vec<String>)>> {
    let fresh: Vec<&String> = ids.iter().filter(|id| !counted.contains(*id) && !id.starts_with("deleted-")).collect();
    if fresh.is_empty() {
        return Ok(None);
    }
    let box_set: HashSet<String> = sent_boxes(conn)?.into_iter().collect();
    if box_set.is_empty() {
        return Ok(None);
    }
    let mut st = conn.prepare_cached("SELECT data FROM Message WHERE id = ?1")?;
    let mut next: Option<TrustSet> = None;
    let mut touched = Vec::new();
    for id in fresh {
        use rusqlite::OptionalExtension;
        let data: Option<String> = st.query_row([id], |r| r.get(0)).optional()?.flatten();
        let Some(m) = data.as_deref().and_then(|d| serde_json::from_str::<SentData>(d).ok()) else { continue };
        if sent_by_me(&m, &box_set) && first_time(counted, id, &m) {
            let set = next.get_or_insert_with(|| base.clone());
            let mut add = HashMap::new();
            count(&m, &base.me, &mut add);
            for (a, n) in add {
                *set.sent_to.entry(a.clone()).or_insert(0) += n;
                touched.push(a);
            }
        }
    }
    Ok(next.map(|s| (s, touched)))
}

/// Did any of `touched` cross `min` between `old` and `new` (became a frequent correspondent)?
pub fn crossed(old: &TrustSet, new: &TrustSet, touched: &[String], min: u32) -> bool {
    let min = min.max(1);
    touched.iter().any(|a| old.sent_to.get(a).copied().unwrap_or(0) < min && new.sent_to.get(a).copied().unwrap_or(0) >= min)
}

/// Compare two full sets at `min`: (someone became frequent, someone stopped being frequent).
pub fn diff(old: &TrustSet, new: &TrustSet, min: u32) -> (bool, bool) {
    let min = min.max(1);
    let at = |s: &TrustSet, a: &str| s.sent_to.get(a).copied().unwrap_or(0) >= min;
    let widened = new.sent_to.iter().any(|(a, &n)| n >= min && !at(old, a));
    let narrowed = old.sent_to.iter().any(|(a, &n)| n >= min && !at(new, a));
    (widened, narrowed)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn set(xs: &[&str]) -> HashSet<String> {
        xs.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn public_providers() {
        for d in ["gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "hotmail.co.uk", "live.com", "live.fr", "msn.com", "yahoo.com", "yahoo.co.in", "icloud.com", "me.com", "mac.com", "aol.com", "proton.me", "protonmail.com", "gmx.de", "gmx.net", "zoho.com", "yandex.ru", "mail.com", "web.de", "mail.ru", "naver.com", "comcast.net", "btinternet.com", "tutanota.com", "126.com", "rediffmail.com", "aol.co.uk"] {
            assert!(is_public_provider(d), "{d}");
        }
        for d in ["msinp.com", "msi.com.np", "live-events.com", "yahoo.company.example", "mail.msinp.com", "lively.com", "example.com"] {
            assert!(!is_public_provider(d), "{d}");
        }
    }

    #[test]
    fn domain_matching_includes_subdomains() {
        let org = set(&["msinp.com", "msi.com.np"]);
        assert!(domain_in("msinp.com", &org));
        assert!(domain_in("mail.msinp.com", &org));
        assert!(domain_in("a.b.msi.com.np", &org));
        assert!(!domain_in("notmsinp.com", &org));
        assert!(!domain_in("msinp.com.evil.test", &org));
        assert!(!domain_in("com.np", &org));
        assert!(!domain_in("com", &org));
        assert!(!domain_in("msinp.com", &HashSet::new()));
    }

    #[test]
    fn org_domains_from_accounts_aliases_and_internal_minus_public() {
        let d = org_domains(
            ["Avi@MSINP.com", "avi@gmail.com", "alias@msi.com.np", "me@hotmail.co.uk", "x@sub.msinp.com", "broken"],
            ["msinp.com", "@Example.ORG.", "outlook.com", "not a domain"],
        );
        assert_eq!(d, vec!["example.org", "msi.com.np", "msinp.com"]);
    }

    fn org(addrs: &[&str]) -> Arc<HashSet<String>> {
        Arc::new(org_domains(addrs.iter().copied(), []).into_iter().collect())
    }
    const P: Placement<'static> = Placement { reply_to: &[], junk: false, sent: false };
    fn rt<'a>(r: &'a [&'a str]) -> Placement<'a> {
        Placement { reply_to: r, ..P }
    }

    #[test]
    fn org_rule_alias_domain_and_reply_to_guard() {
        let t = Trust { org: org(&["avi@msinp.com", "avi@msi.com.np"]), ..Default::default() };
        assert_eq!(t.reason("ram@msi.com.np", &P), Some("org"), "alias domain");
        assert_eq!(t.reason("ram@mail.msinp.com", &P), Some("org"), "subdomain");
        assert_eq!(t.reason("ram@msinp.com", &rt(&["Ram@msinp.com"])), Some("org"));
        assert_eq!(t.reason("ceo@msinp.com", &rt(&["payments@evil.test"])), None, "Reply-To outside the org");
        assert_eq!(t.reason("ceo@msinp.com", &rt(&["ceo@msinp.com", "payments@evil.test"])), None, "every Reply-To is checked");
        assert_eq!(t.reason("someone@gmail.com", &P), None);
        // Your account on a public provider makes nobody on it "your organisation".
        let t = Trust { org: org(&["avi@gmail.com"]), ..Default::default() };
        assert!(t.org.is_empty());
        assert_eq!(t.reason("stranger@gmail.com", &P), None);
    }

    #[test]
    fn spam_and_trash_and_mail_from_yourself() {
        let me: Arc<HashSet<String>> = Arc::new(set(&["avi@msinp.com"]));
        let mut ts = TrustSet { me: (*me).clone(), built: true, ..Default::default() };
        ts.sent_to.insert("friend@y.test".into(), 5);
        let t = Trust { org: org(&["avi@msinp.com"]), me, frequent: Some((Arc::new(ts), 2)) };
        let junk = Placement { junk: true, ..P };
        assert_eq!(t.reason("ram@msinp.com", &junk), None, "org sender in Spam / Trash");
        assert_eq!(t.reason("friend@y.test", &junk), None, "frequent sender in Spam / Trash");
        // "From yourself" without Sent evidence (the classic forgery) is not trusted...
        assert_eq!(t.reason("avi@msinp.com", &P), None);
        // ...your real sent mail is.
        assert_eq!(t.reason("avi@msinp.com", &Placement { sent: true, ..P }), Some("self"));
        assert_eq!(t.reason("avi@msinp.com", &Placement { sent: true, junk: true, ..P }), None);
    }

    #[test]
    fn reply_to_guard_covers_the_frequent_rule() {
        let mut ts = TrustSet { built: true, ..Default::default() };
        ts.sent_to.insert("ceo@vendor.test".into(), 4);
        ts.sent_to.insert("ops@vendor.test".into(), 3);
        let t = Trust { org: org(&["avi@msinp.com"]), frequent: Some((Arc::new(ts), 2)), ..Default::default() };
        assert_eq!(t.reason("ceo@vendor.test", &P), Some("frequent"));
        assert_eq!(t.reason("ceo@vendor.test", &rt(&["payments@evil.test"])), None, "forged From of a frequent correspondent");
        assert_eq!(t.reason("ceo@vendor.test", &rt(&["ops@vendor.test"])), Some("frequent"), "Reply-To another frequent correspondent");
        assert_eq!(t.reason("ceo@vendor.test", &rt(&["team@msinp.com"])), Some("frequent"), "Reply-To your organisation");
    }

    #[test]
    fn frequency_threshold() {
        let mut ts = TrustSet { me: set(&["me@x.test"]), built: true, ..Default::default() };
        ts.sent_to.insert("once@y.test".into(), 1);
        ts.sent_to.insert("twice@y.test".into(), 2);
        ts.sent_to.insert("me@x.test".into(), 9);
        let ts = Arc::new(ts);
        let t = |min| Trust { frequent: Some((ts.clone(), min)), ..Default::default() };
        assert_eq!(t(2).reason("twice@y.test", &P), Some("frequent"));
        assert_eq!(t(2).reason("once@y.test", &P), None);
        assert_eq!(t(1).reason("once@y.test", &P), Some("frequent"));
        assert_eq!(t(3).reason("twice@y.test", &P), None);
        assert_eq!(t(1).reason("me@x.test", &P), None, "never yourself");
        assert_eq!(ts.frequent_count(1), 3);
        assert_eq!(ts.frequent_count(2), 2);
    }

    #[test]
    fn crossed_and_diff() {
        let mut a = TrustSet { built: true, ..Default::default() };
        a.sent_to.insert("x@y.test".into(), 1);
        a.sent_to.insert("z@y.test".into(), 2);
        let mut b = a.clone();
        b.sent_to.insert("x@y.test".into(), 2);
        assert!(crossed(&a, &b, &["x@y.test".into()], 2));
        assert!(!crossed(&a, &b, &["x@y.test".into()], 3));
        assert_eq!(diff(&a, &b, 2), (true, false));
        b.sent_to.remove("z@y.test");
        assert_eq!(diff(&a, &b, 2), (true, true));
        assert_eq!(diff(&a, &a, 2), (false, false));
    }

    fn mail_db() -> Connection {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch(
            "CREATE TABLE Folder (id, accountId, path, role);
             CREATE TABLE Label (id, accountId, path, role);
             CREATE TABLE ThreadCategory (id, value, lastMessageSentTimestamp);
             CREATE TABLE Message (id PRIMARY KEY, accountId, threadId, data);
             INSERT INTO Label VALUES ('gsent', 'a', '[Gmail]/Sent Mail', 'sent');
             INSERT INTO Folder VALUES ('osent', 'b', 'Sent Items', 'sent');",
        )
        .unwrap();
        c
    }

    fn put(c: &Connection, id: &str, thread: &str, data: serde_json::Value) {
        c.execute("INSERT OR REPLACE INTO Message VALUES (?1, 'a', ?2, ?3)", rusqlite::params![id, thread, data.to_string()]).unwrap();
    }

    #[test]
    fn build_counts_sent_recipients_once_per_message() {
        let c = mail_db();
        c.execute_batch("INSERT INTO ThreadCategory VALUES ('t1','gsent',0), ('t2','osent',0), ('t3','inbox',0), ('t4','osent',0);").unwrap();
        let me = set(&["me@x.test", "alias@x.test"]);
        // Gmail \Sent label, To + Cc, the same address twice counts once.
        put(&c, "m1", "t1", serde_json::json!({"hMsgId":"<1@x>","from":[{"email":"me@x.test"}],"to":[{"email":"Ann@Y.test"},{"email":"ann@y.test"}],"cc":[{"email":"bo@y.test"}],"labels":["\\Sent"]}));
        // Outlook Sent Items copy, Bcc, from an alias.
        put(&c, "m2", "t2", serde_json::json!({"hMsgId":"<2@x>","from":[{"email":"alias@x.test"}],"to":[{"email":"ann@y.test"}],"bcc":[{"email":"cy@y.test"},{"email":"me@x.test"}],"folders":{"osent":0}}));
        // Received in a sent thread: not yours.
        put(&c, "m3", "t1", serde_json::json!({"from":[{"email":"ann@y.test"}],"to":[{"email":"me@x.test"}],"labels":["\\Inbox"]}));
        // A draft never counts.
        put(&c, "m4", "t1", serde_json::json!({"from":[{"email":"me@x.test"}],"to":[{"email":"dee@y.test"}],"draft":true}));
        // Not in a sent thread: not seen by the full build.
        put(&c, "m5", "t3", serde_json::json!({"from":[{"email":"me@x.test"}],"to":[{"email":"eve@y.test"}],"labels":["\\Sent"]}));
        // A forged "from you" in a sent thread without Sent evidence: not counted.
        put(&c, "m7", "t1", serde_json::json!({"from":[{"email":"me@x.test"}],"to":[{"email":"me@x.test"},{"email":"tracker@evil.test"}],"labels":["\\Inbox"]}));
        // Exchange's duplicate Sent copy of m2 (same Message-ID, another row): counted once.
        put(&c, "m8", "t4", serde_json::json!({"hMsgId":"<2@x>","from":[{"email":"alias@x.test"}],"to":[{"email":"ann@y.test"}],"folders":{"osent":0}}));
        let b = build(&c, &me).unwrap();
        assert!(b.set.built);
        assert_eq!(b.set.sent_to.get("ann@y.test"), Some(&2));
        assert_eq!(b.set.sent_to.get("bo@y.test"), Some(&1));
        assert_eq!(b.set.sent_to.get("cy@y.test"), Some(&1));
        assert!(!b.set.sent_to.contains_key("me@x.test"));
        assert!(!b.set.sent_to.contains_key("dee@y.test"));
        assert!(!b.set.sent_to.contains_key("eve@y.test"));
        assert!(!b.set.sent_to.contains_key("tracker@evil.test"));

        // Incremental: a new sent message adds; a repeat of a counted id does not.
        let mut counted = b.counted.clone();
        put(&c, "m6", "t9", serde_json::json!({"from":[{"email":"me@x.test"}],"to":[{"email":"bo@y.test"}],"labels":["\\Sent"]}));
        let (next, touched) = update(&c, &b.set, &mut counted, &["m6".into(), "m1".into(), "m3".into()]).unwrap().unwrap();
        assert_eq!(touched, vec!["bo@y.test".to_string()]);
        assert!(crossed(&b.set, &next, &touched, 2));
        assert_eq!(next.sent_to.get("bo@y.test"), Some(&2));
        assert_eq!(next.sent_to.get("ann@y.test"), Some(&2), "m1 not counted twice");
        assert!(update(&c, &next, &mut counted, &["m6".into()]).unwrap().is_none());
    }

    #[test]
    fn inbound_mail_from_your_address_never_counts() {
        // Trust poisoning: a forged From of yours arriving in the Inbox must not make its other
        // recipients "frequent correspondents" (incremental path, no Sent-thread restriction).
        let c = mail_db();
        let me = set(&["me@x.test"]);
        let b = build(&c, &me).unwrap();
        let mut counted = b.counted.clone();
        for i in 0..3 {
            let id = format!("f{i}");
            put(&c, &id, "t1", serde_json::json!({"from":[{"email":"me@x.test"}],"to":[{"email":"me@x.test"},{"email":"tracker@evil.test"}],"labels":["\\Inbox"],"folders":{"inbox":0}}));
            assert!(update(&c, &b.set, &mut counted, &[id]).unwrap().is_none());
        }
        // The same send stored in both of your mailboxes (Sent copy + the copy you were Cc'd on)
        // counts once.
        put(&c, "s1", "t1", serde_json::json!({"hMsgId":"<s1@x>","from":[{"email":"me@x.test"}],"to":[{"email":"shop@y.test"}],"cc":[{"email":"me2@x.test"}],"labels":["\\Sent"]}));
        put(&c, "s2", "t1", serde_json::json!({"hMsgId":"<s1@x>","from":[{"email":"me@x.test"}],"to":[{"email":"shop@y.test"}],"cc":[{"email":"me2@x.test"}],"folders":{"osent":0}}));
        let (next, _) = update(&c, &b.set, &mut counted, &["s1".into(), "s2".into()]).unwrap().unwrap();
        assert_eq!(next.sent_to.get("shop@y.test"), Some(&1));
    }

    #[test]
    fn build_without_sent_mailbox_is_empty() {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch(
            "CREATE TABLE Folder (id, accountId, path, role); CREATE TABLE Label (id, accountId, path, role);
             CREATE TABLE ThreadCategory (id, value, lastMessageSentTimestamp); CREATE TABLE Message (id PRIMARY KEY, accountId, threadId, data);",
        )
        .unwrap();
        put(&c, "m1", "t1", serde_json::json!({"from":[{"email":"Me@X.test"}],"to":[{"email":"ann@y.test"}]}));
        let b = build(&c, &set(&["me@x.test"])).unwrap();
        assert!(b.set.built);
        assert!(b.set.sent_to.is_empty());
    }

    /// `scripts/bench.sh`: the set build on the 100k fixture (report only) and the per-message
    /// decision (`reading.image_decision`, gated: p95 ≤ 0.05 ms).
    #[test]
    #[ignore]
    fn timing_100k() {
        use std::time::Instant;
        let path = std::env::var_os("PEREGRINE_FIXTURE_DB")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|| std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../build/fixtures/edgehill.db"));
        assert!(path.exists(), "generate {} first", path.display());
        let c = Connection::open_with_flags(&path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        let me = set(&["alex@acme-workspace.test", "alex.rivera@contoso-corp.test"]);
        let mut builds = Vec::new();
        let mut built = None;
        for _ in 0..5 {
            let s = Instant::now();
            let b = build(&c, &me).unwrap();
            builds.push(s.elapsed().as_secs_f64() * 1e3);
            built = Some(b);
        }
        let built = built.unwrap();
        builds.sort_by(|a, b| a.partial_cmp(b).unwrap());
        println!(
            "trust set build: {} sent messages, {} addresses, {} at >= 2",
            built.counted.len(),
            built.set.sent_to.len(),
            built.set.frequent_count(2)
        );
        println!("BENCH reading.trust_build p50 {:.3} ms p95 {:.3} ms max {:.3} ms", builds[builds.len() / 2], builds[builds.len() - 1], builds[builds.len() - 1]);
        assert!(!built.set.sent_to.is_empty(), "the fixture has sent mail");

        // Decision inputs: real senders of the fixture (a mix of org, frequent and strangers).
        let mut st = c.prepare("SELECT json_extract(data, '$.from[0].email') FROM Message WHERE id NOT LIKE 'deleted-%' LIMIT 4000").unwrap();
        let senders: Vec<String> = st.query_map([], |r| r.get::<_, Option<String>>(0)).unwrap().filter_map(|r| r.ok().flatten()).collect();
        assert!(senders.len() > 100);
        let set = Arc::new(built.set);
        let policy = crate::db::sanitize::RemotePolicy {
            trusted: true,
            block: Arc::new(["blocked@spam.test".to_string()].into_iter().collect()),
            senders: Arc::new(["friend@example.test".to_string()].into_iter().collect()),
            trust: Trust {
                org: Arc::new(org_domains(me.iter().map(String::as_str), []).into_iter().collect()),
                me: Arc::new(me.clone()),
                frequent: Some((set, 2)),
            },
            ..Default::default()
        };
        let mut per = Vec::new();
        let mut hits = 0usize;
        const BATCH: usize = 200;
        for round in 0..400 {
            let s = Instant::now();
            for i in 0..BATCH {
                let from = &senders[(round * BATCH + i) % senders.len()];
                if policy.reason("m", Some(from), &Placement::default()).is_some() {
                    hits += 1;
                }
            }
            per.push(s.elapsed().as_secs_f64() * 1e3 / BATCH as f64);
        }
        per.sort_by(|a, b| a.partial_cmp(b).unwrap());
        let p = |q: f64| per[((per.len() - 1) as f64 * q).round() as usize];
        println!("trust decisions: {hits} of {} loaded images", 400 * BATCH);
        println!("BENCH reading.image_decision p50 {:.5} ms p95 {:.5} ms max {:.5} ms", p(0.5), p(0.95), per[per.len() - 1]);
    }
}
