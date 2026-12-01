//! Service-level tests: settings, per-account gate, preview/send equality, and end-to-end
//! streaming against a mock OpenRouter (tokio TcpListener).

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use parking_lot::Mutex;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::mpsc;

use super::*;
use crate::types::*;

const KEY: &str = "sk-or-v1-test-0123456789-SECRETKEY";

#[derive(Default)]
struct MemKeys(Mutex<Option<String>>);

impl KeyStore for MemKeys {
    fn get(&self) -> anyhow::Result<Option<String>> {
        Ok(self.0.lock().clone())
    }
    fn set(&self, key: &str) -> anyhow::Result<()> {
        *self.0.lock() = Some(key.into());
        Ok(())
    }
    fn delete(&self) -> anyhow::Result<()> {
        *self.0.lock() = None;
        Ok(())
    }
}

struct MemMail {
    threads: HashMap<String, ThreadDetail>,
}

impl MailSource for MemMail {
    fn thread(&self, id: &str) -> anyhow::Result<Option<ThreadDetail>> {
        Ok(self.threads.get(id).cloned())
    }
    fn account(&self, id: &str) -> Option<(String, String)> {
        match id {
            "a1" => Some(("dana@example.com".into(), "Dana Smith".into())),
            "a2" => Some(("ops@example.com".into(), "".into())),
            _ => None,
        }
    }
    fn account_ids(&self) -> Vec<String> {
        vec!["a1".into(), "a2".into()]
    }
    fn voice_samples(&self, _: &str, _: &str, n: usize, _: usize) -> anyhow::Result<Vec<String>> {
        Ok(vec!["Cheers, talk soon. Dana".to_string(); n.min(3)])
    }
}

fn mail() -> MemMail {
    let msg = |id: &str, acct: &str, from: &str, html: &str| MessageView {
        id: id.into(),
        account_id: acct.into(),
        from: vec![Participant { name: Some(from.into()), email: format!("{}@example.com", from.to_lowercase()) }],
        to: vec![],
        cc: vec![],
        date: 1_700_000_000,
        unread: false,
        starred: false,
        draft: false,
        snippet: String::new(),
        body_html: Some(html.into()),
        has_remote_content: false,
        files: vec![],
        reading: Default::default(),
    };
    let mut threads = HashMap::new();
    threads.insert(
        "t1".into(),
        ThreadDetail {
            id: "t1".into(),
            account_id: "a1".into(),
            subject: "Lunch".into(),
            messages: vec![msg("m1", "a1", "Bob", "<p>Lunch on Friday?</p>")],
        },
    );
    threads.insert(
        "t2".into(),
        ThreadDetail { id: "t2".into(), account_id: "a2".into(), subject: "Ops".into(), messages: vec![msg("m2", "a2", "Eve", "<p>x</p>")] },
    );
    MemMail { threads }
}

struct Svc {
    ai: Arc<AiService>,
    _dir: tempfile::TempDir,
}

fn svc(base_url: &str) -> Svc {
    let dir = tempfile::tempdir().unwrap();
    let ai = Arc::new(AiService::new(base_url, dir.path().join("peregrine.db"), Box::new(MemKeys::default())));
    Svc { ai, _dir: dir }
}

fn configured(base_url: &str) -> Svc {
    let s = svc(base_url);
    s.ai.set_key(Some(KEY.into())).unwrap();
    s.ai.settings_set(AiSettingsInput { default_model: Some("test/model".into()), account_enabled: None }).unwrap();
    s
}

#[derive(Debug, Clone, PartialEq)]
enum Ev {
    Chunk(String),
    Done(String, Option<AiUsage>),
    Error(String, String),
}

struct ChanSink(mpsc::UnboundedSender<(String, Ev)>);

impl AiSink for ChanSink {
    fn chunk(&self, e: AiChunkEvent) {
        let _ = self.0.send((e.request_id, Ev::Chunk(e.delta)));
    }
    fn done(&self, e: AiDoneEvent) {
        let _ = self.0.send((e.request_id, Ev::Done(e.text, e.usage)));
    }
    fn error(&self, e: AiErrorEvent) {
        let _ = self.0.send((e.request_id, Ev::Error(e.code, e.message)));
    }
}

/// Collect events for `rid` until a terminal one.
async fn collect(rx: &mut mpsc::UnboundedReceiver<(String, Ev)>, rid: &str) -> Vec<Ev> {
    let mut out = Vec::new();
    loop {
        let (id, ev) = tokio::time::timeout(Duration::from_secs(10), rx.recv()).await.expect("event timeout").unwrap();
        assert_eq!(id, rid);
        let terminal = !matches!(ev, Ev::Chunk(_));
        out.push(ev);
        if terminal {
            return out;
        }
    }
}

