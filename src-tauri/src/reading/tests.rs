use std::collections::HashSet;
use std::net::IpAddr;

use super::notify::{self, Candidate, Ctx, Decision};
use super::{files, images, net, unsub};

// ---- READ-6 ------------------------------------------------------------------------------------

#[test]
fn unsubscribe_prefers_one_click_post() {
    let h = "<mailto:leave@list.example?subject=unsubscribe>, <https://list.example/u?id=42>";
    let u = unsub::pick(h, Some("List-Unsubscribe=One-Click")).unwrap();
    assert_eq!(u.method, "one-click");
    assert_eq!(u.target, "https://list.example/u?id=42");
    // Header spelling and spacing vary.
    assert_eq!(unsub::pick(h, Some(" list-unsubscribe = One-Click ")).unwrap().method, "one-click");
}

#[test]
fn unsubscribe_one_click_needs_https() {
    let h = "<http://list.example/u?id=1>, <mailto:leave@list.example>";
    let u = unsub::pick(h, Some("List-Unsubscribe=One-Click")).unwrap();
    assert_eq!(u.method, "mailto");
    assert_eq!(u.target, "leave@list.example");
}

#[test]
fn unsubscribe_mailto_before_link_without_post() {
    let h = "<https://list.example/u>, <mailto:leave%2Bx@list.example?subject=Unsub%20me&body=please>";
    let u = unsub::pick(h, None).unwrap();
    assert_eq!(u.method, "mailto");
    assert_eq!(u.target, "leave+x@list.example");
    assert_eq!(u.subject.as_deref(), Some("Unsub me"));
    assert_eq!(u.body.as_deref(), Some("please"));
}

#[test]
fn unsubscribe_link_only() {
    let u = unsub::pick("<https://list.example/u?a=1&b=2>", None).unwrap();
    assert_eq!((u.method.as_str(), u.target.as_str()), ("url", "https://list.example/u?a=1&b=2"));
    let u = unsub::pick("https://bare.example/x", None).unwrap();
    assert_eq!(u.method, "url");
    // Nothing usable.
    assert!(unsub::pick("<javascript:alert(1)>, <ftp://x/y>", Some("List-Unsubscribe=One-Click")).is_none());
    assert!(unsub::pick("", None).is_none());
    assert!(unsub::pick("<mailto:not-an-address>", None).is_none());
}

#[test]
fn unsubscribe_folded_header() {
    let h = "<https://list.example/very/long/\r\n path?id=7>";
    assert_eq!(unsub::pick(h, None).unwrap().target, "https://list.example/very/long/path?id=7");
}

// ---- net guard -----------------------------------------------------------------------------------

#[test]
fn private_hosts_refused() {
    for ip in ["127.0.0.1", "10.1.2.3", "192.168.1.1", "172.16.0.9", "169.254.1.1", "100.64.0.1", "0.0.0.0", "::1", "fe80::1", "fd00::1", "::ffff:127.0.0.1"] {
        assert!(!net::ip_is_public(ip.parse::<IpAddr>().unwrap()), "{ip}");
    }
    for ip in ["93.184.216.34", "2606:4700::1111", "8.8.8.8"] {
        assert!(net::ip_is_public(ip.parse::<IpAddr>().unwrap()), "{ip}");
    }
    for u in ["http://localhost/x.png", "https://127.0.0.1/a", "https://[::1]/a", "file:///etc/passwd", "https://printer.local/a", "https://intranet/a", "https://u:p@cdn.example/a"] {
        assert!(net::check_static(&url::Url::parse(u).unwrap()).is_err(), "{u}");
    }
    assert!(net::check_static(&url::Url::parse("https://cdn.example.com/a.png").unwrap()).is_ok());
}

#[test]
fn image_sniffing() {
    assert_eq!(images::sniff(b"\x89PNG\r\n\x1a\n...."), Some("image/png"));
    assert_eq!(images::sniff(b"GIF89a...."), Some("image/gif"));
    assert_eq!(images::sniff(b"\xff\xd8\xff\xe0"), Some("image/jpeg"));
    assert_eq!(images::sniff(b"<svg xmlns='http://www.w3.org/2000/svg'><script/></svg>"), None);
    assert_eq!(images::sniff(b"<html>"), None);
}

// ---- READ-4 --------------------------------------------------------------------------------------

fn info(id: &str, name: &str) -> files::FileInfo {
    files::FileInfo {
        id: id.into(),
        account_id: "a".into(),
        message_id: "m".into(),
        filename: name.into(),
        local_filename: None,
        size: 10,
        content_type: "application/pdf".into(),
    }
}

