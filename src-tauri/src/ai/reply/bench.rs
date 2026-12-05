//! Bench (scripts/bench.sh, `--ignored`): answer chips' local paths against their budgets
//! (docs/answer-chips.md §14): thread facts on a heavy thread, retrieval over 20k reply pairs,
//! the fact ledger, the context pack, §7.4 validation, the stream filter per chunk, V1 on a
//! 600-word draft, the open path's chip-set read, a `sent` event's learning, local chips.

use std::time::Instant;

use rusqlite::params;
use serde_json::json;

use super::chips::{self, Learned, ValidateCtx};
use super::tests::{owner, p, po_thread, view};
use super::{draft, facts, learn, pack, verify};
use crate::appdb::{AppDb, ContactCard, ReplyFact};
use crate::types::{AiChipSource, ThreadDetail};

fn report(name: &str, mut t: Vec<f64>) {
    t.sort_by(|a, b| a.total_cmp(b));
    let q = |x: f64| t[((t.len() - 1) as f64 * x).round() as usize];
    println!("BENCH {name} p50 {:.3} ms p95 {:.3} ms max {:.3} ms", q(0.5), q(0.95), t[t.len() - 1]);
}

fn time(n: usize, mut f: impl FnMut()) -> Vec<f64> {
    (0..n)
        .map(|_| {
            let t0 = Instant::now();
            f();
            t0.elapsed().as_secs_f64() * 1e3
        })
        .collect()
}

fn heavy_thread() -> ThreadDetail {
    // About 12 KB a message, an entity every few hundred characters (ordinary business mail).
    let prose = "Thanks for the detailed note on the shipment schedule and the paperwork that the broker still needs from our side before the trucks can leave the depot. ";
    let para = format!("{}We can take delivery of the urea lots on Friday morning; PO-4471 for ₹4,82,000 is with Sita and the GRN follows. ", prose.repeat(3))
        .repeat(22);
    let mut t = po_thread();
    t.messages = (0..20)
        .map(|i| {
            let from = if i % 3 == 0 { p("Abhi Khem", "abhi@peregrine.example") } else { p("Ravi Shah", "ravi@himalagro.example") };
            view(
                &format!("m{i}"),
                from,
                vec![p("Sita Rai", "sita@peregrine.example")],
                vec![],
                1_796_000_000 + i * 3_600,
                &format!("{para} message {i}, please confirm by 12 Dec."),
            )
        })
        .collect();
    t
}

fn seed_pairs(db: &AppDb, n: usize, now: i64) {
    let words = ["urea", "invoice", "approval", "travel", "budget", "leave", "rates", "dispatch", "quotation", "audit", "salary", "rent"];
    db.write(|tx| {
        let mut a = tx.prepare(
            "INSERT INTO reply_pair (account_id, thread_id, in_msg, out_msg, counterpart, domain, in_text, out_text, intent, thread_kind, out_words, reply_all, sent_at) \
             VALUES ('a1', ?1, ?2, ?3, ?4, ?5, ?6, ?7, 'approve', 'approval', 20, 0, ?8)",
        )?;
        let mut b = tx.prepare("INSERT INTO reply_pair_fts (rowid, in_text, out_text) VALUES (?1, ?2, ?3)")?;
        for i in 0..n {
            let w = words[i % words.len()];
            let cp = format!("person{}@corp{}.example", i % 400, i % 40);
            let inc = format!("Please review the {w} request {i} for PO-{} and confirm the {} figures by Friday.", 1000 + i % 900, words[(i * 7) % words.len()]);
            let out = format!("Approved the {w} request {i}, please process. Regards");
            a.execute(params![format!("t{i}"), format!("i{i}"), format!("o{i}"), cp, format!("corp{}.example", i % 40), inc, out, now - (i as i64) * 3_000])?;
            b.execute(params![tx.last_insert_rowid(), inc, out])?;
        }
        Ok(())
    })
    .unwrap();
    for k in 0..2_000 {
        let _ = db.reply_facts_put(&[ReplyFact {
            id: 0,
            account_id: "a1".into(),
            msg_id: format!("f{k}"),
            counterpart: "ravi@himalagro.example".into(),
            kind: "amount".into(),
            noun: Some(["cap", "rate", "po", "budget"][k % 4].into()),
            value: format!("₹{k}L"),
            norm: format!("AMT:{k}00000"),
            sentence: format!("the cap is {k} lakh"),
            stated_at: now - k as i64 * 600,
        }]);
    }
    db.contact_card_put(&ContactCard {
        account_id: "a1".into(),
        addr: "ravi@himalagro.example".into(),
        domain: "himalagro.example".into(),
        greeting: Some("Ravi ji,".into()),
        median_words: Some(40),
        length_bias: 1.0,
        n_replies: 30,
        ..Default::default()
    })
    .unwrap();
}

