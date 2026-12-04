//! HTTP side of both AI providers: the shared streaming loop, OpenRouter request building and
//! its models list. Claude API specifics (request body, headers, SSE events, errors, models)
//! are in `anthropic.rs`; this loop dispatches on [`ChatRequest::provider`].
//!
//! The API key lives only in [`ApiKey`], whose `Debug` is redacted and which has no
//! `Display`; it is added to the auth header at send time and scrubbed from any error text
//! that could echo it. Nothing here logs request bodies (they contain mail).

use std::time::Duration;

use serde::Deserialize;
use serde_json::json;

use super::anthropic;
use super::provider::Provider;
use super::sse::{interpret, ChunkInfo, RawEvent, SseEvent, SseParser};
use crate::types::{AiMessage, AiModel, AiPricing, AiUsage};

pub const DEFAULT_BASE_URL: &str = "https://openrouter.ai/api/v1";
/// App attribution (OpenRouter `X-Title`). Generic on purpose.
pub const APP_TITLE: &str = "Peregrine Mail";
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
/// Max wait for the response headers, and then between two stream chunks.
pub const IDLE_TIMEOUT: Duration = Duration::from_secs(60);
/// Hard cap on a whole streamed completion.
pub const TOTAL_TIMEOUT: Duration = Duration::from_secs(300);
pub(crate) const MODELS_TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Clone, PartialEq, Eq)]
pub struct ApiKey(String);

impl ApiKey {
    pub fn new(s: impl Into<String>) -> Option<Self> {
        let s = s.into().trim().to_string();
        (!s.is_empty()).then_some(Self(s))
    }
    pub(crate) fn expose(&self) -> &str {
        &self.0
    }
    /// Remove the key from text that might echo it (error bodies).
    pub fn scrub(&self, text: &str) -> String {
        if self.0.len() >= 8 { text.replace(&self.0, "[redacted]") } else { text.to_string() }
    }
}

impl std::fmt::Debug for ApiKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("ApiKey([redacted])")
    }
}

/// A fully built streaming request for either provider. `Debug` never shows the key.
#[derive(Debug, Clone)]
pub struct ChatRequest {
    pub provider: Provider,
    pub url: String,
    pub key: ApiKey,
    pub body: serde_json::Value,
}

impl ChatRequest {
    /// Every header sent, with the auth value as sent. Tests only look at names.
    pub fn headers(&self) -> Vec<(&'static str, String)> {
        match self.provider {
            Provider::Openrouter => vec![
                ("Authorization", format!("Bearer {}", self.key.expose())),
                ("Content-Type", "application/json".into()),
                ("Accept", "text/event-stream".into()),
                ("X-Title", APP_TITLE.into()),
            ],
            Provider::Anthropic => {
                let mut h = anthropic::auth_headers(&self.key);
                h.push(("content-type", "application/json".into()));
                h.push(("accept", "text/event-stream".into()));
                h.push(("anthropic-beta", anthropic::BETA_FALLBACK.into()));
                h
            }
        }
    }
}

/// OpenRouter `POST /chat/completions` (OpenAI-compatible).
pub fn build_chat_request(
    base_url: &str,
    key: &ApiKey,
    model: &str,
    messages: &[AiMessage],
    max_tokens: u32,
    temperature: f32,
) -> ChatRequest {
    ChatRequest {
        provider: Provider::Openrouter,
        url: format!("{}/chat/completions", base_url.trim_end_matches('/')),
        key: key.clone(),
        body: json!({
            "model": model,
            "messages": messages,
            "stream": true,
            "max_tokens": max_tokens,
            "temperature": temperature,
            "usage": { "include": true },
        }),
    }
}

pub fn http_client() -> reqwest::Client {
    // No redirects: neither API redirects, and reqwest would carry a custom auth header
    // (`x-api-key`) to whatever host a redirect names.
    reqwest::Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .expect("reqwest client")
}

