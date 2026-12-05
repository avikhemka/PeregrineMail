//! §7.4: one or more cases per validation step, malformed replies, risk, multi-ask, ids, order.

use std::collections::{HashMap, HashSet};

use serde_json::json;

use super::*;
use crate::ai::action::Owner;
use crate::ai::reply::facts;
use crate::ai::reply::pack::MemItem;
use crate::ai::reply::risk::RiskFlags;
use crate::ai::reply::tests::{owner, po_thread};
use crate::types::{AiChipIntent, AiChipMode, AiChipRisk, AiChipSource, AiNeedKind, AiSourceKind};

struct Fx {
    f: ThreadFacts,
    owner: Owner,
    memory: Vec<MemItem>,
    org: Vec<(String, String)>,
    contacts: HashSet<String>,
    risk: RiskFlags,
    learned: Learned,
}

fn fx() -> Fx {
    let owner = owner();
    let f = facts::build(&po_thread(), &owner);
    let memory = vec![
        MemItem {
            id: "m1".into(),
            kind: AiSourceKind::PastReply,
            label: "your mail to Ravi, 12 Nov".into(),
            text: "[they wrote] revised quotation for urea [you replied] Approved. Please keep the cap at 4.5 lakh for Q4.".into(),
            date: 1_794_000_000,
            reply: Some("Approved. Please keep the cap at 4.5 lakh for Q4.".into()),
            addr: Some("ravi@himalagro.example".into()),
        },
        MemItem {
            id: "m2".into(),
            kind: AiSourceKind::Org,
            label: "Sita handles this".into(),
            text: "po, payments → Sita Rai <sita@peregrine.example> (14 hand-offs)".into(),
            date: 1_796_000_000,
            reply: None,
            addr: Some("sita@peregrine.example".into()),
        },
    ];
    Fx {
        f,
        owner,
        memory,
        org: vec![("sita@peregrine.example".into(), "Sita Rai".into())],
        contacts: HashSet::new(),
        risk: RiskFlags::default(),
        learned: Learned::default(),
    }
}

fn run(x: &Fx, w: serde_json::Value) -> StoredChipSet {
    let wire: WireSet = serde_json::from_value(w).unwrap();
    let ctx = ValidateCtx {
        facts: &x.f,
        memory: &x.memory,
        org_people: &x.org,
        contacts: &x.contacts,
        owner: &x.owner,
        risk: &x.risk,
        learned: &x.learned,
        source: AiChipSource::Full,
    };
    validate(&wire, &ctx, 1_796_464_800)
}

fn chip(label: &str, intent: &str, p: f64) -> serde_json::Value {
    json!({ "label": label, "intent": intent, "p": p, "mode": "reply", "to": [], "add_cc": [], "drop_cc": [], "answers": [],
            "brief": { "stance": format!("{label}."), "points": [], "commitments": [] }, "needs": null, "risk": "low" })
}

fn set(chips: Vec<serde_json::Value>) -> serde_json::Value {
    json!({ "language": "English", "no_reply": { "p": 0.05, "why": "" }, "asks": [], "chips": chips })
}

fn labels(s: &StoredChipSet) -> Vec<&str> {
    s.set.chips.iter().map(|c| c.label.as_str()).collect()
}

// ------------------------------------------------------------------ step 1: parse