// ------------------------------------------------------------------ mock server

#[derive(Clone)]
enum Step {
    Write(Vec<u8>),
    Sleep(u64),
    /// Keep the connection open until the client goes away; records that it did.
    HangUntilClosed,
}

#[derive(Debug, Clone)]
struct Seen {
    head: String,
    body: String,
}

struct Mock {
    base: String,
    seen: Arc<Mutex<Vec<Seen>>>,
    client_closed: Arc<tokio::sync::Notify>,
}

fn sse_response(chunks: &[&str]) -> Vec<Step> {
    let mut v = vec![Step::Write(
        b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n".to_vec(),
    )];
    for c in chunks {
        v.push(Step::Write(c.as_bytes().to_vec()));
        v.push(Step::Sleep(5));
    }
    v
}

async fn mock(script: Vec<Step>) -> Mock {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}/api/v1", l.local_addr().unwrap());
    let seen = Arc::new(Mutex::new(Vec::new()));
    let closed = Arc::new(tokio::sync::Notify::new());
    let (seen2, closed2) = (seen.clone(), closed.clone());
    tokio::spawn(async move {
        loop {
            let Ok((mut s, _)) = l.accept().await else { return };
            let script = script.clone();
            let seen = seen2.clone();
            let closed = closed2.clone();
            tokio::spawn(async move {
                let mut buf = Vec::new();
                let mut tmp = [0u8; 4096];
                let head_end = loop {
                    let n = s.read(&mut tmp).await.unwrap();
                    if n == 0 {
                        return;
                    }
                    buf.extend_from_slice(&tmp[..n]);
                    if let Some(p) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        break p + 4;
                    }
                };
                let head = String::from_utf8_lossy(&buf[..head_end]).to_string();
                let len: usize = head
                    .lines()
                    .find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse().unwrap()))
                    .unwrap_or(0);
                while buf.len() < head_end + len {
                    let n = s.read(&mut tmp).await.unwrap();
                    buf.extend_from_slice(&tmp[..n]);
                }
                let body = String::from_utf8_lossy(&buf[head_end..head_end + len]).to_string();
                seen.lock().push(Seen { head, body });
                for step in script {
                    match step {
                        Step::Write(b) => {
                            if s.write_all(&b).await.is_err() {
                                return;
                            }
                            let _ = s.flush().await;
                        }
                        Step::Sleep(ms) => tokio::time::sleep(Duration::from_millis(ms)).await,
                        Step::HangUntilClosed => {
                            let mut b = [0u8; 64];
                            loop {
                                match s.read(&mut b).await {
                                    Ok(0) | Err(_) => break,
                                    Ok(_) => {}
                                }
                            }
                            closed.notify_one();
                            return;
                        }
                    }
                }
            });
        }
    });
    Mock { base, seen, client_closed: closed }
}

fn draft_req() -> AiRequest {
    AiRequest::Draft(AiDraftArgs {
        account_id: "a1".into(),
        instruction: "Say yes, suggest 1pm".into(),
        thread_id: Some("t1".into()),
        draft_id: None,
        from_name: None,
        use_voice_samples: true,
        model: None,
    })
}

// ------------------------------------------------------------------ tests