/// (code, message) for an OpenRouter error code/HTTP status.
pub fn provider_error(code: &str, message: Option<&str>) -> (String, String) {
    let status: u16 = code.parse().unwrap_or(0);
    let detail = message.map(|m| m.trim()).filter(|m| !m.is_empty());
    let with = |base: &str| match detail {
        Some(d) => format!("{base} ({d})"),
        None => base.to_string(),
    };
    match status {
        400 => ("bad-request".into(), with("OpenRouter rejected the request")),
        401 => ("invalid-key".into(), "Your OpenRouter API key was rejected. Check it in Settings.".into()),
        402 => ("insufficient-credits".into(), "Your OpenRouter account is out of credits.".into()),
        403 => ("forbidden".into(), with("OpenRouter refused this request")),
        404 => ("model-unavailable".into(), with("The selected model is not available")),
        408 => ("timeout".into(), "OpenRouter timed out. Try again.".into()),
        429 => ("rate-limited".into(), "Rate limited by OpenRouter or the model provider. Wait a moment and try again.".into()),
        502 | 503 => ("provider-error".into(), with("The model provider is unavailable right now. Try again or pick another model")),
        500..=599 => ("provider-error".into(), with("OpenRouter had a server error. Try again")),
        _ => ("provider-error".into(), with("The model returned an error")),
    }
}

/// A failed request: (code, message) ready for `ai:error`, plus the server's `retry-after`.
#[derive(Debug, Clone, PartialEq)]
pub struct StreamError {
    pub code: String,
    pub message: String,
    /// Seconds to wait before retrying (429 `retry-after`).
    pub retry_after: Option<u64>,
    /// Tokens the provider worked on (and bills) before the request failed: set once the
    /// provider had accepted the request. Tokens it had not reported yet are estimated.
    pub usage: Option<AiUsage>,
}

impl StreamError {
    pub fn new(code: impl Into<String>, msg: impl Into<String>) -> Self {
        Self { code: code.into(), message: msg.into(), retry_after: None, usage: None }
    }
}

/// What a stream has consumed so far, readable after it fails or is aborted (a cancelled
/// request is still billed for the work the provider did). Shared with the streaming task.
#[derive(Debug, Default)]
pub struct Meter {
    st: parking_lot::Mutex<MeterState>,
    /// Prompt size estimate, used while the provider has not reported it.
    est_prompt: u64,
}

#[derive(Debug, Default)]
struct MeterState {
    /// The provider answered 2xx: from here on the request is billed.
    accepted: bool,
    /// The provider's own final usage (OpenRouter's last chunk, Claude API `message_delta`).
    last: Option<AiUsage>,
    /// Claude API `message_start` totals (prompt and cache tokens, before any output).
    start: Option<AiUsage>,
    out_chars: usize,
    /// The reply stopped at its `max_tokens` limit ([`ChunkInfo::cut`]).
    cut: bool,
}

impl Meter {
    pub fn new(est_prompt: u64) -> Self {
        Self { st: Default::default(), est_prompt }
    }

    /// The reply stopped at its `max_tokens` limit: the text is cut short.
    pub fn cut_short(&self) -> bool {
        self.st.lock().cut
    }

    /// Usage to bill for a request that did not finish: None when it never reached the
    /// provider. Output not reported yet is estimated from the text streamed (~4 chars a token).
    pub fn partial(&self) -> Option<AiUsage> {
        let s = self.st.lock();
        if !s.accepted {
            return None;
        }
        if let Some(u) = &s.last {
            return Some(u.clone());
        }
        let out = s.out_chars.div_ceil(4) as u64;
        let mut u = s.start.clone().unwrap_or_default();
        if u.prompt_tokens == 0 {
            u.prompt_tokens = self.est_prompt;
        }
        u.completion_tokens = u.completion_tokens.max(out);
        u.total_tokens = u.prompt_tokens + u.completion_tokens;
        u.cost = None;
        Some(u)
    }
}

fn capitalised(s: &str) -> String {
    let mut c = s.chars();
    match c.next() {
        Some(f) => f.to_uppercase().collect::<String>() + c.as_str(),
        None => String::new(),
    }
}

pub(crate) fn net_error(provider: Provider, key: Option<&ApiKey>, e: &reqwest::Error) -> StreamError {
    let svc = provider.service();
    if e.is_timeout() {
        return StreamError::new("timeout", format!("{} did not respond in time.", capitalised(svc)));
    }
    // Strip the URL (no secret in it, but keep messages short) and any key echo.
    let mut text = e.to_string();
    if let Some(u) = e.url() {
        text = text.replace(&format!(" for url ({u})"), "").replace(u.as_str(), provider.id());
    }
    let text = key.map(|k| k.scrub(&text)).unwrap_or(text);
    StreamError::new("network", format!("Could not reach {svc}: {text}"))
}

