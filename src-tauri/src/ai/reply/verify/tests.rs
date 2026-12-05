//! §8: V1 (the local claim check), judge handling, repair conditions.

use super::*;
use crate::ai::action::Owner;
use crate::ai::reply::chips::{BriefAnswer, BriefPoint};
use crate::ai::reply::draft;
use crate::ai::reply::facts;
use crate::ai::reply::pack::MemItem;
use crate::ai::reply::tests::{owner, po_thread};
use crate::types::AiFlagKind as K;

struct Fx {
    f: ThreadFacts,
    memory: Vec<MemItem>,
    brief: Brief,
    _owner: Owner,
}

fn fx() -> Fx {
    let o = owner();
    let f = facts::build(&po_thread(), &o);
    let memory = vec![MemItem {
        id: "m1".into(),
        kind: AiSourceKind::Fact,
        label: "your mail to Ravi, 12 Nov".into(),
        text: "you wrote: \"cap is 4.5 lakh for Q4\"".into(),
        date: 1_794_000_000,
        reply: None,
        addr: None,
    }];
    let brief = Brief {
        stance: "Approve PO-4471.".into(),
        points: vec![BriefPoint { text: "Approve PO-4471 for ₹4,82,000".into(), cites: vec!["t1".into()], placeholder: false }],
        commitments: vec!["confirm the delivery date".into()],
        answers: vec![BriefAnswer {
            ask: "a1".into(),
            option: "y".into(),
            quote: "please approve PO-4471".into(),
            from: "Ravi".into(),
            option_label: "Approve".into(),
            stance: "yes".into(),
        }],
        ..Default::default()
    };
    Fx { f, memory, brief, _owner: o }
}

fn ctx<'a>(x: &'a Fx, answer: Option<&'a str>, banned: &'a [String], card: Option<&'a crate::appdb::ContactCard>) -> VerifyCtx<'a> {
    VerifyCtx {
        facts: &x.f,
        memory: &x.memory,
        answer,
        brief: &x.brief,
        language: "English",
        recipient_first: Some("Ravi".into()),
        card,
        banned,
        names: vec!["Ravi".into(), "Sita".into(), "Bimal".into()],
        today: 1_796_464_800,
    }
}

/// Run V1 on a raw draft (with markers), like the stream filter feeds it.
fn v1(raw: &str, c: &VerifyCtx<'_>) -> (String, V1) {
    let f = draft::filter_all(&format!("<email>{raw}</email>"));
    let v = check(&f.clean, &f.markers, c);
    (f.clean, v)
}

fn kinds(v: &V1) -> Vec<K> {
    v.flags.iter().map(|f| f.kind).collect()
}

#[test]
fn supported_facts_check_in_cited_and_other_sources() {
    let x = fx();
    let c = ctx(&x, None, &[], None);
    // Indian and western grouping, lakh shorthand: all the thread's ₹4,82,000.
    let (_, v) = v1("Ravi ji,\nApproved: PO-4471 for ₹4.82L [t1]. Delivery by 12 Dec works [t1]. Please approve as discussed.", &c);
    assert!(v.flags.iter().all(|f| f.severity != AiFlagSeverity::High), "{:?}", v.flags);
    assert!(v.facts_checked >= 3, "{}", v.facts_checked);
    // Not in the cited source but in another allowed one: checked and re-cited silently.
    let (_, v) = v1("Ravi ji,\nThe cap stays at ₹4.5 lakh [t1]. Approve.", &c);
    assert!(!kinds(&v).contains(&K::Unsupported), "{:?}", v.flags);
    assert!(v.cited.contains(&"m1".to_string()));
}

