//! Automatic AI queue (AI-5, AI-8, SPL-6) against a fake provider: default-off and AI-5
//! gating, newest-first order, concurrency, daily caps, back-off, cache hits, regeneration
//! on new mail, structured-output classification, and invalidation when a category changes.

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

use parking_lot::Mutex;
use serde_json::{Value, json};

use super::super::tests::MemKeys;
use super::*;
use crate::ai::provider::Provider;
use crate::types::{AiActionKind, AiSettingsInput, MessageView, Participant};

const KEY: &str = "sk-or-v1-test-0123456789-SECRETKEY";
const NOW: i64 = 1_800_000_000;

// ------------------------------------------------------------------ fakes

#[derive(Default)]
struct Mail {
    threads: Mutex<Vec<ThreadDetail>>, // newest first
    /// Accounts removed (or being removed) meanwhile.
    removed: Mutex<std::collections::HashSet<String>>,
}

impl Mail {
    fn add(&self, t: ThreadDetail) {
        self.threads.lock().push(t);
    }
    fn push_message(&self, id: &str, body: &str) {
        let mut g = self.threads.lock();
        let t = g.iter_mut().find(|t| t.id == id).unwrap();
        let n = t.messages.len();
        t.messages.push(msg(&format!("{id}-m{n}"), &t.account_id, body, 1_700_000_000 + n as i64 * 60));
    }
}

impl MailSource for Mail {
    fn thread(&self, id: &str) -> anyhow::Result<Option<ThreadDetail>> {
        Ok(self.threads.lock().iter().find(|t| t.id == id).cloned())
    }
    fn account(&self, _: &str) -> Option<(String, String)> {
        Some(("me@example.com".into(), "Me".into()))
    }
    fn account_ids(&self) -> Vec<String> {
        vec!["a1".into(), "a2".into()]
    }
    fn account_active(&self, id: &str) -> bool {
        !self.removed.lock().contains(id)
    }
    fn inbox_recent(&self, limit: usize) -> anyhow::Result<Vec<Recent>> {
        Ok(self
            .threads
            .lock()
            .iter()
            .take(limit)
            .map(|t| Recent {
                id: t.id.clone(),
                account_id: t.account_id.clone(),
                message_count: t.messages.len() as u32,
                last_message_at: t.messages.iter().map(|m| m.date).max().unwrap_or(0),
            })
            .collect())
    }
}

fn msg(id: &str, acct: &str, body: &str, date: i64) -> MessageView {
    MessageView {
        id: id.into(),
        account_id: acct.into(),
        from: vec![Participant { name: Some("Ana".into()), email: "ana@example.com".into() }],
        to: vec![],
        cc: vec![],
        date,
        unread: false,
        starred: false,
        draft: false,
        snippet: String::new(),
        body_html: Some(format!("<p>{body}</p>")),
        has_remote_content: false,
        files: vec![],
        reading: Default::default(),
    }
}

fn thread(id: &str, acct: &str, n: usize, body: &str) -> ThreadDetail {
    ThreadDetail {
        id: id.into(),
        account_id: acct.into(),
        subject: format!("Subject {id}"),
        messages: (0..n).map(|i| msg(&format!("{id}-m{i}"), acct, body, 1_700_000_000 + i as i64 * 60)).collect(),
    }
}

type Reply = Result<(String, Option<AiUsage>), StreamError>;

/// The fake provider: records every request and answers with `reply`.
struct Fake {
    sent: Mutex<Vec<ChatRequest>>,
    reply: Mutex<Box<dyn Fn(&ChatRequest) -> Reply + Send + Sync>>,
    in_flight: AtomicUsize,
    max_in_flight: AtomicUsize,
}

impl Fake {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            sent: Mutex::new(Vec::new()),
            reply: Mutex::new(Box::new(default_reply)),
            in_flight: AtomicUsize::new(0),
            max_in_flight: AtomicUsize::new(0),
        })
    }
    fn set(&self, f: impl Fn(&ChatRequest) -> Reply + Send + Sync + 'static) {
        *self.reply.lock() = Box::new(f);
    }
    fn count(&self) -> usize {
        self.sent.lock().len()
    }
    fn transport(self: &Arc<Self>) -> Transport {
        let me = self.clone();
        Arc::new(move |req: ChatRequest| {
            let me = me.clone();
            Box::pin(async move {
                let n = me.in_flight.fetch_add(1, Ordering::SeqCst) + 1;
                me.max_in_flight.fetch_max(n, Ordering::SeqCst);
                me.sent.lock().push(req.clone());
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                let r = (me.reply.lock())(&req);
                me.in_flight.fetch_sub(1, Ordering::SeqCst);
                r
            })
        })
    }
}

fn usage(t: u64) -> Option<AiUsage> {
    Some(AiUsage { prompt_tokens: t - 10, completion_tokens: 10, total_tokens: t, ..Default::default() })
}

