//! Pre-drafting (docs/answer-chips.md §9): which chips are written ahead, and the bookkeeping of
//! a preparation that is running (so a pick can attach to it instead of sending a second
//! request). The pipeline itself (draft → V1 → judge → edits / repair → V1) is in `mod.rs`.

use std::collections::HashMap;

use parking_lot::Mutex;
use tokio::sync::mpsc::UnboundedSender;

use super::risk::RiskFlags;
use crate::types::{AiChip, AiChipRisk, AiChipSet};

/// A chip's preparation plan.
#[derive(Debug, Clone, PartialEq)]
pub enum PrepareWith {
    /// Not prepared.
    No,
    /// Prepared as is (no question).
    Plain,
    /// Prepared assuming this answer (his usual answer for the slot, prior ≥ 0.8).
    Answer(String),
}

/// His usual answer for a slot: the most common value of his answers and its share.
pub fn answer_prior(history: &[String]) -> Option<(String, f64)> {
    if history.len() < 3 {
        return None;
    }
    let mut c: HashMap<String, usize> = HashMap::new();
    for v in history {
        *c.entry(v.trim().to_lowercase()).or_default() += 1;
    }
    let (k, n) = c.into_iter().max_by(|a, b| a.1.cmp(&b.1).then(b.0.cmp(&a.0)))?;
    let orig = history.iter().find(|v| v.trim().to_lowercase() == k).cloned().unwrap_or(k);
    Some((orig, n as f64 / history.len() as f64))
}

/// §9.1 for chip `slot` (0-based) of `set`.
pub fn eligible(
    set: &AiChipSet,
    slot: usize,
    threshold: f64,
    risk: &RiskFlags,
    account_on: bool,
    second_allowed: bool,
    usual: Option<&(String, f64)>,
) -> PrepareWith {
    let Some(c) = set.chips.get(slot) else { return PrepareWith::No };
    if !account_on || set.quiet.is_some() || !set.current || c.risk == AiChipRisk::High || risk.blocks_prepare() || c.p < threshold {
        return PrepareWith::No;
    }
    match slot {
        0 => {}
        1 => {
            let p1 = set.chips[0].p;
            if !(second_allowed && p1 - c.p < 0.15) {
                return PrepareWith::No;
            }
        }
        _ => return PrepareWith::No,
    }
    with_question(c, usual)
}

fn with_question(c: &AiChip, usual: Option<&(String, f64)>) -> PrepareWith {
    match &c.needs {
        None => PrepareWith::Plain,
        Some(_) => match usual {
            Some((v, share)) if *share >= 0.8 => PrepareWith::Answer(v.clone()),
            _ => PrepareWith::No,
        },
    }
}

/// What a running preparation has streamed so far, and who is attached.
#[derive(Debug, Default)]
pub struct PrepRun {
    /// Clean text so far.
    pub text: String,
    /// The answer it assumed.
    pub answer: Option<String>,
    /// Attached picks: each gets every new chunk, then `None` at the end.
    pub subs: Vec<UnboundedSender<Option<String>>>,
    pub done: bool,
}

type RunMap = HashMap<(String, String), std::sync::Arc<Mutex<PrepRun>>>;

/// Preparations running, by (thread id, chip id).
#[derive(Default)]
pub struct Runs(pub Mutex<RunMap>);

impl Runs {
    pub fn get(&self, thread: &str, chip: &str) -> Option<std::sync::Arc<Mutex<PrepRun>>> {
        self.0.lock().get(&(thread.to_string(), chip.to_string())).cloned()
    }

    pub fn start(&self, thread: &str, chip: &str, answer: Option<String>) -> Option<std::sync::Arc<Mutex<PrepRun>>> {
        let mut g = self.0.lock();
        let k = (thread.to_string(), chip.to_string());
        if g.get(&k).is_some_and(|r| !r.lock().done) {
            return None; // already running
        }
        let r = std::sync::Arc::new(Mutex::new(PrepRun { answer, ..Default::default() }));
        g.insert(k, r.clone());
        Some(r)
    }

    pub fn finish(&self, thread: &str, chip: &str) {
        let r = self.0.lock().remove(&(thread.to_string(), chip.to_string()));
        if let Some(r) = r {
            let mut g = r.lock();
            g.done = true;
            for s in g.subs.drain(..) {
                let _ = s.send(None);
            }
        }
    }
}

