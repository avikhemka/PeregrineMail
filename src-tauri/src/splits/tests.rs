//! Rule evaluation unit tests, first-match ordering and defaults on the small fixture, and an
//! ignored timing test on the 100k fixture:
//! `cargo test --release --lib splits::tests::timing_100k -- --ignored --nocapture`.

use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Instant;

use serde_json::json;

use super::features::{Feat, Store};
use super::rules::{self, Ctx, Rule, compile, is_bulk_address};
use super::{OTHER_ID, SETTING_INTERNAL_DOMAINS, SplitEngine};
use crate::appdb::AppDb;
use crate::db::Db;
use crate::types::View;

const ME: [&str; 2] = ["alex@acme-workspace.test", "alex.rivera@contoso-corp.test"];

fn repo() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..")
}

struct Env {
    _dir: tempfile::TempDir,
    db: Arc<Db>,
    engine: Arc<SplitEngine>,
}

/// Engine over a mail DB (copied for the small fixture) and a fresh appdb.
fn env(mail: PathBuf, copy: bool) -> Env {
    let dir = tempfile::tempdir().unwrap();
    let mail = if copy {
        let p = dir.path().join("edgehill.db");
        std::fs::copy(&mail, &p).expect("fixture missing: run tools/fixtures/gen_mailbox.py");
        p
    } else {
        mail
    };
    let appdb = Arc::new(AppDb::open(&dir.path().join("peregrine.db")).unwrap());
    let engine = Arc::new(SplitEngine::new(appdb, Box::new(|| ME.iter().map(|s| s.to_string()).collect())));
    let db = Arc::new(Db::new(mail));
    db.set_split_source(engine.clone());
    Env { _dir: dir, db, engine }
}

fn small() -> Env {
    env(repo().join("tests/fixtures/db/small.db"), true)
}

fn split(id: &str) -> View {
    View::Split { id: id.into() }
}

fn ids(db: &Db, view: &View) -> Vec<String> {
    db.threads_page(view, 0, 1000, &[]).unwrap().rows.into_iter().map(|r| r.id).collect()
}

// ------------------------------------------------------------------ rule model

#[test]
fn rule_json_shape_roundtrips() {
    let v = json!({"all": [
        {"addressedToMe": true},
        {"not": {"mailingList": true}},
        {"any": [{"from": ["a@b.com", "@c.com"]}, {"to": ["d.com"]}, {"account": ["g1"]}]},
        {"mailbox": ["L1"]}, {"hasAttachment": false}, {"internal": "any"}
    ]});
    let r = Rule::from_json(&v).unwrap();
    assert_eq!(serde_json::to_value(&r).unwrap(), v);
    assert!(Rule::from_json(&json!({"bogus": 1})).is_err());
    assert!(Rule::from_json(&json!({"internal": "nobody"})).is_err());
    for (_, d) in rules::default_splits() {
        assert_eq!(Rule::from_json(&serde_json::to_value(&d).unwrap()).unwrap(), d);
    }
}

#[test]
fn domain_and_bulk_matching() {
    assert!(rules::domain_matches("msinp.com", "msinp.com"));
    assert!(rules::domain_matches("mail.msinp.com", "msinp.com"));
    assert!(!rules::domain_matches("notmsinp.com", "msinp.com"));
    assert!(!rules::domain_matches("msinp.com.evil", "msinp.com"));
    for a in [
        "no-reply@airline.test",
        "noreply@github.com",
        "digest@news.weekly.test",
        "updates@saas.example.com",
        "notifications@github.test",
        "someone@news.example.co",
        "reply+a1b2c3d4e5@reply.github.com",
        "alerts@bank.test",
    ] {
        assert!(is_bulk_address(a), "{a}");
    }
    for a in ["bob.haddad@hooli.test", "brian+lists@example.com", "ceo@msinp.com", "news.anchor@cnn.com"] {
        assert!(!is_bulk_address(a), "{a}");
    }
}

fn eval_one(store: &Store, slot: u32, rule: serde_json::Value, internal: &[&str]) -> bool {
    let internal: Vec<String> = internal.iter().map(|s| s.to_string()).collect();
    let c = compile(&Rule::from_json(&rule).unwrap(), store, &Ctx { internal_domains: &internal, ai: None });
    c.eval(store.feat(slot), store)
}

