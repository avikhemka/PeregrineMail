//! Server search (SRC-4): query translation for both providers, the request/result state
//! machine against a fake engine. The merge into `search_threads` is in `eval_tests.rs`.

use parking_lot::Mutex;
use serde_json::{Value, json};

use super::*;
use crate::search::parse;
use crate::search::tests::fixture;

// 2026-12-02T12:00:00Z
const NOW: i64 = 1_796_212_800;

fn ctx() -> Ctx {
    utc_ctx(NOW)
}

fn gmail_folders() -> Vec<FolderInfo> {
    let f = |id: &str, path: &str, role: &str| FolderInfo { id: id.into(), path: path.into(), role: role.into() };
    vec![f("G_all", "[Gmail]/All Mail", "all"), f("G_trash", "[Gmail]/Trash", "trash"), f("G_spam", "[Gmail]/Spam", "spam")]
}

fn ms_folders() -> Vec<FolderInfo> {
    load_folders(&fixture(), "a2").unwrap()
}

fn raw(q: &str) -> String {
    plan_gmail(&parse(q), &ctx(), &gmail_folders()).unwrap().gmail_raw.unwrap()
}

fn crit(q: &str) -> Value {
    plan_imap(&parse(q), &ctx(), &ms_folders()).unwrap().criteria.unwrap()
}

#[test]
fn gmail_raw_translation() {
    assert_eq!(raw("invoice"), "invoice");
    assert_eq!(raw("invoice acme"), "invoice acme");
    assert_eq!(raw("\"quarterly report\""), "\"quarterly report\"");
    assert_eq!(raw("from:alice@example.com subject:report"), "from:alice@example.com subject:report");
    assert_eq!(raw("to:bob"), "to:bob");
    assert_eq!(raw("has:attachment is:unread is:starred"), "has:attachment is:unread is:starred");
    assert_eq!(raw("is:read is:unstarred"), "is:read -is:starred");
    assert_eq!(raw("in:inbox in:sent"), "in:inbox in:sent");
    assert_eq!(raw("label:\"Work Stuff\""), "label:Work-Stuff");
    assert_eq!(raw("-invoice"), "-invoice");
    assert_eq!(raw("lunch OR quarterly"), "(lunch OR quarterly)");
    assert_eq!(raw("(lunch OR is:unread) -acme"), "(lunch OR is:unread) -acme");
    assert_eq!(raw("-(invoice OR lunch)"), "-(invoice OR lunch)");
    // Words Gmail would read as syntax are quoted.
    assert_eq!(raw("\"OR\""), "\"OR\"");
    assert_eq!(raw("\"a:b\""), "\"a:b\"");
    // Dates as epoch seconds, exactly the local comparison.
    let dec1 = 1_796_083_200;
    assert_eq!(raw("after:2026-12-01"), format!("after:{dec1}"));
    assert_eq!(raw("before:2026-12-01"), format!("before:{dec1}"));
    assert_eq!(raw("after:7d"), format!("after:{}", NOW - 7 * 86_400));
}

#[test]
fn gmail_folders_only_for_spam_trash_anywhere() {
    let p = plan_gmail(&parse("invoice"), &ctx(), &gmail_folders()).unwrap();
    assert_eq!(p.folder_ids, None);
    assert_eq!(p.criteria, None);
    for q in ["invoice in:trash", "in:spam", "invoice in:anywhere", "-in:trash x"] {
        let p = plan_gmail(&parse(q), &ctx(), &gmail_folders()).unwrap();
        assert_eq!(p.folder_ids, Some(vec!["G_all".into(), "G_trash".into(), "G_spam".into()]), "{q}");
    }
    assert_eq!(raw("invoice in:anywhere"), "invoice in:anywhere");
}

#[test]
fn gmail_unsupported() {
    let e = |q: &str| plan_gmail(&parse(q), &ctx(), &gmail_folders()).unwrap_err();
    assert_eq!(e(""), Unsupported::Empty);
    assert_eq!(e("from:"), Unsupported::Empty);
    assert_eq!(e("in:snoozed"), Unsupported::Operator("in:snoozed"));
    assert_eq!(e("in:archive x"), Unsupported::Operator("in:archive"));
    // The parser caps input; a term over the engine limit is refused here too.
    let long = Query { root: Some(Node::Term(Term::Text { field: None, text: "x".repeat(1100), prefix: false })) };
    assert_eq!(plan_gmail(&long, &ctx(), &[]).unwrap_err(), Unsupported::TooLong);
    assert_eq!(plan_imap(&long, &ctx(), &[]).unwrap_err(), Unsupported::TooLong);
}

