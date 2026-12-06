//! Insights tests (docs/insights.md §9): mail history counts, the reply pairing, incremental vs
//! full, time zones, records, chapters and the off switch. Temp DBs only.

use std::time::Duration;

use rusqlite::Connection;
use serde_json::json;

use super::mail_day::{PMsg, Reader, Tz, pair_replies};
use super::*;
use crate::appdb::activity::parse_day;
use crate::appdb::insights::{MailDay, Record, reply_bucket};
use crate::appdb::testutil;

const ME: &str = "avi@peregrine.test";
const ME2: &str = "avi@other.test";

fn mail_db() -> Connection {
    let c = Connection::open_in_memory().unwrap();
    rusqlite::vtab::array::load_module(&c).unwrap();
    c.execute_batch(
        "CREATE TABLE Message (id PRIMARY KEY, accountId, data, date, draft, headerMessageId, threadId);
         CREATE INDEX MessageListDateIndex ON Message(accountId, date DESC);
         CREATE TABLE Folder (id, accountId, path, role);
         INSERT INTO Folder VALUES ('inbox','a','INBOX','inbox'), ('junk','a','Junk','spam'), ('bin','a','Trash','trash'), ('sent','a','Sent','sent'), ('inbox2','b','INBOX','inbox');",
    )
    .unwrap();
    c
}

struct M<'a> {
    id: &'a str,
    acct: &'a str,
    thread: &'a str,
    date: i64,
    from: &'a str,
    name: &'a str,
    folder: &'a str,
    draft: bool,
    list: bool,
    files: usize,
    irt: Option<&'a str>,
    hid: Option<&'a str>,
}

fn m<'a>(id: &'a str, thread: &'a str, date: i64, from: &'a str) -> M<'a> {
    M { id, acct: "a", thread, date, from, name: "", folder: "inbox", draft: false, list: false, files: 0, irt: None, hid: None }
}

fn put(c: &Connection, x: &M) {
    let mut data = json!({"from": [{"name": x.name, "email": x.from}], "folders": {x.folder: 0}, "files": vec![json!({}); x.files]});
    if x.list {
        data["hListId"] = json!("<list.example.test>");
    }
    if let Some(r) = x.irt {
        data["rthMsgId"] = json!(r);
    }
    let hid = x.hid.map(str::to_string).unwrap_or_else(|| format!("<{}@x>", x.id));
    c.execute("INSERT INTO Message VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)", rusqlite::params![x.id, x.acct, data.to_string(), x.date, x.draft as i64, hid, x.thread]).unwrap();
}

/// 2 Dec 2026 00:00 UTC.
const D0: i64 = 1_796_169_600;
const H: i64 = 3600;

fn utc() -> Tz {
    Tz::fixed("UTC", 0)
}

fn day0() -> i64 {
    parse_day("2026-12-02").unwrap()
}

#[test]
fn d0_is_the_second_of_december() {
    assert_eq!(utc().day_of(D0), day0());
}

#[test]
fn counts_received_person_attachments_sent_and_hours() {
    let c = mail_db();
    put(&c, &M { files: 2, ..m("p1", "t1", D0 + 9 * H, "priya@acme.test") });
    put(&c, &M { list: true, ..m("n1", "t2", D0 + 10 * H, "news@acme.test") });
    put(&c, &m("b1", "t3", D0 + 11 * H, "noreply@shop.test"));
    put(&c, &M { name: "Team via Groups", ..m("g1", "t4", D0 + 11 * H, "team@acme.test") });
    // Excluded: a draft, a deletion stub, spam, trash.
    put(&c, &M { draft: true, ..m("d1", "t1", D0 + 12 * H, ME) });
    put(&c, &m("deleted-x", "t1", D0 + 12 * H, "priya@acme.test"));
    put(&c, &M { folder: "junk", ..m("s1", "t5", D0 + 12 * H, "spam@bad.test") });
    put(&c, &M { folder: "bin", ..m("x1", "t6", D0 + 12 * H, "old@acme.test") });
    // Sent from two of my addresses (two accounts) at 10:xx and 14:xx; a duplicate copy counts once.
    put(&c, &M { folder: "sent", ..m("o1", "t1", D0 + 10 * H + 5, ME) });
    put(&c, &M { folder: "sent", acct: "b", ..m("o2", "t7", D0 + 14 * H, ME2) });
    put(&c, &M { folder: "inbox2", acct: "b", hid: Some("<p1@x>"), ..m("p1-copy", "t1", D0 + 9 * H, "priya@acme.test") });
    let r = Reader::new(&c, &[ME.into(), ME2.into()]).unwrap();
    let d = r.days(&utc(), day0(), day0()).unwrap();
    let d = &d[0];
    assert_eq!((d.recv, d.recv_person, d.recv_attach, d.sent), (4, 1, 1, 2), "{d:?}");
    assert_eq!(d.sent_hours[10], 1);
    assert_eq!(d.sent_hours[14], 1);
    assert_eq!(d.replies, 1, "o1 answers p1 (a person)");
    assert_eq!(d.reply_hist[reply_bucket(H + 5)], 1);
}