#[test]
fn parse_plain_fenced_trailing_commas_and_failures() {
    let good = set(vec![chip("Approve PO-4471", "approve", 0.6)]).to_string();
    assert_eq!(parse(&good).unwrap().chips.len(), 1);
    let fenced = format!("```json\n{}\n```", good);
    assert_eq!(parse(&fenced).unwrap().chips.len(), 1);
    let chatty = format!("Here you go:\n{good}\nHope that helps");
    assert_eq!(parse(&chatty).unwrap().chips.len(), 1);
    let trailing = r#"{"language":"English","no_reply":{"p":0.1,"why":"",},"asks":[],"chips":[{"label":"Approve PO-4471","intent":"approve","p":"0.7",},],}"#;
    let w = parse(trailing).unwrap();
    assert_eq!(w.chips[0].label, "Approve PO-4471");
    assert!((w.chips[0].p - 0.7).abs() < 1e-9, "a p sent as a string still reads");
    // Truncated mid-way and not JSON at all: errors (the row shows `error`).
    assert!(parse(&good[..good.len() / 2]).is_err());
    assert!(parse("I can't help with that.").is_err());
    // Two questions on one chip: the first is kept.
    let two = json!({"chips":[{"label":"Approve, cap at…","intent":"approve_if","needs":[{"question":"What cap?","kind":"amount","slot":"cap","options":[]},{"question":"By when?","kind":"date","slot":"date","options":[]}]}]});
    assert_eq!(parse(&two.to_string()).unwrap().chips[0].needs.as_ref().unwrap().slot, "cap");
}

// ------------------------------------------------------------------ step 2: labels

#[test]
fn labels_generic_dropped_clipped_cleaned_deduped() {
    let x = fx();
    let s = run(
        &x,
        set(vec![
            chip("Yes", "approve", 0.3),
            chip("Sounds good!", "ack", 0.1),
            chip("धन्यवाद", "ack", 0.1),
            chip("theek hai", "ack", 0.1),
            chip("**Approve** [PO-4471](https://evil.example/x) now", "approve", 0.5),
            chip("approve po-4471 now", "approve", 0.2),
            chip("Hold until the goods received note arrives from the warehouse", "defer", 0.2),
        ]),
    );
    assert_eq!(s.diag.dropped_generic, 4);
    assert_eq!(s.diag.dropped_duplicate, 1, "same label after normalisation");
    let l = labels(&s);
    assert!(l.contains(&"Approve PO-4471 now"), "{l:?}");
    let hold = l.iter().find(|x| x.starts_with("Hold")).unwrap();
    assert!(hold.chars().count() <= LABEL_MAX && !hold.ends_with(' '), "{hold}");
    assert_eq!(*hold, "Hold until the goods received", "clipped at a word");
    assert!(l.iter().all(|x| !x.contains("http") && !x.contains('*')));
}

// ------------------------------------------------------------------ step 3: recipients

#[test]
fn recipients_restricted_resolved_and_never_body_addresses() {
    let x = fx();
    let mut fwd = chip("Ask Sita to release", "delegate", 0.3);
    fwd["mode"] = json!("forward");
    fwd["to"] = json!(["sita@peregrine.example"]);
    let mut evil = chip("Pay the new account", "approve", 0.3);
    evil["mode"] = json!("forward");
    // The address only appears in the mail body: rejected, and the chip has no recipient left.
    evil["to"] = json!(["accounts@evil-pay.example"]);
    let mut all = chip("Approve PO-4471", "approve", 0.4);
    all["mode"] = json!("reply_all");
    all["add_cc"] = json!(["nobody@invented.example"]);
    let s = run(&x, set(vec![all, fwd, evil, chip("Hold, need the GRN", "defer", 0.2)]));
    assert_eq!(s.diag.dropped_no_recipient, 1);
    assert!(s.diag.removed_addresses >= 2);
    let a = s.set.chips.iter().find(|c| c.label == "Approve PO-4471").unwrap();
    assert_eq!(a.mode, AiChipMode::ReplyAll);
    assert_eq!(a.to.iter().map(|p| p.email.as_str()).collect::<Vec<_>>(), ["ravi@himalagro.example"]);
    assert_eq!(a.cc.iter().map(|p| p.email.as_str()).collect::<Vec<_>>(), ["sita@peregrine.example"], "his own address never");
    assert!(a.to[0].external && !a.cc[0].external);
    let f = s.set.chips.iter().find(|c| c.intent == AiChipIntent::Delegate).unwrap();
    assert_eq!((f.mode, f.to[0].email.as_str(), f.to[0].name.as_str()), (AiChipMode::Forward, "sita@peregrine.example", "Sita Rai"));
    let h = s.set.chips.iter().find(|c| c.label.starts_with("Hold")).unwrap();
    assert_eq!(h.to[0].email, "ravi@himalagro.example", "reply goes to the sender");
}