#[test]
fn contradiction_gets_the_source_value_and_unsupported_a_placeholder() {
    let x = fx();
    let c = ctx(&x, None, &[], None);
    let (body, v) = v1("Ravi ji,\nApproved for ₹4,20,000 [t1]. Delivery on 20 Dec. Approve.", &c);
    let con = v.flags.iter().find(|f| f.kind == K::Contradicted).expect("a different PO amount");
    assert_eq!(con.text, "₹4,20,000");
    assert_eq!(con.fix.as_deref(), Some("₹4,82,000"));
    assert!(con.note.starts_with("Thread says ₹4,82,000"), "{}", con.note);
    assert_eq!(con.source.as_deref(), Some("t1"));
    let un = v.flags.iter().find(|f| f.kind == K::Unsupported).expect("a date no source has");
    assert_eq!((un.text.as_str(), un.fix.as_deref()), ("20 Dec", Some("[date]")));
    // Edits carry the fixes; applying them gives the safe body.
    let (fixed, n) = apply_edits(&body, &v.edits);
    assert_eq!(n, 2);
    assert!(fixed.contains("₹4,82,000") && fixed.contains("[date]") && !fixed.contains("20 Dec"), "{fixed}");
}

#[test]
fn addresses_links_phones_accounts_never_kept() {
    let x = fx();
    let c = ctx(&x, None, &[], None);
    let (_, v) =
        v1("Ravi ji,\nPlease pay to 00123456789012 and mail accounts@evil-pay.example or see https://evil-pay.example/x, call +977 98510 12345. Approve.", &c);
    let un: Vec<(&str, Option<&str>)> = v.flags.iter().filter(|f| f.kind == K::Unsupported).map(|f| (f.text.as_str(), f.fix.as_deref())).collect();
    assert!(un.contains(&("00123456789012", Some("[account details]"))), "{un:?}");
    assert!(un.contains(&("accounts@evil-pay.example", Some("[email address]"))));
    assert!(un.contains(&("https://evil-pay.example/x", Some("[link]"))));
    assert!(un.iter().any(|(_, f)| *f == Some("[phone number]")));
    // An address that is in the thread headers is fine.
    let (_, v) = v1("Ravi ji,\nCopying sita@peregrine.example. Approve.", &c);
    assert!(!kinds(&v).contains(&K::Unsupported), "{:?}", v.flags);
}

#[test]
fn promises_missed_asks_language_greeting_phrases_length_placeholders() {
    let x = fx();
    let banned = vec!["I hope this email finds you well".to_string()];
    let card = crate::appdb::ContactCard { greeting: Some("Ravi ji,".into()), median_words: Some(10), length_bias: 1.0, n_replies: 8, ..Default::default() };
    let c = ctx(&x, None, &banned, Some(&card));
    let (_, v) = v1(
        "Dear Bimal,\nI hope this email finds you well. I will pay the advance by Friday. I'll confirm the delivery date tomorrow. Approve PO-4471 [t1]. Lot size: [quantity].",
        &c,
    );
    let k = kinds(&v);
    assert!(k.contains(&K::Commitment), "paying the advance is not in the brief: {:?}", v.flags);
    assert_eq!(v.flags.iter().filter(|f| f.kind == K::Commitment).count(), 1, "confirming the date is the brief's commitment");
    assert!(k.contains(&K::Recipient), "greets Bimal, not Ravi");
    assert_eq!(v.flags.iter().find(|f| f.kind == K::Recipient).unwrap().fix.as_deref(), Some("Ravi ji,"));
    let ph = v.flags.iter().find(|f| f.kind == K::Phrase).unwrap();
    assert_eq!((ph.severity, ph.fix.as_deref()), (AiFlagSeverity::Low, Some("")));
    assert!(k.contains(&K::Tone), "over twice his usual length");
    let pl = v.flags.iter().find(|f| f.kind == K::Placeholder).unwrap();
    assert_eq!((pl.text.as_str(), pl.severity), ("[quantity]", AiFlagSeverity::Info));
    // Missed ask: nothing about approving.
    let (_, v) = v1("Ravi ji,\nThanks for the note.", &c);
    assert!(kinds(&v).contains(&K::MissedAsk));
    // Wrong language.
    let (_, v) = v1("रवि जी, यो खरिद आदेश अहिलेलाई स्वीकृत गरिएको छ र भोलि पठाइनेछ। धन्यवाद।", &c);
    assert!(kinds(&v).contains(&K::Language), "{:?}", v.flags);
}