#[test]
#[ignore]
fn timing_reply() {
    let tdb = crate::appdb::testutil::open();
    let db = &tdb.db;
    let now = 1_796_464_800;
    seed_pairs(db, 20_000, now);
    let o = owner();
    let t = heavy_thread();
    report(
        "reply.thread_facts.heavy",
        time(40, || {
            facts::build(&t, &o);
        }),
    );
    let f = facts::build(&t, &o);
    report(
        "reply.pairs_similar",
        time(40, || {
            pack::similar_pairs(db, &f, now, 3);
        }),
    );
    let nouns: Vec<String> = ["cap", "rate", "po", "budget", "advance", "fee"].iter().map(|s| s.to_string()).collect();
    report(
        "reply.facts_lookup",
        time(40, || {
            db.reply_facts_lookup("a1", &nouns, &[], 6).unwrap();
        }),
    );
    report(
        "reply.context_pack",
        time(20, || {
            pack::build(db, &f, now);
        }),
    );
    let pk = pack::build(db, &f, now);
    // §7.4 on a 4-chip, 5-ask set.
    let ask = |i: usize| {
        json!({ "id": format!("a{i}"), "from": "Ravi", "quote": "please confirm by 12 Dec", "kind": "approval", "msg": "t2", "due": null,
        "options": [{"id":"y","label":"Approve","stance":"yes"},{"id":"h","label":"Hold","stance":"defer"}], "predicted": "y" })
    };
    let chip = |l: &str, i: &str, pr: f64| {
        json!({ "label": l, "intent": i, "p": pr, "mode": "reply_all", "to": [], "add_cc": [], "drop_cc": [],
        "answers": [{"ask":"a1","option":"y"}], "brief": { "stance": "x", "points": [{"text": "PO-4471 for ₹4,82,000", "cites": ["t2"]}, {"text": "by 12 Dec", "cites": ["t2"]}], "commitments": [] },
        "needs": {"question": "What cap?", "kind": "amount", "slot": "cap", "options": [{"value": "₹4,82,000", "cite": "t2"}]}, "risk": "low" })
    };
    let wire: chips::WireSet = serde_json::from_value(json!({ "language": "English", "no_reply": {"p": 0.1, "why": ""}, "asks": (1..=5).map(ask).collect::<Vec<_>>(),
        "chips": [chip("Approve PO-4471", "approve", 0.5), chip("Approve, cap at…", "approve_if", 0.2), chip("Hold, need the GRN", "defer", 0.2), chip("Decline, rate above cap", "decline", 0.1)] })).unwrap();
    let contacts = Default::default();
    let risk = Default::default();
    let learned = Learned::default();
    let ctx = ValidateCtx {
        facts: &f,
        memory: &pk.items,
        org_people: &pk.org_people,
        contacts: &contacts,
        owner: &o,
        risk: &risk,
        learned: &learned,
        source: AiChipSource::Full,
    };
    report(
        "reply.chips_validate",
        time(100, || {
            chips::validate(&wire, &ctx, now);
        }),
    );
    let stored = chips::validate(&wire, &ctx, now);
    // The stream filter, per chunk (7-character chunks of a 600-word draft with citations).
    let body: String = (0..60).map(|i| format!("Sentence {i} confirms PO-4471 for ₹4,82,000 [t2] by 12 Dec [t2, m1]. ")).collect();
    let raw = format!("<plan>approve</plan><email>Ravi ji,\n{body}\nRegards</email>");
    let chunks: Vec<String> = raw.chars().collect::<Vec<_>>().chunks(7).map(|c| c.iter().collect()).collect();
    let mut per = Vec::new();
    for _ in 0..20 {
        let mut fl = draft::StreamFilter::new();
        let t0 = Instant::now();
        for c in &chunks {
            fl.push(c);
        }
        fl.finish();
        per.push(t0.elapsed().as_secs_f64() * 1e3 / chunks.len() as f64);
    }
    report("reply.stream_filter", per);
    // V1 on the 600-word draft against the heavy thread.
    let flt = draft::filter_all(&raw);
    let brief = stored.briefs.values().next().cloned().unwrap_or_default();
    let vctx = verify::VerifyCtx {
        facts: &f,
        memory: &pk.items,
        answer: None,
        brief: &brief,
        language: "English",
        recipient_first: Some("Ravi".into()),
        card: None,
        banned: &pk.banned,
        names: vec!["Ravi".into(), "Sita".into()],
        today: now,
    };
    report(
        "reply.verify_local",
        time(40, || {
            verify::check(&flt.clean, &flt.markers, &vctx);
        }),
    );
    // The open path's chip-set read (one ai_cache read + prepared rows + staleness), with a row
    // as production stores it: the thread and memory blocks the chips call sent, the memory
    // items, one prepared draft and one kept composer draft.
    let svc = crate::ai::AiService::new("http://127.0.0.1:9", tdb.db.path().to_path_buf(), Box::new(crate::ai::tests::MemKeys::default()));
    let mut stored = stored;
    stored.thread_text = draft::thread_block(&f, super::THREAD_TOKENS).0;
    stored.memory_text = pk.text.clone();
    stored.memory = pk.items.clone();
    stored.banned = pk.banned.clone();
    let vh = super::voice_hash("");
    let prep_meta = super::PreparedMeta {
        verify: crate::types::AiVerify { state: crate::types::AiVerifyState::Checked, facts_checked: 6, flags: vec![], fixed: 0, sources: vec![], cost_usd: Some(0.01) },
        answer: None,
        voice_hash: vh.clone(),
        cost_usd: Some(0.01),
        model: "m".into(),
        provider: crate::types::AiProvider::Openrouter,
        blocked: false,
    };
    let top = stored.set.chips[0].id.clone();
    db.ai_cache_put_meta(
        &crate::appdb::AiCacheEntry {
            thread_id: t.id.clone(),
            kind: format!("{}{top}", super::CACHE_REPLY),
            provider: "openrouter".into(),
            model: "m".into(),
            version_key: format!("c1:{}|English|x|{vh}", stored.set.version),
            text: body.clone(),
            message_count: 20,
            created_at: now,
            action: None,
        },
        Some(&serde_json::to_string(&prep_meta).unwrap()),
    )
    .unwrap();
    db.reply_state_set(&format!("kept:{}:{}", t.id, stored.set.chips[1].id), &serde_json::to_string(&(stored.set.version.clone(), "d1")).unwrap()).unwrap();
    let e = crate::appdb::AiCacheEntry {
        thread_id: t.id.clone(),
        kind: super::CACHE_CHIPS.into(),
        provider: "openrouter".into(),
        model: "m".into(),
        version_key: "c1".into(),
        text: String::new(),
        message_count: 20,
        created_at: now,
        action: None,
    };
    db.ai_cache_put_meta(&e, Some(&serde_json::to_string(&stored).unwrap())).unwrap();
    struct One(ThreadDetail);
    impl crate::ai::MailSource for One {
        fn thread(&self, _: &str) -> anyhow::Result<Option<ThreadDetail>> {
            Ok(Some(self.0.clone()))
        }
        fn account(&self, _: &str) -> Option<(String, String)> {
            Some(("abhi@peregrine.example".into(), "Abhi Khem".into()))
        }
        fn account_ids(&self) -> Vec<String> {
            vec!["a1".into()]
        }
    }
    let m = One(t.clone());
    report(
        "reply.chips_cached",
        time(40, || {
            svc.chips_of(&t, &m).unwrap();
        }),
    );
    let draft_text: String = (0..60).map(|i| format!("Sentence {i} confirms the order. ")).collect();
    let sent_text: String =
        (0..60).map(|i| if i % 5 == 0 { format!("Line {i} changed by hand. ") } else { format!("Sentence {i} confirms the order. ") }).collect();
    report(
        "reply.feedback_sent",
        time(20, || {
            learn::learn_from_sent(db, "a1", Some("ravi@himalagro.example"), Some("approve"), &draft_text, &sent_text, now);
        }),
    );
    report(
        "reply.local_chips",
        time(40, || {
            let _ = svc.reply_local(&t.id, &m);
        }),
    );
    // Pick → request ready to send (§14 `reply.draft_prepare`): voice samples, the stored
    // blocks, prompt assembly (the thread facts come from the per-version cache).
    svc.set_key(crate::ai::provider::Provider::Openrouter, Some("sk-or-v1-bench-0123456789".into())).unwrap();
    svc.settings_set(crate::types::AiSettingsInput { default_model: Some("test/model".into()), ..Default::default() }).unwrap();
    let base = svc.reply_base("a1", &t.id, None, &m).unwrap();
    let chip = stored.set.chips[0].clone();
    let brief = stored.briefs.get(&chip.id).cloned().unwrap_or_default();
    report(
        "reply.draft_prepare",
        time(20, || {
            let base = svc.reply_base("a1", &t.id, None, &m).unwrap();
            let _ = svc.draft_job(&base, &stored, &chip, &brief, None, None, &[], &[], &[], false, "r".into(), "d".into(), &m).unwrap();
        }),
    );
    drop(base);

    // ai-speed (docs/ai-speed-and-cost.md §7.5): the streamed chips reply, one chunk at a time
    // through the partial parser; one head's validation on arrival; the automatic line's input.
    let reply = super::tests::chips_reply();
    let chunks: Vec<String> = reply.chars().collect::<Vec<_>>().chunks(7).map(|c| c.iter().collect()).collect();
    let mut per_chunk: Vec<f64> = Vec::new();
    for _ in 0..40 {
        let mut p = chips::stream::Partial::new();
        for c in &chunks {
            let t0 = Instant::now();
            let _ = p.push(c);
            per_chunk.push(t0.elapsed().as_secs_f64() * 1e3);
        }
    }
    report("reply.chips_stream_chunk", per_chunk);
    let head = chips::WireHead { label: "Approve PO-4471".into(), intent: "approve".into(), p: 0.7, mode: "reply_all".into(), needs_kind: "none".into() };
    report(
        "reply.chips_head_validate",
        time(200, || {
            let _ = chips::head_chip(&head, &ctx, &[]);
        }),
    );
    let addrs = o.addresses.clone();
    report(
        "ai.line_fit.heavy",
        time(40, || {
            let _ = crate::ai::context::fit_line(&t, &addrs);
        }),
    );
}