#[test]
fn classify_matches_splits_rule() {
    use crate::splits::features::{classify_message, is_automated};
    use crate::splits::rules::is_bulk_address;
    for (from, name, list) in [("priya@acme.test", "Priya", false), ("noreply@shop.test", "", false), ("team@acme.test", "Team via Groups", false), ("news@acme.test", "", true)] {
        let splits = is_automated(list, name.to_ascii_lowercase().contains(" via "), is_bulk_address(from));
        assert_eq!(classify_message(from, Some(name), list), !splits, "{from}");
    }
}

fn pm(date: i64, hid: &str, me: bool, person: bool, irt: Option<&str>) -> PMsg {
    PMsg { date, hid: hid.into(), from_me: me, person, in_reply_to: irt.map(str::to_string) }
}

#[test]
fn pairing_rules() {
    // Header pairing wins over the newest earlier inbound.
    let t = [pm(1, "a", false, true, None), pm(2, "b", false, true, None), pm(3, "r", true, true, Some("a"))];
    assert_eq!(pair_replies(&t), vec![(0, 2)]);
    // Fallback: the newest earlier non-self message.
    let t = [pm(1, "a", false, true, None), pm(2, "b", false, true, None), pm(3, "r", true, true, None)];
    assert_eq!(pair_replies(&t), vec![(1, 2)]);
    // A follow-up with no new inbound is not a reply; one reply per inbound.
    let t = [pm(1, "a", false, true, None), pm(2, "r1", true, true, None), pm(3, "r2", true, true, None)];
    assert_eq!(pair_replies(&t), vec![(0, 1)]);
    // Automated senders are not answered.
    let t = [pm(1, "a", false, false, None), pm(2, "r", true, true, None)];
    assert!(pair_replies(&t).is_empty());
    // New inbound after my message: answered again.
    let t = [pm(1, "a", false, true, None), pm(2, "r1", true, true, None), pm(3, "b", false, true, None), pm(4, "r2", true, true, None)];
    assert_eq!(pair_replies(&t), vec![(0, 1), (2, 3)]);
}

#[test]
fn pairing_equals_answer_chips_on_a_plain_thread() {
    use crate::ai::reply::memory::pairs::newest_inbound_before;
    // Alternating thread (no follow-ups, all people): both rules answer the same messages.
    let t: Vec<PMsg> = (0..8).map(|i| pm(i, &format!("m{i}"), i % 2 == 1, true, None)).collect();
    let owner: Vec<bool> = t.iter().map(|x| x.from_me).collect();
    let chips: Vec<(usize, usize)> = (0..t.len()).filter(|&i| owner[i]).filter_map(|i| newest_inbound_before(&owner, i).map(|j| (j, i))).collect();
    assert_eq!(pair_replies(&t), chips);
}