#[test]
fn imap_criteria_translation() {
    assert_eq!(crit("invoice"), json!(["text", "invoice"]));
    assert_eq!(crit("invoice acme"), json!(["and", ["text", "invoice"], ["text", "acme"]]));
    assert_eq!(crit("\"quarterly report\""), json!(["text", "quarterly report"]));
    assert_eq!(crit("from:alice"), json!(["from", "alice"]));
    assert_eq!(crit("to:bob"), json!(["or", ["to", "bob"], ["cc", "bob"]]));
    assert_eq!(crit("subject:report"), json!(["subject", "report"]));
    assert_eq!(crit("is:unread is:starred"), json!(["and", ["unread"], ["flagged"]]));
    assert_eq!(crit("is:read is:unstarred"), json!(["and", ["read"], ["unflagged"]]));
    assert_eq!(crit("in:starred"), json!(["flagged"]));
    assert_eq!(crit("-invoice"), json!(["not", ["text", "invoice"]]));
    assert_eq!(crit("lunch OR quarterly"), json!(["or", ["text", "lunch"], ["text", "quarterly"]]));
    // Whole days: SINCE the day, BEFORE the day (a midnight) or the day after (a partial day).
    assert_eq!(crit("after:2026-12-01"), json!(["since", "2026-12-01"]));
    assert_eq!(crit("before:2026-12-01"), json!(["before", "2026-12-01"]));
    assert_eq!(crit("before:dec 2026"), json!(["before", "2026-12-01"]));
    assert_eq!(crit("after:7d"), json!(["since", "2026-11-25"]));
    assert_eq!(crit("before:6h"), json!(["before", "2026-12-03"]));
    // Every tree passes the engine-grammar check the packet runs.
    for q in ["invoice", "to:bob -x", "(a OR b) after:7d", "is:unread", "\"x y\" OR from:z"] {
        crate::engine::protocol::validate_criteria(&crit(q)).unwrap();
    }
}

#[test]
fn imap_in_picks_folders() {
    let p = |q: &str| plan_imap(&parse(q), &ctx(), &ms_folders()).unwrap();
    let inbox = p("invoice in:inbox");
    assert_eq!(inbox.folder_ids, Some(vec!["F_inbox".into()]));
    assert_eq!(inbox.criteria, Some(json!(["text", "invoice"])));
    assert_eq!(inbox.gmail_raw, None);
    assert_eq!(p("in:receipts").folder_ids, Some(vec!["F_rcpt".into()]));
    assert_eq!(p("in:receipts").criteria, Some(json!(["all"])));
    assert_eq!(p("in:spam invoice").folder_ids, Some(vec!["F_junk".into()]));
    let mut all = p("in:anywhere invoice").folder_ids.unwrap();
    all.sort();
    assert_eq!(all, vec!["F_inbox", "F_junk", "F_rcpt"]);
    // No in: → the engine's default (every folder but Spam and Trash).
    assert_eq!(p("invoice").folder_ids, None);
}

#[test]
fn imap_unsupported() {
    let e = |q: &str| plan_imap(&parse(q), &ctx(), &ms_folders()).unwrap_err();
    assert_eq!(e(""), Unsupported::Empty);
    assert_eq!(e("has:attachment invoice"), Unsupported::Operator("has:attachment"));
    assert_eq!(e("invoice OR in:inbox"), Unsupported::Operator("in: inside OR or NOT"));
    assert_eq!(e("-in:inbox invoice"), Unsupported::Operator("in: inside OR or NOT"));
    assert_eq!(e("in:nowhere x"), Unsupported::NoSuchMailbox("nowhere".into()));
    assert_eq!(e("in:important x"), Unsupported::Operator("in:important"));
    assert_eq!(e("in:inbox in:spam"), Unsupported::Empty);
    assert!(Unsupported::Operator("has:attachment").message().contains("has:attachment"));
}