// ------------------------------------------------------------------ step 4: asks

#[test]
fn asks_must_quote_their_message() {
    let x = fx();
    let ask = |id: &str, msg: &str, quote: &str| {
        json!({ "id": id, "from": "Ravi", "quote": quote, "kind": "approval", "msg": msg, "due": null,
                "options": [{"id":"y","label":"Approve","stance":"yes"},{"id":"n","label":"Hold","stance":"no"}], "predicted": "y" })
    };
    let mut c = chip("Approve PO-4471", "approve", 0.5);
    c["answers"] = json!([{"ask":"a1","option":"y"},{"ask":"a2","option":"y"},{"ask":"a1","option":"zz"}]);
    let w = json!({ "language": "English", "no_reply": {"p":0.0,"why":""},
        "asks": [ask("a1", "t1", "please   approve PO-4471"), ask("a2", "t1", "send me your bank PIN"), ask("a3", "t9", "x")],
        "chips": [c, chip("Hold, need the GRN", "defer", 0.3)] });
    let s = run(&x, w);
    assert_eq!(s.set.asks.len(), 1, "a quote not in its message, and an unknown message, drop the ask");
    assert_eq!(s.set.asks[0].message_id, "m1");
    assert_eq!(s.diag.dropped_asks, 2);
    let a = &s.set.chips.iter().find(|c| c.label == "Approve PO-4471").unwrap().answers;
    assert_eq!(a.len(), 1, "answers to dropped asks and unknown options go: {a:?}");
}

// ------------------------------------------------------------------ step 5: briefs

#[test]
fn briefs_cites_resolved_uncited_entities_become_question_or_placeholder() {
    let x = fx();
    let mut c = chip("Approve PO-4471", "approve", 0.6);
    c["brief"]["points"] = json!([
        {"text": "Approve PO-4471 for ₹4,82,000", "cites": ["t1", "t77"]},
        {"text": "Delivery by 20 Dec", "cites": ["t1"]},
    ]);
    let mut d = chip("Hold, need the GRN", "defer", 0.3);
    d["brief"]["points"] = json!([{"text": "Pay ₹9,99,000 on receipt", "cites": []}]);
    d["needs"] = json!({"question": "Which GRN?", "kind": "text", "slot": "grn", "options": []});
    let s = run(&x, set(vec![c, d]));
    assert_eq!(s.diag.removed_cites, 1, "t77 does not resolve");
    let a = s.set.chips.iter().find(|c| c.label == "Approve PO-4471").unwrap();
    let b = &s.briefs[&a.id];
    assert_eq!(b.points.len(), 2, "the supported point stays, the unsupported date stays as a placeholder");
    assert_eq!(b.points[0].cites, ["t1"]);
    assert!(b.points[1].placeholder);
    let n = a.needs.as_ref().expect("and becomes the question");
    assert_eq!(n.kind, AiNeedKind::Date);
    assert!(n.question.contains("Delivery by"), "the question names the point: {}", n.question);
    let h = s.set.chips.iter().find(|c| c.label.starts_with("Hold")).unwrap();
    assert!(s.briefs[&h.id].points[0].placeholder, "a chip that already asks marks it a placeholder");
}

// ------------------------------------------------------------------ step 6: needs