#[test]
fn rule_evaluation() {
    let mut s = Store::default();
    let boss = s.test_push(
        "g1",
        &["Boss@MSINP.com"],
        &["team@msinp.com"],
        &["INBOX-g", "Work"],
        Feat { direct: true, attach: true, ..Default::default() },
    );
    let news = s.test_push("m2", &["digest@news.weekly.test"], &[], &["INBOX-m"], Feat::default());
    let list = s.test_push("m2", &["dev@lists.example.org"], &[], &["INBOX-m"], Feat { list_header: true, ..Default::default() });
    let cc = s.test_push("g1", &["pal@example.com"], &["x@msi.com.np"], &["INBOX-g"], Feat::default());
    let internal = ["msinp.com", "msi.com.np"];

    // leaves
    assert!(eval_one(&s, boss, json!({"from": ["boss@msinp.com"]}), &[]));
    assert!(eval_one(&s, boss, json!({"from": ["@msinp.com"]}), &[]));
    assert!(eval_one(&s, boss, json!({"from": ["MSINP.COM"]}), &[]));
    assert!(!eval_one(&s, boss, json!({"from": ["boss@msinp.co"]}), &[]));
    assert!(eval_one(&s, boss, json!({"to": ["msinp.com"]}), &[]));
    assert!(eval_one(&s, boss, json!({"account": ["g1"]}), &[]));
    assert!(!eval_one(&s, news, json!({"account": ["g1", "nope"]}), &[]));
    assert!(eval_one(&s, boss, json!({"mailbox": ["Work"]}), &[]));
    assert!(!eval_one(&s, news, json!({"mailbox": ["Work"]}), &[]));
    assert!(eval_one(&s, boss, json!({"hasAttachment": true}), &[]));
    assert!(eval_one(&s, news, json!({"hasAttachment": false}), &[]));
    assert!(eval_one(&s, boss, json!({"addressedToMe": true}), &[]));
    assert!(eval_one(&s, news, json!({"addressedToMe": false}), &[]));
    // mailing list: header, or heuristic on the sender
    assert!(eval_one(&s, list, json!({"mailingList": true}), &[]));
    assert!(eval_one(&s, news, json!({"mailingList": true}), &[]));
    assert!(!eval_one(&s, boss, json!({"mailingList": true}), &[]));
    // internal
    assert!(eval_one(&s, boss, json!({"internal": "sender"}), &internal));
    assert!(!eval_one(&s, cc, json!({"internal": "sender"}), &internal));
    assert!(eval_one(&s, cc, json!({"internal": "any"}), &internal));
    assert!(!eval_one(&s, boss, json!({"internal": "sender"}), &[]));
    // combinators
    assert!(eval_one(&s, news, json!({"all": []}), &[]));
    assert!(!eval_one(&s, news, json!({"any": []}), &[]));
    let important = json!({"all": [{"addressedToMe": true}, {"not": {"mailingList": true}}]});
    assert!(eval_one(&s, boss, important.clone(), &[]));
    assert!(!eval_one(&s, news, important, &[]));
    assert!(eval_one(&s, cc, json!({"any": [{"from": ["nobody.com"]}, {"not": {"account": ["m2"]}}]}), &[]));
    // an address the store has never seen just doesn't match
    assert!(!eval_one(&s, boss, json!({"from": ["ghost@nowhere.test"]}), &[]));
}

// ------------------------------------------------------------------ engine on the small fixture

#[test]
fn defaults_partition_the_inbox() {
    let e = small();
    let list = e.engine.list(&e.db).unwrap();
    let names: Vec<&str> = list.iter().map(|s| s.name.as_str()).collect();
    assert_eq!(names, ["Important", "Team", "News", "Other"]);
    assert_eq!(list.last().unwrap().id, OTHER_ID);

    let inbox = ids(&e.db, &View::Role { role: "inbox".into() });
    let total: u32 = list.iter().map(|s| s.total).sum();
    assert_eq!(total as usize, inbox.len());
    assert!(list.iter().all(|s| s.unread <= s.total));

    // Pages: every inbox thread exactly once across splits, each split in inbox order.
    let mut seen = HashSet::new();
    for s in &list {
        let page = ids(&e.db, &split(&s.id));
        assert_eq!(page.len() as u32, s.total, "{}", s.name);
        let pos: Vec<usize> = page.iter().map(|id| inbox.iter().position(|x| x == id).unwrap()).collect();
        assert!(pos.windows(2).all(|w| w[0] < w[1]), "{} keeps inbox order", s.name);
        for id in page {
            assert!(seen.insert(id), "thread in two splits");
        }
    }
    assert_eq!(seen.len(), inbox.len());
    let by = |n: &str| list.iter().find(|s| s.name == n).unwrap().total;
    assert!(by("Important") > 0 && by("News") > 0, "{list:?}");
    // No internal-domain mail in the fixture with the owner's domains.
    assert_eq!(by("Team"), 0);

    // Seeding happens once: deleting every split sticks.
    for s in &list[..3] {
        e.engine.delete(&s.id).unwrap();
    }
    let list = e.engine.list(&e.db).unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].total as usize, inbox.len());
}