/// Records packets; `down` accounts aren't running, `refuse` ones fail the write.
#[derive(Default)]
struct FakeEngine {
    sent: Mutex<Vec<(String, Value)>>,
    down: Vec<String>,
    refuse: Vec<String>,
}

impl RemoteEngine for FakeEngine {
    fn running(&self, id: &str) -> bool {
        !self.down.iter().any(|d| d == id)
    }
    fn send(&self, id: &str, p: &OutPacket) -> Result<()> {
        let line = p.to_line(id)?;
        if self.refuse.iter().any(|d| d == id) {
            anyhow::bail!("engine not running");
        }
        self.sent.lock().push((id.into(), serde_json::from_str(&line).unwrap()));
        Ok(())
    }
}

fn accounts() -> Vec<(String, Provider)> {
    vec![("g".into(), Provider::Google), ("m".into(), Provider::Microsoft)]
}

fn folders(id: &str) -> Vec<FolderInfo> {
    if id == "g" { gmail_folders() } else { ms_folders() }
}

fn result(id: &str, acct: &str, done: bool, phase: &str, threads: &[&str]) -> SearchResult {
    SearchResult {
        id: id.into(),
        account_id: acct.into(),
        done,
        phase: Some(phase.into()),
        thread_ids: threads.iter().map(|s| s.to_string()).collect(),
        ..Default::default()
    }
}

#[test]
fn start_sends_one_request_per_provider() {
    let reg = RemoteSearches::default();
    let eng = FakeEngine::default();
    let st = reg.start("invoice is:unread", &accounts(), &folders, &eng, &ctx()).unwrap();
    assert!(!st.done);
    assert_eq!(st.query, "invoice is:unread");
    let sent = eng.sent.lock().clone();
    assert_eq!(sent.len(), 2);
    let (g, m) = (&sent[0].1, &sent[1].1);
    assert_eq!(sent[0].0, "g");
    assert_eq!(g["type"], "search-remote");
    assert_eq!(g["gmailRaw"], "invoice is:unread");
    assert!(g.get("criteria").is_none());
    assert_eq!(m["criteria"], json!(["and", ["text", "invoice"], ["unread"]]));
    assert!(m.get("gmailRaw").is_none());
    assert_eq!(g["searchId"], m["searchId"]);
    assert_eq!(g["searchId"], json!(st.search_id));
    for p in [g, m] {
        assert_eq!(p["limit"], RESULT_LIMIT);
        assert_eq!(p["fetchLimit"], FETCH_LIMIT);
        assert_eq!(p["ingestLimit"], INGEST_LIMIT);
    }

    // The same text again: no new request.
    let again = reg.start("invoice is:unread ", &accounts(), &folders, &eng, &ctx()).unwrap();
    assert_eq!(again.search_id, st.search_id);
    assert_eq!(eng.sent.lock().len(), 2);
}

#[test]
fn results_progress_and_merge() {
    let reg = RemoteSearches::default();
    let eng = FakeEngine::default();
    let st = reg.start("invoice", &accounts(), &folders, &eng, &ctx()).unwrap();
    let sid = st.search_id.clone();
    assert!(reg.ids_for("invoice").unwrap().1.is_empty());

    let s1 = reg.on_result(result(&sid, "g", false, "searching", &["t1", "t2"])).unwrap();
    assert!(s1.rev > st.rev);
    let g = s1.accounts.iter().find(|a| a.account_id == "g").unwrap();
    assert_eq!((g.state, g.matched), (RemoteState::Searching, 2));
    let s2 = reg.on_result(result(&sid, "g", false, "fetching", &["t1", "t2"])).unwrap();
    assert_eq!(s2.accounts[0].state, RemoteState::Fetching);
    let s3 = reg.on_result(result(&sid, "g", true, "done", &["t1", "t2"])).unwrap();
    assert_eq!(s3.accounts[0].state, RemoteState::Done);
    assert!(!s3.done, "m is still searching");
    let s4 = reg.on_result(result(&sid, "m", true, "done", &["t3", "t1"])).unwrap();
    assert!(s4.done);
    let (rev, ids) = reg.ids_for("invoice").unwrap();
    assert_eq!(rev, s4.rev);
    assert_eq!(ids, vec!["t1", "t2", "t3"]);
    // Other query text: nothing.
    assert!(reg.ids_for("invoices").is_none());
    // A stale search id or an unknown account changes nothing.
    assert!(reg.on_result(result("pg-search-old", "g", true, "done", &["x"])).is_none());
    assert!(reg.on_result(result(&sid, "zzz", true, "done", &["x"])).is_none());
    assert_eq!(reg.ids_for("invoice").unwrap().1.len(), 3);
}