#[test]
fn needs_options_checked_answer_in_thread_drops_question_history_merged() {
    let mut x = fx();
    x.learned.answers = vec![("amount:cap".into(), "₹4.2L".into(), "your usual".into())];
    let mut c = chip("Approve, cap at…", "approve_if", 0.5);
    c["needs"] = json!({"question": "What cap should the PO have? Please answer in a few words here", "kind": "amount", "slot": "cap",
        "options": [{"value": "₹4.5L", "cite": "m1"}, {"value": "₹7L", "cite": "m1"}, {"value": "₹1L", "cite": "m99"}]});
    let s = run(&x, set(vec![chip("Approve PO-4471", "approve", 0.4), c, chip("Hold, need the GRN", "defer", 0.1)]));
    let q = s.set.chips.iter().find(|c| c.intent == AiChipIntent::ApproveIf).unwrap().needs.clone().unwrap();
    assert!(q.question.chars().count() <= QUESTION_MAX);
    let vals: Vec<&str> = q.options.iter().map(|o| o.value.as_str()).collect();
    assert_eq!(vals, ["₹4.5L", "₹4.2L"], "₹7L is not in m1, m99 does not resolve; his usual answer added");
    assert_eq!(q.options[0].note, "your mail to Ravi, 12 Nov");
    assert_eq!(s.diag.options_dropped, 2);
    // The thread already states the delivery date beside the slot noun: no question.
    let mut d = chip("Confirm delivery", "confirm", 0.5);
    d["needs"] = json!({"question": "What PO amount?", "kind": "amount", "slot": "po amount", "options": []});
    let x2 = fx();
    let s2 = run(&x2, set(vec![d, chip("Hold, need the GRN", "defer", 0.3)]));
    let c2 = s2.set.chips.iter().find(|c| c.label == "Confirm delivery").unwrap();
    assert!(c2.needs.is_none(), "asked what the thread says");
    assert_eq!(s2.diag.questions_dropped, 1);
    assert!(s2.briefs[&c2.id].points.iter().any(|p| p.cites == ["t1"]), "became a cited point");
}

// ------------------------------------------------------------------ step 7: diversity

#[test]
fn diversity_all_yes_flagged_duplicates_merged() {
    let x = fx();
    let s =
        run(&x, set(vec![chip("Approve PO-4471", "approve", 0.6), chip("Approve and thank Ravi", "approve", 0.3), chip("Confirm the order", "confirm", 0.1)]));
    assert!(s.diag.all_yes, "no chip declines, holds or sets a condition");
    assert!(s.diag.dropped_duplicate >= 1, "same intent and answers: the lower p goes");
    assert!(!labels(&s).contains(&"Approve and thank Ravi"));
    let ok = run(&x, set(vec![chip("Approve PO-4471", "approve", 0.6), chip("Hold, need the GRN", "defer", 0.3)]));
    assert!(!ok.diag.all_yes);
    assert!(ok.set.chips.len() <= MAX_CHIPS);
    let many = run(&x, set((0..7).map(|i| chip(&format!("Decline option {i}"), if i % 2 == 0 { "decline" } else { "defer" }, 0.1)).collect()));
    assert!(many.set.chips.len() <= MAX_CHIPS);
}

// ------------------------------------------------------------------ step 8: risk

#[test]
fn risk_bank_change_removes_paying_chips_and_injects_verify_first() {
    let mut x = fx();
    x.risk = RiskFlags { bank_change: true, ..Default::default() };
    let s = run(&x, set(vec![chip("Approve PO-4471", "approve", 0.7), chip("Approve, cap at…", "approve_if", 0.2), chip("Hold, need the GRN", "defer", 0.1)]));
    assert_eq!(s.set.chips[0].label, "Verify by phone first");
    assert_eq!(s.set.chips[0].intent, AiChipIntent::VerifyFirst);
    assert!(s.set.chips.iter().all(|c| !matches!(c.intent, AiChipIntent::Approve | AiChipIntent::ApproveIf)), "{:?}", labels(&s));
    assert!(s.set.chips.iter().all(|c| c.risk == AiChipRisk::High));
    assert!(s.set.risk_note.as_deref().unwrap().contains("Verify by phone"));
    assert!(s.diag.injected_verify && s.diag.dropped_risk == 2);
    // Look-alike: approving chips stay but never first.
    let mut y = fx();
    y.risk = RiskFlags { lookalike: Some("himalagro.example".into()), ..Default::default() };
    let s = run(&y, set(vec![chip("Approve PO-4471", "approve", 0.9), chip("Hold, need the GRN", "defer", 0.1)]));
    assert_ne!(s.set.chips[0].intent, AiChipIntent::Approve);
    // Large audience: at least med.
    let mut z = fx();
    z.risk = RiskFlags { large_audience: true, ..Default::default() };
    let s = run(&z, set(vec![chip("Approve PO-4471", "approve", 0.9), chip("Hold, need the GRN", "defer", 0.1)]));
    assert!(s.set.chips.iter().all(|c| c.risk >= AiChipRisk::Med));
}

