//! The Claude API (Anthropic) as an AI provider, over plain HTTP (there is no official Rust
//! SDK): `POST /v1/messages` with `stream: true`, `GET /v1/models` (paginated).
//!
//! Request rules for API version `2026-10-21`: no `temperature` / `top_p` / `top_k` (400), no
//! assistant prefill. Thinking is adaptive and on by default (its text omitted); a job that
//! does not need it turns it off where the model allows (`thinking_param`). Effort is a fixed per-feature `output_config.effort`. Refusals fall back
//! server-side (`fallbacks: "default"` + beta header); a final `stop_reason: "refusal"` is
//! shown as `refused`. The key goes only in `x-api-key`, never in a body, URL or log.

use serde::Deserialize;
use serde_json::{json, Value};

use super::client::{net_error, ApiKey, ChatRequest, StreamError, MODELS_TIMEOUT};
use super::provider::{Effort, Provider, THINKING_ROOM, Thinking};
use super::sse::ChunkInfo;
use crate::types::{AiMessage, AiModel, AiPricing, AiUsage};

pub const DEFAULT_BASE_URL: &str = "https://api.anthropic.com";
pub const API_VERSION: &str = "2026-10-21";
/// Server-side refusal fallback (`fallbacks: "default"`).
pub const BETA_FALLBACK: &str = "server-side-fallback-2026-07-01";
pub const DEFAULT_MODEL: &str = "claude-opus-5-5";
/// Output budget per request (the model's own `max_tokens` caps it lower when smaller).
pub const MAX_TOKENS: u32 = 64_000;
pub const KEY_PREFIX: &str = "sk-ant-";
/// Pages of `GET /v1/models` read at most (100 models each).
const MAX_MODEL_PAGES: usize = 10;

pub(crate) fn auth_headers(key: &ApiKey) -> Vec<(&'static str, String)> {
    vec![("x-api-key", key.expose().to_string()), ("anthropic-version", API_VERSION.into())]
}

/// Anthropic keys start with `sk-ant-` (the server is the judge; see `fetch_models`).
pub fn key_shape_ok(key: &str) -> bool {
    let k = key.trim();
    k.starts_with(KEY_PREFIX) && k.len() >= 20 && !k.chars().any(char::is_whitespace)
}

// ------------------------------------------------------------------ models

struct Known {
    id: &'static str,
    name: &'static str,
    max_input: u64,
    max_output: u64,
}

/// Current models: the offline list (shown before a key is verified or when the list can't
/// be fetched). `GET /v1/models` carries no prices; those are in [`PRICES`].
const KNOWN: [Known; 4] = [
    Known { id: "claude-opus-5-5", name: "Claude Opus 5.5", max_input: 1_000_000, max_output: 128_000 },
    Known { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", max_input: 1_000_000, max_output: 128_000 },
    Known { id: "claude-haiku-5-5", name: "Claude Haiku 5.5", max_input: 1_000_000, max_output: 128_000 },
    Known { id: "claude-fable-5-2", name: "Claude Fable 5.2", max_input: 1_000_000, max_output: 128_000 },
];

/// List price in USD per million tokens. Cache writes are at the 5-minute TTL rate
/// (1.25 × input; the only TTL Peregrine uses); the cache-read rate differs per model.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Price {
    pub input: f64,
    pub output: f64,
    pub cache_read: f64,
    pub cache_write: f64,
}

const fn price(input: f64, output: f64, cache_read: f64) -> Price {
    Price { input, output, cache_read, cache_write: input * 1.25 }
}

/// Anthropic first-party list prices, checked against the claude-api model reference
/// (cached 2026-11-03). Where the reference gives no cache-read price, it is the general
/// 0.1 × input. Claude Haiku 5.5 has a second tier above [`HAIKU_TIER_TOKENS`].
const PRICES: &[(&str, Price)] = &[
    ("claude-fable-5-2", price(8.0, 40.0, 0.20)),
    ("claude-mythos-5-2", price(8.0, 40.0, 0.20)),
    ("claude-fable-5-1", price(10.0, 50.0, 0.25)),
    ("claude-mythos-5-1", price(10.0, 50.0, 0.25)),
    ("claude-fable-5", price(10.0, 50.0, 1.0)),
    ("claude-mythos-5", price(10.0, 50.0, 1.0)),
    ("claude-opus-5-5", price(4.0, 20.0, 0.20)),
    ("claude-opus-5", price(5.0, 25.0, 0.50)),
    ("claude-opus-4-8", price(5.0, 25.0, 0.50)),
    ("claude-opus-4-7", price(5.0, 25.0, 0.50)),
    ("claude-opus-4-6", price(5.0, 25.0, 0.50)),
    ("claude-sonnet-5-5", price(2.0, 10.0, 0.10)),
    ("claude-sonnet-5", price(2.0, 10.0, 0.20)),
    ("claude-sonnet-4-6", price(3.0, 15.0, 0.30)),
    ("claude-haiku-5-5", price(0.10, 0.50, 0.01)),
    ("claude-sonnet-4-5", price(3.0, 15.0, 0.30)),
    ("claude-opus-4-5", price(5.0, 25.0, 0.50)),
    ("claude-haiku-4-5", price(1.0, 5.0, 0.10)),
];
const HAIKU_5_5_LONG: Price = price(0.50, 2.50, 0.05);
/// Claude Haiku 5.5 bills a request at the higher tier when its prompt is above this.
pub const HAIKU_TIER_TOKENS: u64 = 100_000;