#[test]
fn failures_and_engine_exit() {
    let reg = RemoteSearches::default();
    let eng = FakeEngine::default();
    let sid = reg.start("café", &accounts(), &folders, &eng, &ctx()).unwrap().search_id;
    let mut fail = result(&sid, "m", true, "done", &[]);
    fail.error = Some("non-ASCII search terms need a server that accepts non-synchronizing literals".into());
    let st = reg.on_result(fail).unwrap();
    let m = st.accounts.iter().find(|a| a.account_id == "m").unwrap();
    assert_eq!(m.state, RemoteState::Failed);
    assert_eq!(m.detail.as_deref(), Some("This server only searches plain (ASCII) text"));
    // The Gmail engine exits mid-search: that account ends.
    let exit = SearchResult { account_id: "g".into(), done: true, error: Some("engine-exited".into()), ..Default::default() };
    let st = reg.on_result(exit.clone()).unwrap();
    assert!(st.done);
    assert_eq!(st.accounts[0].state, RemoteState::Failed);
    // A second exit (account no longer searching) is not news.
    assert!(reg.on_result(exit).is_none());
    // Per-folder errors on a finished search are a note, not a failure.
    let sid = reg.start("x", &accounts(), &folders, &eng, &ctx()).unwrap().search_id;
    let mut partial = result(&sid, "m", true, "done", &["t9"]);
    partial.errors = vec![json!({"folderId": "F_rcpt", "error": "ErrorNonExistantFolder"})];
    let st = reg.on_result(partial).unwrap();
    let m = st.accounts.iter().find(|a| a.account_id == "m").unwrap();
    assert_eq!(m.state, RemoteState::Done);
    assert!(m.detail.is_some());
    assert_eq!(error_message("ErrorAuthentication"), "Sign in again to search the server");
}

#[test]
fn new_query_and_cancel_cancel_in_flight_searches() {
    let reg = RemoteSearches::default();
    let eng = FakeEngine::default();
    let first = reg.start("invoice", &accounts(), &folders, &eng, &ctx()).unwrap().search_id;
    reg.on_result(result(&first, "g", true, "done", &["t1"]));
    let second = reg.start("lunch", &accounts(), &folders, &eng, &ctx()).unwrap().search_id;
    assert_ne!(first, second);
    let sent = eng.sent.lock().clone();
    // invoice ×2, cancel for m only (g had finished), lunch ×2.
    let kinds: Vec<(String, String)> = sent.iter().map(|(a, p)| (a.clone(), p["type"].as_str().unwrap().to_string())).collect();
    assert_eq!(
        kinds,
        vec![
            ("g".into(), "search-remote".into()),
            ("m".into(), "search-remote".into()),
            ("m".into(), "search-remote-cancel".into()),
            ("g".into(), "search-remote".into()),
            ("m".into(), "search-remote".into()),
        ]
    );
    assert_eq!(sent[2].1["searchId"], json!(first));
    // Late results of the cancelled search are dropped.
    assert!(reg.on_result(result(&first, "m", true, "done", &["t5"])).is_none());
    assert!(reg.ids_for("invoice").is_none());
    reg.cancel(&eng, None);
    assert!(reg.status().is_none());
    assert_eq!(eng.sent.lock().iter().filter(|(_, p)| p["type"] == "search-remote-cancel").count(), 3);
    // An empty query starts nothing.
    assert!(reg.start("  ", &accounts(), &folders, &eng, &ctx()).is_none());
}