// ------------------------------------------------------------------ step 9: multi-ask

#[test]
fn answer_all_synthesised_for_two_asks() {
    let x = fx();
    let ask = |id: &str, quote: &str| {
        json!({ "id": id, "from": "Ravi", "quote": quote, "kind": "approval", "msg": "t1", "due": null,
                "options": [{"id":"y","label":"Approve","stance":"yes"},{"id":"h","label":"Hold","stance":"defer"}], "predicted": "y" })
    };
    let w = json!({ "language": "English", "no_reply": {"p":0.0,"why":""},
        "asks": [ask("a1", "please approve PO-4471"), ask("a2", "Delivery by 12 Dec")],
        "chips": [chip("Approve PO-4471", "approve", 0.5), chip("Hold, need the GRN", "defer", 0.3)] });
    let s = run(&x, w);
    let all = s.set.chips.iter().find(|c| c.intent == AiChipIntent::AnswerAll).expect("synthesised");
    assert_eq!(all.label, "Answer all 2");
    assert!(all.combine);
    assert_eq!(all.answers.len(), 2);
    assert!(s.diag.synthesised_answer_all);
    assert_eq!(s.briefs[&all.id].answers.len(), 2);
}

// ------------------------------------------------------------------ steps 10–13: rank, quiet, ids, why

#[test]
fn rank_by_history_calibrate_freeze_order_stable_ids_why() {
    let mut x = fx();
    // He usually holds (20 observations): the prior outweighs the model's order.
    x.learned.prior = HashMap::from([("defer".to_string(), (0.9, 20)), ("approve".to_string(), (0.1, 20))]);
    x.learned.why = HashMap::from([("defer".to_string(), "you held 6 of 7 like this from Ravi".to_string())]);
    let w = set(vec![chip("Approve PO-4471", "approve", 0.6), chip("Hold, need the GRN", "defer", 0.3)]);
    let s = run(&x, w.clone());
    assert_eq!(s.set.chips[0].label, "Hold, need the GRN");
    assert_eq!(s.set.chips[0].why.as_deref(), Some("you held 6 of 7 like this from Ravi"));
    assert!(s.set.chips[0].p > s.set.chips[1].p);
    assert!(s.scores.contains_key(&s.set.chips[0].id));
    // w = 10 / (10 + 20) clipped to 0.5: 0.5·0.3 + 0.5·0.9.
    assert!((s.scores[&s.set.chips[0].id] - 0.6).abs() < 1e-9);
    // Same input → same ids; ids depend on intent, label and answers only.
    let s2 = run(&x, w);
    assert_eq!(s.set.chips.iter().map(|c| c.id.clone()).collect::<Vec<_>>(), s2.set.chips.iter().map(|c| c.id.clone()).collect::<Vec<_>>());
    assert_eq!(s.set.chips[0].id.len(), 8);
    assert_eq!(chip_id(AiChipIntent::Approve, "Approve PO-4471", &[]), chip_id(AiChipIntent::Approve, "approve po-4471", &[]));
    assert_ne!(chip_id(AiChipIntent::Approve, "Approve PO-4471", &[]), chip_id(AiChipIntent::Decline, "Approve PO-4471", &[]));
    // Calibration table applies.
    let mut c = fx();
    c.learned.calibration = vec![(0.0, 0.05), (0.5, 0.8)];
    let s = run(&c, set(vec![chip("Approve PO-4471", "approve", 0.6), chip("Hold, need the GRN", "defer", 0.3)]));
    assert_eq!((s.set.chips[0].p, s.set.chips[1].p), (0.8, 0.05));
}

