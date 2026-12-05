//! The local reply memory (docs/answer-chips.md §6): reply pairs, his fact ledger, contact
//! cards, who handles what. Built by one background worker in the style of `auto.rs`: it starts
//! after the launch warm-up, does bounded work per tick (about 200 messages), walks each
//! account's sent threads newest first until 24 months back, then follows new sent mail. It
//! skips an account whose AI switch is off (and its rows are purged with the account). No
//! network; nothing here is on a keypress path.

pub mod cards;
pub mod ledger;
pub mod org;
pub mod pairs;

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use super::facts::{self, ThreadFacts};
use crate::ai::action::Owner;
use crate::ai::{AiService, MailSource};
use crate::appdb::AppDb;

/// Messages read per tick (across accounts).
pub const TICK_MESSAGES: usize = 200;
/// Sent threads read per page.
pub const PAGE: usize = 20;
const WARMUP: Duration = Duration::from_secs(20);
const BUILD_PAUSE: Duration = Duration::from_secs(3);
const FOLLOW_PAUSE: Duration = Duration::from_secs(60);

fn k_offset(a: &str) -> String {
    format!("idx:{a}:offset")
}
fn k_built(a: &str) -> String {
    format!("idx:{a}:built")
}
fn k_thread(a: &str, t: &str) -> String {
    format!("idx:{a}:t:{t}")
}

/// What one thread added.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Indexed {
    pub pairs: usize,
    pub facts: usize,
    pub edges: usize,
}

/// Index one thread's sent replies, facts, cards and hand-offs (idempotent: pairs are unique by
/// the reply's message id, facts by message and value).
pub fn index_thread(db: &AppDb, f: &ThreadFacts, now: i64) -> Indexed {
    let mut out = Indexed::default();
    let mut touched: BTreeMap<String, Option<String>> = BTreeMap::new();
    for p in pairs::extract(f, now) {
        if db.reply_pair_put(&p).unwrap_or(false) {
            out.pairs += 1;
            let name = f.roster.iter().find(|r| r.email == p.counterpart).map(|r| r.name.clone());
            touched.insert(p.counterpart.clone(), name);
        }
    }
    out.facts = db.reply_facts_put(&ledger::extract(f)).unwrap_or(0);
    out.edges = org::index(db, f);
    for (addr, name) in touched {
        cards::rebuild(db, &f.account_id, &addr, name.as_deref());
    }
    out
}

/// One bounded pass over every account (≤ [`TICK_MESSAGES`] messages). Returns how many
/// messages were read and whether every account's first build is done.
pub fn tick(ai: &AiService, mail: &dyn MailSource, now: i64) -> (usize, bool) {
    let Ok(db) = ai.appdb() else { return (0, true) };
    if !ai.chips_settings().enabled {
        return (0, true);
    }
    let owner: Owner = ai.owner(mail);
    let mut read = 0usize;
    let mut all_built = true;
    for acct in mail.account_ids() {
        if read >= TICK_MESSAGES {
            all_built = false;
            break;
        }
        if !mail.account_active(&acct) || !ai.account_enabled(&acct).unwrap_or(false) {
            continue;
        }
        let built = db.reply_state_get(&k_built(&acct)).ok().flatten().is_some();
        let offset: usize = if built { 0 } else { db.reply_state_get(&k_offset(&acct)).ok().flatten().and_then(|s| s.parse().ok()).unwrap_or(0) };
        let page = mail.sent_threads(&acct, offset, PAGE).unwrap_or_default();
        let mut too_old = false;
        for tid in &page {
            let Ok(Some(t)) = mail.thread(tid) else { continue };
            let version = crate::ai::summary_version(&t).0;
            if db.reply_state_get(&k_thread(&acct, tid)).ok().flatten().as_deref() == Some(version.as_str()) {
                continue;
            }
            read += t.messages.len();
            let f = facts::build(&t, &owner);
            if f.msgs.last().is_some_and(|m| now - m.date > pairs::MAX_AGE_SECS) {
                too_old = true;
            }
            index_thread(&db, &f, now);
            let _ = db.reply_state_set(&k_thread(&acct, tid), &version);
        }
        if !built {
            if page.len() < PAGE || too_old {
                let _ = db.reply_state_set(&k_built(&acct), &now.to_string());
                let _ = db.reply_state_set(&k_offset(&acct), "0");
            } else {
                let _ = db.reply_state_set(&k_offset(&acct), &(offset + page.len()).to_string());
                all_built = false;
            }
        }
    }
    (read, all_built)
}

