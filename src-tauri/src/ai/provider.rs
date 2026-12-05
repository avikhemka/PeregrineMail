//! The provider abstraction. Two providers stream text into the same `ai:chunk` / `ai:done` /
//! `ai:error` events, so no feature (draft, edit, summary, ask, voice samples) knows which one
//! is active: OpenRouter (`client.rs` + `sse.rs`) and the Claude API (`anthropic.rs`).
//!
//! Each provider has its own Keychain item, its own default model and its own cached model
//! list in the app DB; `ai.provider` picks the active one (owner request, 2 Dec 2026).

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum Provider {
    #[default]
    Openrouter,
    Anthropic,
}

impl Provider {
    pub const ALL: [Provider; 2] = [Provider::Openrouter, Provider::Anthropic];

    /// Stable id, as stored in `ai.provider` and sent to the UI.
    pub fn id(self) -> &'static str {
        match self {
            Self::Openrouter => "openrouter",
            Self::Anthropic => "anthropic",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|p| p.id() == s.trim())
    }

    /// The service named in user-facing messages.
    pub fn service(self) -> &'static str {
        match self {
            Self::Openrouter => "OpenRouter",
            Self::Anthropic => "the Claude API",
        }
    }

    /// Keychain item (account name under the app's service) holding this provider's key.
    pub fn keychain_item(self) -> &'static str {
        match self {
            Self::Openrouter => "openrouter:key",
            Self::Anthropic => "anthropic:key",
        }
    }

    /// App-DB setting holding the default model. OpenRouter keeps the M5 key.
    pub(crate) fn s_default_model(self) -> &'static str {
        match self {
            Self::Openrouter => "ai.defaultModel",
            Self::Anthropic => "ai.anthropic.defaultModel",
        }
    }

    /// App-DB setting holding the per-job models, `{job id: model id}` (`jobs.rs`).
    pub(crate) fn s_job_models(self) -> &'static str {
        match self {
            Self::Openrouter => "ai.models",
            Self::Anthropic => "ai.anthropic.models",
        }
    }

    pub(crate) fn s_models_cache(self) -> &'static str {
        match self {
            Self::Openrouter => "ai.modelsCache",
            Self::Anthropic => "ai.anthropic.modelsCache",
        }
    }

    /// Model used when none is chosen. OpenRouter has none (the user picks; `no-model`).
    pub fn fallback_model(self) -> Option<&'static str> {
        match self {
            Self::Openrouter => None,
            Self::Anthropic => Some(super::anthropic::DEFAULT_MODEL),
        }
    }
}

/// How hard the model thinks (Anthropic `output_config.effort`). A fixed choice per feature,
/// not a user setting; OpenRouter ignores it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Effort {
    Low,
    Medium,
}

impl Effort {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Low => "low",
            Self::Medium => "medium",
        }
    }
}

/// Per-feature effort: quick edits and summaries are `low`; drafting and ask-your-inbox
/// (which reason over several sources) are `medium`.
pub const EFFORT_DRAFT: Effort = Effort::Medium;
pub const EFFORT_EDIT: Effort = Effort::Low;
pub const EFFORT_SUMMARY: Effort = Effort::Low;
pub const EFFORT_ASK: Effort = Effort::Medium;
/// AI-6: describing someone's writing style from a few dozen emails.
pub const EFFORT_STYLE: Effort = Effort::Medium;
/// Translate: a faithful rendering, no reasoning needed.
pub const EFFORT_TRANSLATE: Effort = Effort::Low;
/// Answer chips (§5.3): chips and the judge low, the draft and its repair medium.
pub const EFFORT_CHIPS: Effort = Effort::Low;
pub const EFFORT_REPLY: Effort = Effort::Medium;
pub const EFFORT_VERIFY: Effort = Effort::Low;

/// Whether a job's request lets the model think before it answers (docs/ai-speed-and-cost.md
/// §3.2). Short structured jobs (the automatic line and category, chips, the judge, translate,
/// edit) gain nothing from hidden reasoning and pay for it in time and output tokens; drafting,
/// summaries, ask-your-inbox and the style profile keep adaptive thinking. Only the Claude API
/// reads it; how `Off` is said differs by model (`anthropic::thinking_param`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Thinking {
    Off,
    Adaptive,
}