#[test]
fn first_match_wins_and_config_changes_recompute() {
    let e = small();
    // Make Team match a fixture domain, then put a catch-all first.
    e.engine.appdb().setting_set(SETTING_INTERNAL_DOMAINS, &["hooli.test", "acme.test"]).unwrap();
    let list = e.engine.list(&e.db).unwrap();
    let team = list.iter().find(|s| s.name == "Team").unwrap().clone();

    // Team's raw matches = preview; behind Important its first-match share is smaller.
    let pv = e.engine.preview(&e.db, &json!({"internal": "sender"})).unwrap();
    assert!(pv.count > team.total, "{list:?} preview {}", pv.count);
    assert_eq!(pv.sample.len(), (pv.count as usize).min(20));
    // Moved first, Team takes every thread it matches.
    let mut order: Vec<String> = vec![team.id.clone()];
    order.extend(list.iter().filter(|s| s.id != OTHER_ID && s.id != team.id).map(|s| s.id.clone()));
    e.engine.reorder(&order).unwrap();
    let list = e.engine.list(&e.db).unwrap();
    assert_eq!((list[0].name.as_str(), list[0].total), ("Team", pv.count));

    // A catch-all split moved first takes everything.
    let all = e.engine.create("Everything", &json!({"all": []})).unwrap();
    let mut order: Vec<String> = vec![all.id.clone()];
    order.extend(list.iter().filter(|s| s.id != OTHER_ID).map(|s| s.id.clone()));
    e.engine.reorder(&order).unwrap();
    let list2 = e.engine.list(&e.db).unwrap();
    assert_eq!(list2[0].name, "Everything");
    let inbox_total: u32 = list.iter().map(|s| s.total).sum();
    assert_eq!(list2[0].total, inbox_total);
    assert!(list2[1..].iter().all(|s| s.total == 0));

    // Narrow it: now it only takes threads with attachments; the rest flow on.
    e.engine.update(&all.id, "Files", &json!({"hasAttachment": true})).unwrap();
    let list3 = e.engine.list(&e.db).unwrap();
    assert!(list3[0].total < inbox_total);
    assert_eq!(list3.iter().map(|s| s.total).sum::<u32>(), inbox_total);
    for r in e.db.threads_page(&split(&all.id), 0, 1000, &[]).unwrap().rows {
        assert!(r.has_attachments);
    }

    // Validation.
    assert!(e.engine.create("Bad", &json!({"from": "not-a-list"})).is_err());
    assert!(e.engine.create("  ", &json!({"all": []})).is_err());
    assert!(e.engine.create("other", &json!({"all": []})).is_err());
    assert!(e.engine.delete(OTHER_ID).is_err());
    // Unknown split id: empty page, not an error.
    assert_eq!(e.db.threads_page(&split("nope"), 0, 50, &[]).unwrap().total, 0);
}

#[test]
fn important_means_direct_and_not_bulk() {
    let e = small();
    let list = e.engine.list(&e.db).unwrap();
    let imp = &list[0];
    for id in ids(&e.db, &split(&imp.id)) {
        let d = e.db.thread_get(&id).unwrap().unwrap();
        let direct = d.messages.iter().any(|m| {
            !m.draft
                && !m.from.iter().any(|p| ME.contains(&p.email.as_str()))
                && m.to.iter().any(|p| ME.contains(&p.email.as_str()))
        });
        assert!(direct, "{id}");
        assert!(d.messages.iter().all(|m| m.from.iter().all(|p| !is_bulk_address(&p.email.to_lowercase()))));
    }
}