#[test]
fn attachment_paths_stay_in_files_root() {
    let root = std::path::Path::new("/r/files");
    let p = files::local_path(root, &info("AbCdEf12", "Q3 report: final?.pdf")).unwrap();
    assert_eq!(p, std::path::Path::new("/r/files/ab/cd/abcdef12/Q3 report- final-.pdf"));
    for bad in ["..", "."] {
        let p = files::local_path(root, &info("abcdef12", bad)).unwrap();
        assert!(p.ends_with("abcdef12/file"), "{p:?}");
    }
    let mut i = info("abcdef12", "x");
    i.local_filename = Some("../../etc/passwd".into());
    assert!(files::local_path(root, &i).unwrap().starts_with("/r/files/ab/cd/abcdef12"));
    assert!(files::local_path(root, &info("../x", "a")).is_none());
    assert_eq!(files::save_name(&info("abcd", "../../.ssh/key")), "..-..-.ssh-key".trim_start_matches('.'));
    assert_eq!(files::save_name(&info("abcd", "   ")), "attachment");
}

#[test]
fn file_lookup_reads_file_json() {
    let c = rusqlite::Connection::open_in_memory().unwrap();
    c.execute_batch(
        "CREATE TABLE File (id VARCHAR(40) PRIMARY KEY, version INTEGER, data BLOB, accountId VARCHAR(8), filename TEXT);
         INSERT INTO File VALUES ('f1', 1, '{\"id\":\"f1\",\"messageId\":\"m1\",\"filename\":\"a.pdf\",\"size\":1234,\"contentType\":\"application/pdf\"}', 'acc', 'a.pdf');",
    )
    .unwrap();
    let f = files::lookup(&c, "f1").unwrap().unwrap();
    assert_eq!((f.message_id.as_str(), f.account_id.as_str(), f.size), ("m1", "acc", 1234));
    assert!(files::lookup(&c, "nope").unwrap().is_none());
}

#[test]
fn inline_data_url_only_for_images() {
    let dir = tempfile::tempdir().unwrap();
    let png = dir.path().join("a.png");
    std::fs::write(&png, b"\x89PNG\r\n\x1a\nrest").unwrap();
    let url = files::read_data_url(&png, &info("abcd", "a.png")).unwrap();
    assert!(url.starts_with("data:image/png;base64,"));
    let html = dir.path().join("a.html");
    std::fs::write(&html, b"<script>alert(1)</script>").unwrap();
    let mut i = info("abcd", "a.html");
    i.content_type = "image/svg+xml".into();
    assert!(files::read_data_url(&html, &i).is_err());
}

// ---- NAV-7 / ACT-6 -------------------------------------------------------------------------------

fn cand(date: i64) -> Candidate {
    Candidate {
        id: "m1".into(),
        thread_id: "t1".into(),
        date,
        draft: false,
        unread: true,
        from: vec!["ann@example.com".into()],
        from_name: "Ann".into(),
        subject: "Hello".into(),
        snippet: "Are we on for Friday?".into(),
    }
}

struct Fx {
    me: HashSet<String>,
    wanted: Vec<String>,
}

impl Fx {
    fn new() -> Self {
        Fx { me: ["me@example.com".to_string()].into_iter().collect(), wanted: vec!["important".into()] }
    }
    fn cx(&self) -> Ctx<'_> {
        Ctx {
            enabled: true,
            started_at: 1_000,
            account_ready: true,
            me: &self.me,
            muted_at: None,
            in_inbox: true,
            split: Some(("s-imp", "Important")),
            notify_splits: &self.wanted,
        }
    }
}

#[test]
fn notifies_new_unread_mail_in_chosen_split() {
    let f = Fx::new();
    assert_eq!(notify::decide(&cand(1_500), &f.cx()), Decision::Notify);
    // Split chosen by id, "inbox" covers every inbox thread, "other" matches Other.
    let by_id = vec!["s-imp".to_string()];
    assert_eq!(notify::decide(&cand(1_500), &Ctx { notify_splits: &by_id, ..f.cx() }), Decision::Notify);
    let inbox = vec!["inbox".to_string()];
    assert_eq!(notify::decide(&cand(1_500), &Ctx { notify_splits: &inbox, split: Some(("x", "News")), ..f.cx() }), Decision::Notify);
    let other = vec!["other".to_string()];
    assert_eq!(notify::decide(&cand(1_500), &Ctx { notify_splits: &other, split: Some(("other", "Other")), ..f.cx() }), Decision::Notify);
}

