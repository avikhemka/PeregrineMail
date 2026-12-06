//! Insights' optional AI write-up (docs/insights.md §3 card 6): one request the user asks for and
//! confirms, carrying a chapter's numbers and trait ids only. No names, addresses, subjects or
//! mail text can be in it (the payload is checked here, whatever the UI sends). The reply is
//! kept only when every number in it is one of the payload's.

use std::collections::HashSet;

use serde_json::Value;

use super::client::{self, Meter};
use super::jobs::Job;
use super::provider::{Effort, Provider, Thinking};
use super::spend::{self, Recorder};
use super::{AiService, anthropic, context};
use crate::types::{AiMessage, AiUsage, CmdError, CmdResult};

/// `ai_usage.kind` of the write-up (Settings › AI › Spend lists it).
pub const KIND_INSIGHTS: &str = "insights";
/// `ai_cache` row: kind and the thread id it is filed under.
pub const CACHE_KIND: &str = "insights_profile";
pub const CACHE_THREAD: &str = "_insights";
pub const MAX_WORDS: usize = 120;
const MAX_TOKENS: u32 = 400;

fn err(code: &str, msg: &str) -> CmdError {
    CmdError::new(code, msg)
}

/// A key or a trait id: lowercase start, letters, digits and underscores, at most 40.
fn is_id(s: &str) -> bool {
    !s.is_empty() && s.len() <= 40 && s.as_bytes()[0].is_ascii_lowercase() && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

/// True when `v` holds only numbers, booleans, nulls and ids (as keys and as strings): nothing a
/// name, an address, a subject or mail text could hide in.
pub fn numbers_only(v: &Value) -> bool {
    match v {
        Value::Null | Value::Bool(_) | Value::Number(_) => true,
        Value::String(s) => is_id(s),
        Value::Array(a) => a.len() <= 64 && a.iter().all(numbers_only),
        Value::Object(o) => o.len() <= 64 && o.iter().all(|(k, x)| is_id(k) && numbers_only(x)),
    }
}

/// Every number in the payload, normalised ("2,051" and "2051" alike; "94.0" as "94").
pub fn payload_numbers(v: &Value, out: &mut HashSet<String>) {
    match v {
        Value::Number(n) => {
            if let Some(f) = n.as_f64() {
                out.insert(norm(f));
                // A share stored as 0.94 may be written as 94%.
                if f > 0.0 && f < 1.0 {
                    out.insert(norm((f * 100.0).round()));
                }
            }
        }
        Value::Array(a) => a.iter().for_each(|x| payload_numbers(x, out)),
        Value::Object(o) => o.values().for_each(|x| payload_numbers(x, out)),
        _ => {}
    }
}

fn norm(f: f64) -> String {
    if (f - f.round()).abs() < 1e-9 { format!("{}", f.round() as i64) } else { format!("{:.1}", f).trim_end_matches('0').trim_end_matches('.').to_string() }
}

/// The numbers written in `text` ("2,051", "94%", "1.5").
pub fn text_numbers(text: &str) -> Vec<String> {
    let re = regex::Regex::new(r"\d[\d,]*(?:\.\d+)?").expect("re");
    re.find_iter(text)
        .filter_map(|m| m.as_str().replace(',', "").parse::<f64>().ok())
        .map(norm)
        .collect()
}

/// What is sent for a chapter: its numbers made display-ready, so the reply can write them as a
/// person would and still pass `check_output` ("10 am to 11 am" from an hour of 10, hours from
/// a reply time in seconds, "26 of the last 30 days"). Numbers and ids only, like the chapter.
pub fn send_payload(chapter: &Value) -> Value {
    let mut out = serde_json::Map::new();
    let Some(o) = chapter.as_object() else { return Value::Object(out) };
    let h12 = |h: i64| {
        let x = h.rem_euclid(24);
        (if x % 12 == 0 { 12 } else { x % 12 }, if x < 12 { "am" } else { "pm" })
    };
    for (k, v) in o {
        match k.as_str() {
            "writeHour" => {
                if let Some(h) = v.as_i64() {
                    let ((a, ap), (b, bp)) = (h12(h), h12(h + 1));
                    out.insert("writeFrom".into(), a.into());
                    out.insert("writeFromPart".into(), ap.into());
                    out.insert("writeTo".into(), b.into());
                    out.insert("writeToPart".into(), bp.into());
                }
            }
            "trait_quick" => {
                if let Some(secs) = v.as_f64() {
                    if secs < 3600.0 {
                        out.insert("trait_quick_minutes".into(), ((secs / 60.0).floor() as i64).into());
                    } else {
                        out.insert("trait_quick_hours".into(), ((secs / 3600.0).floor() as i64).into());
                    }
                }
            }
            _ => {
                out.insert(k.clone(), v.clone());
            }
        }
    }
    if o.contains_key("trait_steady") {
        out.insert("steadyOfDays".into(), 30.into());
    }
    out.insert("windowDays".into(), 90.into());
    Value::Object(out)
}

/// The output is kept only when every number in it is in the payload, it has no emoji and no
/// exclamation mark, and it is at most `MAX_WORDS` words.
pub fn check_output(text: &str, payload: &Value) -> bool {
    let mut allowed = HashSet::new();
    payload_numbers(payload, &mut allowed);
    let t = text.trim();
    !t.is_empty()
        && t.split_whitespace().count() <= MAX_WORDS
        && !t.contains('!')
        && !t.chars().any(|c| (c as u32) >= 0x1F000 || ('\u{2600}'..='\u{27BF}').contains(&c))
        && text_numbers(t).iter().all(|n| allowed.contains(n))
}

pub fn messages(payload: &Value) -> Vec<AiMessage> {
    let system = format!(
        "You write a short profile of how someone handles their email, from numbers only. At most {MAX_WORDS} words, second person (\"you\"), \
         plain and calm. Use only the numbers given, written exactly as given; never invent a number, a name, or a comparison with other people. \
         No praise words, no exclamation marks, no emoji, no headings or lists."
    );
    vec![AiMessage::system(system), AiMessage { role: "user".into(), content: format!("<numbers>\n{}\n</numbers>", serde_json::to_string_pretty(payload).unwrap_or_default()) }]
}

/// What the confirm sheet shows: the provider, the model and the estimated cost (USD).
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteupPreview {
    pub provider: Provider,
    pub model: String,
    pub est_cost_usd: Option<f64>,
    /// Exactly what `send` sends for this chapter (`send_payload`).
    pub payload: Value,
}

impl AiService {
    fn writeup_model(&self) -> CmdResult<(Provider, String)> {
        let p = self.provider()?;
        let m = self.model_for(p, Job::Summarize, None)?;
        Ok((p, m))
    }

    pub fn insights_preview(&self, chapter: &Value) -> CmdResult<WriteupPreview> {
        if !numbers_only(chapter) {
            return Err(err("bad-payload", "Only numbers can be sent."));
        }
        let payload = &send_payload(chapter);
        let (p, model) = self.writeup_model()?;
        let prompt: usize = messages(payload).iter().map(|m| context::estimate_tokens(&m.content)).sum();
        let u = AiUsage { prompt_tokens: prompt as u64, completion_tokens: 200, total_tokens: prompt as u64 + 200, ..Default::default() };
        let info = match p {
            Provider::Openrouter => self.model_info(p, &model),
            Provider::Anthropic => None,
        };
        let (cost, _) = spend::cost(p, &model, &u, info.as_ref());
        Ok(WriteupPreview { provider: p, model, est_cost_usd: cost, payload: payload.clone() })
    }

    /// One request; the text and the model, or an error (the card stays as it was).
    pub async fn insights_writeup(&self, chapter: &Value) -> CmdResult<(String, String)> {
        if !numbers_only(chapter) {
            return Err(err("bad-payload", "Only numbers can be sent."));
        }
        let payload = &send_payload(chapter);
        let (p, model) = self.writeup_model()?;
        let key = self.key(p)?.ok_or_else(|| err("no-key", "Add an AI key in Settings first."))?;
        let msgs = messages(payload);
        // A few plain lines from numbers: no thinking (docs/ai-speed-and-cost.md §3.2), so the
        // 4,096-token reply budget is never spent before the text.
        let req = match p {
            Provider::Openrouter => client::build_chat_request(&self.openrouter_base, &key, &model, &msgs, MAX_TOKENS, 0.3),
            Provider::Anthropic => anthropic::build_request(&self.anthropic_base, &key, &model, &msgs, anthropic::max_tokens_for(None).min(4096), Some(Effort::Low), false, Thinking::Off),
        };
        let rec = Recorder {
            db: self.appdb().ok(),
            kind: KIND_INSIGHTS,
            account_id: None,
            provider: p,
            model: model.clone(),
            info: match p {
                Provider::Openrouter => self.model_info(p, &model),
                Provider::Anthropic => None,
            },
        };
        let est: usize = msgs.iter().map(|m| context::estimate_tokens(&m.content)).sum();
        let meter = Meter::new(est as u64);
        match client::stream_chat_metered(&self.http, &req, |_| {}, &meter).await {
            Ok((text, usage)) => {
                rec.record_later(usage.or_else(|| meter.partial()), spend::OUTCOME_OK);
                let text = text.trim().to_string();
                if !check_output(&text, payload) {
                    return Err(err("rejected", "The write-up used a number that isn't yours, so it wasn't kept."));
                }
                if let Ok(db) = self.appdb() {
                    let _ = db.ai_cache_put(&crate::appdb::AiCacheEntry {
                        thread_id: CACHE_THREAD.into(),
                        kind: CACHE_KIND.into(),
                        provider: p.id().into(),
                        model: model.clone(),
                        version_key: serde_json::to_string(payload).unwrap_or_default(),
                        text: text.clone(),
                        message_count: 0,
                        created_at: crate::appdb::now_unix(),
                        action: None,
                    });
                }
                Ok((text, model))
            }
            Err(e) => {
                rec.record_later(e.usage.clone().or_else(|| meter.partial()), spend::OUTCOME_ERROR);
                Err(err("ai-failed", "The write-up didn't come back. Nothing was changed."))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn payload_is_numbers_and_ids_only() {
        assert!(numbers_only(&json!({"recvPerDay": 36, "traits": ["keyboard", "quick"], "keyShare": 0.97})));
        assert!(!numbers_only(&json!({"top": "priya@acme.test"})), "an address");
        assert!(!numbers_only(&json!({"subject": "Q3 board pack"})), "free text");
        assert!(!numbers_only(&json!({"Name": 1})), "a capitalised key");
        let p = json!({"recvPerDay": 36, "traits": ["keyboard"]});
        let m = messages(&p);
        assert!(!m.iter().any(|x| x.content.contains('@')));
    }

    #[test]
    fn output_numbers_must_come_from_the_payload() {
        let p = json!({"recvPerDay": 36, "sentPerDay": 3, "keyShare": 0.97, "decisions": 2051});
        assert!(check_output("You receive about 36 messages a day and send 3. 97% of your decisions, 2,051 so far, are from the keyboard.", &p));
        assert!(!check_output("You receive about 40 messages a day.", &p), "40 is not in the payload");
        assert!(!check_output("You receive 36 a day!", &p), "no exclamation marks");
        assert!(!check_output(&"word ".repeat(121), &p), "at most 120 words");
        assert!(!check_output("", &p));
    }

    #[test]
    fn send_payload_is_display_ready_and_still_numbers_only() {
        let ch = json!({"writeHour": 10, "trait_quick": 5400, "traits": ["quick", "steady"], "trait_steady": 26, "recvPerDay": 36});
        let p = send_payload(&ch);
        assert!(numbers_only(&p));
        assert!(check_output("You write most between 10 am and 11 am, answer within about 1 hour, and were active 26 of the last 30 days over 90 days.", &p));
        assert!(!check_output("You write most at 10.", &json!({"writeHour": 9})), "the stored hour itself is not sent");
        assert_eq!(send_payload(&json!({"writeHour": 23}))["writeTo"], 12);
    }
}
