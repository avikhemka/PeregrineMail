use rusqlite::types::Value;
use rusqlite::Connection;

use super::ast::*;
use super::*;

// ---------- parser ----------

fn text(t: &str, prefix: bool) -> Node {
    Node::Term(Term::Text { field: None, text: t.into(), prefix })
}
fn field(f: TextField, t: &str, prefix: bool) -> Node {
    Node::Term(Term::Text { field: Some(f), text: t.into(), prefix })
}
fn root(q: &str) -> Node {
    parse(q).root.unwrap_or_else(|| panic!("empty parse for {q:?}"))
}

#[test]
fn implicit_and_and_prefix_on_last_token_only() {
    assert_eq!(root("alice invoice"), Node::And(vec![text("alice", false), text("invoice", true)]));
    assert_eq!(root("alice invoice "), Node::And(vec![text("alice", false), text("invoice", false)]));
}

#[test]
fn phrases() {
    assert_eq!(root("\"quarterly report\""), text("quarterly report", false));
    // Unclosed quote at end of input: still typing, prefix.
    assert_eq!(root("\"quarterly rep"), text("quarterly rep", true));
    // Smart quotes from macOS text substitution.
    assert_eq!(root("\u{201C}a b\u{201D}"), text("a b", false));
}

#[test]
fn or_binds_tighter_than_implicit_and() {
    assert_eq!(
        root("a b OR c d "),
        Node::And(vec![
            text("a", false),
            Node::Or(vec![text("b", false), text("c", false)]),
            text("d", false)
        ])
    );
    // lower-case `or` is a word; `AND` is accepted and ignored
    assert_eq!(root("a or b "), Node::And(vec![text("a", false), text("or", false), text("b", false)]));
    assert_eq!(root("a AND b "), Node::And(vec![text("a", false), text("b", false)]));
}

#[test]
fn negation() {
    assert_eq!(root("-spam "), Node::Not(Box::new(text("spam", false))));
    assert_eq!(root("NOT spam "), Node::Not(Box::new(text("spam", false))));
    assert_eq!(root("--spam "), text("spam", false));
    assert_eq!(
        root("-from:bob "),
        Node::Not(Box::new(field(TextField::From, "bob", true)))
    );
    assert_eq!(
        root("-(a b) "),
        Node::Not(Box::new(Node::And(vec![text("a", false), text("b", false)])))
    );
    // hyphen inside a word is not negation
    assert_eq!(root("e-mail "), text("e-mail", false));
}

#[test]
fn field_operators() {
    assert_eq!(root("from:alice"), field(TextField::From, "alice", true));
    assert_eq!(root("TO:bob@x.com "), field(TextField::To, "bob@x.com", true));
    assert_eq!(root("subject:\"q4 plan\" "), field(TextField::Subject, "q4 plan", false));
    assert_eq!(root("subject:plan"), field(TextField::Subject, "plan", true));
    assert_eq!(root("has:attachment"), Node::Term(Term::HasAttachment));
    assert_eq!(root("is:unread"), Node::Term(Term::Unread(true)));
    assert_eq!(root("is:read"), Node::Term(Term::Unread(false)));
    assert_eq!(root("is:starred"), Node::Term(Term::Starred(true)));
    assert_eq!(root("in:inbox"), Node::Term(Term::In(Mailbox::Role(Role::Inbox))));
    assert_eq!(root("in:Junk"), Node::Term(Term::In(Mailbox::Role(Role::Spam))));
    assert_eq!(root("in:Receipts"), Node::Term(Term::In(Mailbox::Name("Receipts".into()))));
    assert_eq!(root("in:\"Work/Acme Corp\""), Node::Term(Term::In(Mailbox::Name("Work/Acme Corp".into()))));
    // unknown key → plain text
    assert_eq!(root("foo:bar "), text("foo:bar", false));
}

#[test]
fn dates() {
    let d = |cmp, when| Node::Term(Term::Date { cmp, when });
    assert_eq!(root("before:2026-12-01"), d(DateCmp::Before, DateSpec::Day { y: 2026, m: 12, d: 1 }));
    assert_eq!(root("after:dec 2026"), d(DateCmp::After, DateSpec::Month { y: 2026, m: 12 }));
    assert_eq!(root("after:\"dec 2026\""), d(DateCmp::After, DateSpec::Month { y: 2026, m: 12 }));
    assert_eq!(root("after:7d"), d(DateCmp::After, DateSpec::Ago(7 * 86_400)));
    assert_eq!(root("older_than:1y"), d(DateCmp::Before, DateSpec::Ago(365 * 86_400)));
    // `dec` followed by a non-year word: month only, and the word is text.
    assert_eq!(
        root("after:dec report "),
        Node::And(vec![d(DateCmp::After, DateSpec::MonthOnly { m: 12 }), text("report", false)])
    );
}