#[test]
fn status_settings_and_account_gate() {
    let s = svc("http://unused");
    let m = mail();
    let st = s.ai.status(&m).unwrap();
    assert!(!st.configured);
    assert_eq!(st.default_model, None);
    assert_eq!(st.per_account_enabled.get("a1"), Some(&true), "on by default (AI-5)");

    s.ai.set_key(Some(format!("  {KEY}  "))).unwrap();
    s.ai.settings_set(AiSettingsInput {
        default_model: Some("test/model".into()),
        account_enabled: Some([("a2".to_string(), false)].into()),
    })
    .unwrap();
    let st = s.ai.status(&m).unwrap();
    assert!(st.configured);
    assert_eq!(st.default_model.as_deref(), Some("test/model"));
    assert_eq!(st.per_account_enabled.get("a2"), Some(&false));
    assert_eq!(st.per_account_enabled.get("a1"), Some(&true));
    assert_eq!(s.ai.key().unwrap().unwrap().expose(), KEY, "trimmed");

    // Disabled account: draft, summary, and edit-with-account are refused.
    let e = s.ai.prepare(&AiRequest::Summarize(AiSummarizeArgs { thread_id: "t2".into(), model: None }), &m).unwrap_err();
    assert_eq!(e.code, "ai-disabled");
    let e = s
        .ai
        .prepare(
            &AiRequest::Draft(AiDraftArgs {
                account_id: "a2".into(),
                instruction: "hi".into(),
                thread_id: None,
                draft_id: None,
                from_name: None,
                use_voice_samples: false,
                model: None,
            }),
            &m,
        )
        .unwrap_err();
    assert_eq!(e.code, "ai-disabled");
    let edit = |acct: Option<&str>| {
        AiRequest::Edit(AiEditArgs { text: "teh text".into(), op: AiEditOp::FixGrammar, tone: None, account_id: acct.map(Into::into), model: None })
    };
    assert_eq!(s.ai.prepare(&edit(Some("a2")), &m).unwrap_err().code, "ai-disabled");
    assert!(s.ai.prepare(&edit(None), &m).is_ok());
    // A draft on an enabled account replying into a disabled account's thread is refused too.
    let mut d = draft_req();
    if let AiRequest::Draft(a) = &mut d {
        a.thread_id = Some("t2".into());
    }
    assert_eq!(s.ai.prepare(&d, &m).unwrap_err().code, "ai-disabled");

    // Re-enable (merge, not replace).
    s.ai.settings_set(AiSettingsInput { default_model: None, account_enabled: Some([("a2".to_string(), true)].into()) }).unwrap();
    assert!(s.ai.account_enabled("a2").unwrap());

    // Removing the key and clearing the model.
    s.ai.set_key(None).unwrap();
    s.ai.settings_set(AiSettingsInput { default_model: Some("".into()), account_enabled: None }).unwrap();
    let st = s.ai.status(&m).unwrap();
    assert!(!st.configured && st.default_model.is_none());
    assert_eq!(s.ai.prepare(&edit(None), &m).unwrap_err().code, "no-model");
}

#[test]
fn prepare_builds_expected_messages() {
    let s = configured("http://unused");
    let m = mail();
    let p = s.ai.prepare(&draft_req(), &m).unwrap().preview;
    assert_eq!(p.model, "test/model");
    assert_eq!(p.messages.len(), 2);
    assert!(p.messages[0].content.contains("as Dana Smith"));
    assert_eq!(p.voice_samples, 3);
    assert!(p.messages[0].content.contains("<example 3>"));
    assert!(p.messages[1].content.contains("Lunch on Friday?"));
    assert!(p.messages[1].content.contains("Instruction: Say yes, suggest 1pm"));
    assert!(!p.truncated);
    assert!(p.thread_messages >= 1);
    assert!(p.estimated_prompt_tokens > 50);

    // Empty display name falls back to the address local part; explicit fromName wins.
    let p = s
        .ai
        .prepare(
            &AiRequest::Draft(AiDraftArgs {
                account_id: "a2".into(),
                instruction: "hi".into(),
                thread_id: None,
                draft_id: None,
                from_name: None,
                use_voice_samples: false,
                model: Some("other/model".into()),
            }),
            &m,
        )
        .unwrap()
        .preview;
    assert!(p.messages[0].content.contains("as ops,"));
    assert_eq!(p.model, "other/model");
    assert_eq!(p.messages[1].content, "Instruction: hi");
    assert_eq!(p.thread_messages, 0, "no thread: the instruction only");

    let p = s.ai.prepare(&AiRequest::Summarize(AiSummarizeArgs { thread_id: "t1".into(), model: None }), &m).unwrap().preview;
    assert!(p.messages[1].content.contains("Subject: Lunch"));
    assert_eq!(s.ai.prepare(&AiRequest::Summarize(AiSummarizeArgs { thread_id: "nope".into(), model: None }), &m).unwrap_err().code, "not-found");

    // Edit: the text is the user message verbatim; huge text is refused for small models.
    let p = s
        .ai
        .prepare(&AiRequest::Edit(AiEditArgs { text: "Hello there".into(), op: AiEditOp::Tone, tone: Some("warm".into()), account_id: None, model: None }), &m)
        .unwrap()
        .preview;
    assert_eq!(p.messages[1].content, "Hello there");
    assert!(p.messages[0].content.contains("warm tone"));
    let big = "x ".repeat(40_000);
    let e = s.ai.prepare(&AiRequest::Edit(AiEditArgs { text: big, op: AiEditOp::Shorten, tone: None, account_id: None, model: None }), &m).unwrap_err();
    assert_eq!(e.code, "too-long");
}