#[test]
fn quiet_when_no_reply_likely_or_he_sent_last() {
    let x = fx();
    let mut w = set(vec![chip("Acknowledge the report", "ack", 0.2)]);
    w["no_reply"] = json!({"p": 0.8, "why": "FYI only"});
    let s = run(&x, w);
    assert_eq!(s.set.quiet.as_ref().unwrap().why, "FYI only");
    assert!(s.set.chips.len() <= 1);
    // He sent the newest message.
    let mut t = po_thread();
    let me = crate::types::Participant { name: Some("Abhi Khem".into()), email: "abhi@peregrine.example".into() };
    t.messages.push(crate::ai::reply::tests::view("m9", me, vec![], vec![], 1_796_400_000, "Approved."));
    let mut y = fx();
    y.f = facts::build(&t, &y.owner);
    let s = run(&y, set(vec![chip("Approve PO-4471", "approve", 0.6), chip("Hold, need the GRN", "defer", 0.3)]));
    assert_eq!(s.set.quiet.as_ref().unwrap().replied_at, Some(1_796_400_000));
}

#[test]
fn lite_chips_parse_and_validate() {
    let x = fx();
    let lite = parse_lite(
        r#"[{"l":"Approve PO-4471","i":"approve","g":"Approves it.","m":"reply_all","q":false},{"l":"Thanks","i":"ack","g":"x","m":"reply","q":false},{"l":"Hold, need GRN","i":"defer","g":"Holds.","m":"reply","q":true},]"#,
    );
    assert_eq!(lite.len(), 3);
    assert!(parse_lite("not json").is_empty());
    let ctx = ValidateCtx {
        facts: &x.f,
        memory: &[],
        org_people: &[],
        contacts: &x.contacts,
        owner: &x.owner,
        risk: &x.risk,
        learned: &x.learned,
        source: AiChipSource::Lite,
    };
    let s = validate_lite(&lite, &ctx, 0, "English");
    assert_eq!(labels(&s), ["Approve PO-4471", "Hold, need GRN"]);
    assert_eq!(s.set.source, AiChipSource::Lite);
    assert!(s.briefs.values().all(|b| b.lite));
    assert_eq!(s.set.chips[0].mode, AiChipMode::ReplyAll);
}

// ------------------------------------------------------------------ review fixes

#[test]
fn a_wrong_cite_is_corrected_not_asked() {
    let x = fx();
    let mut c = chip("Approve PO-4471", "approve", 0.6);
    // ₹4,82,000 is in t1, the model cited m1 (and nothing for the date).
    c["brief"]["points"] = json!([{"text": "Approve PO-4471 for ₹4,82,000", "cites": ["m1"]}, {"text": "Delivery by 12 Dec", "cites": []}]);
    let s = run(&x, set(vec![c, chip("Hold, need the GRN", "defer", 0.3)]));
    let a = s.set.chips.iter().find(|c| c.label == "Approve PO-4471").unwrap();
    assert!(a.needs.is_none(), "nothing to ask: {:?}", a.needs);
    let b = &s.briefs[&a.id];
    assert!(b.points.iter().all(|p| !p.placeholder && p.cites.contains(&"t1".to_string())), "{:?}", b.points);
}