/// When the first build finished for every account (None while building).
pub fn built_at(db: &AppDb, accounts: &[String]) -> Option<i64> {
    let mut latest = 0;
    for a in accounts {
        latest = latest.max(db.reply_state_get(&k_built(a)).ok().flatten()?.parse::<i64>().ok()?);
    }
    Some(latest)
}

/// Start the background worker (its own thread; never blocks a command).
pub fn start(ai: Arc<AiService>, mail: Arc<dyn MailSource>) {
    let _ = std::thread::Builder::new().name("reply-memory".into()).spawn(move || {
        std::thread::sleep(WARMUP);
        loop {
            let (_, built) = tick(&ai, mail.as_ref(), crate::appdb::now_unix());
            std::thread::sleep(if built { FOLLOW_PAUSE } else { BUILD_PAUSE });
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::reply::tests::view;
    use crate::types::{Participant, ThreadDetail};

    fn p(n: &str, e: &str) -> Participant {
        Participant { name: Some(n.into()), email: e.into() }
    }

    #[test]
    fn pairs_ledger_cards_org_from_one_thread() {
        let tdb = crate::appdb::testutil::open();
        let db = &tdb.db;
        let me = p("Abhi Khem", "abhi@peregrine.example");
        let ravi = p("Ravi Shah", "ravi@himalagro.example");
        let sita = p("Sita Rai", "sita@peregrine.example");
        let now = 1_796_464_800;
        let t = ThreadDetail {
            id: "t1".into(),
            account_id: "a1".into(),
            subject: "Urea PO approval".into(),
            messages: vec![
                view("m1", ravi.clone(), vec![me.clone()], vec![], now - 3 * 86_400, "Please approve the urea PO-4471 for ₹4,82,000."),
                view(
                    "m2",
                    me.clone(),
                    vec![ravi.clone()],
                    vec![sita.clone()],
                    now - 2 * 86_400,
                    "Ravi ji,\nApproved. Please keep the cap at 4.5 lakh for Q4.\nRegards,\nAbhi\n\nOn Mon, Ravi wrote:\n> old",
                ),
                view("m3", me.clone(), vec![sita.clone()], vec![], now - 86_400, "Sita, please process the PO today."),
            ],
        };
        let owner = Owner::from_parts([("abhi@peregrine.example", "Abhi Khem")], []);
        let f = facts::build(&t, &owner);
        let pr = pairs::extract(&f, now);
        assert_eq!(pr.len(), 2, "both of his messages answer Ravi's");
        assert_eq!(pr[0].counterpart, "ravi@himalagro.example");
        assert_eq!(pr[0].intent, "approve");
        assert!(!pr[0].out_text.contains("old"), "quote stripped");
        assert!(pr[0].reply_all);
        assert_eq!(pr[1].intent, "delegate");
        let got = index_thread(db, &f, now);
        assert_eq!(got.pairs, 2);
        assert!(got.facts >= 1, "the cap");
        assert_eq!(got.edges, 1, "the hand-off to Sita");
        assert_eq!(index_thread(db, &f, now), Indexed { pairs: 0, facts: 0, edges: 0 }, "pairs, facts and hand-offs once");
        let before: Vec<(f64, u32)> = db.org_edges_for("a1", &["approval".into()]).unwrap().iter().map(|e| (e.weight, e.n)).collect();
        // The thread grows by a message: re-indexed, the earlier hand-off is not counted again.
        let mut t2 = t.clone();
        t2.messages.push(view("m4", ravi.clone(), vec![me.clone()], vec![], now - 3_600, "Thanks, noted."));
        let f2 = facts::build(&t2, &owner);
        assert_eq!(index_thread(db, &f2, now).edges, 0);
        let after: Vec<(f64, u32)> = db.org_edges_for("a1", &["approval".into()]).unwrap().iter().map(|e| (e.weight, e.n)).collect();
        assert_eq!(before, after, "weight and n unchanged");
        let facts = db.reply_facts_lookup("a1", &["cap".into()], &[], 6).unwrap();
        assert_eq!(facts[0].norm, "AMT:450000");
        assert!(facts[0].sentence.contains("cap at 4.5 lakh"));
        let card = db.contact_card_get("a1", "ravi@himalagro.example").unwrap().unwrap();
        assert_eq!(card.greeting.as_deref(), Some("Ravi ji,"));
        assert_eq!(card.n_replies, 2);
        assert!(db.org_edges_for("a1", &["approval".into()]).unwrap().iter().any(|e| e.person == "sita@peregrine.example"));
        // Too old: nothing.
        assert!(pairs::extract(&f, now + 800 * 86_400).is_empty());
    }

    struct SentMail {
        threads: Vec<ThreadDetail>,
    }

    impl MailSource for SentMail {
        fn thread(&self, id: &str) -> anyhow::Result<Option<ThreadDetail>> {
            Ok(self.threads.iter().find(|t| t.id == id).cloned())
        }
        fn account(&self, id: &str) -> Option<(String, String)> {
            (id == "a1").then(|| ("abhi@peregrine.example".to_string(), "Abhi Khem".to_string()))
        }
        fn account_ids(&self) -> Vec<String> {
            vec!["a1".into()]
        }
        fn sent_threads(&self, _a: &str, offset: usize, limit: usize) -> anyhow::Result<Vec<String>> {
            Ok(self.threads.iter().skip(offset).take(limit).map(|t| t.id.clone()).collect())
        }
    }

    fn sent_thread(i: usize, now: i64) -> ThreadDetail {
        let me = p("Abhi Khem", "abhi@peregrine.example");
        let ravi = p("Ravi Shah", "ravi@himalagro.example");
        ThreadDetail {
            id: format!("s{i}"),
            account_id: "a1".into(),
            subject: format!("PO-{i} approval"),
            messages: vec![
                view(&format!("s{i}a"), ravi.clone(), vec![me.clone()], vec![], now - 1000 - i as i64, &format!("Please approve PO-{i}.")),
                view(&format!("s{i}b"), me, vec![ravi], vec![], now - 500 - i as i64, "Ravi ji,\nApproved, please process.\nRegards,\nAbhi"),
            ],
        }
    }

    #[test]
    fn tick_builds_bounded_then_follows_and_skips_accounts_with_ai_off() {
        let dir = tempfile::tempdir().unwrap();
        let ai = AiService::new("http://127.0.0.1:9", dir.path().join("p.db"), Box::new(crate::ai::tests::MemKeys::default()));
        let now = 1_796_464_800;
        let mail = SentMail { threads: (0..45).map(|i| sent_thread(i, now)).collect() };
        // AI off for the account: nothing read, nothing indexed.
        ai.settings_set(crate::types::AiSettingsInput { account_enabled: Some([("a1".to_string(), false)].into()), ..Default::default() }).unwrap();
        assert_eq!(tick(&ai, &mail, now), (0, true));
        assert_eq!(ai.appdb().unwrap().reply_memory_counts().unwrap().pairs, 0);
        ai.settings_set(crate::types::AiSettingsInput { account_enabled: Some([("a1".to_string(), true)].into()), ..Default::default() }).unwrap();
        // First build: a page of 20 threads per tick (40 messages here), offset advances.
        let (read, built) = tick(&ai, &mail, now);
        assert_eq!((read, built), (40, false));
        let db = ai.appdb().unwrap();
        assert_eq!(db.reply_memory_counts().unwrap().pairs, 20);
        assert!(built_at(&db, &["a1".into()]).is_none(), "still building");
        tick(&ai, &mail, now);
        let (_, built) = tick(&ai, &mail, now);
        assert!(built, "a short last page ends the first build");
        assert_eq!(db.reply_memory_counts().unwrap().pairs, 45);
        assert!(built_at(&db, &["a1".into()]).is_some());
        // Following: the newest page again, already indexed threads are skipped (versions match).
        assert_eq!(tick(&ai, &mail, now).0, 0);
        let card = db.contact_card_get("a1", "ravi@himalagro.example").unwrap().unwrap();
        assert_eq!((card.greeting.as_deref(), card.n_replies), (Some("Ravi ji,"), 45));
        assert!(card.n_replies >= crate::ai::reply::pack::STRONG_CARD);
        // Chips off: the worker idles.
        ai.chips_settings_set(&crate::types::AiChipsSettingsInput { enabled: Some(false), ..Default::default() }).unwrap();
        assert_eq!(tick(&ai, &mail, now), (0, true));
        // Account removal purges every memory row.
        let purge = db.delete_account("a1").unwrap();
        assert!(purge.reply_memory >= 45, "{purge:?}");
        assert_eq!(db.reply_memory_counts().unwrap().pairs, 0);
        assert_eq!(db.reply_pair_search("a1", "\"approve\"", 5).unwrap().len(), 0, "FTS rows gone too");
    }
}
