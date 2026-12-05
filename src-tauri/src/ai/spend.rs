//! AI spend: every request that reached a provider is logged in the app DB (`ai_usage`)
//! with its tokens and cost, finished, failed or cancelled. OpenRouter reports each
//! request's cost (`usage.cost`); Claude API costs are computed from the token usage at
//! list price (`anthropic::cost_usd`), cache reads and writes at their own rates. Settings →
//! AI shows the totals (`ai_spend`). Recording never delays an AI event: it runs after the
//! event is sent, off the async workers.

use std::sync::Arc;

use super::anthropic;
use super::provider::Provider;
use crate::appdb::{AiUsageRow, AppDb, COST_ESTIMATED, COST_PROVIDER, COST_UNKNOWN};
use crate::types::{AiModel, AiUsage};

/// `ai_usage.kind` of each feature.
pub const KIND_DRAFT: &str = "draft";
pub const KIND_EDIT: &str = "edit";
pub const KIND_SUMMARIZE: &str = "summarize";
pub const KIND_ASK: &str = "ask";
/// AI-6 "Generate from my sent mail" (writing-style profile).
pub const KIND_STYLE: &str = "style";
pub const KIND_AUTO_SUMMARY: &str = "auto-summary";
pub const KIND_AUTO_CATEGORY: &str = "auto-category";
/// Translate a message into the "Translate to" language (user-triggered only).
pub const KIND_TRANSLATE: &str = "translate";
/// Answer chips (docs/answer-chips.md §5.3): the chips call, a chip draft (and its repair), a
/// draft written ahead (uses the reply-draft model), and the judge.
pub const KIND_CHIPS: &str = "chips";
pub const KIND_REPLY_DRAFT: &str = "reply-draft";
pub const KIND_REPLY_PREPARE: &str = "reply-prepare";
pub const KIND_VERIFY: &str = "verify";

pub const OUTCOME_OK: &str = "ok";
pub const OUTCOME_ERROR: &str = "error";
pub const OUTCOME_CANCELLED: &str = "cancelled";

/// Cost of one request and where it came from.
pub fn cost(provider: Provider, model: &str, u: &AiUsage, info: Option<&AiModel>) -> (Option<f64>, &'static str) {
    match provider {
        Provider::Openrouter => {
            if let Some(c) = u.cost.filter(|c| c.is_finite() && *c >= 0.0) {
                return (Some(c), COST_PROVIDER);
            }
            // Not reported (a request cut off before its last chunk): the model's listed
            // per-token prices.
            let per = |s: &str| s.trim().parse::<f64>().ok().filter(|p| p.is_finite() && *p >= 0.0);
            match info.and_then(|m| Some((per(&m.pricing.prompt)?, per(&m.pricing.completion)?))) {
                Some((pin, pout)) => (Some(u.prompt_tokens as f64 * pin + u.completion_tokens as f64 * pout), COST_ESTIMATED),
                None => (None, COST_UNKNOWN),
            }
        }
        Provider::Anthropic => match anthropic::cost_usd(model, u) {
            Some(c) => (Some(c), COST_ESTIMATED),
            None => (None, COST_UNKNOWN),
        },
    }
}

pub fn row(at: i64, kind: &str, account_id: Option<&str>, provider: Provider, model: &str, u: &AiUsage, outcome: &str, info: Option<&AiModel>) -> AiUsageRow {
    let (cost_usd, src) = cost(provider, model, u, info);
    let cached = u.cache_read_tokens + u.cache_write_tokens;
    AiUsageRow {
        at,
        account_id: account_id.map(String::from),
        kind: kind.into(),
        provider: provider.id().into(),
        model: model.into(),
        input_tokens: u.prompt_tokens.saturating_sub(cached),
        output_tokens: u.completion_tokens,
        cache_read_tokens: u.cache_read_tokens,
        cache_write_tokens: u.cache_write_tokens,
        cost_usd,
        cost_source: src.into(),
        outcome: outcome.into(),
    }
}

/// Everything needed to log one request's usage, captured before it is sent.
#[derive(Clone)]
pub struct Recorder {
    pub db: Option<Arc<AppDb>>,
    pub kind: &'static str,
    pub account_id: Option<String>,
    pub provider: Provider,
    pub model: String,
    /// The model's list entry (OpenRouter prices, for an estimate).
    pub info: Option<AiModel>,
}

impl Recorder {
    /// Write the row now (blocking: a few ms of SQLite). A failure is logged, never raised.
    pub fn record(&self, u: &AiUsage, outcome: &str) {
        let Some(db) = &self.db else { return };
        let r = row(crate::appdb::now_unix(), self.kind, self.account_id.as_deref(), self.provider, &self.model, u, outcome, self.info.as_ref());
        if let Err(e) = db.ai_usage_add(&r) {
            log::warn!("ai: usage not recorded: {e}");
        }
    }

    /// [`record`](Self::record) on another thread (callers on the main thread or an async worker).
    pub fn record_later(&self, u: Option<AiUsage>, outcome: &'static str) {
        let Some(u) = u else { return };
        let me = self.clone();
        std::thread::spawn(move || me.record(&u, outcome));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::AiPricing;

    fn usage(p: u64, c: u64) -> AiUsage {
        AiUsage { prompt_tokens: p, completion_tokens: c, total_tokens: p + c, ..Default::default() }
    }

    #[test]
    fn openrouter_cost_is_reported_else_estimated() {
        let mut u = usage(1000, 100);
        u.cost = Some(0.0042);
        assert_eq!(cost(Provider::Openrouter, "x/y", &u, None), (Some(0.0042), COST_PROVIDER));
        u.cost = None;
        assert_eq!(cost(Provider::Openrouter, "x/y", &u, None), (None, COST_UNKNOWN));
        let info = AiModel {
            id: "x/y".into(),
            name: "Y".into(),
            context_length: 1,
            pricing: AiPricing { prompt: "0.000001".into(), completion: "0.00001".into() },
            max_output_tokens: None,
            supports_effort: None,
        };
        let (c, src) = cost(Provider::Openrouter, "x/y", &u, Some(&info));
        assert_eq!(src, COST_ESTIMATED);
        assert!((c.unwrap() - 0.002).abs() < 1e-12);
    }

    #[test]
    fn claude_cost_is_list_price_with_cache_rates() {
        let mut u = usage(10_000, 1_000);
        u.cache_read_tokens = 8_000;
        // Sonnet 5.5: 2000 × $2 + 8000 × $0.10 + 1000 × $10 per M = 0.004 + 0.0008 + 0.01.
        let (c, src) = cost(Provider::Anthropic, "claude-sonnet-5-5", &u, None);
        assert_eq!(src, COST_ESTIMATED);
        assert!((c.unwrap() - 0.0148).abs() < 1e-12);
        assert_eq!(cost(Provider::Anthropic, "claude-mystery", &u, None), (None, COST_UNKNOWN));
        let r = row(7, KIND_ASK, Some("a"), Provider::Anthropic, "claude-sonnet-5-5", &u, OUTCOME_CANCELLED, None);
        assert_eq!((r.input_tokens, r.cache_read_tokens, r.output_tokens), (2_000, 8_000, 1_000));
        assert_eq!((r.kind.as_str(), r.outcome.as_str(), r.provider.as_str()), ("ask", "cancelled", "anthropic"));
    }
}