/// Push a chunk to a run and its attached picks.
pub fn feed(run: &Mutex<PrepRun>, chunk: &str) {
    if chunk.is_empty() {
        return;
    }
    let mut g = run.lock();
    g.text.push_str(chunk);
    g.subs.retain(|s| s.send(Some(chunk.to_string())).is_ok());
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::*;

    fn chip(p: f64, needs: bool, risk: AiChipRisk) -> AiChip {
        AiChip {
            id: format!("c{p}"),
            label: "Approve PO-1".into(),
            intent: AiChipIntent::Approve,
            p,
            mode: AiChipMode::Reply,
            to: vec![],
            cc: vec![],
            gist: String::new(),
            why: None,
            answers: vec![],
            needs: needs.then(|| AiChipNeed { question: "Cap?".into(), kind: AiNeedKind::Amount, slot: "cap".into(), options: vec![] }),
            combine: false,
            risk,
            prepared: None,
            draft_id: None,
        }
    }

    fn set(chips: Vec<AiChip>) -> AiChipSet {
        AiChipSet {
            thread_id: "t".into(),
            account_id: "a".into(),
            version: "v".into(),
            source: AiChipSource::Full,
            current: true,
            newer_messages: 0,
            quiet: None,
            language: "English".into(),
            asks: vec![],
            chips,
            risk_note: None,
            provider: None,
            model: None,
            created_at: 0,
            cost_usd: None,
        }
    }

    #[test]
    fn eligibility_table() {
        let r = RiskFlags::default();
        let s = set(vec![chip(0.7, false, AiChipRisk::Low), chip(0.6, false, AiChipRisk::Low), chip(0.1, false, AiChipRisk::Low)]);
        assert_eq!(eligible(&s, 0, 0.55, &r, true, false, None), PrepareWith::Plain);
        assert_eq!(eligible(&s, 1, 0.55, &r, true, false, None), PrepareWith::No, "second only when allowed");
        assert_eq!(eligible(&s, 1, 0.55, &r, true, true, None), PrepareWith::Plain, "close second");
        assert_eq!(eligible(&s, 2, 0.05, &r, true, true, None), PrepareWith::No, "never a third");
        assert_eq!(eligible(&s, 0, 0.75, &r, true, false, None), PrepareWith::No, "below the threshold");
        assert_eq!(eligible(&s, 0, 0.55, &r, false, false, None), PrepareWith::No, "account AI off");
        let risky = RiskFlags { lookalike: Some("x".into()), ..Default::default() };
        assert_eq!(eligible(&s, 0, 0.55, &risky, true, false, None), PrepareWith::No, "never on a look-alike");
        let high = set(vec![chip(0.9, false, AiChipRisk::High)]);
        assert_eq!(eligible(&high, 0, 0.55, &r, true, false, None), PrepareWith::No);
        let mut quiet = s.clone();
        quiet.quiet = Some(AiChipQuiet { why: "x".into(), replied_at: None });
        assert_eq!(eligible(&quiet, 0, 0.55, &r, true, false, None), PrepareWith::No);
        let q = set(vec![chip(0.8, true, AiChipRisk::Low)]);
        assert_eq!(eligible(&q, 0, 0.55, &r, true, false, None), PrepareWith::No, "a question with no usual answer");
        let usual = ("₹2L".to_string(), 0.85);
        assert_eq!(eligible(&q, 0, 0.55, &r, true, false, Some(&usual)), PrepareWith::Answer("₹2L".into()));
        assert_eq!(answer_prior(&["2L".into(), "2l".into(), "2L ".into(), "3L".into()]).unwrap().1, 0.75);
        assert!(answer_prior(&["2L".into()]).is_none());
    }

    #[test]
    fn runs_attach_and_finish() {
        let runs = Runs::default();
        let r = runs.start("t", "c", None).unwrap();
        assert!(runs.start("t", "c", None).is_none(), "one at a time");
        feed(&r, "Hello ");
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        r.lock().subs.push(tx);
        feed(&r, "Ravi");
        assert_eq!(r.lock().text, "Hello Ravi");
        runs.finish("t", "c");
        assert_eq!(rx.try_recv().unwrap(), Some("Ravi".into()));
        assert_eq!(rx.try_recv().unwrap(), None);
        assert!(runs.get("t", "c").is_none());
    }
}