/// The alias of a dated snapshot id: `GET /v1/models` lists some models by their full id
/// (`claude-haiku-4-5-20251001`, or `claude-opus-4-5@20251101` on Vertex), and the picker
/// stores what it lists. Prices are kept per alias.
pub fn price_id(model: &str) -> &str {
    let m = model.trim();
    for sep in ['-', '@'] {
        if let Some((base, date)) = m.rsplit_once(sep) {
            if date.len() == 8 && date.bytes().all(|b| b.is_ascii_digit()) && base.starts_with("claude-") {
                return base;
            }
        }
    }
    m
}

/// List price of `model` for a request whose whole prompt is `prompt_tokens` (None = unknown).
pub fn list_price(model: &str, prompt_tokens: u64) -> Option<Price> {
    let id = price_id(model);
    if id == "claude-haiku-5-5" && prompt_tokens > HAIKU_TIER_TOKENS {
        return Some(HAIKU_5_5_LONG);
    }
    PRICES.iter().find(|(k, _)| *k == id).map(|(_, p)| *p)
}

/// USD for one request at list price: uncached input, cache writes, cache reads and output
/// each at their own rate. None when the model's price is unknown.
pub fn cost_usd(model: &str, u: &AiUsage) -> Option<f64> {
    let p = list_price(model, u.prompt_tokens)?;
    let input = u.prompt_tokens.saturating_sub(u.cache_read_tokens + u.cache_write_tokens);
    Some(
        (input as f64 * p.input
            + u.cache_write_tokens as f64 * p.cache_write
            + u.cache_read_tokens as f64 * p.cache_read
            + u.completion_tokens as f64 * p.output)
            / 1_000_000.0,
    )
}

/// USD per token as a decimal string, the way OpenRouter lists prices (the picker's format).
fn per_token(per_mtok: f64) -> String {
    let s = format!("{:.10}", per_mtok / 1_000_000.0);
    s.trim_end_matches('0').trim_end_matches('.').to_string()
}

/// Unknown price = empty strings (the picker shows "—").
fn pricing(id: &str) -> AiPricing {
    match list_price(id, 0) {
        Some(p) => AiPricing { prompt: per_token(p.input), completion: per_token(p.output) },
        None => AiPricing { prompt: String::new(), completion: String::new() },
    }
}

pub fn default_models() -> Vec<AiModel> {
    KNOWN
        .iter()
        .map(|k| AiModel {
            id: k.id.into(),
            name: k.name.into(),
            context_length: k.max_input,
            pricing: pricing(k.id),
            max_output_tokens: Some(k.max_output),
            supports_effort: Some(true),
        })
        .collect()
}

/// `max_tokens` sent for a model whose output cap is `model_max` (when known).
pub fn max_tokens_for(model_max: Option<u64>) -> u32 {
    match model_max {
        Some(m) if m > 0 => (m.min(MAX_TOKENS as u64)) as u32,
        _ => MAX_TOKENS,
    }
}

/// The `thinking` field for `thinking` on `model` (docs/ai-speed-and-cost.md §3.2), None = leave
/// it out (adaptive, the default). `Off` is said differently per model: Claude Haiku 5.5 takes
/// `disabled`, Claude Sonnet 5.5 `between_tools` (no other field beside it); Opus 5.5, Fable and
/// any model not known here cannot turn thinking off, so the field is left out and low effort
/// does the work.
pub fn thinking_param(model: &str, thinking: Thinking) -> Option<Value> {
    if thinking == Thinking::Adaptive {
        return None;
    }
    match price_id(model) {
        "claude-haiku-5-5" => Some(json!({ "type": "disabled" })),
        "claude-sonnet-5-5" => Some(json!({ "type": "between_tools" })),
        _ => None,
    }
}

/// `max_tokens` for a job whose reply needs `budget` tokens: exactly that when thinking is
/// really off on `model`, else the budget plus [`THINKING_ROOM`] (thinking shares it); never
/// above the model's own output cap.
pub fn job_max_tokens(model: &str, model_max: Option<u64>, budget: u32, thinking: Thinking) -> u32 {
    let want = if thinking_param(model, thinking).is_some() { budget } else { budget.saturating_add(THINKING_ROOM) };
    want.min(max_tokens_for(model_max)).max(1)
}