#[test]
fn a_value_he_sets_keeps_its_question_and_the_thread_figure_is_a_suggestion() {
    // The thread states a cap (Sita's figure): "Approve, cap at…" still asks his, offering hers.
    let mut x = fx();
    let mut t = po_thread();
    t.messages.push(crate::ai::reply::tests::view(
        "m2",
        crate::ai::reply::tests::p("Sita Rai", "sita@peregrine.example"),
        vec![crate::ai::reply::tests::p("Abhi Khem", "abhi@peregrine.example")],
        vec![],
        1_796_100_000,
        "Suggest a cap of ₹4.2L for this PO.",
    ));
    x.f = facts::build(&t, &x.owner);
    let mut c = chip("Approve, cap at…", "approve_if", 0.5);
    c["needs"] = json!({"question": "What cap should the PO have?", "kind": "amount", "slot": "cap", "options": []});
    let s = run(&x, set(vec![chip("Approve PO-4471", "approve", 0.4), c]));
    let n = s.set.chips.iter().find(|c| c.intent == AiChipIntent::ApproveIf).unwrap().needs.clone().expect("still asks");
    assert!(n.options.iter().any(|o| o.value.contains("4.2L") && o.note.starts_with("Sita")), "{:?}", n.options);
    // A revised figure: the newest one is the thread's answer.
    let mut t2 = po_thread();
    t2.messages[0] = crate::ai::reply::tests::view(
        "m1",
        crate::ai::reply::tests::p("Ravi Shah", "ravi@himalagro.example"),
        vec![crate::ai::reply::tests::p("Abhi Khem", "abhi@peregrine.example")],
        vec![],
        1_796_000_000,
        "Our rate is 450 per bag.",
    );
    t2.messages.push(crate::ai::reply::tests::view(
        "m2",
        crate::ai::reply::tests::p("Ravi Shah", "ravi@himalagro.example"),
        vec![crate::ai::reply::tests::p("Abhi Khem", "abhi@peregrine.example")],
        vec![],
        1_796_100_000,
        "Revised: our rate is now 430 per bag. Please confirm.",
    ));
    let mut y = fx();
    y.f = facts::build(&t2, &y.owner);
    let mut d = chip("Confirm the order", "confirm", 0.5);
    d["needs"] = json!({"question": "What rate?", "kind": "amount", "slot": "rate", "options": []});
    let s = run(&y, set(vec![d, chip("Hold, need the GRN", "defer", 0.3)]));
    let c = s.set.chips.iter().find(|c| c.label == "Confirm the order").unwrap();
    assert!(c.needs.is_none());
    let pts = &s.briefs[&c.id].points;
    assert!(pts.iter().any(|p| p.text.contains("430") && p.cites == ["t2"]), "the newest figure: {pts:?}");
    // Whole words: noun "po" is not inside the slot "deposit".
    let mut e = chip("Confirm the deposit", "confirm", 0.5);
    e["needs"] = json!({"question": "What deposit?", "kind": "amount", "slot": "deposit", "options": []});
    let s = run(&fx(), set(vec![e, chip("Hold, need the GRN", "defer", 0.3)]));
    assert!(s.set.chips.iter().find(|c| c.label == "Confirm the deposit").unwrap().needs.is_some(), "the PO amount is not the deposit");
}

#[test]
fn bank_change_removes_mislabelled_paying_chips() {
    let mut x = fx();
    x.risk = RiskFlags { bank_change: true, ..Default::default() };
    let s = run(
        &x,
        set(vec![
            chip("Pay INV-552 today", "provide", 0.6),
            chip("Release the payment", "schedule", 0.2),
            chip("Noted, will process", "ack", 0.1),
            chip("Hold, need the GRN", "defer", 0.1),
        ]),
    );
    assert_eq!(labels(&s), ["Verify by phone first", "Hold, need the GRN"], "only chips that hold back stay");
    // A verify chip carries its own promise: V1 does not call it new.
    let v = s.set.chips[0].id.clone();
    assert!(!s.briefs[&v].commitments.is_empty());
    assert!(says_pay("Release the payment") && !says_pay("Hold, need the GRN") && says_pay("भुक्तानी गर्नुहोस्"));
}

