//! Incremental Server-Sent Events parser for OpenRouter's streaming chat completions, plus
//! interpretation of each `data:` payload (OpenAI-compatible chunk, mid-stream error, usage).
//!
//! Bytes are buffered until a full line is available, so UTF-8 sequences and lines split
//! across network chunks are handled. Comment lines (`: OPENROUTER PROCESSING`) are ignored.

use serde::Deserialize;

use crate::types::AiUsage;

#[derive(Debug, Clone, PartialEq)]
pub enum SseEvent {
    /// The joined `data:` lines of one event.
    Data(String),
    /// `data: [DONE]`
    Done,
}

#[derive(Default)]
pub struct SseParser {
    buf: Vec<u8>,
    data: Vec<String>,
}

impl SseParser {
    pub fn new() -> Self {
        Self::default()
    }

    /// Feed raw bytes; returns every event completed by them.
    pub fn push(&mut self, bytes: &[u8]) -> Vec<SseEvent> {
        self.buf.extend_from_slice(bytes);
        let mut out = Vec::new();
        while let Some(nl) = self.buf.iter().position(|&b| b == b'\n') {
            let mut line: Vec<u8> = self.buf.drain(..=nl).collect();
            line.pop(); // \n
            if line.last() == Some(&b'\r') {
                line.pop();
            }
            let line = String::from_utf8_lossy(&line);
            self.line(&line, &mut out);
        }
        out
    }

    /// End of stream: dispatch a trailing event that had no blank line after it.
    pub fn finish(&mut self) -> Vec<SseEvent> {
        let mut out = Vec::new();
        if !self.buf.is_empty() {
            let rest = std::mem::take(&mut self.buf);
            let line = String::from_utf8_lossy(&rest).trim_end_matches('\r').to_string();
            self.line(&line, &mut out);
        }
        self.dispatch(&mut out);
        out
    }

    fn line(&mut self, line: &str, out: &mut Vec<SseEvent>) {
        if line.is_empty() {
            self.dispatch(out);
            return;
        }
        if line.starts_with(':') {
            return; // comment / keep-alive
        }
        let (field, value) = match line.split_once(':') {
            Some((f, v)) => (f, v.strip_prefix(' ').unwrap_or(v)),
            None => (line, ""),
        };
        if field == "data" {
            self.data.push(value.to_string());
        }
        // event:, id:, retry: are not used by OpenRouter.
    }

    fn dispatch(&mut self, out: &mut Vec<SseEvent>) {
        if self.data.is_empty() {
            return;
        }
        let data = std::mem::take(&mut self.data).join("\n");
        if data.trim() == "[DONE]" {
            out.push(SseEvent::Done);
        } else {
            out.push(SseEvent::Data(data));
        }
    }
}

/// What one `data:` payload means for the stream.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct ChunkInfo {
    pub delta: Option<String>,
    pub usage: Option<AiUsage>,
    /// Mid-stream error (`{"error": {...}}`, or `finish_reason: "error"`).
    pub error: Option<(String, String)>,
}

#[derive(Deserialize)]
struct RawChunk {
    #[serde(default)]
    choices: Vec<RawChoice>,
    usage: Option<RawUsage>,
    error: Option<RawError>,
}

#[derive(Deserialize)]
struct RawChoice {
    delta: Option<RawDelta>,
    finish_reason: Option<String>,
    error: Option<RawError>,
}

#[derive(Deserialize)]
struct RawDelta {
    content: Option<String>,
}

#[derive(Deserialize)]
struct RawUsage {
    #[serde(default)]
    prompt_tokens: u64,
    #[serde(default)]
    completion_tokens: u64,
    #[serde(default)]
    total_tokens: u64,
    cost: Option<f64>,
}

#[derive(Deserialize)]
pub(crate) struct RawError {
    pub code: Option<serde_json::Value>,
    pub message: Option<String>,
}

impl RawError {
    pub(crate) fn code_string(&self) -> String {
        match &self.code {
            Some(serde_json::Value::String(s)) => s.clone(),
            Some(serde_json::Value::Number(n)) => n.to_string(),
            _ => String::new(),
        }
    }
}