impl Thinking {
    /// Per job, by its `ai_usage.kind` (`spend::KIND_*`). Unknown kinds keep the model's default.
    pub fn for_kind(kind: &str) -> Self {
        use super::spend::*;
        match kind {
            KIND_AUTO_SUMMARY | KIND_AUTO_CATEGORY | KIND_CHIPS | KIND_VERIFY | KIND_TRANSLATE | KIND_EDIT => Self::Off,
            _ => Self::Adaptive,
        }
    }
}

impl Thinking {
    /// Per job on `model`. Answer chips and the reply check keep adaptive thinking unless they
    /// run on a fast-tier model (Claude Haiku): turning it off on the strong model changes what
    /// an existing setup gets, and no live eval has measured that yet (ai-speed §3.4 gate 1).
    pub fn for_job(kind: &str, model: &str) -> Self {
        use super::spend::*;
        match Self::for_kind(kind) {
            Self::Off if matches!(kind, KIND_CHIPS | KIND_VERIFY) && !super::anthropic::price_id(model).starts_with("claude-haiku") => Self::Adaptive,
            t => t,
        }
    }
}

/// Room added to a job's reply budget when the model may think first (§3.2). Generous on
/// purpose: an unused cap costs nothing, and a model at higher effort on a hard thread must not
/// spend the reply's budget on thinking and return it cut short.
pub const THINKING_ROOM: u32 = 16_000;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_round_trip_and_items_are_separate() {
        for p in Provider::ALL {
            assert_eq!(Provider::parse(p.id()), Some(p));
            assert_eq!(serde_json::to_value(p).unwrap(), serde_json::json!(p.id()));
        }
        assert_eq!(Provider::parse("nope"), None);
        assert_ne!(Provider::Openrouter.keychain_item(), Provider::Anthropic.keychain_item());
        assert_ne!(Provider::Openrouter.s_default_model(), Provider::Anthropic.s_default_model());
        assert_ne!(Provider::Openrouter.s_job_models(), Provider::Anthropic.s_job_models());
        assert_eq!(Provider::default(), Provider::Openrouter, "M5 installs keep OpenRouter");
        assert_eq!(Provider::Anthropic.fallback_model(), Some("claude-opus-5-5"));
    }

    #[test]
    fn thinking_is_off_for_short_structured_jobs_only() {
        use super::super::spend::*;
        for k in [KIND_AUTO_SUMMARY, KIND_AUTO_CATEGORY, KIND_CHIPS, KIND_VERIFY, KIND_TRANSLATE, KIND_EDIT] {
            assert_eq!(Thinking::for_kind(k), Thinking::Off, "{k}");
        }
        for k in [KIND_SUMMARIZE, KIND_DRAFT, KIND_REPLY_DRAFT, KIND_REPLY_PREPARE, KIND_ASK, KIND_STYLE, "nope"] {
            assert_eq!(Thinking::for_kind(k), Thinking::Adaptive, "{k}");
        }
        // Chips and the check: off only on the fast tier.
        for k in [KIND_CHIPS, KIND_VERIFY] {
            assert_eq!(Thinking::for_job(k, "claude-haiku-5-5"), Thinking::Off, "{k}");
            assert_eq!(Thinking::for_job(k, "claude-haiku-5-5-20261001"), Thinking::Off, "{k}");
            assert_eq!(Thinking::for_job(k, "claude-sonnet-5-5"), Thinking::Adaptive, "{k}");
            assert_eq!(Thinking::for_job(k, "anthropic/claude-sonnet-5.5"), Thinking::Adaptive, "{k}");
        }
        assert_eq!(Thinking::for_job(KIND_AUTO_SUMMARY, "claude-sonnet-5-5"), Thinking::Off);
        assert_eq!(Thinking::for_job(KIND_DRAFT, "claude-haiku-5-5"), Thinking::Adaptive);
    }
}