#[test]
fn half_typed_operators_constrain_nothing() {
    for q in ["from:", "is:", "is:unr", "has:att", "in:", "before:", "before:2026-13", "after:de", "-", "\"", "()", "OR", "AND", "-is:foo"] {
        assert!(parse(q).is_empty(), "{q:?} should parse to nothing, got {:?}", parse(q));
    }
    assert_eq!(root("invoice is:unr"), text("invoice", false));
}

#[test]
fn malformed_never_panics() {
    let cases = [
        "((((", "))))", "a OR", "OR a", "a OR OR b", "a ) b", "( a", "-(", "-)", "\"\"\"", "from:\"",
        "from:(a b)", ":::", "in:\"", "-----", "NOT", "NOT NOT", "a NOT", "\u{0}\u{1}", "é:ü",
        "before:9999999999999999999d", "after:0000-00-00", "after:dec 99999", "is:::unread",
    ];
    for q in cases {
        let p = parse(q);
        let _ = compile(&p, 50, 0, &ctx());
    }
    // deep nesting
    // (input is truncated at 1024 chars, so stay under it)
    let deep = "(".repeat(500) + "a" + &")".repeat(500);
    assert_eq!(parse(&deep).root, Some(text("a", false)));
    let long = "x ".repeat(5000);
    let _ = compile(&parse(&long), 50, 0, &ctx());
    let negs = "-".repeat(10_000) + "a";
    let _ = parse(&negs);
}

// ---------- compiler ----------

const DEC1: i64 = 1_796_083_200; // 2026-12-01T00:00:00Z

pub(super) fn ctx() -> Ctx {
    Ctx { now: DEC1 + 18 * 3600, tz: Tz::Utc }
}

fn c(q: &str) -> Compiled {
    compile(&parse(q), 50, 0, &ctx())
}

fn texts(params: &[Value]) -> Vec<String> {
    params
        .iter()
        .filter_map(|v| if let Value::Text(s) = v { Some(s.clone()) } else { None })
        .collect()
}

#[test]
fn free_text_is_one_fts_match() {
    let out = c("alice \"q4 plan\" invoi");
    assert_eq!(
        out.sql,
        "SELECT T.id FROM Thread AS T WHERE T.id IN (SELECT content_id FROM ThreadSearch WHERE ThreadSearch MATCH ?1) \
         AND T.inAllMail = 1 ORDER BY T.lastMessageReceivedTimestamp DESC LIMIT ?2 OFFSET ?3"
    );
    assert_eq!(texts(&out.params), vec!["(\"alice\" AND \"q4 plan\" AND \"invoi\"*)"]);
    assert_eq!(out.params[1], Value::Integer(50));
    assert!(out.uses_fts);
}

#[test]
fn column_filters_or_and_not_in_match() {
    let out = c("from:alice subject:report -draft (x OR to:bob) ");
    assert_eq!(
        texts(&out.params),
        vec!["((from_ : \"alice\"* AND subject : \"report\" AND (\"x\" OR to_ : \"bob\"*)) NOT \"draft\")"]
    );
}

#[test]
fn operator_only_queries_skip_fts() {
    let out = c("is:unread in:inbox has:attachment");
    assert!(!out.uses_fts);
    assert!(!out.sql.contains("ThreadSearch"));
    assert!(out.sql.contains("(T.unread > 0)"));
    assert!(out.sql.contains("(T.hasAttachments > 0)"));
    assert!(out.sql.contains("ThreadCategory"));
    assert!(out.sql.contains("T.inAllMail = 1"));
}

#[test]
fn mixed_and_lone_negation() {
    let out = c("-invoice is:starred");
    assert!(out.sql.contains("(NOT T.id IN (SELECT content_id FROM ThreadSearch WHERE ThreadSearch MATCH ?1))"));
    assert!(out.sql.contains("(T.starred > 0)"));
    assert_eq!(texts(&out.params), vec!["\"invoice\""]);
}

#[test]
fn trash_and_spam_lift_the_all_mail_filter() {
    assert!(!c("in:trash x").sql.contains("inAllMail"));
    assert!(!c("in:anywhere x").sql.contains("inAllMail"));
    assert!(c("in:inbox x").sql.contains("inAllMail"));
}

