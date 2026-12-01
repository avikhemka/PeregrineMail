//! OpenRouter HTTP client: request building, streaming chat completions, models list.
//!
//! The API key lives only in [`ApiKey`], whose `Debug` is redacted and which has no
//! `Display`; it is added to the `Authorization` header at send time and scrubbed from
//! any error text that could echo it. Nothing here logs request bodies (they contain mail).

use std::time::Duration;

use serde::Deserialize;
use serde_json::json;

use super::sse::{interpret, SseEvent, SseParser};
use crate::types::{AiMessage, AiModel, AiPricing, AiUsage};

pub const DEFAULT_BASE_URL: &str = "https://openrouter.ai/api/v1";
/// App attribution (OpenRouter `X-Title`). Generic on purpose.
pub const APP_TITLE: &str = "Peregrine Mail";
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
/// Max wait for the response headers, and then between two stream chunks.
pub const IDLE_TIMEOUT: Duration = Duration::from_secs(60);
/// Hard cap on a whole streamed completion.
pub const TOTAL_TIMEOUT: Duration = Duration::from_secs(300);
const MODELS_TIMEOUT: Duration = Duration::from_secs(20);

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

/// A fully built chat request. `Debug` never shows the key.
#[derive(Debug, Clone)]
pub struct ChatRequest {
    pub url: String,
    pub key: ApiKey,
    pub body: serde_json::Value,
}

impl ChatRequest {
    /// Every header sent, with the Authorization value as sent. Tests only look at names.
    pub fn headers(&self) -> Vec<(&'static str, String)> {
        vec![
            ("Authorization", format!("Bearer {}", self.key.expose())),
            ("Content-Type", "application/json".into()),
            ("Accept", "text/event-stream".into()),
            ("X-Title", APP_TITLE.into()),
        ]
    }
}

pub fn build_chat_request(
    base_url: &str,
    key: &ApiKey,
    model: &str,
    messages: &[AiMessage],
    max_tokens: u32,
    temperature: f32,
) -> ChatRequest {
    ChatRequest {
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
    reqwest::Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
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

#[derive(Debug, Clone, PartialEq)]
pub enum StreamError {
    /// (code, message) ready for `ai:error`.
    Api(String, String),
}

impl StreamError {
    fn new(code: &str, msg: impl Into<String>) -> Self {
        Self::Api(code.into(), msg.into())
    }
    pub fn parts(&self) -> (&str, &str) {
        match self {
            Self::Api(c, m) => (c, m),
        }
    }
}

fn net_error(key: Option<&ApiKey>, e: &reqwest::Error) -> StreamError {
    if e.is_timeout() {
        return StreamError::new("timeout", "OpenRouter did not respond in time.");
    }
    // Strip the URL (no secret in it, but keep messages short) and any key echo.
    let text = e.without_url_ref().to_string();
    let text = key.map(|k| k.scrub(&text)).unwrap_or(text);
    StreamError::new("network", format!("Could not reach OpenRouter: {text}"))
}

trait WithoutUrl {
    fn without_url_ref(&self) -> String;
}
impl WithoutUrl for reqwest::Error {
    fn without_url_ref(&self) -> String {
        let mut s = self.to_string();
        if let Some(u) = self.url() {
            s = s.replace(&format!(" for url ({u})"), "").replace(u.as_str(), "openrouter");
        }
        s
    }
}

/// Error from a non-2xx response body (`{"error":{"code","message"}}`).
async fn http_error(key: &ApiKey, resp: reqwest::Response) -> StreamError {
    let status = resp.status().as_u16();
    let body = tokio::time::timeout(Duration::from_secs(10), resp.text()).await.ok().and_then(|r| r.ok());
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
    StreamError::Api(c, m)
}

/// Send `req` and stream it: `on_delta` per token chunk. Returns the full text and usage.
/// Dropping the future (task abort) drops the response and closes the connection.
pub async fn stream_chat(
    client: &reqwest::Client,
    req: &ChatRequest,
    mut on_delta: impl FnMut(&str),
) -> Result<(String, Option<AiUsage>), StreamError> {
    let fut = async {
        let mut rb = client.post(&req.url).json(&req.body);
        for (k, v) in req.headers() {
            rb = rb.header(k, v);
        }
        let mut resp = match tokio::time::timeout(IDLE_TIMEOUT, rb.send()).await {
            Err(_) => return Err(StreamError::new("timeout", "OpenRouter did not respond in time.")),
            Ok(Err(e)) => return Err(net_error(Some(&req.key), &e)),
            Ok(Ok(r)) => r,
        };
        if !resp.status().is_success() {
            return Err(http_error(&req.key, resp).await);
        }
        let mut parser = SseParser::new();
        let mut text = String::new();
        let mut usage = None;
        let mut done = false;
        let mut handle = |events: Vec<SseEvent>,
                          text: &mut String,
                          usage: &mut Option<AiUsage>,
                          done: &mut bool|
         -> Result<(), StreamError> {
            for ev in events {
                match ev {
                    SseEvent::Done => *done = true,
                    SseEvent::Data(d) => {
                        let info = interpret(&d);
                        if let Some(delta) = info.delta {
                            text.push_str(&delta);
                            on_delta(&delta);
                        }
                        if info.usage.is_some() {
                            *usage = info.usage;
                        }
                        if let Some((c, m)) = info.error {
                            return Err(StreamError::Api(c, req.key.scrub(&m)));
                        }
                    }
                }
            }
            Ok(())
        };
        while !done {
            let chunk = match tokio::time::timeout(IDLE_TIMEOUT, resp.chunk()).await {
                Err(_) => return Err(StreamError::new("timeout", "The model stopped responding.")),
                Ok(Err(e)) => return Err(net_error(Some(&req.key), &e)),
                Ok(Ok(c)) => c,
            };
            match chunk {
                Some(bytes) => handle(parser.push(&bytes), &mut text, &mut usage, &mut done)?,
                None => {
                    handle(parser.finish(), &mut text, &mut usage, &mut done)?;
                    break;
                }
            }
        }
        if !done && text.is_empty() {
            return Err(StreamError::new("bad-response", "The stream ended before any text arrived."));
        }
        Ok((text, usage))
    };
    match tokio::time::timeout(TOTAL_TIMEOUT, fut).await {
        Ok(r) => r,
        Err(_) => Err(StreamError::new("timeout", "The response took too long and was stopped.")),
    }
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
            }
        })
        .collect();
    out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    Ok(out)
}

/// `GET /models` (public metadata; no key is sent).
pub async fn fetch_models(client: &reqwest::Client, base_url: &str) -> Result<Vec<AiModel>, StreamError> {
    let url = format!("{}/models", base_url.trim_end_matches('/'));
    let resp = client
        .get(&url)
        .header("X-Title", APP_TITLE)
        .timeout(MODELS_TIMEOUT)
        .send()
        .await
        .map_err(|e| net_error(None, &e))?;
    if !resp.status().is_success() {
        let (c, m) = provider_error(&resp.status().as_u16().to_string(), None);
        return Err(StreamError::Api(c, m));
    }
    let body = resp.text().await.map_err(|e| net_error(None, &e))?;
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