#[test]
fn utf16_offsets_with_devanagari_and_emoji() {
    let x = fx();
    let c = ctx(&x, None, &[], None);
    let raw = "नमस्ते 😀 Ravi ji, approved for ₹9,99,000.";
    let (body, v) = v1(raw, &c);
    let f = v.flags.iter().find(|f| f.text == "₹9,99,000").unwrap();
    let byte = body.find("₹9,99,000").unwrap();
    assert_eq!(f.start, body[..byte].encode_utf16().count() as u32);
    assert_eq!(f.start, 32);
}

#[test]
fn answers_count_as_a_source() {
    let x = fx();
    let c = ctx(&x, Some("₹4.2L"), &[], None);
    let (_, v) = v1("Ravi ji,\nApproved, cap at ₹4,20,000 [ans]. Approve.", &c);
    assert!(v.flags.iter().all(|f| f.kind != K::Unsupported && f.kind != K::Contradicted), "{:?}", v.flags);
    assert!(v.cited.contains(&"ans".to_string()));
}

#[test]
fn judge_issues_validated_and_repair_conditions() {
    let x = fx();
    let c = ctx(&x, None, &[], None);
    let body = "Ravi ji,\nApproved for ₹4,82,000. Payment on 30 Dec.";
    let out = parse_judge(
        r#"```json
        {"ok": false, "issues": [
          {"span": "Payment on 30 Dec.", "kind": "extra_commitment", "severity": "high", "fix": "", "source": null},
          {"span": "not in the draft", "kind": "wrong_value", "severity": "high", "fix": "x", "source": "t1"},
          {"span": "₹4,82,000", "kind": "wrong_value", "severity": "high", "fix": "₹5,00,000", "source": "t1"},
          {"span": "", "kind": "missed_ask", "severity": "high", "fix": null, "source": null},
        ]}
        ```"#,
    )
    .expect("tolerant parse");
    let (flags, edits) = validate_judge(&out, body, &c, 0);
    assert_eq!(flags.len(), 3, "a span not in the draft is dropped: {flags:?}");
    let wrong = flags.iter().find(|f| f.text == "₹4,82,000").unwrap();
    assert_eq!(wrong.fix, None, "a fix with an unsupported entity is discarded: needs the reader");
    assert_eq!(edits.len(), 1, "only the deletion is an edit");
    assert!(needs_repair(&flags), "a missed ask needs a repair");
    // Repair rules.
    let f = |kind, sev, fix: Option<&str>| AiFlag {
        id: "x".into(),
        kind,
        severity: sev,
        text: "t".into(),
        start: 0,
        fix: fix.map(String::from),
        note: String::new(),
        source: None,
    };
    assert!(!needs_repair(&[f(K::Unsupported, AiFlagSeverity::High, None)]), "a missing fact becomes a placeholder, not a repair");
    assert!(needs_repair(&[f(K::Commitment, AiFlagSeverity::High, None)]));
    assert!(!needs_repair(&[f(K::Contradicted, AiFlagSeverity::High, Some("v")), f(K::Tone, AiFlagSeverity::Low, None)]));
    assert!(needs_repair(&vec![f(K::Contradicted, AiFlagSeverity::High, Some("v")); 4]), "more than 3 high");
    assert!(parse_judge("nonsense").is_none());
    // When the judge runs.
    let clean = V1::default();
    assert!(!should_judge(&clean, false, false, 40, false), "a clean, short, low-risk live draft: one call");
    assert!(should_judge(&clean, false, false, 40, true), "written ahead: always");
    assert!(should_judge(&clean, true, false, 40, false) && should_judge(&clean, false, true, 40, false) && should_judge(&clean, false, false, 121, false));
}

// ------------------------------------------------------------------ review fixes

fn thread_of(bodies: &[(&str, &str)]) -> ThreadDetail {
    use crate::ai::reply::tests::{p, view};
    ThreadDetail {
        id: "t-x".into(),
        account_id: "a1".into(),
        subject: "Rates".into(),
        messages: bodies
            .iter()
            .enumerate()
            .map(|(i, (who, b))| {
                view(&format!("m{}", i + 1), p(who, &format!("{}@himalagro.example", who.to_lowercase())), vec![p("Abhi Khem", "abhi@peregrine.example")], vec![], 1_796_000_000 + i as i64 * 3_600, b)
            })
            .collect(),
    }
}

use crate::types::ThreadDetail;

#[test]
fn missed_ask_matches_ids_and_stems_and_skips_other_languages() {
    let mut x = fx();
    x.brief.answers = vec![BriefAnswer {
        ask: "a1".into(),
        option: "y".into(),
        quote: "Please approve INV-560 for ₹50,000".into(),
        from: "Ravi".into(),
        option_label: "Approve".into(),
        stance: "yes".into(),
    }];
    let c = ctx(&x, None, &[], None);
    // "approved" meets "approve" by its stem; INV-560 by its id.
    let (_, v) = v1("INV-560 is approved.", &c);
    assert!(!kinds(&v).contains(&K::MissedAsk), "{:?}", v.flags);
    let (_, v) = v1("Ravi ji,\nAll approved from my side.", &c);
    assert!(!kinds(&v).contains(&K::MissedAsk), "{:?}", v.flags);
    // A reply in Nepali to an English ask: the words cannot match, so no lexical verdict.
    let mut c = ctx(&x, None, &[], None);
    c.language = "Nepali";
    let (_, v) = v1("रवि जी, यो बिल अहिलेलाई स्वीकृत गरिएको छ। भोलि भुक्तानी हुन्छ। धन्यवाद।", &c);
    assert!(!kinds(&v).contains(&K::MissedAsk), "{:?}", v.flags);
    assert!(!kinds(&v).contains(&K::Language), "{:?}", v.flags);
}

#[test]
fn language_names_are_compared_by_family() {
    use crate::ai::lang::detect_plain;
    let en = detect_plain("Thanks Ravi, the order is approved and Sita will release it today.").unwrap();
    for w in ["English", "en", "English (UK)", "british english"] {
        assert_eq!(language_matches(w, &en), Some(true), "{w}");
    }
    assert_eq!(language_matches("Nepali", &en), Some(false));
    let rom = detect_plain("Ravi dai, bholi baithak cha, tapai aaunu hola. Ma pani aaunchu, dhanyabad.").unwrap();
    for w in ["Nepali (Romanized)", "Nepali (romanised)", "Nepali", "ne"] {
        assert_eq!(language_matches(w, &rom), Some(true), "{w}: {}", rom.name);
    }
    assert_eq!(language_matches("Klingon", &en), None, "a name it does not know is not judged");
}

#[test]
fn judge_settles_missed_ask_and_language_candidates() {
    let mk = |kind| AiFlag { id: "f".into(), kind, severity: AiFlagSeverity::High, text: String::new(), start: 0, fix: None, note: String::new(), source: None };
    let v1f = vec![mk(K::MissedAsk), mk(K::Language), mk(K::Unsupported)];
    assert_eq!(settle(v1f.clone(), &[], false).len(), 3, "no judge: they stand");
    let kept: Vec<K> = settle(v1f.clone(), &[], true).iter().map(|f| f.kind).collect();
    assert_eq!(kept, [K::Unsupported], "the judge read it and found nothing missing");
    assert_eq!(settle(v1f, &[mk(K::MissedAsk)], true).len(), 2, "the judge agrees: kept");
    // An ask he left out is never "missed".
    let mut x = fx();
    x.brief.left_out = vec!["Can you share the head count for the dinner?".into()];
    let mut flags = vec![mk(K::MissedAsk), AiFlag { text: "head count for the dinner".into(), ..mk(K::MissedAsk) }, mk(K::Tone)];
    drop_left_out(&mut flags, &x.brief, &V1::default());
    assert_eq!(flags.iter().map(|f| f.kind).collect::<Vec<_>>(), [K::Tone]);
}

#[test]
fn contradiction_fixes_only_unambiguous_values_in_the_drafts_notation() {
    // A revised figure: the sources disagree on the rate, nothing is fixed automatically.
    let o = owner();
    let f = facts::build(&thread_of(&[("Ravi", "Our rate is 450 per bag."), ("Ravi", "Revised: the rate is now 430 per bag.")]), &o);
    let mut x = fx();
    x.f = f;
    x.memory.clear();
    let c = ctx(&x, None, &[], None);
    let (_, v) = v1("Ravi ji,\nAgreed, rate 440 [t2].", &c);
    let con = v.flags.iter().find(|f| f.text == "440").expect("flagged");
    assert_eq!(con.fix, None, "sources differ: {con:?}");
    assert!(con.note.contains("430") && con.note.contains("450"), "{}", con.note);
    // A derived figure is not a slip of the source's total.
    let f = facts::build(&thread_of(&[("Ravi", "The total for the order is ₹2,40,000.")]), &o);
    x.f = f;
    let c = ctx(&x, None, &[], None);
    let (_, v) = v1("Ravi ji,\nHalf now, ₹1,20,000 [t1], the rest on delivery.", &c);
    let d = v.flags.iter().find(|f| f.text == "₹1,20,000").expect("flagged");
    assert_eq!(d.fix, None, "never rewritten to ₹2,40,000: {d:?}");
    // The fix keeps the draft's own notation.
    assert_eq!(in_notation("₹2,60,000", "Rs 2,40,000"), "₹2,40,000");
    assert_eq!(in_notation("Rs. 2,60,000", "₹2,40,000"), "Rs. 2,40,000");
    assert_eq!(in_notation("₹4.6L", "₹4,82,000"), "₹4,82,000", "different units: the source's text");
}

#[test]
fn contact_strings_from_a_past_reply_count_only_from_his_own_half() {
    let mut x = fx();
    x.memory = vec![MemItem {
        id: "m1".into(),
        kind: AiSourceKind::PastReply,
        label: "your mail to Ravi, 12 Nov".into(),
        text: "[they wrote] Please pay to account 00998877665544 [you replied] Approved, call me on +977 98510 11111.".into(),
        date: 1_794_000_000,
        reply: Some("Approved, call me on +977 98510 11111.".into()),
        addr: None,
    }];
    let c = ctx(&x, None, &[], None);
    let (_, v) = v1("Ravi ji,\nPlease pay to 00998877665544 [m1]. Approve.", &c);
    assert!(v.flags.iter().any(|f| f.kind == K::Unsupported && f.text == "00998877665544" && f.fix.as_deref() == Some("[account details]")), "{:?}", v.flags);
    let (_, v) = v1("Ravi ji,\nCall me on +977 98510 11111 [m1]. Approve.", &c);
    assert!(!v.flags.iter().any(|f| f.kind == K::Unsupported), "his own number: {:?}", v.flags);
}

#[test]
fn devanagari_digits_are_checked() {
    let cx = claims::Ctx::default();
    let a = claims::extract("रू ४.२ लाख", &cx);
    let b = claims::extract("₹4,20,000", &cx);
    assert!(a.len() == 1 && a[0].agrees(&b[0]), "{a:?} {b:?}");
    assert_eq!(a[0].text, "रू ४.२ लाख");
    let x = fx();
    let mut c = ctx(&x, None, &[], None);
    c.language = "Nepali";
    let (_, v) = v1("रवि जी, PO-4471 रू ९,९९,००० मा स्वीकृत छ।", &c);
    assert!(v.flags.iter().any(|f| matches!(f.kind, K::Unsupported | K::Contradicted) && f.text.contains("९,९९,०००")), "{:?}", v.flags);
    let (_, v) = v1("रवि जी, PO-4471 रू ४,८२,००० मा स्वीकृत छ [t1]।", &c);
    assert!(!v.flags.iter().any(|f| matches!(f.kind, K::Unsupported | K::Contradicted)), "{:?}", v.flags);
}