#[test]
fn feature_cache_persists() {
    let e = small();
    let path = e._dir.path().join("splits-features.json");
    let me = || -> Box<super::MeFn> { Box::new(|| ME.iter().map(|s| s.to_string()).collect()) };
    let a = SplitEngine::new(e.engine.appdb.clone(), me()).with_cache_path(path.clone());
    let v = e.db.data_version().unwrap().unwrap();
    let ma = a.membership(&e.db, v).unwrap().unwrap();
    assert!(path.exists());
    let b = SplitEngine::new(e.engine.appdb.clone(), me()).with_cache_path(path.clone());
    let mb = b.membership(&e.db, v).unwrap().unwrap();
    assert_eq!(b.store.lock().last_reread.0, 0, "loaded features are reused");
    let totals = |m: &super::Membership| m.splits.iter().map(|s| (s.id.clone(), s.snap.len(), s.unread)).collect::<Vec<_>>();
    assert_eq!(totals(&ma), totals(&mb));
    // Other identities: the cache is ignored.
    let c = SplitEngine::new(e.engine.appdb.clone(), Box::new(|| vec!["someone@else.test".into()])).with_cache_path(path);
    c.membership(&e.db, v).unwrap();
    let (reread, total) = c.store.lock().last_reread;
    assert_eq!(reread, total);
}

// ------------------------------------------------------------------ timing (100k fixture)