#[test]
fn thread_context_sized_to_model_context() {
    let s = configured("http://unused");
    let mut m = mail();
    let big = "lorem ipsum dolor ".repeat(800); // ~3.6k tokens each
    let t = m.threads.get_mut("t1").unwrap();
    for i in 0..10 {
        let mut mm = t.messages[0].clone();
        mm.id = format!("x{i}");
        mm.body_html = Some(format!("<p>MSG{i} {big}</p>"));
        t.messages.push(mm);
    }
    // Unknown model → 16k default context.
    let p = s.ai.prepare(&AiRequest::Summarize(AiSummarizeArgs { thread_id: "t1".into(), model: None }), &m).unwrap().preview;
    assert!(p.truncated && p.omitted_messages > 0);
    assert!(p.estimated_prompt_tokens as usize + p.max_tokens as usize <= 16_384, "{}", p.estimated_prompt_tokens);
    // The preview says how many messages it carries (PRD §7.5 "Context sent").
    assert_eq!(p.thread_messages as usize + p.omitted_messages as usize, 11);
    assert!(p.thread_messages > 0);
    assert!(p.messages[1].content.contains("MSG9"), "newest kept");
}

#[tokio::test]
async fn end_to_end_stream_preview_equals_sent() {
    let chunks = [
        ": OPENROUTER PROCESSING\n\n",
        "data: {\"choices\":[{\"delta\":{\"role\":\"assistant\",\"content\":\"Sure\"}}]}\n\n",
        "data: {\"choices\":[{\"delta\":{\"content\":\", 1pm \"}}]}\n\ndata: {\"choi",
        "ces\":[{\"delta\":{\"content\":\"works — Dana\"}}]}\n",
        "\n",
        "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":120,\"completion_tokens\":7,\"total_tokens\":127,\"cost\":0.00002}}\n\n",
        "data: [DONE]\n\n",
    ];
    let srv = mock(sse_response(&chunks)).await;
    let s = configured(&srv.base);
    let p = s.ai.prepare(&draft_req(), &mail()).unwrap();
    let (tx, mut rx) = mpsc::unbounded_channel();
    let rid = s.ai.start(&p, Arc::new(ChanSink(tx))).unwrap();
    let evs = collect(&mut rx, &rid).await;

    let deltas: String = evs.iter().filter_map(|e| if let Ev::Chunk(d) = e { Some(d.as_str()) } else { None }).collect();
    assert_eq!(deltas, "Sure, 1pm works — Dana");
    match evs.last().unwrap() {
        Ev::Done(text, usage) => {
            assert_eq!(text, "Sure, 1pm works — Dana");
            assert_eq!(usage.as_ref().unwrap().total_tokens, 127);
        }
        other => panic!("{other:?}"),
    }
    assert_eq!(s.ai.inflight_len(), 0);

    let seen = srv.seen.lock().clone();
    assert_eq!(seen.len(), 1);
    let head = seen[0].head.to_ascii_lowercase();
    assert!(head.starts_with("post /api/v1/chat/completions "), "{head}");
    assert!(head.contains(&format!("authorization: bearer {}", KEY.to_ascii_lowercase())));
    assert!(head.contains("x-title: peregrine mail"));
    let body: serde_json::Value = serde_json::from_str(&seen[0].body).unwrap();
    assert_eq!(body["model"], "test/model");
    assert_eq!(body["stream"], true);
    let sent: Vec<AiMessage> = serde_json::from_value(body["messages"].clone()).unwrap();
    assert_eq!(sent, p.preview.messages, "preview is exactly what is sent (§7.5)");
    assert!(!seen[0].body.contains("SECRETKEY"));
}