#[test]
fn no_notification_outside_rules() {
    let f = Fx::new();
    let cx = f.cx();
    // Older than app start (beyond skew), during first sync, disabled, other split, not inbox.
    assert_eq!(notify::decide(&cand(1_000 - notify::CLOCK_SKEW_SECS - 1), &cx), Decision::Ignore);
    assert_eq!(notify::decide(&cand(1_000 - 30), &cx), Decision::Notify);
    assert_eq!(notify::decide(&cand(1_500), &Ctx { account_ready: false, ..f.cx() }), Decision::Ignore);
    assert_eq!(notify::decide(&cand(1_500), &Ctx { enabled: false, ..f.cx() }), Decision::Ignore);
    assert_eq!(notify::decide(&cand(1_500), &Ctx { split: Some(("n", "News")), ..f.cx() }), Decision::Ignore);
    assert_eq!(notify::decide(&cand(1_500), &Ctx { split: None, in_inbox: false, ..f.cx() }), Decision::Ignore);
    let none: Vec<String> = vec![];
    assert_eq!(notify::decide(&cand(1_500), &Ctx { notify_splits: &none, ..f.cx() }), Decision::Ignore);
    // Read, draft, from me.
    let mut m = cand(1_500);
    m.unread = false;
    assert_eq!(notify::decide(&m, &cx), Decision::Ignore);
    let mut m = cand(1_500);
    m.draft = true;
    assert_eq!(notify::decide(&m, &cx), Decision::Ignore);
    let mut m = cand(1_500);
    m.from = vec!["me@example.com".into()];
    assert_eq!(notify::decide(&m, &cx), Decision::Ignore);
}

#[test]
fn muted_threads_never_notify_and_archive_new_replies() {
    let f = Fx::new();
    let muted = Ctx { muted_at: Some(1_200), ..f.cx() };
    // A reply after the mute, while the thread is in the inbox: archive, no notification.
    assert_eq!(notify::decide(&cand(1_500), &muted), Decision::MuteArchive);
    // Even during the first sync or with notifications off.
    assert_eq!(notify::decide(&cand(1_500), &Ctx { account_ready: false, enabled: false, ..muted }), Decision::MuteArchive);
    // Already out of the inbox / older than the mute / my own reply: nothing.
    assert_eq!(notify::decide(&cand(1_500), &Ctx { muted_at: Some(1_200), in_inbox: false, ..f.cx() }), Decision::Ignore);
    assert_eq!(notify::decide(&cand(1_100), &Ctx { muted_at: Some(1_200), ..f.cx() }), Decision::Ignore);
    let mut mine = cand(1_500);
    mine.from = vec!["me@example.com".into()];
    assert_eq!(notify::decide(&mine, &Ctx { muted_at: Some(1_200), ..f.cx() }), Decision::Ignore);
}

#[test]
fn mute_archive_task_shapes() {
    use crate::engine::protocol::CategoryRef;
    let cat = |cls: &'static str, id: &str, role: &str| CategoryRef { cls, id: id.into(), aid: "a".into(), path: id.into(), role: role.into() };
    // Gmail: remove the inbox label.
    let t = notify::archive_task("a", "t1", Some(cat("Label", "inbox", "inbox")), None).unwrap();
    let v = serde_json::to_value(&t).unwrap();
    assert_eq!(v["__cls"], "ChangeLabelsTask");
    assert_eq!(v["labelsToRemove"][0]["id"], "inbox");
    assert_eq!(v["labelsToAdd"].as_array().unwrap().len(), 0);
    // Microsoft 365: Inbox → Archive.
    let t = notify::archive_task("a", "t1", Some(cat("Folder", "f-in", "inbox")), Some(cat("Folder", "f-ar", "archive"))).unwrap();
    let v = serde_json::to_value(&t).unwrap();
    assert_eq!(v["__cls"], "ChangeFolderTask");
    assert_eq!(v["folder"]["id"], "f-ar");
    assert_eq!(v["sourceFolderIds"][0], "f-in");
    // No archive folder → nothing.
    assert!(notify::archive_task("a", "t1", Some(cat("Folder", "f-in", "inbox")), None).is_none());
}

#[test]
fn notification_text() {
    let a = cand(1);
    let mut b = cand(1);
    b.from_name = "Bo".into();
    let (t, body) = notify::render(&[&a]).unwrap();
    assert_eq!(t, "Ann");
    assert!(body.starts_with("Hello\n"));
    let (t, body) = notify::render(&[&a, &b, &a]).unwrap();
    assert_eq!(t, "3 new messages");
    assert_eq!(body, "Ann, Bo");
    assert!(notify::render(&[]).is_none());
}

// ---- READ-3 policy -------------------------------------------------------------------------------

const P: super::trust::Placement<'static> = super::trust::Placement { reply_to: &[], junk: false, sent: false };