/// `cargo test --release --lib splits::tests::timing_100k -- --ignored --nocapture`
/// (needs build/fixtures/edgehill.db from `python3 tools/fixtures/gen_mailbox.py`).
#[test]
#[ignore]
fn timing_100k() {
    let path = std::env::var_os("PEREGRINE_BENCH_DB")
        .map(PathBuf::from)
        .unwrap_or_else(|| repo().join("build/fixtures/edgehill.db"));
    let e = env(path, false);
    let v = e.db.data_version().unwrap().unwrap();

    // Cold: inbox snapshot + features for every inbox thread + evaluation.
    let t = Instant::now();
    let m = e.engine.membership(&e.db, v).unwrap().unwrap();
    println!(
        "cold: {:.1} ms total (refresh {:.1}, evaluate {:.1}) for {} inbox threads",
        t.elapsed().as_secs_f64() * 1e3,
        m.timings.0,
        m.timings.1,
        m.inbox.len()
    );
    for s in e.engine.list(&e.db).unwrap() {
        println!("  {:<10} total {:>6} unread {:>5}", s.name, s.total, s.unread);
    }
    // Cold features again in a fresh engine, now with the OS/SQLite caches warm.
    let e2 = env(e.db.path().to_path_buf(), false);
    let t = Instant::now();
    let m2 = e2.engine.membership(&e2.db, v).unwrap().unwrap();
    println!(
        "cold features, warm page cache: {:.1} ms (refresh {:.1}, evaluate {:.1})",
        t.elapsed().as_secs_f64() * 1e3,
        m2.timings.0,
        m2.timings.1
    );

    // Warm recompute after an engine commit (simulated: new version number, cached inbox
    // snapshot dropped so it is rebuilt too): version check of every thread + evaluation.
    let mut warm = Vec::new();
    for i in 1..=10 {
        e.db.clear_snapshots();
        let t = Instant::now();
        let m = e.engine.membership(&e.db, v + i).unwrap().unwrap();
        warm.push((t.elapsed().as_secs_f64() * 1e3, m.timings.0, m.timings.1));
    }
    warm.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap());
    let (tot, re, ev) = warm[warm.len() / 2];
    println!("warm (new data_version, incl. inbox snapshot rebuild): median {tot:.1} ms (refresh {re:.1}, evaluate {ev:.1}); max {:.1}", warm.last().unwrap().0);

    // Rule edit only (same version): evaluation pass, no SQL besides config.
    e.engine.membership(&e.db, v).unwrap();
    let mut edit = Vec::new();
    for i in 0..10 {
        let id = e.engine.list(&e.db).unwrap()[0].id.clone();
        e.engine.update(&id, "Important", &json!({"all": [{"addressedToMe": true}, {"not": {"mailingList": true}}, {"not": {"from": [format!("x{i}.test")]}}]})).unwrap();
        let t = Instant::now();
        let m = e.engine.membership(&e.db, v).unwrap().unwrap();
        edit.push((t.elapsed().as_secs_f64() * 1e3, m.timings.1));
    }
    edit.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap());
    println!("rule edit recompute: median {:.1} ms (evaluate {:.1})", edit[5].0, edit[5].1);

    // Page fetches (cached membership).
    let list = e.engine.list(&e.db).unwrap();
    for s in &list {
        let mut times = Vec::new();
        for off in [0u32, 50, 1000, s.total.saturating_sub(50)] {
            let t = Instant::now();
            let p = e.db.threads_page(&split(&s.id), off, 50, &[]).unwrap();
            times.push(t.elapsed().as_secs_f64() * 1e3);
            assert_eq!(p.total, s.total);
        }
        println!("  page {:<10} {:?} ms", s.name, times.iter().map(|t| format!("{t:.2}")).collect::<Vec<_>>());
    }
    let t = Instant::now();
    let pv = e.engine.preview(&e.db, &json!({"mailingList": true})).unwrap();
    println!("preview mailingList: {} matches, {:.1} ms", pv.count, t.elapsed().as_secs_f64() * 1e3);
    let t = Instant::now();
    e.engine.list(&e.db).unwrap();
    println!("splits_list (cached): {:.2} ms", t.elapsed().as_secs_f64() * 1e3);

    // Next launch with a persisted feature cache: load + version check only.
    let cache = e._dir.path().join("splits-features.json");
    let me = || -> Box<super::MeFn> { Box::new(|| ME.iter().map(|s| s.to_string()).collect()) };
    let a = SplitEngine::new(e.engine.appdb.clone(), me()).with_cache_path(cache.clone());
    a.membership(&e.db, v).unwrap();
    println!("feature cache file: {} KB", std::fs::metadata(&cache).unwrap().len() / 1024);
    let b = SplitEngine::new(e.engine.appdb.clone(), me()).with_cache_path(cache);
    let t = Instant::now();
    let m = b.membership(&e.db, v).unwrap().unwrap();
    println!(
        "launch with persisted cache: {:.1} ms (load+refresh {:.1}, re-read {})",
        t.elapsed().as_secs_f64() * 1e3,
        m.timings.0,
        b.store.lock().last_reread.0
    );

    // SPL-6: AI labels arrive (5 000 classified threads, an AI split first): re-evaluate only.
    let inbox = e.db.threads_page(&View::Role { role: "inbox".into() }, 0, 5000, &[]).unwrap().rows;
    let id = e.engine.create("Receipts", &json!({"aiCategory": ["receipts"]})).unwrap().id;
    let mut order = vec![id];
    order.extend(list.iter().filter(|s| s.id != OTHER_ID).map(|s| s.id.clone()));
    e.engine.reorder(&order).unwrap();
    e.engine.membership(&e.db, v).unwrap();
    let mut ai = Vec::new();
    for i in 0..10 {
        let labels = inbox
            .iter()
            .enumerate()
            .map(|(j, r)| (r.id.clone(), if (j + i) % 3 == 0 { "receipts" } else { "none" }.to_string()))
            .collect();
        e.engine.set_ai_labels(labels);
        let t = Instant::now();
        let m = e.engine.membership(&e.db, v).unwrap().unwrap();
        ai.push((t.elapsed().as_secs_f64() * 1e3, m.timings.1));
    }
    ai.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap());
    println!("AI labels recompute ({} labelled): median {:.1} ms (evaluate {:.1})", inbox.len(), ai[5].0, ai[5].1);
}

// ------------------------------------------------------------------ SPL-6 AI categories