/// Interpret one data payload. Unparseable JSON is an error (the stream is corrupt).
pub fn interpret(data: &str) -> ChunkInfo {
    let raw: RawChunk = match serde_json::from_str(data) {
        Ok(r) => r,
        Err(_) => {
            return ChunkInfo {
                error: Some(("bad-response".into(), "OpenRouter sent an unreadable stream chunk.".into())),
                ..Default::default()
            }
        }
    };
    let mut info = ChunkInfo::default();
    if let Some(e) = raw.error {
        info.error = Some(super::client::provider_error(&e.code_string(), e.message.as_deref()));
    }
    let mut delta = String::new();
    for c in raw.choices {
        if let Some(d) = c.delta.and_then(|d| d.content) {
            delta.push_str(&d);
        }
        if info.error.is_none() {
            if let Some(e) = c.error {
                info.error = Some(super::client::provider_error(&e.code_string(), e.message.as_deref()));
            } else if c.finish_reason.as_deref() == Some("error") {
                info.error = Some(("provider-error".into(), "The model stopped with an error.".into()));
            }
        }
    }
    if !delta.is_empty() {
        info.delta = Some(delta);
    }
    info.usage = raw.usage.map(|u| AiUsage {
        prompt_tokens: u.prompt_tokens,
        completion_tokens: u.completion_tokens,
        total_tokens: if u.total_tokens > 0 { u.total_tokens } else { u.prompt_tokens + u.completion_tokens },
        cost: u.cost,
    });
    info
}

#[cfg(test)]
mod tests {
    use super::*;

    fn all(chunks: &[&[u8]]) -> Vec<SseEvent> {
        let mut p = SseParser::new();
        let mut out = Vec::new();
        for c in chunks {
            out.extend(p.push(c));
        }
        out.extend(p.finish());
        out
    }

    #[test]
    fn basic_events_and_done() {
        let ev = all(&[b"data: {\"a\":1}\n\ndata: {\"a\":2}\n\ndata: [DONE]\n\n"]);
        assert_eq!(
            ev,
            vec![SseEvent::Data("{\"a\":1}".into()), SseEvent::Data("{\"a\":2}".into()), SseEvent::Done]
        );
    }

    #[test]
    fn split_anywhere_including_inside_utf8() {
        let full = "data: {\"t\":\"héllo — ✓\"}\r\n\r\ndata: [DONE]\r\n\r\n".as_bytes();
        let whole = all(&[full]);
        for i in 0..full.len() {
            for j in i..full.len() {
                let ev = all(&[&full[..i], &full[i..j], &full[j..]]);
                assert_eq!(ev, whole, "split at {i},{j}");
            }
        }
        assert_eq!(whole[0], SseEvent::Data("{\"t\":\"héllo — ✓\"}".into()));
    }

    #[test]
    fn comments_and_other_fields_ignored() {
        let ev = all(&[b": OPENROUTER PROCESSING\n\n: keep-alive\nevent: x\nid: 3\ndata: {}\n\n"]);
        assert_eq!(ev, vec![SseEvent::Data("{}".into())]);
    }

    #[test]
    fn multi_line_data_joined_and_trailing_event_flushed() {
        let ev = all(&[b"data: a\ndata: b\n\ndata:c"]);
        assert_eq!(ev, vec![SseEvent::Data("a\nb".into()), SseEvent::Data("c".into())]);
    }

    #[test]
    fn interpret_delta_and_usage() {
        let i = interpret(r#"{"id":"x","choices":[{"index":0,"delta":{"role":"assistant","content":"Hi"},"finish_reason":null}]}"#);
        assert_eq!(i.delta.as_deref(), Some("Hi"));
        assert!(i.error.is_none());
        let i = interpret(r#"{"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15,"cost":0.0001}}"#);
        assert_eq!(i.delta, None);
        let u = i.usage.unwrap();
        assert_eq!((u.prompt_tokens, u.completion_tokens, u.total_tokens), (10, 5, 15));
        assert_eq!(u.cost, Some(0.0001));
    }

    #[test]
    fn interpret_errors() {
        let i = interpret(r#"{"error":{"code":429,"message":"Rate limit exceeded"},"choices":[{"delta":{"content":""},"finish_reason":"error"}]}"#);
        assert_eq!(i.error.unwrap().0, "rate-limited");
        let i = interpret(r#"{"choices":[{"delta":{"content":""},"finish_reason":"error","error":{"code":"server_error","message":"boom"}}]}"#);
        let (code, msg) = i.error.unwrap();
        assert_eq!(code, "provider-error");
        assert!(msg.contains("boom"));
        let i = interpret("not json");
        assert_eq!(i.error.unwrap().0, "bad-response");
    }
}