#[tokio::test]
async fn http_errors_surface_as_ai_error() {
    for (status, code) in [("429 Too Many Requests", "rate-limited"), ("401 Unauthorized", "invalid-key"), ("502 Bad Gateway", "provider-error")] {
        let body = format!("{{\"error\":{{\"code\":{},\"message\":\"nope {KEY}\"}}}}", &status[..3]);
        let resp = format!(
            "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        let srv = mock(vec![Step::Write(resp.into_bytes())]).await;
        let s = configured(&srv.base);
        let p = s.ai.prepare(&draft_req(), &mail()).unwrap();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let rid = s.ai.start(&p, Arc::new(ChanSink(tx))).unwrap();
        let evs = collect(&mut rx, &rid).await;
        match &evs[0] {
            Ev::Error(c, msg) => {
                assert_eq!(c, code, "{status}");
                assert!(!msg.contains("SECRETKEY"), "key never echoed: {msg}");
            }
            other => panic!("{other:?}"),
        }
    }
}

#[tokio::test]
async fn mid_stream_error_payload() {
    let srv = mock(sse_response(&[
        "data: {\"choices\":[{\"delta\":{\"content\":\"Part\"}}]}\n\n",
        "data: {\"error\":{\"code\":502,\"message\":\"Provider disconnected\"},\"choices\":[{\"delta\":{\"content\":\"\"},\"finish_reason\":\"error\"}]}\n\n",
    ]))
    .await;
    let s = configured(&srv.base);
    let p = s.ai.prepare(&draft_req(), &mail()).unwrap();
    let (tx, mut rx) = mpsc::unbounded_channel();
    let rid = s.ai.start(&p, Arc::new(ChanSink(tx))).unwrap();
    let evs = collect(&mut rx, &rid).await;
    assert_eq!(evs[0], Ev::Chunk("Part".into()));
    match &evs[1] {
        Ev::Error(c, m) => {
            assert_eq!(c, "provider-error");
            assert!(m.contains("Provider disconnected"));
        }
        other => panic!("{other:?}"),
    }
}

#[tokio::test]
async fn truncated_stream_without_text_is_an_error() {
    let srv = mock(sse_response(&[": OPENROUTER PROCESSING\n\n"])).await;
    let s = configured(&srv.base);
    let p = s.ai.prepare(&draft_req(), &mail()).unwrap();
    let (tx, mut rx) = mpsc::unbounded_channel();
    let rid = s.ai.start(&p, Arc::new(ChanSink(tx))).unwrap();
    assert!(matches!(&collect(&mut rx, &rid).await[0], Ev::Error(c, _) if c == "bad-response"));
}

#[tokio::test]
async fn cancel_aborts_http_stream() {
    let mut script = sse_response(&["data: {\"choices\":[{\"delta\":{\"content\":\"Hel\"}}]}\n\n"]);
    script.push(Step::HangUntilClosed);
    let srv = mock(script).await;
    let s = configured(&srv.base);
    let p = s.ai.prepare(&draft_req(), &mail()).unwrap();
    let (tx, mut rx) = mpsc::unbounded_channel();
    let sink = Arc::new(ChanSink(tx));
    let rid = s.ai.start(&p, sink.clone()).unwrap();
    let (id, ev) = tokio::time::timeout(Duration::from_secs(10), rx.recv()).await.unwrap().unwrap();
    assert_eq!((id.as_str(), ev), (rid.as_str(), Ev::Chunk("Hel".into())));

    assert!(s.ai.cancel(&rid, sink.as_ref()));
    let (_, ev) = rx.recv().await.unwrap();
    assert!(matches!(ev, Ev::Error(ref c, _) if c == "cancelled"));
    // The server sees the connection close.
    tokio::time::timeout(Duration::from_secs(5), srv.client_closed.notified()).await.expect("connection closed");
    assert_eq!(s.ai.inflight_len(), 0);
    assert!(!s.ai.cancel(&rid, sink.as_ref()), "second cancel is a no-op");
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(rx.try_recv().is_err(), "no events after cancel");
}

#[tokio::test]
async fn no_key_refused_before_sending() {
    let s = svc("http://127.0.0.1:9");
    s.ai.settings_set(AiSettingsInput { default_model: Some("m".into()), account_enabled: None }).unwrap();
    let p = s.ai.prepare(&draft_req(), &mail()).unwrap();
    let (tx, _rx) = mpsc::unbounded_channel();
    assert_eq!(s.ai.start(&p, Arc::new(ChanSink(tx))).unwrap_err().code, "no-key");
}

#[tokio::test]
async fn models_cached_for_a_day_and_drive_budget() {
    let body = r#"{"data":[{"id":"test/model","name":"Test","context_length":4096,"pricing":{"prompt":"0.000001","completion":"0.000002"}}]}"#;
    let resp = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
    let srv = mock(vec![Step::Write(resp.into_bytes())]).await;
    let s = configured(&srv.base);
    let m1 = s.ai.models(false).await.unwrap();
    let m2 = s.ai.models(false).await.unwrap();
    assert_eq!(m1, m2);
    assert_eq!(m1[0].context_length, 4096);
    assert_eq!(srv.seen.lock().len(), 1, "second call served from cache");
    assert!(!srv.seen.lock()[0].head.to_ascii_lowercase().contains("authorization"), "no key sent for models");
    s.ai.models(true).await.unwrap();
    assert_eq!(srv.seen.lock().len(), 2, "refresh refetches");

    // The cached 4k context now bounds thread context.
    let mut m = mail();
    let t = m.threads.get_mut("t1").unwrap();
    t.messages[0].body_html = Some(format!("<p>{}</p>", "word ".repeat(10_000)));
    let p = s.ai.prepare(&AiRequest::Summarize(AiSummarizeArgs { thread_id: "t1".into(), model: None }), &m).unwrap().preview;
    assert!(p.truncated);
    assert!(p.estimated_prompt_tokens as usize + p.max_tokens as usize <= 4096, "{}", p.estimated_prompt_tokens);
}

// ------------------------------------------------------------------ AI-7 ask your inbox

/// The committed small fixture DB (tests/fixtures/db/small.db, copied) behind the real
/// `Db::thread_get` and `SearchService`.
struct FixtureMail {
    db: Arc<crate::db::Db>,
    search: crate::search::SearchService,
    _dir: Option<tempfile::TempDir>,
}

impl FixtureMail {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("edgehill.db");
        let src = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../tests/fixtures/db/small.db");
        std::fs::copy(src, &path).unwrap();
        Self { db: Arc::new(crate::db::Db::new(path)), search: crate::search::SearchService::new(None), _dir: Some(dir) }
    }

    /// A DB used in place (opened read-only, like the app does).
    fn at(path: std::path::PathBuf) -> Self {
        Self { db: Arc::new(crate::db::Db::new(path)), search: crate::search::SearchService::new(None), _dir: None }
    }
}