#[test]
fn time_zone_passed_in_decides_the_day() {
    // 23:30 on 31 Dec in UTC+5:45 is 17:45 UTC on 31 Dec: lands on 31 Dec.
    let kathmandu = Tz::fixed("Asia/Kathmandu", 345);
    let ts = 1_798_675_200 - 345 * 60 + 23 * H + 30 * 60; // 23:30 local on 31 Dec
    assert_eq!(crate::appdb::activity::day_str(kathmandu.day_of(ts)), "2026-12-31");
    assert_eq!(kathmandu.hour_of(ts), 23);
    // The same instant in UTC-8 is still 31 Dec; in UTC+14 it is 1 Jan.
    assert_eq!(crate::appdb::activity::day_str(Tz::fixed("X", 14 * 60).day_of(ts)), "2027-01-01");
    // A transition is honoured.
    let tz = Tz { name: "T".into(), offsets: vec![(0, 0), (D0, 60)] };
    assert_eq!(tz.offset_at(D0 - 1), 0);
    assert_eq!(tz.offset_at(D0), 60);
    assert_eq!(tz.day_start(day0()), D0);
}

fn fixture(c: &Connection, days: i64) {
    let mut seed = 7u64;
    let mut rnd = |n: u64| {
        seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        (seed >> 33) % n
    };
    for d in 0..days {
        let base = D0 - d * 86_400;
        for k in 0..(3 + rnd(5)) {
            let id = format!("in-{d}-{k}");
            let t = format!("t-{d}-{k}");
            put(c, &M { list: rnd(3) == 0, ..m(&id, &t, base + (rnd(20) as i64 + 1) * H, "person@acme.test") });
            if rnd(2) == 0 {
                put(c, &M { folder: "sent", ..m(&format!("out-{d}-{k}"), &t, base + 22 * H, ME) });
            }
        }
    }
}

#[test]
fn incremental_equals_full_and_rerun_changes_nothing() {
    let c = mail_db();
    fixture(&c, 20);
    let r = Reader::new(&c, &[ME.into()]).unwrap();
    let full = r.days(&utc(), day0() - 19, day0()).unwrap();
    let t = testutil::open();
    let db = &t.db;
    // Incremental at today, then the first read in small slices (interrupted, resumed).
    incremental(db, &r, &utc(), day0(), 1).unwrap();
    for _ in 0..1_000_000 {
        let hw = backfill_slice(db, &r, &utc(), day0(), Duration::from_micros(1), 1).unwrap();
        if hw.done {
            break;
        }
    }
    let got = db.mail_days("2026-11-13").unwrap();
    assert_eq!(got, full);
    // Re-running changes nothing.
    incremental(db, &r, &utc(), day0(), 2).unwrap();
    assert_eq!(db.mail_days("2026-11-13").unwrap(), full);
    // A late-synced old message updates its day on the next incremental pass (within 3 days).
    put(&c, &m("late", "t-late", D0 - 2 * 86_400 + H, "late@acme.test"));
    incremental(db, &r, &utc(), day0(), 3).unwrap();
    let d = db.mail_days("2026-11-30").unwrap();
    assert_eq!(d[0].recv, full[17].recv + 1);
    // Older mail synced late (an account's initial sync still filling in): past the 3 days, so
    // the incremental pass sends the first read back to read it.
    for k in 0..30 {
        put(&c, &m(&format!("old-{k}"), &format!("t-old-{k}"), D0 - 10 * 86_400 + H, "late@acme.test"));
    }
    let hw = incremental(db, &r, &utc(), day0(), 4).unwrap();
    assert!(!hw.done, "old mail that synced late is read again");
    for _ in 0..1_000_000 {
        if backfill_slice(db, &r, &utc(), day0(), Duration::from_micros(1), 5).unwrap().done {
            break;
        }
    }
    let d = db.mail_days("2026-11-22").unwrap();
    assert_eq!(d[0].recv, full[9].recv + 30);
    // Nothing new: the next pass leaves the read done.
    assert!(incremental(db, &r, &utc(), day0(), 6).unwrap().done);
    // A zone change rebuilds.
    incremental(db, &r, &Tz::fixed("Asia/Kathmandu", 345), day0(), 7).unwrap();
    let hw: MailHw = db.insight_state_get("mail_hw").unwrap().unwrap();
    assert_eq!(hw.tz, "Asia/Kathmandu");
    assert!(!hw.done, "the first read starts again");
}