#[test]
fn ai_category_rule_shape_and_matching() {
    let v = json!({"any": [{"aiCategory": ["receipts", "recruiting"]}, {"not": {"aiCategory": ["news"]}}]});
    let r = Rule::from_json(&v).unwrap();
    assert_eq!(serde_json::to_value(&r).unwrap(), v);
    assert!(r.uses_ai());
    assert!(!Rule::from_json(&json!({"all": [{"hasAttachment": true}]})).unwrap().uses_ai());
    assert!(Rule::from_json(&json!({"aiCategory": "receipts"})).is_err(), "a list of ids");

    let mut s = Store::default();
    let a = s.test_push("g1", &["shop@store.test"], &[], &["INBOX-g"], Feat { rowid: 11, ..Default::default() });
    let b = s.test_push("g1", &["hr@corp.test"], &[], &["INBOX-g"], Feat { rowid: 12, ..Default::default() });
    let c = s.test_push("g1", &["pal@example.com"], &[], &["INBOX-g"], Feat { rowid: 13, ..Default::default() });
    s.test_name("ta", a);
    s.test_name("tb", b);
    s.test_name("tc", c);
    let labels = rules::AiLabels {
        generation: 1,
        by_thread: [("ta", "receipts"), ("tb", "none")].into_iter().map(|(k, v)| (k.to_string(), v.to_string())).collect(),
    };
    let eval = |slot: u32, rule: serde_json::Value| {
        let c = compile(&Rule::from_json(&rule).unwrap(), &s, &Ctx { internal_domains: &[], ai: Some(&labels) });
        c.eval(s.feat(slot), &s)
    };
    assert!(eval(a, json!({"aiCategory": ["receipts"]})));
    assert!(!eval(b, json!({"aiCategory": ["receipts"]})));
    assert!(!eval(c, json!({"aiCategory": ["receipts"]})), "unclassified never matches the condition");
    assert!(eval(a, json!({"aiCategory": ["recruiting", "receipts"]})));
    // Without labels nothing matches.
    let none = compile(&Rule::from_json(&json!({"aiCategory": ["receipts"]})).unwrap(), &s, &Ctx { internal_domains: &[], ai: None });
    assert!(!none.eval(s.feat(a), &s));
    assert_eq!(labels.classified(&s).len(), 2);
}

#[test]
fn ai_category_splits_wait_for_classification_and_recompute_on_labels() {
    let e = small();
    let inbox: Vec<String> = ids(&e.db, &View::Role { role: "inbox".into() });
    assert!(inbox.len() >= 4, "fixture inbox: {}", inbox.len());
    let before: Vec<(String, u32)> = e.engine.list(&e.db).unwrap().into_iter().map(|s| (s.id, s.total)).collect();

    // First splits: an AI category, and its negation. Neither takes unclassified mail.
    let rec = e.engine.create("Receipts", &json!({"aiCategory": ["receipts"]})).unwrap();
    let not_rec = e.engine.create("Not receipts", &json!({"not": {"aiCategory": ["receipts"]}})).unwrap();
    let mut order = vec![rec.id.clone(), not_rec.id.clone()];
    order.extend(before.iter().filter(|(id, _)| id != OTHER_ID).map(|(id, _)| id.clone()));
    e.engine.reorder(&order).unwrap();
    let list = e.engine.list(&e.db).unwrap();
    assert_eq!(list[0].total, 0, "nothing classified yet");
    assert_eq!(list[1].total, 0, "unclassified threads fall through a negated AI condition too");
    let rest: Vec<(String, u32)> = list[2..].iter().map(|s| (s.id.clone(), s.total)).collect();
    assert_eq!(rest, before, "the other splits are unchanged");

    // Classifications arrive: two receipts, one "none".
    let v = e.db.data_version().unwrap().unwrap();
    let m0 = e.engine.membership(&e.db, v).unwrap().unwrap();
    let labels: std::collections::HashMap<String, String> = [(&inbox[0], "receipts"), (&inbox[1], "receipts"), (&inbox[2], "none")]
        .into_iter()
        .map(|(t, c)| (t.clone(), c.to_string()))
        .collect();
    assert!(e.engine.set_ai_labels(labels.clone()));
    assert!(!e.engine.set_ai_labels(labels), "same labels: no recompute");
    let m1 = e.engine.membership(&e.db, v).unwrap().unwrap();
    assert!(!Arc::ptr_eq(&m0, &m1), "labels re-evaluate membership at the same data_version");
    let mut got = ids(&e.db, &split(&rec.id));
    got.sort();
    let mut want = vec![inbox[0].clone(), inbox[1].clone()];
    want.sort();
    assert_eq!(got, want);
    assert_eq!(ids(&e.db, &split(&not_rec.id)), vec![inbox[2].clone()]);
    let total: u32 = e.engine.list(&e.db).unwrap().iter().map(|s| s.total).sum();
    assert_eq!(total as usize, inbox.len(), "every inbox thread is in exactly one split");

    // The editor preview applies the same rule.
    assert_eq!(e.engine.preview(&e.db, &json!({"aiCategory": ["receipts"]})).unwrap().count, 2);
    assert_eq!(e.engine.preview(&e.db, &json!({"not": {"aiCategory": ["receipts"]}})).unwrap().count, 1);
}