impl MailSource for FixtureMail {
    fn thread(&self, id: &str) -> anyhow::Result<Option<ThreadDetail>> {
        self.db.thread_get(id)
    }
    fn account(&self, _: &str) -> Option<(String, String)> {
        None
    }
    fn account_ids(&self) -> Vec<String> {
        vec![GOOGLE.into(), MSFT.into()]
    }
    fn voice_samples(&self, _: &str, _: &str, _: usize, _: usize) -> anyhow::Result<Vec<String>> {
        Ok(Vec::new())
    }
    fn search(&self, q: &str, limit: usize) -> anyhow::Result<super::ask::Hits> {
        Ok(self.search.thread_ids(&self.db, q, limit, &crate::search::Ctx::local_now())?.unwrap_or_default())
    }
}

const GOOGLE: &str = "g7f3a9c1";
const MSFT: &str = "m2e8b4d6";

fn ask(q: &str) -> AiRequest {
    AiRequest::Ask(AiAskArgs { question: q.into(), thread_ids: None, model: None })
}

fn ask_pinned(q: &str, ids: &[String]) -> AiRequest {
    AiRequest::Ask(AiAskArgs { question: q.into(), thread_ids: Some(ids.to_vec()), model: None })
}

#[test]
fn ask_finds_sources_with_local_search() {
    let s = configured("http://unused");
    let m = FixtureMail::new();
    let p = s.ai.prepare(&ask("Is lunch on Thursday still on?"), &m).unwrap().preview;
    assert_eq!(p.search_queries, ["lunch thursday", "lunch", "thursday"]);
    assert!(!p.sources.is_empty() && p.sources.len() <= super::ask::MAX_SOURCES);
    assert_eq!(p.sources.iter().map(|s| s.n).collect::<Vec<_>>(), (1..=p.sources.len() as u32).collect::<Vec<_>>());
    // Threads matching every term rank first.
    let (_, both) = m.search("lunch thursday ", 1000).unwrap();
    let both: Vec<&str> = both.iter().map(|(id, _)| id.as_str()).collect();
    assert!(!both.is_empty());
    for src in p.sources.iter().take(both.len()) {
        assert!(both.contains(&src.thread_id.as_str()), "{} ranked above an all-terms match", src.subject);
    }
    assert!(p.sources.iter().any(|s| s.subject == "Lunch Thursday?"));
    assert!(p.sources_left_out > 0, "more lunch threads than the cap");
    assert_eq!(p.max_tokens, 800);
    assert!(p.thread_messages as usize >= p.sources.len());
    // The request: numbered sources as data, then the question.
    let user = &p.messages[1].content;
    assert!(user.contains("<source n=\"1\">\nSubject: "));
    assert!(user.contains(&format!("<source n=\"{}\">", p.sources.len())));
    assert!(user.ends_with("Question: Is lunch on Thursday still on?"));
    assert!(p.messages[0].content.contains("Cite the sources"));
    assert!(p.estimated_prompt_tokens as usize + p.max_tokens as usize <= 16_384);

    // Pinned to the preview's threads: same sources, no searching, same request.
    let ids: Vec<String> = p.sources.iter().map(|s| s.thread_id.clone()).collect();
    let p2 = s.ai.prepare(&ask_pinned("Is lunch on Thursday still on?", &ids), &m).unwrap().preview;
    assert_eq!(p2.sources, p.sources);
    assert_eq!(p2.messages, p.messages);
    assert!(p2.search_queries.is_empty());
    // Removing a source renumbers the rest.
    let p3 = s.ai.prepare(&ask_pinned("Is lunch on Thursday still on?", &ids[1..]), &m).unwrap().preview;
    assert_eq!(p3.sources[0].thread_id, ids[1]);
    assert_eq!(p3.sources[0].n, 1);
    assert!(!p3.messages[1].content.contains(&format!("<source n=\"{}\">", ids.len())));

    // Operators typed in the question filter every query.
    let p = s.ai.prepare(&ask("lunch in:inbox is:unread"), &m).unwrap().preview;
    assert_eq!(p.search_queries, ["in:inbox is:unread lunch"]);
}