/// Summaries get a line naming the thread; classification answers "none".
fn default_reply(req: &ChatRequest) -> Reply {
    if req.body.get("response_format").is_some() || req.body["output_config"].get("format").is_some() {
        return Ok((r#"{"category":"none"}"#.into(), usage(300)));
    }
    let text = user_text(req);
    let id = text.split("Subject ").nth(1).and_then(|s| s.split_whitespace().next()).unwrap_or("?").to_string();
    Ok((format!("\"Ana asks about {id}.\"\nextra line"), usage(500)))
}

fn user_text(req: &ChatRequest) -> String {
    req.body["messages"].as_array().unwrap().iter().filter(|m| m["role"] == "user").map(|m| m["content"].as_str().unwrap_or("").to_string()).collect()
}

fn subject_of(req: &ChatRequest) -> String {
    let t = user_text(req);
    t.split("Subject ").nth(1).and_then(|s| s.split_whitespace().next()).unwrap_or("?").to_string()
}

#[derive(Default)]
struct Sink {
    summaries: Mutex<Vec<String>>,
    labels: Mutex<Vec<HashMap<String, String>>>,
}

impl AutoSink for Sink {
    fn summaries(&self, ids: Vec<String>) {
        self.summaries.lock().extend(ids);
    }
    fn labels(&self, m: HashMap<String, String>) {
        self.labels.lock().push(m);
    }
}

struct Env {
    ai: Arc<AiService>,
    auto: Arc<AutoAi>,
    fake: Arc<Fake>,
    sink: Arc<Sink>,
    mail: Arc<Mail>,
    battery_low: Arc<AtomicBool>,
    _dir: tempfile::TempDir,
}

impl Env {
    fn set(&self, key: &str, v: Value) {
        self.ai.appdb().unwrap().setting_set(key, &v).unwrap();
    }
    fn restart(&self) -> Arc<AutoAi> {
        let low = self.battery_low.clone();
        AutoAi::new(self.ai.clone(), self.fake.transport(), Arc::new(move || low.load(Ordering::SeqCst)), self.sink.clone())
    }
    async fn run(&self, now: i64) -> Outcome {
        self.auto.run_once(self.mail.as_ref(), now).await
    }
}

fn env() -> Env {
    env_at("http://127.0.0.1:9")
}

/// [`env`] whose AiService (answer chips' calls) talks to `base`.
fn env_at(base: &str) -> Env {
    let dir = tempfile::tempdir().unwrap();
    let ai = Arc::new(AiService::new(base, dir.path().join("peregrine.db"), Box::new(MemKeys::default())));
    ai.set_key(Provider::Openrouter, Some(KEY.into())).unwrap();
    ai.settings_set(AiSettingsInput { default_model: Some("test/model".into()), ..Default::default() }).unwrap();
    let fake = Fake::new();
    let sink = Arc::new(Sink::default());
    let battery_low = Arc::new(AtomicBool::new(false));
    let low = battery_low.clone();
    let auto = AutoAi::new(ai.clone(), fake.transport(), Arc::new(move || low.load(Ordering::SeqCst)), sink.clone());
    let mail = Arc::new(Mail::default());
    // Newest first: t1 long (5 messages), t2 short, t3 long by text, t4 long (4 messages, older).
    mail.add(thread("t1", "a1", 5, "Can we move the review to Friday?"));
    mail.add(thread("t2", "a1", 1, "Thanks!"));
    mail.add(thread("t3", "a2", 2, &"A very long report paragraph. ".repeat(250)));
    mail.add(thread("t4", "a1", 4, "Budget numbers attached."));
    Env { ai, auto, fake, sink, mail, battery_low, _dir: dir }
}

fn cats() -> Value {
    json!([
        {"id": "receipts", "name": "Receipts", "description": "Invoices, receipts and order confirmations"},
        {"id": "recruiting", "name": "Recruiting", "description": "Candidates, interviews, job offers"}
    ])
}

// ------------------------------------------------------------------ tests

#[tokio::test]
async fn off_by_default_and_ai5_gating() {
    let e = env();
    assert_eq!(AutoConfig::load(&e.ai.appdb().unwrap()).summaries, false);
    assert_eq!(e.run(NOW).await, Outcome::Off);
    assert_eq!(e.fake.count(), 0, "nothing is sent while both features are off");
    let st = e.auto.status(NOW);
    assert_eq!((st.summaries, st.categorize, st.state.as_str()), (false, false, "off"));

    // Categorize on but no categories defined: still nothing to do.
    e.set(reg::AUTO_CATEGORIZE_KEY, json!(true));
    assert_eq!(e.run(NOW).await, Outcome::Off);

    // Summaries on, every account switched off (AI-5): nothing leaves.
    e.set(reg::AUTO_SUMMARIES_KEY, json!(true));
    e.ai.settings_set(AiSettingsInput { account_enabled: Some([("a1".into(), false), ("a2".into(), false)].into()), ..Default::default() }).unwrap();
    assert_eq!(e.run(NOW).await, Outcome::Idle);
    assert_eq!(e.fake.count(), 0);

    // Only a2 on: only its thread goes out.
    e.ai.settings_set(AiSettingsInput { account_enabled: Some([("a2".into(), true)].into()), ..Default::default() }).unwrap();
    assert_eq!(e.run(NOW).await, Outcome::Worked(1));
    assert_eq!(subject_of(&e.fake.sent.lock()[0]), "t3");

    // No key for the active provider: nothing is sent.
    e.ai.set_key(Provider::Openrouter, None).unwrap();
    e.ai.settings_set(AiSettingsInput { account_enabled: Some([("a1".into(), true)].into()), ..Default::default() }).unwrap();
    assert_eq!(e.run(NOW).await, Outcome::NoKey);
    assert_eq!(e.fake.count(), 1);
    assert_eq!(e.auto.status(NOW).state, "no-key");
}

#[tokio::test]
async fn summaries_long_threads_newest_first_cached_and_regenerated() {
    let e = env();
    e.set(reg::AUTO_SUMMARIES_KEY, json!(true));
    assert_eq!(e.run(NOW).await, Outcome::Worked(2));
    let first: Vec<String> = e.fake.sent.lock().iter().map(subject_of).collect();
    assert_eq!(first, ["t1", "t3"], "newest first; the short t2 is skipped");
    assert!(e.fake.max_in_flight.load(Ordering::SeqCst) <= CONCURRENCY);
    assert_eq!(e.fake.max_in_flight.load(Ordering::SeqCst), 2, "two requests ran together");
    // Low effort, short reply, the thread text in the prompt.
    let body = e.fake.sent.lock()[0].body.clone();
    // 200 for the sentence and verdict, + 160 for answer chips' lite chips (on by default, §7.6).
    assert_eq!(body["max_tokens"], 360);
    assert!(user_text(&e.fake.sent.lock()[0]).contains("move the review to Friday"));
    assert_eq!(e.run(NOW + 1).await, Outcome::Worked(1));
    assert_eq!(subject_of(&e.fake.sent.lock()[2]), "t4");
    assert_eq!(e.run(NOW + 2).await, Outcome::Idle);
    assert_eq!(e.fake.count(), 3);

    // Cached: one clean line each, shown for the row's message count.
    let got = e.auto.summaries_for(&["t1".into(), "t2".into(), "t3".into(), "t4".into()]);
    assert_eq!(got.len(), 3);
    assert_eq!(got["t1"].text, "Ana asks about t1.");
    assert_eq!(got["t1"].message_count, 5);
    assert!(!got.contains_key("t2"));
    assert_eq!(e.sink.summaries.lock().clone(), ["t1", "t3", "t4"]);

    // A restart (fresh queue) hits the cache: nothing is sent again.
    let auto2 = e.restart();
    assert_eq!(auto2.run_once(e.mail.as_ref(), NOW + 3).await, Outcome::Idle);
    assert_eq!(e.fake.count(), 3);

    // New mail in t4 → only t4 is summarised again.
    e.mail.push_message("t4", "Revised numbers.");
    assert_eq!(e.run(NOW + 4).await, Outcome::Worked(1));
    assert_eq!(subject_of(&e.fake.sent.lock()[3]), "t4");
    assert_eq!(e.auto.summaries_for(&["t4".into()])["t4"].message_count, 5);
    assert_eq!(e.run(NOW + 5).await, Outcome::Idle);

    // Turning the feature off hides the summaries (and stops the queue).
    e.set(reg::AUTO_SUMMARIES_KEY, json!(false));
    assert!(e.auto.summaries_for(&["t1".into()]).is_empty());
    assert_eq!(e.run(NOW + 6).await, Outcome::Off);
}

#[tokio::test]
async fn daily_request_and_token_caps() {
    let e = env();
    e.set(reg::AUTO_SUMMARIES_KEY, json!(true));
    e.set(reg::AUTO_MAX_REQUESTS_KEY, json!(1));
    assert_eq!(e.run(NOW).await, Outcome::Worked(1), "a cap of 1 sends one request, not two");
    assert_eq!(e.run(NOW + 1).await, Outcome::CapReached);
    assert_eq!(e.fake.count(), 1);
    let st = e.auto.status(NOW + 1);
    assert_eq!((st.state.as_str(), st.usage.requests, st.usage.tokens, st.max_requests), ("cap-reached", 1, 500, 1));
    // The next local day starts from zero.
    assert_eq!(e.run(NOW + 86_400).await, Outcome::Worked(1));
    assert_eq!(e.auto.status(NOW + 86_400).usage.requests, 1);

}

#[tokio::test]
async fn token_cap_never_starts_a_request_that_would_cross_it() {
    let e = env();
    e.set(reg::AUTO_SUMMARIES_KEY, json!(true));
    e.set(reg::AUTO_MAX_TOKENS_KEY, json!(2200));
    // Sized for the plain line prompt (answer chips' lite-chips line off).
    e.set(reg::CHIPS_ENABLED_KEY, json!(false));
    // t1 is billed 1 000 tokens, t4 1 200 (estimated near 1 200 each); t3 is estimated near 1 700
    // (its long text, cut to 4,000 characters for the newest message, plus the prompt with the
    // owner and the "Action for you" rules): it never fits in what is left today.
    e.fake.set(|req| default_reply(req).map(|(t, _)| (t, usage(if subject_of(req) == "t4" { 1200 } else { 1000 }))));
    let mut last = e.run(NOW).await;
    assert_eq!(last, Outcome::Worked(1), "t1 fits; t3 with it does not");
    for i in 1..5 {
        if !matches!(last, Outcome::Worked(_)) {
            break;
        }
        last = e.run(NOW + i).await;
    }
    assert_eq!(last, Outcome::CapReached);
    let sent: Vec<String> = e.fake.sent.lock().iter().map(subject_of).collect();
    assert!(!sent.contains(&"t3".to_string()), "{sent:?}");
    assert_eq!(e.auto.status(NOW + 5).state, "cap-reached");
}

#[tokio::test]
async fn backs_off_on_429_and_5xx_and_pauses_on_key_errors() {
    let e = env();
    e.set(reg::AUTO_SUMMARIES_KEY, json!(true));
    e.fake.set(|_| Err(StreamError { code: "rate-limited".into(), message: "slow down".into(), retry_after: Some(7), usage: None }));
    assert_eq!(e.run(NOW).await, Outcome::Backoff(NOW + 7));
    assert_eq!(e.fake.count(), 2);
    assert_eq!(e.run(NOW + 3).await, Outcome::Backoff(NOW + 7));
    assert_eq!(e.fake.count(), 2, "nothing is sent while backing off");
    let st = e.auto.status(NOW + 3);
    assert_eq!((st.state.as_str(), st.resume_at, st.detail.as_deref()), ("backoff", Some(NOW + 7), Some("slow down")));

    // 5xx without retry-after: exponential (30 s, then 60 s).
    e.fake.set(|_| Err(StreamError::new("provider-error", "boom")));
    assert_eq!(e.run(NOW + 8).await, Outcome::Backoff(NOW + 8 + 60), "second failure in a row");
    e.fake.set(default_reply);
    assert_eq!(e.run(NOW + 8 + 60).await, Outcome::Worked(2), "the same threads are retried");
    assert_eq!(e.auto.state.lock().failures, 0);

    // A rejected key pauses for hours; a settings change (nudge) clears it.
    e.mail.push_message("t1", "One more.");
    e.fake.set(|_| Err(StreamError::new("invalid-key", "bad key")));
    let t = NOW + 200;
    assert_eq!(e.run(t).await, Outcome::Backoff(t + BLOCKED_SECS));
    e.auto.nudge(true);
    e.fake.set(default_reply);
    assert!(matches!(e.run(t + 1).await, Outcome::Worked(_)));

    // A refused thread is not retried until it changes.
    e.mail.push_message("t4", "Again.");
    e.fake.set(|_| Err(StreamError::new("refusal", "declined")));
    let before = e.fake.count();
    assert!(matches!(e.run(t + 2).await, Outcome::Worked(_)));
    assert_eq!(e.run(t + 3).await, Outcome::Idle);
    assert_eq!(e.fake.count(), before + 1);
}

#[tokio::test]
async fn pauses_on_low_battery() {
    let e = env();
    e.set(reg::AUTO_SUMMARIES_KEY, json!(true));
    e.battery_low.store(true, Ordering::SeqCst);
    assert_eq!(e.run(NOW).await, Outcome::PausedBattery);
    assert_eq!(e.fake.count(), 0);
    e.set(reg::AUTO_PAUSE_BATTERY_KEY, json!(false));
    assert_eq!(e.run(NOW).await, Outcome::Worked(2));
}

#[tokio::test]
async fn classification_structured_validated_cached_and_invalidated() {
    let e = env();
    e.set(reg::AI_CATEGORIES_KEY, cats());
    e.set(reg::AUTO_CATEGORIZE_KEY, json!(true));
    // t1 → receipts, t2 → an unknown id, t3 → not JSON, t4 → recruiting.
    e.fake.set(|req| {
        let text = match subject_of(req).as_str() {
            "t1" => r#"{"category": "receipts"}"#,
            "t2" => r#"{"category": "lunch"}"#,
            "t3" => "receipts, I think",
            _ => "```json\n{\"category\":\"recruiting\"}\n```",
        };
        Ok((text.into(), usage(200)))
    });
    for i in 0..2 {
        assert_eq!(e.run(NOW + i).await, Outcome::Worked(2));
    }
    assert_eq!(e.run(NOW + 5).await, Outcome::Idle);
    assert_eq!(e.fake.count(), 4, "no summaries: that feature is off");
    let want: HashMap<String, String> =
        [("t1", "receipts"), ("t2", "none"), ("t3", "none"), ("t4", "recruiting")].into_iter().map(|(a, b)| (a.into(), b.into())).collect();
    assert_eq!(e.auto.labels(), want);
    assert_eq!(e.sink.labels.lock().last().unwrap(), &want, "the split engine gets every classification");

    // Structured output with the known ids as an enum.
    let req = e.fake.sent.lock()[0].clone();
    let rf = &req.body["response_format"];
    assert_eq!(rf["type"], "json_schema");
    assert_eq!(rf["json_schema"]["schema"]["properties"]["category"]["enum"], json!(["receipts", "recruiting", "none"]));
    assert!(req.body["messages"][0]["content"].as_str().unwrap().contains("receipts: Receipts — Invoices"));

    // Restart: labels come from the cache, nothing is sent.
    let auto2 = e.restart();
    e.sink.labels.lock().clear();
    auto2.prime();
    assert_eq!(e.sink.labels.lock().clone(), vec![want.clone()], "launch: cached labels reach the splits at once");
    assert_eq!(auto2.run_once(e.mail.as_ref(), NOW + 6).await, Outcome::Idle);
    assert_eq!(auto2.labels(), want);
    assert_eq!(e.fake.count(), 4);

    // Recruiting's description changes: its thread and the "none" answers are asked again;
    // the receipts answer stands.
    e.set(
        reg::AI_CATEGORIES_KEY,
        json!([
            {"id": "receipts", "name": "Receipts", "description": "Invoices, receipts and order confirmations"},
            {"id": "recruiting", "name": "Recruiting", "description": "Hiring: candidates and offers"}
        ]),
    );
    e.fake.set(|_| Ok((r#"{"category":"recruiting"}"#.into(), usage(200))));
    // The editor saves field by field: nothing is re-classified until the edits settle, and
    // the stale answers have already left the splits.
    assert_eq!(e.run(NOW + 7).await, Outcome::Idle);
    assert_eq!(e.run(NOW + 7 + CATEGORY_SETTLE_SECS - 1).await, Outcome::Idle);
    assert_eq!(e.fake.count(), 4, "nothing is sent while the category edits settle");
    assert_eq!(e.auto.labels(), [("t1".to_string(), "receipts".to_string())].into_iter().collect());
    let t = NOW + 7 + CATEGORY_SETTLE_SECS;
    assert_eq!(e.run(t).await, Outcome::Worked(2));
    assert_eq!(e.run(t + 1).await, Outcome::Worked(1));
    assert_eq!(e.run(t + 2).await, Outcome::Idle);
    let asked: Vec<String> = e.fake.sent.lock()[4..].iter().map(subject_of).collect();
    assert_eq!(asked, ["t2", "t3", "t4"]);
    assert_eq!(e.auto.labels()["t1"], "receipts");
    assert_eq!(e.auto.labels()["t2"], "recruiting");

    // Removing a category: its threads are classified again.
    e.set(reg::AI_CATEGORIES_KEY, json!([{"id": "receipts", "name": "Receipts", "description": "Invoices, receipts and order confirmations"}]));
    e.fake.set(|_| Ok((r#"{"category":"none"}"#.into(), usage(200))));
    let before = e.fake.count();
    let t = t + 3;
    assert_eq!(e.run(t).await, Outcome::Idle, "settling again");
    while matches!(e.run(t + CATEGORY_SETTLE_SECS).await, Outcome::Worked(_)) {}
    assert_eq!(e.fake.count() - before, 3, "t2, t3, t4 (were recruiting)");
    assert_eq!(e.auto.labels()["t1"], "receipts");
    assert_eq!(e.auto.labels()["t4"], "none");

    // Categorize off: the splits get no labels (AI rules match nothing, threads fall through).
    e.set(reg::AUTO_CATEGORIZE_KEY, json!(false));
    assert_eq!(e.run(t + CATEGORY_SETTLE_SECS + 1).await, Outcome::Off);
    assert!(e.sink.labels.lock().last().unwrap().is_empty());
}

#[tokio::test]
async fn a_draft_does_not_hide_or_redo_the_summary() {
    let e = env();
    e.set(reg::AUTO_SUMMARIES_KEY, json!(true));
    while matches!(e.run(NOW).await, Outcome::Worked(_)) {}
    let sent = e.fake.count();
    assert_eq!(e.auto.summaries_for(&["t1".into()])["t1"].message_count, 5);
    e.sink.summaries.lock().clear();

    // The user starts a reply: the row now counts 6 messages, but the mail is the same.
    {
        let mut g = e.mail.threads.lock();
        let t1 = g.iter_mut().find(|t| t.id == "t1").unwrap();
        let mut d = msg("t1-draft", "a1", "Sure, Friday", 1_700_009_000);
        d.draft = true;
        t1.messages.push(d);
    }
    assert_eq!(e.run(NOW + 1).await, Outcome::Idle);
    assert_eq!(e.fake.count(), sent, "a draft is not new mail: nothing is sent");
    let s = e.auto.summaries_for(&["t1".into()]);
    assert_eq!((s["t1"].message_count, s["t1"].text.as_str()), (6, "Ana asks about t1."), "the line follows the row's count");
    assert_eq!(e.sink.summaries.lock().clone(), ["t1"], "the UI is told to re-read it");

    // The draft is discarded: back to 5, still no request.
    e.mail.threads.lock().iter_mut().find(|t| t.id == "t1").unwrap().messages.pop();
    assert_eq!(e.run(NOW + 2).await, Outcome::Idle);
    assert_eq!(e.fake.count(), sent);
    assert_eq!(e.auto.summaries_for(&["t1".into()])["t1"].message_count, 5);
}

#[tokio::test]
async fn repeated_rejections_pause_the_queue() {
    let e = env();
    for i in 0..6 {
        e.mail.add(thread(&format!("x{i}"), "a1", 4, "More mail."));
    }
    e.set(reg::AI_CATEGORIES_KEY, cats());
    e.set(reg::AUTO_CATEGORIZE_KEY, json!(true));
    // A model that turns down every structured-output request.
    e.fake.set(|_| Err(StreamError::new("bad-request", "response_format is not supported")));
    assert_eq!(e.run(NOW).await, Outcome::Worked(2));
    let out = e.run(NOW + 1).await;
    assert_eq!(out, Outcome::Backoff(NOW + 1 + BLOCKED_SECS), "4 rejections in a row: paused, not one request a thread");
    assert_eq!(e.fake.count(), 4);
    assert_eq!(e.run(NOW + 60).await, Outcome::Backoff(NOW + 1 + BLOCKED_SECS));
    assert_eq!(e.fake.count(), 4);
    let st = e.auto.status(NOW + 60);
    assert_eq!((st.state.as_str(), st.detail.as_deref()), ("backoff", Some("response_format is not supported")));
    // A success in between resets the count.
    e.auto.nudge(true);
    e.fake.set(default_reply);
    assert_eq!(e.run(NOW + 61).await, Outcome::Worked(2));
    assert_eq!(e.auto.state.lock().rejects, 0);
}

#[tokio::test]
async fn offline_attempts_do_not_use_the_request_cap() {
    let e = env();
    e.set(reg::AUTO_SUMMARIES_KEY, json!(true));
    e.fake.set(|_| Err(StreamError::new("network", "Could not reach OpenRouter")));
    assert_eq!(e.run(NOW).await, Outcome::Backoff(NOW + 30));
    assert_eq!(e.auto.status(NOW).usage.requests, 0, "the requests never left the Mac");
    // A timeout may have been worked on: it counts, with its estimated tokens.
    e.fake.set(|_| Err(StreamError::new("timeout", "too slow")));
    assert!(matches!(e.run(NOW + 30).await, Outcome::Backoff(_)));
    let u = e.auto.status(NOW + 30).usage;
    assert_eq!(u.requests, 2);
    assert!(u.tokens > 0);
}

/// ACC-6 with the queue: an account removed while its request is out gets no cache row and
/// no event, and nothing more is read or sent for it.
#[tokio::test]
async fn a_reply_for_a_removed_account_is_not_stored() {
    let e = env();
    e.set(reg::AUTO_SUMMARIES_KEY, json!(true));
    let mail = e.mail.clone();
    e.fake.set(move |req| {
        // The removal lands while the first two requests (t1 of a1, t3 of a2) are in flight.
        mail.removed.lock().insert("a1".into());
        default_reply(req)
    });
    assert_eq!(e.run(NOW).await, Outcome::Worked(2));
    let db = e.ai.appdb().unwrap();
    assert_eq!(db.ai_cache_get("t1", KIND_LINE, "openrouter", "test/model").unwrap(), None, "nothing stored for the removed account");
    assert!(db.ai_cache_get("t3", KIND_LINE, "openrouter", "test/model").unwrap().is_some());
    assert_eq!(*e.sink.summaries.lock(), vec!["t3".to_string()]);
    assert_eq!(e.auto.usage(&db, NOW).requests, 2, "the request was made, so it counts");
    // Its other threads (t4) are not sent afterwards.
    assert_eq!(e.run(NOW + 1).await, Outcome::Idle);
    assert_eq!(e.fake.count(), 2);
    assert_eq!(db.ai_cache_thread_ids().unwrap(), vec!["t3".to_string()]);
}

/// The engine stores a message before its body. The queue waits for the body of a thread's
/// newest message (bounded) instead of summarising or classifying its snippet.
#[tokio::test]
async fn waits_for_the_body_of_the_newest_message() {
    let e = env();
    e.set(reg::AUTO_SUMMARIES_KEY, json!(true));
    e.set(reg::AI_CATEGORIES_KEY, cats());
    let no_body = |on: bool| {
        let mut g = e.mail.threads.lock();
        let m = g.iter_mut().find(|t| t.id == "t1").unwrap().messages.last_mut().unwrap();
        m.snippet = "Only the snippet so far".into();
        m.body_html = if on { None } else { Some("<p>The whole message, at last.</p>".into()) };
    };
    no_body(true);
    // t1 waits; the others go ahead.
    assert_eq!(e.run(NOW).await, Outcome::Worked(2));
    let subjects: Vec<String> = e.fake.sent.lock().iter().map(subject_of).collect();
    assert_eq!(subjects, ["t3", "t4"]);
    // Not read again before the re-check is due, body or not.
    no_body(false);
    assert_eq!(e.run(NOW + BODY_RECHECK_SECS - 1).await, Outcome::Idle);
    assert_eq!(e.fake.count(), 2);
    assert_eq!(e.auto.body_recheck_left(NOW + BODY_RECHECK_SECS - 1), Some(1));
    // The body is there: summarised from the mail, not the snippet.
    assert_eq!(e.run(NOW + BODY_RECHECK_SECS).await, Outcome::Worked(1));
    let sent = e.fake.sent.lock()[2].clone();
    assert_eq!(subject_of(&sent), "t1");
    assert!(user_text(&sent).contains("The whole message, at last."));
    assert!(!user_text(&sent).contains("Only the snippet so far"));
    assert_eq!(e.auto.body_recheck_left(NOW + BODY_RECHECK_SECS), None);

    // Classification waits the same way, and a body that never comes (outside the ACC-7 body
    // window) does not hold a thread back for ever: after the wait the snippet is used.
    let e = env();
    e.set(reg::AUTO_CATEGORIZE_KEY, json!(true));
    e.set(reg::AI_CATEGORIES_KEY, cats());
    e.fake.set(|_| Ok((r#"{"category":"none"}"#.into(), usage(50))));
    {
        let mut g = e.mail.threads.lock();
        g.truncate(1);
        let m = g[0].messages.last_mut().unwrap();
        m.snippet = "Only the snippet so far".into();
        m.body_html = None;
    }
    assert_eq!(e.run(NOW).await, Outcome::Idle);
    assert_eq!(e.run(NOW + BODY_WAIT_SECS - 1).await, Outcome::Idle);
    assert_eq!(e.fake.count(), 0);
    assert_eq!(e.run(NOW + BODY_WAIT_SECS + BODY_RECHECK_SECS).await, Outcome::Worked(1));
    assert!(user_text(&e.fake.sent.lock()[0]).contains("Only the snippet so far"));
    // A newer message without a body starts a new wait.
    e.set(reg::AUTO_SUMMARIES_KEY, json!(true));
    e.mail.push_message("t1", "later");
    e.mail.threads.lock()[0].messages.last_mut().unwrap().body_html = None;
    assert_eq!(e.run(NOW + BODY_WAIT_SECS + BODY_RECHECK_SECS + 1).await, Outcome::Idle);
    assert_eq!(e.fake.count(), 1);
}

/// AI-5 with ACC-9 / a new sign-in: the background features were switched on for the
/// mailboxes that existed then, so an account added later starts with AI off.
#[tokio::test]
async fn an_account_added_while_automatic_ai_is_on_starts_with_ai_off() {
    let e = env();
    // Both features off: a new account is like any other (AI only runs when asked).
    assert!(!e.ai.account_added("early").unwrap());
    assert!(e.ai.account_enabled("early").unwrap());

    e.set(reg::AUTO_SUMMARIES_KEY, json!(true));
    assert!(e.ai.account_added("a3").unwrap());
    assert!(!e.ai.account_enabled("a3").unwrap());
    // Accounts that were there keep their position, set or not.
    assert!(e.ai.account_enabled("a1").unwrap() && e.ai.account_enabled("a2").unwrap());
    e.ai.settings_set(AiSettingsInput { account_enabled: Some([("a2".into(), true)].into()), ..Default::default() }).unwrap();
    assert!(!e.ai.account_added("a2").unwrap(), "a re-added position is kept");
    assert!(e.ai.account_enabled("a2").unwrap());

    // Nothing of the new account is sent, however new its mail is.
    e.mail.threads.lock().insert(0, thread("t0", "a3", 6, "Mail of the mailbox added later."));
    assert_eq!(e.run(NOW).await, Outcome::Worked(2));
    assert_eq!(e.run(NOW + 1).await, Outcome::Worked(1));
    assert_eq!(e.run(NOW + 2).await, Outcome::Idle);
    let subjects: Vec<String> = e.fake.sent.lock().iter().map(subject_of).collect();
    assert_eq!(subjects, ["t1", "t3", "t4"]);
    // Until the user switches it on.
    e.ai.settings_set(AiSettingsInput { account_enabled: Some([("a3".into(), true)].into()), ..Default::default() }).unwrap();
    assert_eq!(e.run(NOW + 3).await, Outcome::Worked(1));
    assert_eq!(subject_of(&e.fake.sent.lock()[3]), "t0");

    // The category switch alone counts as "on" too.
    let e = env();
    e.set(reg::AUTO_CATEGORIZE_KEY, json!(true));
    assert!(e.ai.account_added("a3").unwrap());
    assert!(!e.ai.account_enabled("a3").unwrap());
}

#[test]
fn claude_api_request_carries_effort_and_json_schema() {
    let dir = tempfile::tempdir().unwrap();
    let ai = Arc::new(AiService::new("http://127.0.0.1:9", dir.path().join("p.db"), Box::new(MemKeys::default())));
    ai.set_key(Provider::Anthropic, Some("sk-ant-test-0123456789".into())).unwrap();
    ai.settings_set(AiSettingsInput { provider: Some(Provider::Anthropic), ..Default::default() }).unwrap();
    let fake = Fake::new();
    let auto = AutoAi::new(ai.clone(), fake.transport(), Arc::new(|| false), Arc::new(Sink::default()));
    let cs: Vec<AiCategory> = serde_json::from_value(cats()).unwrap();
    let t = thread("t1", "a1", 2, "Your order #123 has shipped");
    let p = auto.prepare_category(Provider::Anthropic, "claude-opus-5-5", &t, &cs);
    let req = ai.build(&p, &ai.key(Provider::Anthropic).unwrap().unwrap());
    assert_eq!(req.body["output_config"]["effort"], "low");
    assert_eq!(req.body["output_config"]["format"]["type"], "json_schema");
    assert_eq!(req.body["output_config"]["format"]["schema"]["required"], json!(["category"]));
    assert!(req.body.get("temperature").is_none());
    // The one-line summary: low effort, no schema.
    let p = auto.prepare_line(Provider::Anthropic, "claude-opus-5-5", &t, &Default::default(), true);
    let req = ai.build(&p, &ai.key(Provider::Anthropic).unwrap().unwrap());
    assert_eq!(req.body["output_config"], json!({"effort": "low"}));
    // Answer chips' lite chips (§7.6): the same one request, its system prompt gains the
    // "Chips:" line and nothing else; off, the prompt is exactly the old one.
    let off = auto.prepare_line(Provider::Anthropic, "claude-opus-5-5", &t, &Default::default(), false);
    let (on_sys, off_sys) = (&p.preview.messages[0].content, &off.preview.messages[0].content);
    assert!(on_sys.starts_with(off_sys.as_str()) && on_sys.ends_with(prompts::LINE_CHIPS), "only the lite-chips line is added");
    assert!(!off_sys.contains("Chips:"));
    assert_eq!(p.preview.messages[1], off.preview.messages[1], "the thread sent is the same");
}

#[test]
fn helpers() {
    let cs: Vec<AiCategory> = serde_json::from_value(cats()).unwrap();
    assert_eq!(parse_category(r#"{"category":"Receipts"}"#, &cs), "receipts");
    assert_eq!(parse_category(r#"{"category":"other"}"#, &cs), "none");
    assert_eq!(parse_category("not json", &cs), "none");
    assert_eq!(parse_category(r#"{"cat":"receipts"}"#, &cs), "none");
    assert_eq!(clean_line("  \n- Summary: \"Ana   wants Friday.\"\nmore").as_deref(), Some("Ana wants Friday."));
    assert_eq!(clean_line("   "), None);
    assert!(clean_line(&"word ".repeat(100)).unwrap().chars().count() <= LINE_MAX_CHARS);
    assert!(parse_pmset("Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1)\t18%; discharging; 0:40 remaining"));
    assert!(!parse_pmset("Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1)\t64%; discharging"));
    assert!(!parse_pmset("Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t5%; charging"));
    assert!(!parse_pmset(""));
    assert!(is_long(&thread("x", "a1", 4, "hi")));
    assert!(!is_long(&thread("x", "a1", 3, "hi")));
    assert!(is_long(&thread("x", "a1", 1, &"y".repeat(LONG_MIN_CHARS))));
    // Keys: a description edit moves only that category's key; any edit moves "none".
    let mut cs2 = cs.clone();
    cs2[1].description = "changed".into();
    assert_eq!(category_key(&cs[0]), category_key(&cs2[0]));
    assert_ne!(category_key(&cs[1]), category_key(&cs2[1]));
    assert_ne!(none_key(&cs), none_key(&cs2));
}

#[tokio::test]
async fn each_automatic_feature_uses_its_own_model_and_cache() {
    let e = env();
    e.set(reg::AUTO_SUMMARIES_KEY, json!(true));
    e.set(reg::AI_CATEGORIES_KEY, cats());
    e.set(reg::AUTO_CATEGORIZE_KEY, json!(true));
    let jobs = |pairs: &[(&str, &str)]| {
        let m = pairs.iter().map(|(j, m)| (j.to_string(), m.to_string())).collect();
        e.ai.settings_set(AiSettingsInput { job_models: Some(m), ..Default::default() }).unwrap();
    };
    jobs(&[("auto-summary", "fast/summary"), ("auto-category", "fast/category")]);
    while matches!(e.run(NOW).await, Outcome::Worked(_)) {}
    let sent = e.fake.sent.lock().clone();
    assert!(!sent.is_empty());
    for r in &sent {
        let structured = r.body.get("response_format").is_some();
        assert_eq!(r.body["model"], if structured { "fast/category" } else { "fast/summary" });
    }
    assert_eq!(e.auto.summaries_for(&["t1".into()])["t1"].text, "Ana asks about t1.");
    let st = e.auto.status(NOW);
    assert_eq!(st.model.as_deref(), Some("fast/summary"));
    // Spend logs each request under its feature and its own model.
    let spend = e.ai.spend(0, 0).unwrap();
    let by_model: Vec<&str> = spend.by_model.iter().map(|r| r.key.as_str()).collect();
    assert!(by_model.contains(&"fast/summary") && by_model.contains(&"fast/category"), "{by_model:?}");

    // A new summary model: the old lines are not served as its own, and the threads are
    // summarised again; the categories (their model unchanged) stay and are not re-asked.
    let n = e.fake.count();
    jobs(&[("auto-summary", "other/summary")]);
    assert!(e.auto.summaries_for(&["t1".into()]).is_empty());
    let labels = e.auto.labels();
    while matches!(e.run(NOW + 1).await, Outcome::Worked(_)) {}
    let again = e.fake.sent.lock()[n..].to_vec();
    assert!(!again.is_empty());
    assert!(again.iter().all(|r| r.body["model"] == "other/summary" && r.body.get("response_format").is_none()));
    assert_eq!(e.auto.labels(), labels);
    assert_eq!(e.auto.summaries_for(&["t1".into()])["t1"].text, "Ana asks about t1.");

    // A new category model: classifications come from its own cache (empty), so re-asked.
    let n = e.fake.count();
    jobs(&[("auto-category", "other/category")]);
    while matches!(e.run(NOW + 2).await, Outcome::Worked(_)) {}
    let again = e.fake.sent.lock()[n..].to_vec();
    assert!(!again.is_empty() && again.iter().all(|r| r.body["model"] == "other/category"));

    // Reset: both follow the default model.
    jobs(&[("auto-summary", ""), ("auto-category", "")]);
    assert_eq!(e.auto.status(NOW).model.as_deref(), Some("test/model"));
}

#[tokio::test]
async fn a_feature_model_without_a_default_runs_only_that_feature() {
    let e = env();
    e.ai.settings_set(AiSettingsInput { default_model: Some(String::new()), ..Default::default() }).unwrap();
    e.set(reg::AUTO_SUMMARIES_KEY, json!(true));
    e.set(reg::AI_CATEGORIES_KEY, cats());
    e.set(reg::AUTO_CATEGORIZE_KEY, json!(true));
    assert_eq!(e.run(NOW).await, Outcome::NoModel);
    e.ai.settings_set(AiSettingsInput { job_models: Some([("auto-summary".to_string(), "fast/summary".to_string())].into()), ..Default::default() }).unwrap();
    while matches!(e.run(NOW).await, Outcome::Worked(_)) {}
    let sent = e.fake.sent.lock().clone();
    assert_eq!(sent.len(), 3, "the three long threads; nothing classified without a model");
    assert!(sent.iter().all(|r| r.body["model"] == "fast/summary" && r.body.get("response_format").is_none()));
}

#[tokio::test]
async fn a_model_only_for_the_feature_that_is_off_is_no_model() {
    let e = env();
    e.ai.settings_set(AiSettingsInput { default_model: Some(String::new()), ..Default::default() }).unwrap();
    let only = |job: &str| {
        let m = [("auto-summary", ""), ("auto-category", "")]
            .iter()
            .map(|(j, _)| (j.to_string(), if *j == job { "fast/model".to_string() } else { String::new() }))
            .collect();
        e.ai.settings_set(AiSettingsInput { job_models: Some(m), ..Default::default() }).unwrap();
    };
    // Summaries on, a model only for categories (off): nothing could run, so no-model.
    e.set(reg::AUTO_SUMMARIES_KEY, json!(true));
    only("auto-category");
    assert_eq!(e.run(NOW).await, Outcome::NoModel);
    let st = e.auto.status(NOW);
    assert_eq!((st.state.as_str(), st.model.as_deref()), ("no-model", None));
    // The mirror: categories on, a model only for summaries (off).
    e.set(reg::AUTO_SUMMARIES_KEY, json!(false));
    e.set(reg::AI_CATEGORIES_KEY, cats());
    e.set(reg::AUTO_CATEGORIZE_KEY, json!(true));
    only("auto-summary");
    assert_eq!(e.run(NOW).await, Outcome::NoModel);
    let st = e.auto.status(NOW);
    assert_eq!((st.state.as_str(), st.model.as_deref()), ("no-model", None));
    assert_eq!(e.fake.count(), 0);
    // The categories get a model: they run, and it is the model shown.
    only("auto-category");
    assert!(matches!(e.run(NOW).await, Outcome::Worked(_)));
    assert_eq!(e.auto.status(NOW).model.as_deref(), Some("fast/model"));
}

// ------------------------------------------------------------------ "Action for you" (owner request, 4 Dec 2026)

#[tokio::test]
async fn one_line_summaries_carry_the_action_verdict_and_legacy_lines_stay() {
    let e = env();
    e.set(reg::AUTO_SUMMARIES_KEY, json!(true));
    e.fake.set(|req| {
        let text = match subject_of(req).as_str() {
            "t1" => "Ana asks you to move the review to Friday.\n**Action for you:** Yes",
            "t3" => "The report is in; the team waits on your sign-off.\nAction for you: Waiting on you — sign-off",
            _ => "Budget numbers shared with the team.\nAction for you: None",
        };
        Ok((text.into(), usage(400)))
    });
    assert_eq!(e.run(NOW).await, Outcome::Worked(2));
    // The owner and the rules are in the prompt; the verdict goes on a second line.
    let sent = e.fake.sent.lock()[0].body.to_string();
    assert!(sent.contains("me@example.com") && sent.contains("Action for you: Waiting on you") && sent.contains("second line"), "{sent}");
    assert_eq!(e.run(NOW + 1).await, Outcome::Worked(1));
    let got = e.auto.summaries_for(&["t1".into(), "t3".into(), "t4".into()]);
    let a = |id: &str| got[id].action.clone().map(|a| (a.action, a.detail));
    assert_eq!(got["t1"].text, "Ana asks you to move the review to Friday.", "the verdict is not part of the line");
    assert_eq!(a("t1"), Some((AiActionKind::Yes, String::new())));
    assert_eq!(a("t3"), Some((AiActionKind::Waiting, String::new())), "no detail for a one-liner");
    assert_eq!(a("t4"), Some((AiActionKind::None, String::new())));

    // A line stored before "Action for you" (no verdict) is served as is and not redone.
    let db = e.ai.appdb().unwrap();
    db.write(|tx| Ok(tx.execute("UPDATE ai_cache SET action=NULL WHERE thread_id='t1'", [])?)).unwrap();
    let auto2 = e.restart();
    assert_eq!(auto2.run_once(e.mail.as_ref(), NOW + 2).await, Outcome::Idle);
    assert_eq!(e.fake.count(), 3);
    let got = auto2.summaries_for(&["t1".into()]);
    assert_eq!((got["t1"].text.as_str(), got["t1"].action.clone()), ("Ana asks you to move the review to Friday.", None));
}

#[tokio::test]
async fn one_line_verdicts_on_the_same_line_or_first_are_read() {
    let e = env();
    e.set(reg::AUTO_SUMMARIES_KEY, json!(true));
    e.fake.set(|req| {
        let text = match subject_of(req).as_str() {
            // On one line with the sentence.
            "t1" => "Ravi asks for the PO approval. Action for you: Yes",
            // The verdict first, the sentence after it.
            "t3" => "Action for you: Waiting on you\nThe team waits on your sign-off.",
            _ => "Budget numbers shared.\nAction for you: None",
        };
        Ok((text.into(), usage(400)))
    });
    assert_eq!(e.run(NOW).await, Outcome::Worked(2));
    assert_eq!(e.run(NOW + 1).await, Outcome::Worked(1));
    let got = e.auto.summaries_for(&["t1".into(), "t3".into()]);
    assert_eq!(got["t1"].text, "Ravi asks for the PO approval.");
    assert_eq!(got["t1"].action.clone().map(|a| a.action), Some(AiActionKind::Yes));
    assert_eq!(got["t3"].text, "The team waits on your sign-off.");
    assert_eq!(got["t3"].action.clone().map(|a| a.action), Some(AiActionKind::Waiting));
}

#[tokio::test]
async fn a_one_liner_cut_at_its_limit_before_the_verdict_is_not_stored() {
    let e = env();
    e.set(reg::AUTO_SUMMARIES_KEY, json!(true));
    e.fake.set(|req| {
        if req.body.get("response_format").is_some() || req.body["output_config"].get("format").is_some() {
            return default_reply(req);
        }
        let max = req.body["max_tokens"].as_u64().unwrap();
        match subject_of(req).as_str() {
            // Used the whole budget and no verdict: cut short.
            "t1" => Ok(("बजेट बैठक भोलि बिहान १० बजे छ र सबैलाई".into(), Some(AiUsage { prompt_tokens: 300, completion_tokens: max, total_tokens: 300 + max, ..Default::default() }))),
            // No verdict but well under the budget: the model left it out; kept as is.
            _ => Ok(("Budget numbers shared.".into(), usage(400))),
        }
    });
    assert_eq!(e.run(NOW).await, Outcome::Worked(2));
    assert_eq!(e.run(NOW + 1).await, Outcome::Worked(1));
    assert_eq!(e.run(NOW + 2).await, Outcome::Idle, "not retried in the same session");
    let got = e.auto.summaries_for(&["t1".into(), "t3".into()]);
    assert!(!got.contains_key("t1"), "cut before the verdict: not stored");
    assert_eq!((got["t3"].text.as_str(), got["t3"].action.clone()), ("Budget numbers shared.", None));
}

#[tokio::test]
async fn lite_chips_ride_on_the_line_with_no_extra_request() {
    let e = env();
    e.set(reg::AUTO_SUMMARIES_KEY, json!(true));
    e.fake.set(|req| {
        let text = user_text(req);
        if !text.contains("Subject t1") {
            return default_reply(req);
        }
        Ok((
            "Ana asks to move the review to Friday.\nAction for you: Yes\nChips: [{\"l\":\"Confirm Friday review\",\"i\":\"confirm\",\"g\":\"Agrees to Friday.\",\"m\":\"reply\",\"q\":false},{\"l\":\"Propose Monday instead\",\"i\":\"propose_time\",\"g\":\"Asks for Monday.\",\"m\":\"reply\",\"q\":true},{\"l\":\"OK\",\"i\":\"ack\",\"g\":\"x\",\"m\":\"reply\",\"q\":false}]".into(),
            usage(500),
        ))
    });
    assert_eq!(e.run(NOW).await, Outcome::Worked(2));
    assert_eq!(e.fake.count(), 2, "one request per thread, as before");
    let db = e.ai.appdb().unwrap();
    let (row, meta) = db.ai_cache_latest_meta("t1", KIND_LINE).unwrap().unwrap();
    assert_eq!(row.text, "Ana asks to move the review to Friday.", "the Chips line is not part of the sentence");
    assert_eq!(row.action.unwrap().action, AiActionKind::Yes);
    let v: Value = serde_json::from_str(&meta.unwrap()).unwrap();
    let labels: Vec<&str> = v["lite"]["set"]["chips"].as_array().unwrap().iter().map(|c| c["label"].as_str().unwrap()).collect();
    assert_eq!(labels.len(), 2, "the bare OK is dropped: {labels:?}");
    assert!(labels.contains(&"Confirm Friday review") && labels.contains(&"Propose Monday instead"));
    assert_eq!(v["lite"]["set"]["source"], "lite");
    // The open path shows them (lite: no prepared drafts).
    let t = e.mail.thread("t1").unwrap().unwrap();
    let set = e.ai.chips_of(&t, e.mail.as_ref()).unwrap();
    assert!(set.current && set.chips.iter().all(|c| c.prepared.is_none()));
    // A line with no Chips line stores no lite chips.
    let (_, meta3) = db.ai_cache_latest_meta("t3", KIND_LINE).unwrap().unwrap();
    assert_eq!(meta3, None);
}

#[tokio::test]
async fn answer_chips_auto_is_opt_in_and_capped_per_day() {
    // Answer chips' own calls go to a fake provider (the queue's line calls to the transport).
    let chips_fake = crate::ai::reply::tests::fake(crate::ai::reply::tests::default_router(crate::ai::reply::tests::DRAFT_OK, crate::ai::reply::tests::JUDGE_OK)).await;
    let e = env_at(&chips_fake.base);
    e.set(reg::AUTO_SUMMARIES_KEY, json!(true));
    e.auto.set_mail(e.mail.clone());
    e.fake.set(|req| {
        let text = user_text(req);
        let id = text.split("Subject ").nth(1).and_then(|s| s.split_whitespace().next()).unwrap_or("?").to_string();
        Ok((format!("Ana asks about {id}.\nAction for you: Yes"), usage(500)))
    });
    let db = e.ai.appdb().unwrap();
    let used = || db.reply_state_get(&chips_quota_key(NOW)).unwrap();
    // Off by default: lines only, no chips call.
    assert_eq!(e.run(NOW).await, Outcome::Worked(2));
    assert_eq!(used(), None);
    // On, one a day: the first thread that needs him gets one, the rest wait for tomorrow.
    e.set(reg::CHIPS_AUTO_KEY, json!(true));
    e.set(reg::CHIPS_AUTO_PER_DAY_KEY, json!(1));
    e.mail.push_message("t1", "Can you approve the new budget?");
    e.mail.push_message("t4", "And the travel request?");
    let _ = e.run(NOW + 10).await;
    assert_eq!(used().as_deref(), Some("1"), "capped at ai.chips.autoPerDay");
    let _ = e.run(NOW + 20).await;
    assert_eq!(used().as_deref(), Some("1"));
    // A request that fails gives its place back; one that is refused never takes one.
    let f = env();
    f.set(reg::AUTO_SUMMARIES_KEY, json!(true));
    f.set(reg::CHIPS_AUTO_KEY, json!(true));
    f.set(reg::CHIPS_AUTO_PER_DAY_KEY, json!(5));
    f.auto.set_mail(f.mail.clone());
    f.fake.set(|_| Ok(("Ana asks.\nAction for you: Yes".to_string(), usage(500))));
    let fdb = f.ai.appdb().unwrap();
    let k = chips_quota_key(NOW);
    let _ = f.run(NOW).await;
    let t0 = std::time::Instant::now();
    while fdb.reply_state_get(&k).unwrap().as_deref().is_some_and(|v| v != "0") && t0.elapsed() < Duration::from_secs(5) {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(fdb.reply_state_get(&k).unwrap().as_deref(), Some("0"), "the provider was unreachable: no place used");
    f.ai.chips_settings_set(&crate::types::AiChipsSettingsInput { enabled: Some(false), ..Default::default() }).unwrap();
    f.mail.push_message("t1", "Another one?");
    let _ = f.run(NOW + 10).await;
    assert_eq!(fdb.reply_state_get(&k).unwrap().as_deref(), Some("0"), "chips off: nothing counted");
}
