//! Local intent classifier for his replies (docs/answer-chips.md §6.1): keyword and pattern rules
//! in English plus the romanised and Devanagari forms of Nepali and Hindi; language-neutral
//! fallbacks (a very short reply is an acknowledgement, a forward is a hand-off). Unknown
//! languages fall to `other`; nothing breaks.

/// Intents a past reply can have (the reply-pair index's `intent`).
pub const INTENTS: [&str; 10] = ["approve", "decline", "confirm", "provide", "schedule", "ack", "delegate", "ask", "defer", "other"];

/// (intent, phrases); the first rule whose phrase occurs wins, so stronger rules go first.
const RULES: &[(&str, &[&str])] = &[
    (
        "decline",
        &[
            "not approved",
            "can't approve",
            "cannot approve",
            "decline",
            "declined",
            "reject",
            "rejected",
            "not possible",
            "won't be able",
            "will not be able",
            "unable to",
            "no, ",
            "not now",
            "हुँदैन",
            "नहीं",
            "मिल्दैन",
            "sakdina",
            "nahi ho payega",
            "nahi hoga",
            "hudaina",
        ],
    ),
    (
        "defer",
        &[
            "let me check",
            "will revert",
            "get back to you",
            "hold for now",
            "on hold",
            "after i",
            "next week",
            "later",
            "not yet",
            "पछि",
            "baad mein",
            "pachi",
            "hold",
        ],
    ),
    (
        "delegate",
        &[
            "please process",
            "please handle",
            "can you handle",
            "please take care",
            "looping in",
            "loop in",
            "over to you",
            "please check with",
            "please coordinate",
            "हेर्नुहोस्",
            "dekh lo",
            "herna",
        ],
    ),
    (
        "approve",
        &[
            "approved",
            "approve",
            "go ahead",
            "please proceed",
            "proceed",
            "sanctioned",
            "okay to pay",
            "ok to pay",
            "release the payment",
            "स्वीकृत",
            "मंजूर",
            "ठीक छ",
            "ठीक है",
            "thik cha",
            "theek hai",
            "manjur",
            "swikrit",
        ],
    ),
    ("schedule", &["works for me", "let's meet", "lets meet", "see you", "how about", "available at", "free at", "can we do", "calendar", "slot", "meeting"]),
    ("confirm", &["confirmed", "confirm", "noted and agreed", "agreed", "yes,", "yes.", "correct", "that's right", "हो", "haan", "ho,"]),
    ("ask", &["could you", "can you", "would you", "please share", "please send", "please confirm", "what is", "when is", "?"]),
    ("provide", &["attached", "please find", "here is", "here are", "the details are", "as requested", "sending", "पठाएको", "bheja"]),
    ("ack", &["thanks", "thank you", "noted", "received", "got it", "will do", "ok", "okay", "धन्यवाद", "dhanyabad", "shukriya"]),
];

/// The intent of one of his replies. `forward`: the reply was a forward (a hand-off).
pub fn classify(reply: &str, forward: bool) -> &'static str {
    if forward {
        return "delegate";
    }
    let l = reply.to_lowercase();
    let words = l.split_whitespace().count();
    if words == 0 {
        return "other";
    }
    for (intent, phrases) in RULES {
        if phrases.iter().any(|p| contains_phrase(&l, p)) {
            return intent;
        }
    }
    if words <= 4 {
        return "ack";
    }
    "other"
}

/// `p` occurs in `l` as whole words (phrases with punctuation match as written).
fn contains_phrase(l: &str, p: &str) -> bool {
    if !p.chars().all(|c| c.is_alphanumeric() || c == ' ' || c == '\'') {
        return l.contains(p);
    }
    let mut from = 0;
    while let Some(i) = l[from..].find(p) {
        let s = from + i;
        let e = s + p.len();
        let before = l[..s].chars().next_back().is_none_or(|c| !c.is_alphanumeric());
        let after = l[e..].chars().next().is_none_or(|c| !c.is_alphanumeric());
        if before && after {
            return true;
        }
        from = s + p.len().max(1);
        while !l.is_char_boundary(from) {
            from += 1;
        }
    }
    false
}

/// A chip intent's family in his reply history (how §10 priors count a past reply as the same
/// decision): approve_if and answer_all count as approve, propose_time as schedule, and so on.
pub fn family(chip_intent: &str) -> &'static str {
    match chip_intent {
        "approve" | "approveIf" | "approve_if" | "answerAll" | "answer_all" => "approve",
        "decline" | "negotiate" => "decline",
        "confirm" => "confirm",
        "provide" => "provide",
        "schedule" | "proposeTime" | "propose_time" => "schedule",
        "ack" => "ack",
        "delegate" => "delegate",
        "ask" | "verifyFirst" | "verify_first" => "ask",
        "defer" => "defer",
        _ => "other",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn intent_table_en_ne_hi_romanised_unknown() {
        let cases = [
            ("Approved. Please keep the cap at 4.5 lakh.", "approve"),
            ("Go ahead with the order.", "approve"),
            ("Not approved, the rate is above our cap.", "decline"),
            ("Let me check with Sita and get back to you.", "defer"),
            ("Sita, please process this today.", "delegate"),
            ("Tuesday 3 pm works for me.", "schedule"),
            ("Confirmed, the order stands.", "confirm"),
            ("Could you share the GRN first?", "ask"),
            ("Please find the signed copy attached.", "provide"),
            ("Thanks, noted.", "ack"),
            ("स्वीकृत छ, अगाडि बढ्नुहोस्।", "approve"),
            ("यो अहिले हुँदैन।", "decline"),
            ("theek hai, kar do", "approve"),
            ("thik cha, payment garnus", "approve"),
            ("ठीक है", "approve"),
            ("Danke", "ack"),
            ("Das ist ein längerer Satz ohne bekannte Wörter darin", "other"),
        ];
        for (text, want) in cases {
            assert_eq!(classify(text, false), want, "{text}");
        }
        assert_eq!(classify("FYI", true), "delegate", "a forward is a hand-off");
        assert_eq!(classify("", false), "other");
        // Whole words: "nokia" is not "ok".
        assert_eq!(classify("The Nokia handset order for the branch office team is ready now", false), "other");
    }

    #[test]
    fn families() {
        assert_eq!(family("approveIf"), "approve");
        assert_eq!(family("answerAll"), "approve");
        assert_eq!(family("proposeTime"), "schedule");
        assert_eq!(family("verifyFirst"), "ask");
        assert_eq!(family("nope"), "other");
        assert!(INTENTS.contains(&family("negotiate")));
    }
}