#[derive(Deserialize)]
struct Page {
    data: Vec<RawModel>,
    #[serde(default)]
    has_more: bool,
    last_id: Option<String>,
}

#[derive(Deserialize)]
struct RawModel {
    id: String,
    display_name: Option<String>,
    max_input_tokens: Option<u64>,
    max_tokens: Option<u64>,
    /// Untyped capability tree; only `effort.supported` is read.
    #[serde(default)]
    capabilities: Value,
}

/// One page of `GET /v1/models`: models, `has_more`, `last_id`.
pub fn parse_models_page(body: &str) -> Result<(Vec<AiModel>, bool, Option<String>), serde_json::Error> {
    let p: Page = serde_json::from_str(body)?;
    let models = p
        .data
        .into_iter()
        .map(|m| AiModel {
            name: m.display_name.filter(|n| !n.trim().is_empty()).unwrap_or_else(|| m.id.clone()),
            context_length: m.max_input_tokens.unwrap_or(0),
            pricing: pricing(&m.id),
            max_output_tokens: m.max_tokens,
            supports_effort: m.capabilities["effort"]["supported"].as_bool(),
            id: m.id,
        })
        .collect();
    Ok((models, p.has_more, p.last_id))
}

/// Percent-encode a query value (model ids are plain, but never trust a server's cursor).
fn query_escape(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

/// `GET /v1/models`, every page (`after_id` = the previous page's `last_id`). Also the key
/// check: a 401 here means the key is wrong.
pub async fn fetch_models(client: &reqwest::Client, base_url: &str, key: &ApiKey) -> Result<Vec<AiModel>, StreamError> {
    let url = format!("{}/v1/models", base_url.trim_end_matches('/'));
    let mut out: Vec<AiModel> = Vec::new();
    let mut after: Option<String> = None;
    for _ in 0..MAX_MODEL_PAGES {
        let page_url = match &after {
            Some(a) => format!("{url}?limit=100&after_id={}", query_escape(a)),
            None => format!("{url}?limit=100"),
        };
        let mut rb = client.get(&page_url).timeout(MODELS_TIMEOUT);
        for (k, v) in auth_headers(key) {
            rb = rb.header(k, v);
        }
        let resp = rb.send().await.map_err(|e| net_error(Provider::Anthropic, Some(key), &e))?;
        if !resp.status().is_success() {
            return Err(super::client::http_error(Provider::Anthropic, key, resp).await);
        }
        let body = resp.text().await.map_err(|e| net_error(Provider::Anthropic, Some(key), &e))?;
        let (models, more, last) = parse_models_page(&body)
            .map_err(|_| StreamError::new("bad-response", "The Claude API sent an unreadable model list."))?;
        for m in models {
            if !out.iter().any(|x| x.id == m.id) {
                out.push(m);
            }
        }
        match (more, last) {
            (true, Some(l)) if after.as_deref() != Some(l.as_str()) => after = Some(l),
            _ => break,
        }
    }
    Ok(out)
}

// ------------------------------------------------------------------ request

/// `POST /v1/messages` for a preview's messages: system messages become `system`, the rest
/// `messages`. With `cache_system` (a large stable prefix, the AI-6 voice samples) the system
/// is one text block marked `cache_control: ephemeral`; volatile content stays in the user
/// message after it.
pub fn build_request(
    base_url: &str,
    key: &ApiKey,
    model: &str,
    messages: &[AiMessage],
    max_tokens: u32,
    effort: Option<Effort>,
    cache_system: bool,
    thinking: Thinking,
) -> ChatRequest {
    let system: Vec<&str> = messages.iter().filter(|m| m.role == "system").map(|m| m.content.as_str()).collect();
    let turns: Vec<Value> = messages
        .iter()
        .filter(|m| m.role != "system")
        .map(|m| json!({ "role": m.role, "content": m.content }))
        .collect();
    let mut body = json!({
        "model": model,
        "max_tokens": max_tokens,
        "stream": true,
        "messages": turns,
        "fallbacks": "default",
    });
    // Left out only for a model whose capabilities say it has no effort control.
    if let Some(e) = effort {
        body["output_config"] = json!({ "effort": e.as_str() });
    }
    if let Some(t) = thinking_param(model, thinking) {
        body["thinking"] = t;
    }
    if !system.is_empty() {
        body["system"] = if cache_system {
            // One block per system message, the breakpoint on the last (it caches all of them):
            // answer chips keep `MAIL_CORE` byte-identical to every other stage and put their
            // fixed rules in a second block (docs/ai-speed-and-cost.md §3.3).
            let n = system.len();
            Value::Array(
                system
                    .iter()
                    .enumerate()
                    .map(|(i, t)| {
                        if i + 1 == n {
                            json!({ "type": "text", "text": t, "cache_control": { "type": "ephemeral" } })
                        } else {
                            json!({ "type": "text", "text": t })
                        }
                    })
                    .collect(),
            )
        } else {
            json!(system.join("\n\n"))
        };
    }
    ChatRequest {
        provider: Provider::Anthropic,
        url: format!("{}/v1/messages", base_url.trim_end_matches('/')),
        key: key.clone(),
        body,
    }
}

/// Split the first user turn at byte `at` into two text blocks, the first marked
/// `cache_control: ephemeral`: a stable prefix (the thread) that the next request of the same
/// session reuses. Nothing changes when `at` is not inside the text.
/// Answer chips (§5.4): cache breakpoints at several offsets of the user message (after
/// `<thread>` and after `<memory>`): every block but the last carries `cache_control`. Offsets
/// that are out of range, not increasing or not on a char boundary are skipped.
pub fn cache_user_prefixes(body: &mut Value, at: &[usize]) {
    let Some(turn) = body["messages"].as_array_mut().and_then(|t| t.iter_mut().find(|t| t["role"] == "user")) else { return };
    let Some(text) = turn["content"].as_str().map(str::to_string) else { return };
    let mut cuts: Vec<usize> = Vec::new();
    for &a in at {
        if a > 0 && a < text.len() && text.is_char_boundary(a) && cuts.last().is_none_or(|l| a > *l) {
            cuts.push(a);
        }
    }
    if cuts.is_empty() {
        return;
    }
    let mut blocks = Vec::new();
    let mut from = 0;
    for c in cuts {
        blocks.push(json!({ "type": "text", "text": &text[from..c], "cache_control": { "type": "ephemeral" } }));
        from = c;
    }
    blocks.push(json!({ "type": "text", "text": &text[from..] }));
    turn["content"] = Value::Array(blocks);
}

pub fn cache_user_prefix(body: &mut Value, at: usize) {
    let Some(turn) = body["messages"].as_array_mut().and_then(|t| t.iter_mut().find(|t| t["role"] == "user")) else { return };
    let Some(text) = turn["content"].as_str().map(str::to_string) else { return };
    if at == 0 || at >= text.len() || !text.is_char_boundary(at) {
        return;
    }
    turn["content"] = json!([
        { "type": "text", "text": &text[..at], "cache_control": { "type": "ephemeral" } },
        { "type": "text", "text": &text[at..] },
    ]);
}

// ------------------------------------------------------------------ errors

/// `{"type":"error","error":{"type","message"}}` → (type, message).
pub fn parse_error_body(body: &str) -> (Option<String>, Option<String>) {
    let v: Value = serde_json::from_str(body).unwrap_or(Value::Null);
    let e = &v["error"];
    (e["type"].as_str().map(String::from), e["message"].as_str().map(String::from))
}

fn with(base: &str, detail: Option<&str>) -> String {
    match detail.map(str::trim).filter(|d| !d.is_empty()) {
        Some(d) => format!("{base} ({d})"),
        None => base.to_string(),
    }
}

fn wait_text(secs: Option<u64>) -> String {
    match secs {
        Some(0) | None => "Wait a moment, then try again.".into(),
        Some(1) => "Try again in 1 second.".into(),
        Some(s) if s < 120 => format!("Try again in {s} seconds."),
        Some(s) => format!("Try again in {} minutes.", s.div_ceil(60)),
    }
}

/// An error `type` (mid-stream `error` event, or a body without a telling status) → code.
fn type_error(ty: &str, msg: Option<&str>) -> (String, String) {
    let (c, m) = match ty {
        "authentication_error" => ("invalid-key", "Your Claude API key was rejected. Check it in Settings.".to_string()),
        "permission_error" => ("forbidden", with("Your Claude API key can't use this model or feature", msg)),
        "not_found_error" => ("model-unavailable", with("The selected Claude model is not available", msg)),
        "request_too_large" => ("too-long", "The request is too large for the Claude API.".to_string()),
        "rate_limit_error" => ("rate-limited", format!("The Claude API is rate-limiting requests. {}", wait_text(None))),
        "overloaded_error" => ("provider-error", "The Claude API is overloaded right now. Try again in a moment.".to_string()),
        "billing_error" => ("insufficient-credits", "Your Anthropic account is out of credits.".to_string()),
        "timeout_error" => ("timeout", "The Claude API timed out. Try again.".to_string()),
        "invalid_request_error" => ("bad-request", with("The Claude API rejected the request", msg)),
        _ => ("provider-error", with("The Claude API returned an error", msg)),
    };
    (c.into(), m)
}

/// HTTP status (+ body error type) → the codes the OpenRouter path uses.
pub fn status_error(status: u16, ty: Option<&str>, msg: Option<&str>, retry_after: Option<u64>) -> StreamError {
    let (code, message) = match status {
        401 => type_error("authentication_error", msg),
        402 => type_error("billing_error", msg),
        403 => type_error("permission_error", msg),
        404 => type_error("not_found_error", msg),
        408 => type_error("timeout_error", msg),
        413 => type_error("request_too_large", msg),
        429 => ("rate-limited".into(), format!("The Claude API is rate-limiting requests. {}", wait_text(retry_after))),
        529 => type_error("overloaded_error", msg),
        400 => match ty {
            Some("billing_error") => type_error("billing_error", msg),
            _ => type_error("invalid_request_error", msg),
        },
        500..=599 => ("provider-error".into(), with("The Claude API had a server error. Try again", msg)),
        _ => type_error(ty.unwrap_or(""), msg),
    };
    StreamError { code, message, retry_after: if status == 429 { retry_after } else { None }, usage: None }
}

fn category_label(c: &str) -> String {
    match c {
        "cyber" => "cybersecurity policy".into(),
        "bio" => "biology policy".into(),
        "reasoning_extraction" => "it asked for the model's internal reasoning".into(),
        "frontier_llm" => "AI-development policy".into(),
        "general_harms" => "usage policy".into(),
        other => other.replace('_', " "),
    }
}

/// `stop_reason: "refusal"` → the message the user sees.
pub fn refusal_message(details: &Value) -> String {
    let mut s = "Claude declined this request".to_string();
    if let Some(c) = details["category"].as_str().filter(|c| !c.is_empty()) {
        s.push_str(&format!(" ({})", category_label(c)));
    }
    s.push('.');
    if let Some(e) = details["explanation"].as_str().map(str::trim).filter(|e| !e.is_empty()) {
        s.push(' ');
        s.push_str(e);
    }
    s.push_str(" Nothing was changed. Rephrase it, or pick another model.");
    s
}

// ------------------------------------------------------------------ stream

/// Running totals across one stream's events.
#[derive(Debug, Default)]
pub struct StreamState {
    input: u64,
    cache_write: u64,
    cache_read: u64,
    output: u64,
}

impl StreamState {
    fn take_usage(&mut self, u: &Value) {
        let n = |k: &str| u[k].as_u64();
        if let Some(v) = n("input_tokens") {
            self.input = v;
        }
        if let Some(v) = n("cache_creation_input_tokens") {
            self.cache_write = v;
        }
        if let Some(v) = n("cache_read_input_tokens") {
            self.cache_read = v;
        }
        if let Some(v) = n("output_tokens") {
            self.output = v;
        }
    }

    /// Totals so far (`prompt_tokens` includes cache reads and writes).
    pub(crate) fn usage(&self) -> AiUsage {
        let prompt = self.input + self.cache_write + self.cache_read;
        AiUsage {
            prompt_tokens: prompt,
            completion_tokens: self.output,
            total_tokens: prompt + self.output,
            cost: None,
            cache_read_tokens: self.cache_read,
            cache_write_tokens: self.cache_write,
        }
    }
}

/// One SSE event of a Messages stream. Only `text_delta`s are rendered; thinking, signature
/// and tool-input deltas and non-text blocks (`thinking`, `fallback`, …) are ignored. A
/// server-side fallback continues on the same stream, so text keeps flowing.
pub fn interpret(st: &mut StreamState, event: Option<&str>, data: &str) -> ChunkInfo {
    let mut info = ChunkInfo::default();
    let v: Value = match serde_json::from_str(data) {
        Ok(v) => v,
        Err(_) => {
            info.error = Some(("bad-response".into(), "The Claude API sent an unreadable stream event.".into()));
            return info;
        }
    };
    let ty = v["type"].as_str().or(event).unwrap_or("");
    match ty {
        "message_start" => st.take_usage(&v["message"]["usage"]),
        "content_block_delta" => {
            let d = &v["delta"];
            if d["type"].as_str() == Some("text_delta") {
                if let Some(t) = d["text"].as_str().filter(|t| !t.is_empty()) {
                    info.delta = Some(t.to_string());
                }
            }
        }
        "message_delta" => {
            st.take_usage(&v["usage"]);
            info.usage = Some(st.usage());
            if v["delta"]["stop_reason"].as_str() == Some("max_tokens") {
                info.cut = true;
            }
            if v["delta"]["stop_reason"].as_str() == Some("refusal") {
                let details = if v["delta"]["stop_details"].is_object() { &v["delta"]["stop_details"] } else { &v["stop_details"] };
                info.error = Some(("refused".into(), refusal_message(details)));
            }
        }
        "message_stop" => info.done = true,
        "error" => {
            let e = &v["error"];
            info.error = Some(type_error(e["type"].as_str().unwrap_or(""), e["message"].as_str()));
        }
        // ping, content_block_start, content_block_stop, and anything new.
        _ => {}
    }
    info
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: &str = "sk-ant-api03-0123456789-SECRETKEY";

    #[test]
    fn request_body_and_headers() {
        let key = ApiKey::new(KEY).unwrap();
        let msgs = vec![AiMessage::system("Be brief."), AiMessage::user("Hello")];
        let r = build_request("https://api.anthropic.com/", &key, "claude-opus-5-5", &msgs, 64_000, Some(Effort::Low), false, Thinking::Adaptive);
        assert_eq!(r.url, "https://api.anthropic.com/v1/messages");
        let b = &r.body;
        assert_eq!(b["model"], "claude-opus-5-5");
        assert_eq!(b["max_tokens"], 64_000);
        assert_eq!(b["stream"], true);
        assert_eq!(b["system"], "Be brief.");
        assert_eq!(b["messages"], json!([{ "role": "user", "content": "Hello" }]));
        assert_eq!(b["output_config"], json!({ "effort": "low" }));
        assert_eq!(b["fallbacks"], "default");
        for banned in ["temperature", "top_p", "top_k", "thinking"] { // thinking: adaptive = no field
            assert!(b.get(banned).is_none(), "{banned} must never be sent");
        }
        assert_eq!(b["messages"].as_array().unwrap().last().unwrap()["role"], "user", "no assistant prefill");
        let h = r.headers();
        let get = |n: &str| h.iter().find(|(k, _)| *k == n).map(|(_, v)| v.clone());
        assert_eq!(get("x-api-key").as_deref(), Some(KEY));
        assert_eq!(get("anthropic-version").as_deref(), Some("2026-10-21"));
        assert_eq!(get("content-type").as_deref(), Some("application/json"));
        assert_eq!(get("anthropic-beta").as_deref(), Some("server-side-fallback-2026-07-01"));
        assert!(get("Authorization").is_none());
        assert!(!b.to_string().contains("SECRET") && !format!("{r:?}").contains("SECRET"));

        // Cached system prefix: an array with one ephemeral text block.
        let r = build_request("https://x", &key, "m", &msgs, 100, Some(Effort::Medium), true, Thinking::Adaptive);
        assert_eq!(r.body["system"], json!([{ "type": "text", "text": "Be brief.", "cache_control": { "type": "ephemeral" } }]));
        assert_eq!(r.body["output_config"]["effort"], "medium");
        // A model without effort control: the field is left out entirely.
        let r = build_request("https://x", &key, "m", &msgs, 100, None, false, Thinking::Adaptive);
        assert!(r.body.get("output_config").is_none());
    }

    #[test]
    fn list_prices_and_cost() {
        let p = list_price("claude-opus-5-5", 10).unwrap();
        assert_eq!((p.input, p.output, p.cache_read, p.cache_write), (4.0, 20.0, 0.20, 5.0));
        assert_eq!(list_price("claude-sonnet-5-5", 0).unwrap().cache_read, 0.10);
        assert_eq!(list_price("claude-fable-5-2", 0).unwrap().cache_write, 10.0);
        assert_eq!(list_price("claude-haiku-5-5", 100_000).unwrap().input, 0.10);
        assert_eq!(list_price("claude-haiku-5-5", 100_001).unwrap().input, 0.50);
        assert!(list_price("claude-unknown-9", 0).is_none());
        // 1M uncached in + 1M cache write + 1M cache read + 1M out on Opus 5.5:
        // 4 + 5 + 0.20 + 20 = 29.20 USD.
        let u = AiUsage {
            prompt_tokens: 3_000_000,
            completion_tokens: 1_000_000,
            total_tokens: 4_000_000,
            cost: None,
            cache_read_tokens: 1_000_000,
            cache_write_tokens: 1_000_000,
        };
        assert!((cost_usd("claude-opus-5-5", &u).unwrap() - 29.20).abs() < 1e-9);
        assert!(cost_usd("nope", &u).is_none());
        // The picker's per-token strings.
        assert_eq!(pricing("claude-haiku-5-5").prompt, "0.0000001");
        assert_eq!(pricing("claude-sonnet-5-5").completion, "0.00001");
    }

    #[test]
    fn dated_snapshot_ids_price_as_their_alias() {
        // What GET /v1/models lists for some models, and what the picker then stores.
        assert_eq!(price_id("claude-haiku-4-5-20251001"), "claude-haiku-4-5");
        assert_eq!(price_id("claude-opus-4-5@20251101"), "claude-opus-4-5");
        assert_eq!(price_id("claude-opus-5-5"), "claude-opus-5-5");
        assert_eq!(price_id("claude-opus-4-8"), "claude-opus-4-8", "a version number is not a date");
        assert_eq!(price_id("claude-x-1234567"), "claude-x-1234567", "seven digits is not a date");
        assert_eq!(list_price("claude-haiku-4-5-20251001", 0).unwrap().input, 1.0);
        assert_eq!(list_price("claude-sonnet-4-5-20250929", 0).unwrap().output, 15.0);
        assert_eq!(list_price("claude-opus-4-5-20251101", 0).unwrap().cache_read, 0.50);
        assert_eq!(list_price("claude-haiku-5-5-20261001", 200_000).unwrap().input, 0.50, "long tier too");
        let u = AiUsage { prompt_tokens: 1_000_000, completion_tokens: 0, total_tokens: 1_000_000, cost: None, cache_read_tokens: 0, cache_write_tokens: 0 };
        assert_eq!(cost_usd("claude-haiku-4-5-20251001", &u), Some(1.0));
        // The picker shows the same price for the dated id.
        assert_eq!(pricing("claude-haiku-4-5-20251001").prompt, "0.000001");
    }

    #[test]
    fn key_shape() {
        assert!(key_shape_ok("  sk-ant-api03-abcdefghijklmnop  "));
        assert!(!key_shape_ok("sk-or-v1-abcdefghijklmnopqrstu"));
        assert!(!key_shape_ok("sk-ant-short"));
        assert!(!key_shape_ok("sk-ant-api03 abcdefghijklmnop"));
    }

    #[test]
    fn stream_events() {
        let mut st = StreamState::default();
        let i = interpret(&mut st, Some("message_start"), r#"{"type":"message_start","message":{"id":"m","model":"claude-opus-5-5","usage":{"input_tokens":120,"cache_read_input_tokens":30,"output_tokens":1}}}"#);
        assert_eq!(i, ChunkInfo::default());
        // thinking block and its deltas are ignored
        assert!(interpret(&mut st, None, r#"{"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}"#).delta.is_none());
        assert!(interpret(&mut st, None, r#"{"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"hmm"}}"#).delta.is_none());
        assert!(interpret(&mut st, None, r#"{"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"abc"}}"#).delta.is_none());
        assert!(interpret(&mut st, None, r#"{"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{"}}"#).delta.is_none());
        assert!(interpret(&mut st, None, r#"{"type":"content_block_start","index":1,"content_block":{"type":"fallback","from":{"model":"a"},"to":{"model":"b"}}}"#).delta.is_none());
        let i = interpret(&mut st, None, r#"{"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Hi"}}"#);
        assert_eq!(i.delta.as_deref(), Some("Hi"));
        assert_eq!(interpret(&mut st, Some("ping"), r#"{"type": "ping"}"#), ChunkInfo::default());
        let i = interpret(&mut st, None, r#"{"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":42}}"#);
        let u = i.usage.unwrap();
        assert_eq!((u.prompt_tokens, u.completion_tokens, u.total_tokens), (150, 42, 192));
        assert!(i.error.is_none());
        assert!(interpret(&mut st, None, r#"{"type":"message_stop"}"#).done);
        // event name used when the payload has no type
        assert!(interpret(&mut st, Some("message_stop"), "{}").done);
    }

    #[test]
    fn refusal_and_errors() {
        let mut st = StreamState::default();
        let i = interpret(&mut st, None, r#"{"type":"message_delta","delta":{"stop_reason":"refusal","stop_details":{"type":"refusal","category":"cyber","explanation":"Exploit development."}},"usage":{"output_tokens":0}}"#);
        let (c, m) = i.error.unwrap();
        assert_eq!(c, "refused");
        assert!(m.contains("declined") && m.contains("cybersecurity") && m.contains("Exploit development."), "{m}");
        let (c, _) = interpret(&mut st, None, r#"{"type":"message_delta","delta":{"stop_reason":"refusal","stop_details":null}}"#).error.unwrap();
        assert_eq!(c, "refused");
        let (c, m) = interpret(&mut st, Some("error"), r#"{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}"#).error.unwrap();
        assert_eq!(c, "provider-error");
        assert!(m.contains("overloaded"));
        assert_eq!(interpret(&mut st, None, "not json").error.unwrap().0, "bad-response");

        assert_eq!(status_error(401, Some("authentication_error"), None, None).code, "invalid-key");
        assert_eq!(status_error(403, None, None, None).code, "forbidden");
        assert_eq!(status_error(404, Some("not_found_error"), Some("model: nope"), None).code, "model-unavailable");
        assert_eq!(status_error(413, None, None, None).code, "too-long");
        let e = status_error(429, Some("rate_limit_error"), None, Some(17));
        assert_eq!((e.code.as_str(), e.retry_after), ("rate-limited", Some(17)));
        assert!(e.message.contains("17 seconds"));
        assert_eq!(status_error(529, None, None, None).code, "provider-error");
        assert_eq!(status_error(503, None, None, None).code, "provider-error");
        assert_eq!(status_error(400, Some("billing_error"), None, None).code, "insufficient-credits");
        assert_eq!(status_error(400, Some("invalid_request_error"), Some("bad"), None).code, "bad-request");
        assert_eq!(parse_error_body(r#"{"type":"error","error":{"type":"x","message":"y"}}"#), (Some("x".into()), Some("y".into())));
    }

    #[test]
    fn models_pages_and_known_list() {
        let (m, more, last) = parse_models_page(
            r#"{"data":[{"type":"model","id":"claude-opus-5-5","display_name":"Claude Opus 5.5","created_at":"2026-10-01T00:00:00Z","max_input_tokens":1000000,"max_tokens":128000,
                         "capabilities":{"effort":{"supported":true,"low":{"supported":true}}}},
                        {"type":"model","id":"claude-new-9","display_name":"","created_at":"2026-11-01T00:00:00Z"},
                        {"type":"model","id":"claude-haiku-4-5","display_name":"Claude Haiku 4.5","created_at":"2025-10-01T00:00:00Z","max_input_tokens":200000,"max_tokens":64000,
                         "capabilities":{"effort":{"supported":false}}}],
                "has_more":true,"first_id":"claude-opus-5-5","last_id":"claude-new-9"}"#,
        )
        .unwrap();
        assert!(more);
        assert_eq!(last.as_deref(), Some("claude-new-9"));
        assert_eq!(m[0].context_length, 1_000_000);
        assert_eq!(m[0].max_output_tokens, Some(128_000));
        assert_eq!(m[0].pricing.prompt, "0.000004");
        assert_eq!(m[1].name, "claude-new-9");
        assert_eq!(m[1].pricing.prompt, "", "unknown price");
        assert_eq!((m[0].supports_effort, m[1].supports_effort, m[2].supports_effort), (Some(true), None, Some(false)));
        let ids: Vec<String> = default_models().into_iter().map(|m| m.id).collect();
        assert_eq!(ids, ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-2"]);
        assert!(ids.iter().all(|i| !i.chars().rev().take(8).all(|c| c.is_ascii_digit())), "no date suffixes");
        assert_eq!(max_tokens_for(Some(8192)), 8192);
        assert_eq!(max_tokens_for(Some(128_000)), 64_000);
        assert_eq!(max_tokens_for(None), 64_000);
    }

    #[test]
    fn thinking_off_per_model_and_max_tokens_per_job() {
        let key = ApiKey::new(KEY).unwrap();
        let msgs = vec![AiMessage::system("S"), AiMessage::user("U")];
        let body = |m: &str, t| build_request("https://x", &key, m, &msgs, 360, Some(Effort::Low), false, t).body;
        assert_eq!(body("claude-haiku-5-5", Thinking::Off)["thinking"], json!({ "type": "disabled" }));
        assert_eq!(body("claude-haiku-5-5-20261001", Thinking::Off)["thinking"], json!({ "type": "disabled" }), "snapshot ids too");
        assert_eq!(body("claude-sonnet-5-5", Thinking::Off)["thinking"], json!({ "type": "between_tools" }));
        for m in ["claude-opus-5-5", "claude-fable-5-2", "claude-new-9"] {
            assert!(body(m, Thinking::Off).get("thinking").is_none(), "{m} cannot turn thinking off");
        }
        assert!(body("claude-haiku-5-5", Thinking::Adaptive).get("thinking").is_none());
        // Thinking really off: the job's own budget. Otherwise the budget plus room, capped.
        assert_eq!(job_max_tokens("claude-haiku-5-5", Some(128_000), 360, Thinking::Off), 360);
        assert_eq!(job_max_tokens("claude-opus-5-5", Some(128_000), 360, Thinking::Off), 16_360);
        assert_eq!(job_max_tokens("claude-sonnet-5-5", None, 900, Thinking::Adaptive), 16_900);
        assert_eq!(job_max_tokens("claude-sonnet-5-5", Some(2_000), 900, Thinking::Adaptive), 2_000);
        // A cached system made of two messages: two blocks, one breakpoint, on the second.
        let two = vec![AiMessage::system("CORE"), AiMessage::system("RULES"), AiMessage::user("U")];
        let r = build_request("https://x", &key, "m", &two, 100, None, true, Thinking::Adaptive);
        assert_eq!(
            r.body["system"],
            json!([{ "type": "text", "text": "CORE" }, { "type": "text", "text": "RULES", "cache_control": { "type": "ephemeral" } }])
        );
        let r = build_request("https://x", &key, "m", &two, 100, None, false, Thinking::Adaptive);
        assert_eq!(r.body["system"], "CORE\n\nRULES");
    }
}
