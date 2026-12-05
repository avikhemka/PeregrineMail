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
}