#[test]
fn user_text_is_never_in_sql() {
    let evil = "'; DROP TABLE Thread; -- \" OR 1=1 NEAR(a b) ^x * col:y";
    let out = c(evil);
    assert!(!out.sql.contains("DROP"));
    assert!(!out.sql.contains("NEAR"));
    assert!(!out.sql.contains("1=1"));
    // `"` doubled inside FTS strings
    assert_eq!(super::compile::fts_phrase("say \"hi", true), "\"say \"\"hi\"*");
    assert_eq!(super::compile::fts_phrase("a.", true), "\"a.\"");
}

#[test]
fn dates_bind_resolved_timestamps() {
    let out = c("after:dec 2026");
    assert!(out.sql.contains("(T.lastMessageReceivedTimestamp >= ?1)"));
    assert_eq!(out.params[0], Value::Integer(DEC1));
    let out = c("before:7d");
    assert_eq!(out.params[0], Value::Integer(DEC1 + 18 * 3600 - 7 * 86_400));
}

#[test]
fn in_name_escapes_like() {
    let out = c("in:50%_off");
    let t = texts(&out.params);
    assert!(t.contains(&"[Gmail]/50\\%\\_off".to_string()), "{t:?}");
}

// ---------- integration: in-memory DB from the engine schema ----------

const SCHEMA: &str = include_str!("../../../tests/fixtures/engine/schema.sql");

fn day(y: i32, m: u32, d: u32) -> i64 {
    super::dates::resolve(DateSpec::Day { y, m, d }, 0, Tz::Utc)
}

struct T<'a> {
    id: &'a str,
    acct: &'a str,
    subject: &'a str,
    from: &'a str,
    to: &'a str,
    body: &'a str,
    unread: i64,
    starred: i64,
    att: i64,
    lmrt: i64,
    in_all: i64,
    cats: &'a [&'a str],
}

pub(super) fn fixture() -> Connection {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(SCHEMA).unwrap();
    let cat = |table: &str, id: &str, acct: &str, path: &str, role: &str| {
        db.execute(
            &format!("INSERT INTO {table} (id, accountId, version, data, path, role) VALUES (?1, ?2, 1, '{{}}', ?3, ?4)"),
            (id, acct, path, role),
        )
        .unwrap();
    };
    // a1: Gmail (labels). a2: Microsoft 365 (folders).
    cat("Label", "L_inbox", "a1", "INBOX", "inbox");
    cat("Label", "L_sent", "a1", "[Gmail]/Sent Mail", "sent");
    cat("Label", "L_trash", "a1", "[Gmail]/Trash", "trash");
    cat("Label", "L_work", "a1", "Work", "");
    cat("Folder", "F_inbox", "a2", "Inbox", "inbox");
    cat("Folder", "F_rcpt", "a2", "INBOX/Receipts", "");
    cat("Folder", "F_junk", "a2", "Junk Email", "spam");

    let threads = [
        T { id: "t1", acct: "a1", subject: "Quarterly report", from: "Alice Liddell alice@example.com", to: "me@peregrine.test",
            body: "invoice attached", unread: 1, starred: 0, att: 1, lmrt: day(2026, 12, 1) + 43_200, in_all: 1, cats: &["L_inbox", "L_work"] },
        T { id: "t2", acct: "a1", subject: "Lunch plans", from: "Bob bob@example.com", to: "me@peregrine.test",
            body: "pizza?", unread: 0, starred: 1, att: 0, lmrt: day(2026, 11, 15), in_all: 1, cats: &["L_inbox"] },
        T { id: "t3", acct: "a2", subject: "Invoice #42", from: "Acme Billing billing@acme.com", to: "me@work.test",
            body: "your invoice is ready", unread: 2, starred: 0, att: 0, lmrt: day(2026, 10, 1), in_all: 1, cats: &["F_inbox", "F_rcpt"] },
        T { id: "t4", acct: "a2", subject: "Invoice deal", from: "spam@x.test", to: "me@work.test",
            body: "cheap invoice", unread: 1, starred: 0, att: 0, lmrt: day(2026, 11, 30), in_all: 0, cats: &["F_junk"] },
        T { id: "t5", acct: "a1", subject: "Re: report draft", from: "me@peregrine.test", to: "Alice alice@example.com",
            body: "draft of the report", unread: 0, starred: 0, att: 0, lmrt: day(2026, 9, 10), in_all: 1, cats: &["L_sent"] },
    ];
    for t in &threads {
        db.execute(
            "INSERT INTO Thread (id, accountId, version, data, subject, unread, starred, lastMessageReceivedTimestamp, inAllMail, hasAttachments)
             VALUES (?1, ?2, 1, '{}', ?3, ?4, ?5, ?6, ?7, ?8)",
            (t.id, t.acct, t.subject, t.unread, t.starred, t.lmrt, t.in_all, t.att),
        )
        .unwrap();
        for c in t.cats {
            db.execute(
                "INSERT INTO ThreadCategory (id, value, inAllMail, unread, lastMessageReceivedTimestamp) VALUES (?1, ?2, ?3, ?4, ?5)",
                (t.id, c, t.in_all, (t.unread > 0) as i64, t.lmrt),
            )
            .unwrap();
        }
        db.execute(
            "INSERT INTO ThreadSearch (content_id, subject, to_, from_, categories, body) VALUES (?1, ?2, ?3, ?4, '', ?5)",
            (t.id, t.subject, t.to, t.from, t.body),
        )
        .unwrap();
    }
    // a local Gmail draft in thread t5 (not in the Drafts label)
    db.execute("INSERT INTO Message (id, accountId, threadId, draft, unread, starred) VALUES ('m5d', 'a1', 't5', 1, 0, 0)", [])
        .unwrap();
    db
}