/// `retry-after` in whole seconds (the HTTP-date form is ignored).
pub(crate) fn retry_after(headers: &reqwest::header::HeaderMap) -> Option<u64> {
    headers.get(reqwest::header::RETRY_AFTER)?.to_str().ok()?.trim().parse::<u64>().ok()
}

/// Error from a non-2xx response.
pub(crate) async fn http_error(provider: Provider, key: &ApiKey, resp: reqwest::Response) -> StreamError {
    let status = resp.status().as_u16();
    let wait = retry_after(resp.headers());
    let body = tokio::time::timeout(Duration::from_secs(10), resp.text()).await.ok().and_then(|r| r.ok());
    match provider {
        Provider::Openrouter => {
            #[derive(Deserialize)]
            struct Wrap {
                error: Option<super::sse::RawError>,
            }
            let msg = body
                .as_deref()
                .and_then(|b| serde_json::from_str::<Wrap>(b).ok())
                .and_then(|w| w.error)
                .and_then(|e| e.message);
            let msg = msg.map(|m| key.scrub(&m));
            let (c, m) = provider_error(&status.to_string(), msg.as_deref());
            StreamError { code: c, message: m, retry_after: wait, usage: None }
        }
        Provider::Anthropic => {
            let (ty, msg) = anthropic::parse_error_body(body.as_deref().unwrap_or(""));
            let msg = msg.map(|m| key.scrub(&m));
            anthropic::status_error(status, ty.as_deref(), msg.as_deref(), wait)
        }
    }
}

/// One SSE event's meaning for `req.provider`.
fn interpret_event(provider: Provider, st: &mut anthropic::StreamState, ev: &RawEvent) -> ChunkInfo {
    match provider {
        Provider::Openrouter => match ev.simple() {
            SseEvent::Done => ChunkInfo { done: true, ..Default::default() },
            SseEvent::Data(d) => interpret(&d),
        },
        Provider::Anthropic => anthropic::interpret(st, ev.event.as_deref(), &ev.data),
    }
}

/// Send `req` and stream it: `on_delta` per text chunk. Returns the full text and usage; a
/// failure after the provider accepted the request carries the usage so far
/// ([`StreamError::usage`]). Dropping the future (task abort) closes the connection.
pub async fn stream_chat(
    client: &reqwest::Client,
    req: &ChatRequest,
    on_delta: impl FnMut(&str),
) -> Result<(String, Option<AiUsage>), StreamError> {
    let meter = Meter::new((req.body.to_string().len() / 4) as u64);
    stream_chat_metered(client, req, on_delta, &meter).await
}

/// [`stream_chat`], recording consumption in `meter` as it goes (so the usage of an
/// aborted task can still be read).
pub async fn stream_chat_metered(
    client: &reqwest::Client,
    req: &ChatRequest,
    mut on_delta: impl FnMut(&str),
    meter: &Meter,
) -> Result<(String, Option<AiUsage>), StreamError> {
    let svc = capitalised(req.provider.service());
    let fut = async {
        let mut rb = client.post(&req.url).json(&req.body);
        for (k, v) in req.headers() {
            rb = rb.header(k, v);
        }
        let mut resp = match tokio::time::timeout(IDLE_TIMEOUT, rb.send()).await {
            Err(_) => return Err(StreamError::new("timeout", format!("{svc} did not respond in time."))),
            Ok(Err(e)) => return Err(net_error(req.provider, Some(&req.key), &e)),
            Ok(Ok(r)) => r,
        };
        if !resp.status().is_success() {
            return Err(http_error(req.provider, &req.key, resp).await);
        }
        meter.st.lock().accepted = true;
        let mut parser = SseParser::new();
        let mut state = anthropic::StreamState::default();
        let mut text = String::new();
        let mut usage = None;
        let mut done = false;
        let mut ended = false;
        while !done && !ended {
            let events = match tokio::time::timeout(IDLE_TIMEOUT, resp.chunk()).await {
                Err(_) => return Err(StreamError::new("timeout", "The model stopped responding.")),
                Ok(Err(e)) => return Err(net_error(req.provider, Some(&req.key), &e)),
                Ok(Ok(Some(bytes))) => parser.push_raw(&bytes),
                Ok(Ok(None)) => {
                    ended = true;
                    parser.finish_raw()
                }
            };
            for ev in events {
                let info = interpret_event(req.provider, &mut state, &ev);
                {
                    let mut m = meter.st.lock();
                    if let Some(d) = &info.delta {
                        m.out_chars += d.len();
                    }
                    m.cut |= info.cut;
                    if let Some(u) = &info.usage {
                        m.last = Some(u.clone());
                    } else if req.provider == Provider::Anthropic {
                        m.start = Some(state.usage());
                    }
                }
                if let Some(delta) = info.delta {
                    text.push_str(&delta);
                    on_delta(&delta);
                }
                if info.usage.is_some() {
                    usage = info.usage;
                }
                if let Some((c, m)) = info.error {
                    return Err(StreamError::new(c, req.key.scrub(&m)));
                }
                if info.done {
                    done = true;
                    break;
                }
            }
        }
        match req.provider {
            // OpenRouter streams may end without [DONE]; text is enough.
            Provider::Openrouter if !done && text.is_empty() => {
                Err(StreamError::new("bad-response", "The stream ended before any text arrived."))
            }
            // The Claude API always ends with message_stop; anything else was cut off.
            Provider::Anthropic if !done => Err(StreamError::new(
                "bad-response",
                if text.is_empty() {
                    "The stream ended before any text arrived."
                } else {
                    "The stream ended before the reply was complete."
                },
            )),
            _ => Ok((text, usage)),
        }
    };
    let r = match tokio::time::timeout(TOTAL_TIMEOUT, fut).await {
        Ok(r) => r,
        Err(_) => Err(StreamError::new("timeout", "The response took too long and was stopped.")),
    };
    r.map_err(|mut e| {
        e.usage = meter.partial();
        e
    })
}