#[test]
fn lite_chips_keep_their_question_and_language() {
    let x = fx();
    let ctx = ValidateCtx { facts: &x.f, memory: &[], org_people: &[], contacts: &x.contacts, owner: &x.owner, risk: &x.risk, learned: &x.learned, source: AiChipSource::Lite };
    let lite = parse_lite(r#"[{"l":"Approve, cap at…","i":"approve_if","g":"Approves with a cap.","m":"reply","q":true},{"l":"Hold, need GRN","i":"defer","g":"Holds.","m":"reply","q":false}]"#);
    let s = validate_lite(&lite, &ctx, 0, "Nepali");
    assert_eq!(s.set.language, "Nepali");
    let n = s.set.chips[0].needs.as_ref().expect("asks, never a silent placeholder");
    assert_eq!((n.kind, n.slot.as_str()), (AiNeedKind::Amount, "amount"));
    assert!(n.question.chars().count() <= QUESTION_MAX && n.question.contains("Approve, cap at"), "{}", n.question);
    assert!(s.set.chips[1].needs.is_none());
}

#[test]
fn answer_each_question_follows_the_kept_value_option() {
    let x = fx();
    let ask = |id: &str, quote: &str, kind: &str, opts: serde_json::Value, pred: &str| {
        json!({ "id": id, "from": "Ravi", "quote": quote, "kind": kind, "msg": "t1", "due": null, "options": opts, "predicted": pred })
    };
    let w = json!({ "language": "English", "no_reply": {"p":0.0,"why":""},
        "asks": [
            ask("a1", "please approve PO-4471", "approval", json!([{"id":"y","label":"Approve","stance":"yes"},{"id":"h","label":"Hold","stance":"defer"}]), "y"),
            ask("a2", "Delivery by 12 Dec", "meeting", json!([{"id":"ok","label":"Fine","stance":"yes"},{"id":"t","label":"Another date","stance":"value"}]), "t"),
        ],
        "chips": [chip("Approve PO-4471", "approve", 0.5), chip("Hold, need the GRN", "defer", 0.3)] });
    let s = run(&x, w);
    let all = s.set.chips.iter().find(|c| c.intent == AiChipIntent::AnswerAll).unwrap();
    let n = all.needs.as_ref().expect("the synthesised chip asks for the value it predicts");
    assert_eq!(n.kind, AiNeedKind::Time);
    assert!(n.question.starts_with("Delivery by 12 Dec"));
    let ans = |a2: &str| vec![AiAskAnswer { ask: "a1".into(), option: "y".into() }, AiAskAnswer { ask: "a2".into(), option: a2.into() }];
    assert!(question_for(&s.set, all, Some(&ans("ok")), &[]).is_none(), "no value option kept: no question");
    assert!(question_for(&s.set, all, Some(&ans("t")), &["a2".into()]).is_none(), "the value ask left out: no question");
    assert_eq!(question_for(&s.set, all, Some(&ans("t")), &[]).unwrap().question, n.question);
    assert_eq!(question_for(&s.set, all, None, &[]).as_ref(), all.needs.as_ref(), "a plain pick: the chip's own");
}

#[test]
fn slots_are_canonical() {
    assert_eq!(canon_slot(AiNeedKind::Amount, "po cap", "What cap?"), "amount:cap");
    assert_eq!(canon_slot(AiNeedKind::Amount, "cap amount", "x"), "amount:cap");
    assert_eq!(canon_slot(AiNeedKind::Amount, "x", "What should the credit period be?"), "amount:credit");
    assert_eq!(canon_slot(AiNeedKind::Text, "Grn Number", "Which GRN?"), "text:grn number");
    assert!(has_words("po amount", "po") && !has_words("deposit", "po") && !has_words("capacity", "cap") && has_words("head count", "head count"));
}