fn ids(db: &Connection, q: &str) -> Vec<String> {
    run(db, &compile(&parse(q), 50, 0, &ctx())).unwrap_or_else(|e| panic!("{q:?}: {e}"))
}

#[test]
fn integration_queries() {
    let db = fixture();
    let cases: &[(&str, &[&str])] = &[
        ("", &["t1", "t2", "t3", "t5"]),
        ("invoice", &["t1", "t3"]),
        ("invo", &["t1", "t3"]),
        ("invo ", &[]),
        ("invoice in:spam", &["t4"]),
        ("invoice in:anywhere", &["t1", "t4", "t3"]),
        ("from:alice", &["t1"]),
        ("from:ali", &["t1"]),
        ("from:alice@example.com", &["t1"]),
        ("to:alice", &["t5"]),
        ("subject:report", &["t1", "t5"]),
        ("\"quarterly report\"", &["t1"]),
        ("\"report quarterly\" ", &[]),
        ("is:unread", &["t1", "t3"]),
        ("is:read", &["t2", "t5"]),
        ("is:unread in:inbox", &["t1", "t3"]),
        ("is:starred", &["t2"]),
        ("in:starred", &["t2"]),
        ("has:attachment", &["t1"]),
        ("in:inbox", &["t1", "t2", "t3"]),
        ("in:INBOX", &["t1", "t2", "t3"]),
        ("in:receipts", &["t3"]),
        ("in:work", &["t1"]),
        ("label:Work", &["t1"]),
        ("in:sent", &["t5"]),
        ("in:\"Sent Mail\"", &["t5"]),
        ("in:drafts", &["t5"]),
        ("in:trash", &[]),
        ("-invoice", &["t2", "t5"]),
        ("invoice -acme", &["t1"]),
        ("-in:inbox", &["t5"]),
        ("lunch OR quarterly", &["t1", "t2"]),
        ("is:starred OR has:attachment", &["t1", "t2"]),
        ("(lunch OR is:unread) -acme", &["t1", "t2"]),
        ("after:2026-11-01", &["t1", "t2"]),
        ("before:nov 2026", &["t3", "t5"]),
        ("after:dec 2026", &["t1"]),
        ("after:7d", &["t1"]),
        ("after:today", &["t1"]),
        ("after:2026-10-01 before:2026-12-01 report", &[]),
        ("after:2026-09-01 before:2026-12-01 report", &["t5"]),
        ("is:unr", &["t1", "t2", "t3", "t5"]),
        ("from:", &["t1", "t2", "t3", "t5"]),
    ];
    for (q, want) in cases {
        assert_eq!(ids(&db, q), *want, "query {q:?}");
    }
}

#[test]
fn integration_pagination() {
    let db = fixture();
    let page = |off| run(&db, &compile(&parse(""), 2, off, &ctx())).unwrap();
    assert_eq!(page(0), vec!["t1", "t2"]);
    assert_eq!(page(2), vec!["t3", "t5"]);
    assert!(page(4).is_empty());
}