/// OpenRouter `GET /key`: the key's total spend in USD (`data.usage`), as OpenRouter counts it.
pub async fn fetch_key_usage(client: &reqwest::Client, base_url: &str, key: &ApiKey) -> Result<f64, StreamError> {
    let url = format!("{}/key", base_url.trim_end_matches('/'));
    let resp = client
        .get(&url)
        .header("Authorization", format!("Bearer {}", key.expose()))
        .header("X-Title", APP_TITLE)
        .timeout(MODELS_TIMEOUT)
        .send()
        .await
        .map_err(|e| net_error(Provider::Openrouter, Some(key), &e))?;
    if !resp.status().is_success() {
        return Err(http_error(Provider::Openrouter, key, resp).await);
    }
    let body = resp.text().await.map_err(|e| net_error(Provider::Openrouter, Some(key), &e))?;
    parse_key_usage(&body).ok_or_else(|| StreamError::new("bad-response", "OpenRouter sent an unreadable key status."))
}

/// `{"data": {"usage": 1.23, ...}}` → 1.23.
pub fn parse_key_usage(body: &str) -> Option<f64> {
    let v: serde_json::Value = serde_json::from_str(body).ok()?;
    v["data"]["usage"].as_f64().filter(|u| u.is_finite() && *u >= 0.0)
}

#[derive(Deserialize)]
struct ModelsResponse {
    data: Vec<RawModel>,
}

#[derive(Deserialize)]
struct RawModel {
    id: String,
    name: Option<String>,
    context_length: Option<u64>,
    pricing: Option<RawPricing>,
}

#[derive(Deserialize, Default)]
struct RawPricing {
    prompt: Option<serde_json::Value>,
    completion: Option<serde_json::Value>,
}

fn price(v: Option<serde_json::Value>) -> String {
    match v {
        Some(serde_json::Value::String(s)) => s,
        Some(serde_json::Value::Number(n)) => n.to_string(),
        _ => "0".into(),
    }
}

pub fn parse_models(body: &str) -> Result<Vec<AiModel>, serde_json::Error> {
    let r: ModelsResponse = serde_json::from_str(body)?;
    let mut out: Vec<AiModel> = r
        .data
        .into_iter()
        .map(|m| {
            let p = m.pricing.unwrap_or_default();
            AiModel {
                name: m.name.unwrap_or_else(|| m.id.clone()),
                id: m.id,
                context_length: m.context_length.unwrap_or(0),
                pricing: AiPricing { prompt: price(p.prompt), completion: price(p.completion) },
                max_output_tokens: None,
                supports_effort: None,
            }
        })
        .collect();
    out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    Ok(out)
}