#[test]
fn remote_policy_reasons() {
    use std::sync::Arc;
    let mut p = crate::db::sanitize::RemotePolicy::default();
    assert_eq!(p.reason("m1", Some("news@x.com"), &P), None);
    Arc::make_mut(&mut p.senders).insert("news@x.com".into());
    assert_eq!(p.reason("m1", Some(" News@X.com"), &P), Some("sender"));
    p.messages.insert("m2".into());
    assert_eq!(p.reason("m2", None, &P), Some("message"));
    p.all = true;
    assert_eq!(p.reason("m3", Some("other@y.com"), &P), Some("global"));
}

#[test]
fn trusted_policy_and_block_list_precedence() {
    use super::trust::{Trust, TrustSet};
    use std::sync::Arc;
    let mut ts = TrustSet { built: true, ..Default::default() };
    ts.sent_to.insert("pal@friends.test".into(), 3);
    let mut p = crate::db::sanitize::RemotePolicy {
        trusted: true,
        trust: Trust { org: Arc::new(["msinp.com".to_string()].into_iter().collect()), frequent: Some((Arc::new(ts), 2)), ..Default::default() },
        ..Default::default()
    };
    assert_eq!(p.reason("m", Some("ram@msinp.com"), &P), Some("org"));
    assert_eq!(p.reason("m", Some("pal@friends.test"), &P), Some("frequent"));
    assert_eq!(p.reason("m", Some("stranger@shop.test"), &P), None);
    // The block list overrides the organisation, frequent and allow rules and "Load all"...
    Arc::make_mut(&mut p.block).insert("ram@msinp.com".into());
    Arc::make_mut(&mut p.block).insert("pal@friends.test".into());
    Arc::make_mut(&mut p.senders).insert("pal@friends.test".into());
    assert_eq!(p.reason("m", Some("Ram@MSINP.com"), &P), None);
    assert_eq!(p.reason("m", Some("pal@friends.test"), &P), None);
    assert!(p.sender_blocked(Some(" RAM@msinp.com")));
    p.all = true;
    assert_eq!(p.reason("m", Some("ram@msinp.com"), &P), None);
    // ...but not an explicit "Load images" for the message.
    p.messages.insert("m".into());
    assert_eq!(p.reason("m", Some("ram@msinp.com"), &P), Some("message"));
    // Block (default policy) and "Load all" ignore the trust rules / use global.
    let q = crate::db::sanitize::RemotePolicy { trusted: false, ..p.clone() };
    assert_eq!(q.reason("x", Some("other@msinp.com"), &P), Some("global"));
    let r = crate::db::sanitize::RemotePolicy { trusted: false, all: false, ..p };
    assert_eq!(r.reason("x", Some("other@msinp.com"), &P), None);
}

#[test]
fn trust_queue_retries_until_the_first_build_succeeds() {
    use super::queue_trust_change as q;
    let ids = |n: usize| (0..n).map(|i| format!("m{i}")).collect::<Vec<_>>();
    // Not built and no build running (the launch build found no mail DB, or failed): a change
    // schedules a full build instead of being dropped.
    let mut p = (Vec::new(), false);
    q(&mut p, &ids(3), false, false);
    assert_eq!(p, (vec![], true));
    // Not built but the first build is reading the DB: wait for an incremental pass after it.
    let mut p = (Vec::new(), false);
    q(&mut p, &ids(2), false, true);
    assert_eq!(p, (ids(2), false));
    // Built: incremental, until the backlog is large.
    let mut p = (Vec::new(), false);
    q(&mut p, &ids(5), true, false);
    assert_eq!(p.0.len(), 5);
    q(&mut p, &ids(super::TRUST_INCREMENTAL_MAX), true, false);
    assert_eq!(p, (vec![], true));
    // A queued full build absorbs later changes.
    q(&mut p, &ids(1), true, false);
    assert_eq!(p, (vec![], true));
}

#[test]
fn save_folder_setting_is_a_full_path_or_ignored() {
    let home = dirs::home_dir().unwrap();
    assert_eq!(super::folder_path("~"), Some(home.clone()));
    assert_eq!(super::folder_path(" ~/Mail/Saved "), Some(home.join("Mail/Saved")));
    assert_eq!(super::folder_path("/Volumes/Work"), Some(std::path::PathBuf::from("/Volumes/Work")));
    // Relative paths would resolve against wherever the app started: Downloads instead.
    assert_eq!(super::folder_path("Documents/x"), None);
    assert_eq!(super::folder_path("~user/x"), None);
    assert_eq!(super::folder_path(""), None);
}