#[test]
fn integration_hostile_input_runs() {
    let db = fixture();
    for q in [
        "'; DROP TABLE Thread; --",
        "\"",
        "a\"b",
        "NEAR(a b)",
        "subject:* ^x",
        "col:foo",
        "\"a\" OR \"b\" NOT",
        "from:\"\"\"",
        "in:%",
        "in:_",
        "* - ( ) : \" ^ + { }",
        "x AND OR NOT y",
    ] {
        ids(&db, q);
    }
    assert_eq!(ids(&db, "in:%"), Vec::<String>::new());
    // table still there
    assert_eq!(ids(&db, "").len(), 4);
}

/// Pseudo-random queries over a hostile alphabet: parse, compile and execute must never
/// panic or produce SQL/FTS errors.
#[test]
fn integration_fuzz() {
    let db = fixture();
    let atoms = [
        "a", "inv", "\"", "(", ")", "-", " ", " ", "OR", "AND", "NOT", "from:", "to:", "subject:", "in:", "is:",
        "has:", "before:", "after:", "unread", "attachment", "inbox", "dec", "2026", "7d", "*", ":", "^", "'",
        "NEAR", "é", "\u{201C}", "%", "_", "\\", "{", "}", "+",
    ];
    let mut seed: u64 = 0x9E37_79B9_7F4A_7C15;
    for _ in 0..3000 {
        let mut q = String::new();
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        let len = (seed % 12) as usize;
        for _ in 0..len {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            q.push_str(atoms[(seed % atoms.len() as u64) as usize]);
        }
        ids(&db, &q);
    }
}

/// Latency budget (PRD SRC-1: 100 ms). 50k threads; run with `--ignored --nocapture`.
#[test]
#[ignore]
fn perf_50k_threads() {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(SCHEMA).unwrap();
    db.execute("INSERT INTO Label (id, accountId, path, role) VALUES ('L_inbox','a1','INBOX','inbox')", []).unwrap();
    db.execute("INSERT INTO Label (id, accountId, path, role) VALUES ('L_small','a1','Small','')", []).unwrap();
    let words = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel", "india", "juliet",
        "invoice", "report", "meeting", "lunch", "project", "budget", "travel", "review", "contract", "launch"];
    let tx = db.unchecked_transaction().unwrap();
    for i in 0..50_000i64 {
        let id = format!("t{i}");
        let w = |k: i64| words[((i * 7 + k * 13) % words.len() as i64) as usize];
        let body: String = (0..60).map(|k| words[((i * 31 + k * 17) % 20) as usize]).collect::<Vec<_>>().join(" ");
        tx.execute(
            "INSERT INTO Thread (id, accountId, data, subject, unread, starred, lastMessageReceivedTimestamp, inAllMail, hasAttachments)
             VALUES (?1,'a1','{}',?2,?3,?4,?5,1,?6)",
            (&id, format!("{} {}", w(1), w(2)), (i % 5 == 0) as i64, (i % 50 == 0) as i64, DEC1 - i * 600, (i % 7 == 0) as i64),
        ).unwrap();
        tx.execute("INSERT INTO ThreadCategory (id, value, inAllMail, unread, lastMessageReceivedTimestamp) VALUES (?1,'L_inbox',1,0,?2)", (&id, DEC1 - i * 600)).unwrap();
        if i % 500 == 0 {
            tx.execute("INSERT INTO ThreadCategory (id, value, inAllMail, unread, lastMessageReceivedTimestamp) VALUES (?1,'L_small',1,0,?2)", (&id, DEC1 - i * 600)).unwrap();
        }
        tx.execute(
            "INSERT INTO ThreadSearch (content_id, subject, to_, from_, categories, body) VALUES (?1,?2,?3,?4,'inbox',?5)",
            (&id, format!("{} {}", w(1), w(2)), format!("user{}@example.com", i % 300), format!("sender{}@corp{}.com", i % 1000, i % 20), body),
        ).unwrap();
    }
    tx.commit().unwrap();
    for q in ["invoice", "inv", "i", "budget travel", "from:sender42", "is:unread in:inbox", "in:small",
              "invoice -lunch is:unread", "after:30d has:attachment", "lunch OR launch", "\"budget travel\""] {
        let compiled = compile(&parse(q), 50, 0, &ctx());
        let t = std::time::Instant::now();
        let n = run(&db, &compiled).unwrap().len();
        let ms = t.elapsed().as_secs_f64() * 1000.0;
        println!("{q:28} {n:3} rows {ms:7.2} ms");
    }
}