#[test]
fn ask_refusals() {
    let s = configured("http://unused");
    let m = FixtureMail::new();
    assert_eq!(s.ai.prepare(&ask("  "), &m).unwrap_err().code, "empty");
    assert_eq!(s.ai.prepare(&ask("what is this about?"), &m).unwrap_err().code, "no-results");
    assert_eq!(s.ai.prepare(&ask("zebracorn xylophonist?"), &m).unwrap_err().code, "no-results");
    assert_eq!(s.ai.prepare(&ask_pinned("q", &["t:gone".into()]), &m).unwrap_err().code, "no-results");
    // No room for a single source: refused rather than sent with nothing to answer from.
    let ids: Vec<String> = s.ai.prepare(&ask("lunch"), &m).unwrap().preview.sources.iter().map(|x| x.thread_id.clone()).collect();
    let huge = format!("lunch {}", "word ".repeat(13_000));
    assert_eq!(s.ai.prepare(&ask_pinned(&huge, &ids), &m).unwrap_err().code, "too-long");

    // AI off for one account: its threads are left out; off for both: refused.
    s.ai.settings_set(AiSettingsInput { default_model: None, account_enabled: Some([(MSFT.to_string(), false)].into()) }).unwrap();
    let p = s.ai.prepare(&ask("lunch"), &m).unwrap().preview;
    assert!(p.sources.iter().all(|x| x.account_id == GOOGLE), "{:?}", p.sources);
    s.ai.settings_set(AiSettingsInput { default_model: None, account_enabled: Some([(GOOGLE.to_string(), false)].into()) }).unwrap();
    assert_eq!(s.ai.prepare(&ask("lunch"), &m).unwrap_err().code, "ai-disabled");

    // No model.
    let s = svc("http://unused");
    assert_eq!(s.ai.prepare(&ask("lunch"), &m).unwrap_err().code, "no-model");
}

#[test]
fn ask_budget_follows_model_context() {
    let s = configured("http://unused");
    let mut m = mail();
    let big = "lorem ipsum dolor ".repeat(800);
    for i in 0..6 {
        let mut t = m.threads["t1"].clone();
        t.id = format!("big{i}");
        t.messages[0].body_html = Some(format!("<p>BIG{i} {big}</p>"));
        m.threads.insert(t.id.clone(), t);
    }
    let ids: Vec<String> = (0..6).map(|i| format!("big{i}")).collect();
    let p = s.ai.prepare(&ask_pinned("what about lorem?", &ids), &m).unwrap().preview;
    assert_eq!(p.sources.len(), 6);
    assert!(p.truncated && p.sources.iter().all(|x| x.truncated));
    assert!(p.estimated_prompt_tokens as usize + p.max_tokens as usize <= 16_384, "{}", p.estimated_prompt_tokens);
    assert!(p.estimated_prompt_tokens > 10_000, "uses the room it has: {}", p.estimated_prompt_tokens);
}

