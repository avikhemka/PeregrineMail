//! Per-job models (owner request, 3 Dec 2026: "different models for different jobs").
//!
//! Every AI request is one of these jobs; the ids are the `ai_usage.kind` values
//! (`spend::KIND_*`), so Spend's per-feature breakdown and the per-job model setting name the
//! same things. Each provider keeps its own `{job: model id}` map (`ai.models`,
//! `ai.anthropic.models`, since model ids differ by provider); a job without an entry uses
//! the provider's default model. Resolution is in one place, `AiService::model_for`.

use super::spend;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Job {
    Draft,
    Edit,
    Summarize,
    Ask,
    Style,
    AutoSummary,
    AutoCategory,
    /// Translate a message (owner request, 4 Dec 2026).
    Translate,
    /// Answer chips: chips and their briefs (docs/answer-chips.md §5.3).
    Chips,
    /// Answer chips: chip drafts and repairs.
    ReplyDraft,
    /// Answer chips: the judge that checks a draft.
    Verify,
}

impl Job {
    pub const ALL: [Job; 11] = [
        Job::Draft,
        Job::Edit,
        Job::Summarize,
        Job::Ask,
        Job::Style,
        Job::AutoSummary,
        Job::AutoCategory,
        Job::Translate,
        Job::Chips,
        Job::ReplyDraft,
        Job::Verify,
    ];

    /// Stable id: the setting map's key and the spend log's `kind`.
    pub fn id(self) -> &'static str {
        match self {
            Self::Draft => spend::KIND_DRAFT,
            Self::Edit => spend::KIND_EDIT,
            Self::Summarize => spend::KIND_SUMMARIZE,
            Self::Ask => spend::KIND_ASK,
            Self::Style => spend::KIND_STYLE,
            Self::AutoSummary => spend::KIND_AUTO_SUMMARY,
            Self::AutoCategory => spend::KIND_AUTO_CATEGORY,
            Self::Translate => spend::KIND_TRANSLATE,
            Self::Chips => spend::KIND_CHIPS,
            Self::ReplyDraft => spend::KIND_REPLY_DRAFT,
            Self::Verify => spend::KIND_VERIFY,
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|j| j.id() == s.trim())
    }
}

/// Longest model id kept (same limit as the default-model settings).
pub const MODEL_ID_MAX: usize = 200;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_are_the_spend_kinds_and_round_trip() {
        for j in Job::ALL {
            assert_eq!(Job::parse(j.id()), Some(j));
        }
        assert_eq!(Job::AutoSummary.id(), "auto-summary");
        assert_eq!(Job::Translate.id(), "translate");
        assert_eq!((Job::Chips.id(), Job::ReplyDraft.id(), Job::Verify.id()), ("chips", "reply-draft", "verify"));
        assert_eq!(Job::parse("nope"), None);
    }
}