#[test]
fn accounts_not_running_or_unsupported_are_reported_not_sent() {
    let reg = RemoteSearches::default();
    let eng = FakeEngine { down: vec!["g".into()], ..Default::default() };
    let st = reg.start("has:attachment invoice", &accounts(), &folders, &eng, &ctx()).unwrap();
    assert!(st.done, "nothing in flight");
    let g = st.accounts.iter().find(|a| a.account_id == "g").unwrap();
    let m = st.accounts.iter().find(|a| a.account_id == "m").unwrap();
    assert_eq!(g.state, RemoteState::NotRunning);
    assert_eq!(m.state, RemoteState::Unsupported);
    assert!(eng.sent.lock().is_empty());
    // A write that fails (engine went away) marks the account not running.
    let eng = FakeEngine { refuse: vec!["m".into()], ..Default::default() };
    let st = reg.start("invoice", &accounts(), &folders, &eng, &ctx()).unwrap();
    let m = st.accounts.iter().find(|a| a.account_id == "m").unwrap();
    assert_eq!(m.state, RemoteState::NotRunning);
    assert_eq!(eng.sent.lock().len(), 1);
}

#[test]
fn status_serialises_camel_case_without_ids() {
    let reg = RemoteSearches::default();
    let eng = FakeEngine::default();
    let sid = reg.start("invoice", &accounts(), &folders, &eng, &ctx()).unwrap().search_id;
    let st = reg.on_result(result(&sid, "g", false, "fetching", &["t1"])).unwrap();
    let v = serde_json::to_value(&st).unwrap();
    assert_eq!(v["searchId"], json!(sid));
    assert_eq!(v["accounts"][0]["accountId"], "g");
    assert_eq!(v["accounts"][0]["state"], "fetching");
    assert_eq!(v["accounts"][0]["matched"], 1);
    assert_eq!(v["accounts"][1]["state"], "searching");
    assert!(v["accounts"][0].get("ids").is_none());
}

#[test]
fn a_late_cancel_for_old_text_leaves_the_newer_search_running() {
    let reg = RemoteSearches::default();
    let eng = FakeEngine::default();
    reg.start("invoice", &accounts(), &folders, &eng, &ctx()).unwrap();
    let newer = reg.start("lunch", &accounts(), &folders, &eng, &ctx()).unwrap().search_id;
    let cancels = || eng.sent.lock().iter().filter(|(_, p)| p["type"] == "search-remote-cancel").count();
    let before = cancels();
    // The UI's cancel for "invoice" arrives after "lunch" started.
    reg.cancel(&eng, Some("invoice"));
    assert_eq!(reg.status().unwrap().search_id, newer);
    assert_eq!(cancels(), before);
    // A cancel naming the current text stops it.
    reg.cancel(&eng, Some(" lunch "));
    assert!(reg.status().is_none());
    assert_eq!(cancels(), before + 2);
}

#[test]
fn the_same_text_again_retries_failed_or_unreachable_accounts() {
    // Every account fine: the same text reuses the search.
    let ok = RemoteSearches::default();
    let eng = FakeEngine::default();
    let a = ok.start("invoice", &accounts(), &folders, &eng, &ctx()).unwrap().search_id;
    assert_eq!(ok.start("invoice", &accounts(), &folders, &eng, &ctx()).unwrap().search_id, a);
    // An account that was not running is asked again (its engine may be up now).
    let reg = RemoteSearches::default();
    let down = FakeEngine { down: vec!["m".into()], ..Default::default() };
    let first = reg.start("invoice", &accounts(), &folders, &down, &ctx()).unwrap().search_id;
    let again = reg.start("invoice", &accounts(), &folders, &eng, &ctx()).unwrap();
    assert_ne!(again.search_id, first);
    assert!(again.accounts.iter().all(|a| a.state == RemoteState::Searching));
    // So is one that failed.
    reg.on_result(SearchResult { error: Some("ErrorConnection".into()), ..result(&again.search_id, "g", true, "done", &[]) });
    let third = reg.start("invoice", &accounts(), &folders, &eng, &ctx()).unwrap();
    assert_ne!(third.search_id, again.search_id);
}

#[test]
fn revisions_only_grow() {
    let reg = RemoteSearches::default();
    let eng = FakeEngine::default();
    let st = reg.start("invoice", &accounts(), &folders, &eng, &ctx()).unwrap();
    let a = reg.on_result(result(&st.search_id, "g", false, "searching", &["t1"])).unwrap();
    let b = reg.on_result(result(&st.search_id, "m", true, "done", &["t2"])).unwrap();
    assert!(st.rev < a.rev && a.rev < b.rev);
    assert_eq!(reg.status().unwrap().rev, b.rev);
}