#[tokio::test]
async fn ask_end_to_end_streams_answer_and_sends_preview() {
    let srv = mock(sse_response(&[
        "data: {\"choices\":[{\"delta\":{\"content\":\"Yes, lunch is Thursday at noon \"}}]}\n\n",
        "data: {\"choices\":[{\"delta\":{\"content\":\"[1].\"}}]}\n\n",
        "data: [DONE]\n\n",
    ]))
    .await;
    let s = configured(&srv.base);
    let m = FixtureMail::new();
    let shown = s.ai.prepare(&ask("lunch thursday"), &m).unwrap().preview;
    let ids: Vec<String> = shown.sources.iter().map(|x| x.thread_id.clone()).collect();
    let p = s.ai.prepare(&ask_pinned("lunch thursday", &ids), &m).unwrap();
    let (tx, mut rx) = mpsc::unbounded_channel();
    let rid = s.ai.start(&p, Arc::new(ChanSink(tx))).unwrap();
    let evs = collect(&mut rx, &rid).await;
    assert!(matches!(evs.last().unwrap(), Ev::Done(t, _) if t == "Yes, lunch is Thursday at noon [1]."));
    let seen = srv.seen.lock().clone();
    assert_eq!(seen.len(), 1, "one request, only on send");
    let body: serde_json::Value = serde_json::from_str(&seen[0].body).unwrap();
    let sent: Vec<AiMessage> = serde_json::from_value(body["messages"].clone()).unwrap();
    assert_eq!(sent, shown.messages, "what was shown is what is sent");
    assert_eq!(body["max_tokens"], 800);
}

#[tokio::test]
async fn ask_preview_sends_nothing_and_cancel_and_no_key() {
    // A server that would record any request: preparing (searching) never contacts it.
    let mut script = sse_response(&["data: {\"choices\":[{\"delta\":{\"content\":\"Lun\"}}]}\n\n"]);
    script.push(Step::HangUntilClosed);
    let srv = mock(script).await;
    let s = configured(&srv.base);
    let m = FixtureMail::new();
    let p = s.ai.prepare(&ask("lunch"), &m).unwrap();
    tokio::time::sleep(Duration::from_millis(30)).await;
    assert!(srv.seen.lock().is_empty(), "preview is local only");

    let (tx, mut rx) = mpsc::unbounded_channel();
    let sink = Arc::new(ChanSink(tx));
    let rid = s.ai.start(&p, sink.clone()).unwrap();
    let (_, ev) = tokio::time::timeout(Duration::from_secs(10), rx.recv()).await.unwrap().unwrap();
    assert_eq!(ev, Ev::Chunk("Lun".into()));
    assert!(s.ai.cancel(&rid, sink.as_ref()));
    assert!(matches!(rx.recv().await.unwrap().1, Ev::Error(ref c, _) if c == "cancelled"));
    tokio::time::timeout(Duration::from_secs(5), srv.client_closed.notified()).await.expect("connection closed");

    // No key: refused before anything is sent.
    s.ai.set_key(None).unwrap();
    let (tx, _rx) = mpsc::unbounded_channel();
    assert_eq!(s.ai.start(&p, Arc::new(ChanSink(tx))).unwrap_err().code, "no-key");
}

/// Retrieval + context building on the 100k fixture (PEREGRINE_FIXTURE_DB or
/// build/fixtures/edgehill.db; `python3 tools/fixtures/gen_mailbox.py`). Local only.
/// `cargo test --release --lib ai::tests::ask_timing_100k -- --ignored --nocapture`
#[test]
#[ignore]
fn ask_timing_100k() {
    let path = std::env::var_os("PEREGRINE_FIXTURE_DB")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../build/fixtures/edgehill.db"));
    if !path.exists() {
        eprintln!("skipped: no fixture at {}", path.display());
        return;
    }
    let s = configured("http://unused");
    let m = FixtureMail::at(path);
    let _ = s.ai.prepare(&ask("warm up budget"), &m);
    let qs = [
        "When is the offsite with the partner team?",
        "What did legal say about the contract renewal?",
        "hotel booking for the conference",
        "invoice from acme last month",
        "Who asked about the roadmap review and when?",
        "flight",
    ];
    let mut times = Vec::new();
    for q in qs {
        let t = std::time::Instant::now();
        let r = s.ai.prepare(&ask(q), &m);
        let ms = t.elapsed().as_secs_f64() * 1000.0;
        times.push(ms);
        match r {
            Ok(p) => eprintln!("{ms:7.1} ms  {q:50} {} sources, ~{} tokens", p.preview.sources.len(), p.preview.estimated_prompt_tokens),
            Err(e) => eprintln!("{ms:7.1} ms  {q:50} {}", e.code),
        }
    }
    times.sort_by(|a, b| a.partial_cmp(b).unwrap());
    eprintln!("max {:.1} ms", times.last().unwrap());
}
