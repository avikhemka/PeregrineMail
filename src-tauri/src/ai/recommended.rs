//! Recommended models (docs/ai-speed-and-cost.md §5.1, §6): a preset that gives each AI job the
//! model that serves it best for what it costs. Two tiers: Fast (summaries, chips, checks,
//! categories, translation, edits) and Strong (writing: drafts, chip replies, ask your inbox,
//! the style profile). A job's own choice always wins; the preset fills only jobs without one,
//! and only while `ai.modelPreset` is `"recommended"`.
//!
//! New setups get the preset when their first key is saved and nothing was ever chosen;
//! existing setups are marked `"custom"` the first time this version reads the setting with a
//! key present, so no resolved model changes until the user presses "Use recommended models".
//! Nothing here is keyed to an account or a person; a new provider is one more row.

use std::collections::HashSet;

use super::jobs::Job;
use super::provider::Provider;

/// App-DB setting: `"recommended"` or `"custom"` (absent: not decided yet, resolves as custom).
pub const S_MODEL_PRESET: &str = "ai.modelPreset";

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum Preset {
    Recommended,
    #[default]
    Custom,
}

impl Preset {
    pub fn id(self) -> &'static str {
        match self {
            Self::Recommended => "recommended",
            Self::Custom => "custom",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s.trim() {
            "recommended" => Some(Self::Recommended),
            "custom" => Some(Self::Custom),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tier {
    Fast,
    Strong,
}

/// §5.1: which tier each job runs on.
pub fn tier(job: Job) -> Tier {
    match job {
        Job::AutoSummary | Job::AutoCategory | Job::Summarize | Job::Chips | Job::Verify | Job::Translate | Job::Edit => Tier::Fast,
        Job::ReplyDraft | Job::Draft | Job::Ask | Job::Style => Tier::Strong,
    }
}

/// Model ids for a tier on a provider, most preferred first. OpenRouter lists the same models
/// under its own ids; the first one its model list offers is used.
fn candidates(p: Provider, t: Tier) -> &'static [&'static str] {
    match (p, t) {
        (Provider::Anthropic, Tier::Fast) => &["claude-haiku-5-5"],
        (Provider::Anthropic, Tier::Strong) => &["claude-sonnet-5-5"],
        (Provider::Openrouter, Tier::Fast) => &["anthropic/claude-haiku-5.5", "anthropic/claude-haiku-5-5"],
        (Provider::Openrouter, Tier::Strong) => &["anthropic/claude-sonnet-5.5", "anthropic/claude-sonnet-5-5"],
    }
}

/// The tier's model on `p`: the first candidate the provider offers. The Claude API's ids are
/// fixed (its built-in list always has them); for OpenRouter `offered` must be known and hold
/// one, else None (the preset resolves to nothing and the old fallback chain applies).
pub fn tier_model(p: Provider, t: Tier, offered: Option<&HashSet<String>>) -> Option<&'static str> {
    let c = candidates(p, t);
    match (p, offered) {
        (_, Some(ids)) => c.iter().copied().find(|m| ids.contains(*m)).or(if p == Provider::Anthropic { c.first().copied() } else { None }),
        (Provider::Anthropic, None) => c.first().copied(),
        (Provider::Openrouter, None) => None,
    }
}

/// The recommended model for `job` on `p`.
pub fn model_for(p: Provider, job: Job, offered: Option<&HashSet<String>>) -> Option<&'static str> {
    tier_model(p, tier(job), offered)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn table_matches_the_design() {
        let fast = [Job::AutoSummary, Job::AutoCategory, Job::Summarize, Job::Chips, Job::Verify, Job::Translate, Job::Edit];
        let strong = [Job::ReplyDraft, Job::Draft, Job::Ask, Job::Style];
        assert_eq!(fast.len() + strong.len(), Job::ALL.len(), "every job has a tier");
        for j in fast {
            assert_eq!(model_for(Provider::Anthropic, j, None), Some("claude-haiku-5-5"), "{j:?}");
        }
        for j in strong {
            assert_eq!(model_for(Provider::Anthropic, j, None), Some("claude-sonnet-5-5"), "{j:?}");
        }
        // Opus is in no default.
        assert!(Job::ALL.iter().all(|j| !model_for(Provider::Anthropic, *j, None).unwrap().contains("opus")));
    }

    #[test]
    fn openrouter_resolves_only_to_what_it_offers() {
        assert_eq!(model_for(Provider::Openrouter, Job::Chips, None), None, "list unknown: nothing");
        let none: HashSet<String> = ["openai/gpt-5".to_string()].into();
        assert_eq!(model_for(Provider::Openrouter, Job::Chips, Some(&none)), None);
        let ids: HashSet<String> = ["anthropic/claude-haiku-5.5".to_string(), "anthropic/claude-sonnet-5.5".to_string()].into();
        assert_eq!(model_for(Provider::Openrouter, Job::Chips, Some(&ids)), Some("anthropic/claude-haiku-5.5"));
        assert_eq!(model_for(Provider::Openrouter, Job::Draft, Some(&ids)), Some("anthropic/claude-sonnet-5.5"));
        assert_eq!(Preset::parse("recommended"), Some(Preset::Recommended));
        assert_eq!(Preset::parse(" custom "), Some(Preset::Custom));
        assert_eq!(Preset::parse("x"), None);
    }
}