#[test]
fn no_address_is_stored() {
    let c = mail_db();
    fixture(&c, 5);
    let r = Reader::new(&c, &[ME.into()]).unwrap();
    let t = testutil::open();
    let db = &t.db;
    incremental(db, &r, &utc(), day0(), 1).unwrap();
    apply_note(db, Note::Chapter { decisions: 500, json: json!({"recvPerDay": 5, "traits": ["keyboard"]}), at: None }).unwrap();
    assert!(apply_note(db, Note::Chapter { decisions: 3000, json: json!({"top": "person@acme.test"}), at: None }).unwrap().chapter_id.is_none(), "a chapter with text is refused");
    let mut rec = Records::new();
    rec.insert("mostHandled".into(), Record { value: 9.0, day: "2026-12-02".into(), extra: None });
    apply_note(db, Note::Records { records: rec, today: "2026-12-02".into() }).unwrap();
    let data = gather(db, "2026-12-02").unwrap();
    db.insight_snapshot_put("page:month", &serde_json::to_string(&data).unwrap(), "i", 1).unwrap();
    let dump: Vec<String> = db
        .read(|c| {
            let mut out = Vec::new();
            for t in ["mail_day", "insight_snapshot", "insight_chapter", "insight_state"] {
                let mut st = c.prepare(&format!("SELECT * FROM {t}"))?;
                let n = st.column_count();
                let mut rows = st.query([])?;
                while let Some(r) = rows.next()? {
                    for i in 0..n {
                        if let Ok(s) = r.get::<_, String>(i) {
                            out.push(s);
                        }
                    }
                }
            }
            Ok(out)
        })
        .unwrap();
    assert!(!dump.is_empty());
    assert!(dump.iter().all(|s| !s.contains('@')), "no address in Insights' tables");
}

#[test]
fn level_off_stretch_is_kept_and_disable_deletes() {
    let t = testutil::open();
    let db = &t.db;
    apply_note(db, Note::Level { level: "off".into(), today: "2026-12-03".into() }).unwrap();
    apply_note(db, Note::Level { level: "off".into(), today: "2026-12-04".into() }).unwrap();
    apply_note(db, Note::Level { level: "full".into(), today: "2026-12-06".into() }).unwrap();
    let d = gather(db, "2026-12-06").unwrap();
    assert_eq!(d.off_ranges, vec![("2026-12-03".to_string(), "2026-12-06".to_string())]);
    apply_note(db, Note::Tip { id: "moved".into() }).unwrap();
    apply_note(db, Note::Tip { id: "moved".into() }).unwrap();
    assert_eq!(gather(db, "2026-12-06").unwrap().tips_dismissed, vec!["moved"]);
    db.mail_day_put(&MailDay::empty("2026-12-06"), 1).unwrap();
    db.insights_delete_derived().unwrap();
    let d = gather(db, "2026-12-06").unwrap();
    assert!(d.mail.is_empty() && d.off_ranges.is_empty() && d.tips_dismissed.is_empty() && !d.mail_ready);
}

#[test]
fn incremental_span_never_passes_the_window() {
    let hw = MailHw { hw_day: Some("2026-11-30".into()), ..Default::default() };
    assert_eq!(incremental_span(&hw, day0()), (day0() - 5, day0()));
    assert_eq!(incremental_span(&MailHw::default(), day0()), (day0(), day0()));
}

#[test]
fn people_names_vary_and_off() {
    let c = mail_db();
    put(&c, &M { name: "Priya", ..m("a1", "t1", D0 + H, "priya@acme.test") });
    put(&c, &M { name: "Priya", ..m("a2", "t2", D0 + 2 * H, "priya@acme.test") });
    put(&c, &M { name: "Sam via Tracker", ..m("n1", "t3", D0 + H, "notify@tracker.test") });
    put(&c, &M { name: "Lee via Tracker", ..m("n2", "t4", D0 + 2 * H, "notify@tracker.test") });
    let r = Reader::new(&c, &[ME.into()]).unwrap();
    let p = people::compute(&r, D0 + 3 * H, &|_| Default::default(), true).unwrap();
    let name = |e: &str| p.senders.iter().find(|s| s.email == e).unwrap().name.clone();
    assert_eq!(name("priya@acme.test"), "Priya");
    assert_eq!(name("notify@tracker.test"), "notify@tracker.test", "names that vary show the address");
    // People off: counts only, no address or name.
    let off = people::compute(&r, D0 + 3 * H, &|_| Default::default(), false).unwrap();
    assert!(off.senders.is_empty() && off.replied.is_empty());
    assert_eq!((off.received, off.half_senders), (p.received, p.half_senders));
}