/// OpenRouter `GET /models` (public metadata; no key is sent).
pub async fn fetch_models(client: &reqwest::Client, base_url: &str) -> Result<Vec<AiModel>, StreamError> {
    let url = format!("{}/models", base_url.trim_end_matches('/'));
    let resp = client
        .get(&url)
        .header("X-Title", APP_TITLE)
        .timeout(MODELS_TIMEOUT)
        .send()
        .await
        .map_err(|e| net_error(Provider::Openrouter, None, &e))?;
    if !resp.status().is_success() {
        let (c, m) = provider_error(&resp.status().as_u16().to_string(), None);
        return Err(StreamError::new(c, m));
    }
    let body = resp.text().await.map_err(|e| net_error(Provider::Openrouter, None, &e))?;
    parse_models(&body).map_err(|_| StreamError::new("bad-response", "OpenRouter sent an unreadable model list."))
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: &str = "sk-or-v1-0123456789abcdefSECRET";

    #[test]
    fn request_shape_and_headers() {
        let key = ApiKey::new(format!("  {KEY} ")).unwrap();
        let msgs = vec![AiMessage::system("sys"), AiMessage::user("hi")];
        let r = build_chat_request("https://openrouter.ai/api/v1/", &key, "openai/gpt-4o-mini", &msgs, 800, 0.4);
        assert_eq!(r.url, "https://openrouter.ai/api/v1/chat/completions");
        assert_eq!(r.body["model"], "openai/gpt-4o-mini");
        assert_eq!(r.body["stream"], true);
        assert_eq!(r.body["max_tokens"], 800);
        assert_eq!(r.body["messages"][0]["role"], "system");
        assert_eq!(r.body["messages"][1]["content"], "hi");
        let h = r.headers();
        let auth = h.iter().find(|(k, _)| *k == "Authorization").unwrap();
        assert_eq!(auth.1, format!("Bearer {KEY}"), "key is trimmed");
        assert!(h.iter().any(|(k, v)| *k == "X-Title" && v == APP_TITLE));
        // The key never appears in the body or in Debug output.
        assert!(!r.body.to_string().contains("SECRET"));
        assert!(!format!("{r:?}").contains("SECRET"));
        assert!(!format!("{key:?}").contains("SECRET"));
        assert_eq!(key.scrub(&format!("bad key {KEY}!")), "bad key [redacted]!");
        assert!(ApiKey::new("   ").is_none());
    }

    #[test]
    fn meter_partial_usage() {
        let m = Meter::new(500);
        assert_eq!(m.partial(), None, "never reached the provider");
        m.st.lock().accepted = true;
        m.st.lock().out_chars = 41;
        let u = m.partial().unwrap();
        assert_eq!((u.prompt_tokens, u.completion_tokens, u.total_tokens, u.cost), (500, 11, 511, None));
        m.st.lock().start = Some(AiUsage { prompt_tokens: 900, cache_read_tokens: 800, total_tokens: 900, ..Default::default() });
        let u = m.partial().unwrap();
        assert_eq!((u.prompt_tokens, u.cache_read_tokens, u.completion_tokens), (900, 800, 11));
        let fin = AiUsage { prompt_tokens: 900, completion_tokens: 30, total_tokens: 930, cost: Some(0.01), ..Default::default() };
        m.st.lock().last = Some(fin.clone());
        assert_eq!(m.partial(), Some(fin));
        assert_eq!(parse_key_usage(r#"{"data":{"label":"x","usage":12.5,"limit":null}}"#), Some(12.5));
        assert_eq!(parse_key_usage(r#"{"data":{}}"#), None);
    }

    #[test]
    fn status_mapping() {
        assert_eq!(provider_error("401", Some("x")).0, "invalid-key");
        assert_eq!(provider_error("402", None).0, "insufficient-credits");
        assert_eq!(provider_error("429", None).0, "rate-limited");
        let (c, m) = provider_error("503", Some("No endpoints"));
        assert_eq!(c, "provider-error");
        assert!(m.contains("No endpoints"));
        assert_eq!(provider_error("500", None).0, "provider-error");
    }

    #[test]
    fn models_parse() {
        let body = r#"{"data":[
          {"id":"z/model","name":"Zed","context_length":128000,"pricing":{"prompt":"0.000001","completion":"0.000002"}},
          {"id":"a/model","context_length":8192,"pricing":{"prompt":0,"completion":0}}]}"#;
        let m = parse_models(body).unwrap();
        assert_eq!(m[0].id, "a/model");
        assert_eq!(m[0].name, "a/model");
        assert_eq!(m[0].pricing.prompt, "0");
        assert_eq!(m[1].context_length, 128000);
        assert_eq!(m[1].pricing.completion, "0.000002");
    }
}