/// §6 budgets on the 100k fixture (`python3 tools/fixtures/gen_mailbox.py`, 203k messages over
/// 24 months; scripts/bench.sh runs it), the mail DB read-only:
/// `PEREGRINE_BENCH_DB=…/edgehill.db cargo test --release --lib insights::tests::timing_100k -- --ignored --nocapture`.
#[test]
#[ignore]
fn timing_100k() {
    let path = std::env::var_os("PEREGRINE_BENCH_DB")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../build/fixtures/edgehill.db"));
    assert!(path.exists(), "generate {} first", path.display());
    let mdb = crate::db::Db::new(path);
    let c = mdb.open_dedicated().unwrap().expect("fixture");
    let me = ["alex@acme-workspace.test".to_string(), "alex.rivera@contoso-corp.test".to_string()];
    let r = Reader::new(&c, &me).unwrap();
    let now: i64 = c.query_row("SELECT MAX(date) FROM Message", [], |x| x.get(0)).unwrap();
    let tz = utc();
    let today = tz.day_of(now);
    let t = testutil::open();
    let db = &t.db;
    let pct = |mut v: Vec<f64>, p: f64| {
        v.sort_by(|a, b| a.partial_cmp(b).unwrap());
        v[((v.len() as f64 - 1.0) * p).round() as usize]
    };
    let time = |n: usize, f: &mut dyn FnMut(usize)| -> Vec<f64> {
        (0..n)
            .map(|i| {
                let t0 = std::time::Instant::now();
                f(i);
                t0.elapsed().as_secs_f64() * 1e3
            })
            .collect()
    };
    // The refresh's mail pass as it runs on every open after the first (marks + 4 days).
    incremental(db, &r, &tz, today, 1).unwrap();
    let inc = time(15, &mut |_| {
        incremental(db, &r, &tz, today, 1).unwrap();
    });
    // One day of the first read, over the whole window (busy and quiet days alike).
    let slice = time(60, &mut |i| {
        let _ = r.days(&tz, today - 1 - (i as i64 * 12), today - 1 - (i as i64 * 12)).unwrap();
    });
    let ppl = time(5, &mut |_| {
        let _ = people::compute(&r, now, &|_| Default::default(), true).unwrap();
    });
    // The ledger side: 400 days of counts and the 200 KB snapshot, from the app DB.
    for k in 0..400 {
        let day = crate::appdb::activity::day_str(today - k);
        db.activity_bump(
            &crate::appdb::activity::ActivityBump {
                day,
                counts: crate::appdb::activity::DECISIONS.iter().map(|kd| crate::appdb::activity::CountDelta { kind: kd.to_string(), surface: "list".into(), via: "key".into(), n: 3 }).collect(),
                daily: Default::default(),
            },
            None,
            1,
        )
        .unwrap();
    }
    let (from, to) = (crate::appdb::activity::day_str(today - 399), crate::appdb::activity::day_str(today));
    let range = time(30, &mut |_| {
        let _ = db.activity_range(&from, &to).unwrap();
    });
    db.insight_snapshot_put(SNAPSHOT_KEY, &"x".repeat(200_000), "i", 1).unwrap();
    let snap = time(30, &mut |_| {
        let _ = db.insight_snapshot_get(SNAPSHOT_KEY).unwrap();
    });
    for (k, v) in [("insights.refresh_incremental", inc), ("insights.backfill_slice", slice), ("insights.activity_range", range), ("insights.snapshot_read", snap), ("insights.people_90d", ppl)] {
        println!("BENCH {k} p50 {:.2} ms p95 {:.2} ms max {:.2} ms", pct(v.clone(), 0.5), pct(v.clone(), 0.95), pct(v, 1.0));
    }
}
