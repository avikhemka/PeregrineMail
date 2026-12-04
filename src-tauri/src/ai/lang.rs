//! Local language detection for "Translate" (owner request, 4 Dec 2026: "the system must detect
//! automatically if an email is not in English and offer me the translate option").
//!
//! Nothing leaves the Mac: the script mix of the message's own text (quoted history, which the
//! sanitiser marks `pg-quoted`, is already gone; signatures, `>` lines, links, addresses and
//! numbers are dropped here) decides the main script, then `whatlang` (MIT, trigram model)
//! names the language. Devanagari mail is told apart with a few very common words first
//! (Nepali "छ", "हो", "गर्न"…; Hindi "है", "में", "नहीं"…), then whatlang; when neither is
//! sure it is labelled "Nepali or Hindi". A non-Latin script that is a quarter of the letters
//! (or [`SUBSTANTIAL_LETTERS`]) decides even in code-mixed mail. Latin-script text is checked
//! for romanised Nepali / Hindi ("bholi baithak cha", "kal meeting hai") first; it counts as
//! English when enough of its words are common English words, when it is mostly capitalised
//! names, or when whatlang (limited to a few plausible Latin-script languages) is not sure: an
//! uncertain guess never offers a translation (⇧T still translates any message on request). Text too short to tell (fewer than [`MIN_LETTERS`] letters, numbers
//! only) is `None`. At most [`MAX_CHARS`] characters are looked at, so a message costs well
//! under 2 ms (`timing` test); results are cached per message id by the caller.

use std::collections::HashSet;
use std::sync::OnceLock;

use whatlang::{Detector, Lang, Script};

/// Fewer letters than this: too short to tell.
pub const MIN_LETTERS: usize = 12;
/// Characters of a message's text that are looked at.
pub const MAX_CHARS: usize = 1500;
/// Letters of a non-Latin script that make it the message's language even when Latin letters
/// outnumber them (or a quarter of all letters).
pub const SUBSTANTIAL_LETTERS: usize = 20;

/// A message's main language.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Detected {
    /// ISO 639-3 (`eng`, `nep`, `hin`, …); `nep+hin` for "Nepali or Hindi".
    pub code: String,
    /// English name ("Nepali").
    pub name: String,
    pub english: bool,
}

impl Detected {
    fn of(lang: Lang) -> Self {
        Self { code: lang.code().to_string(), name: lang.eng_name().to_string(), english: lang == Lang::Eng }
    }
    fn english() -> Self {
        Self::of(Lang::Eng)
    }
}

/// The part of a message's plain text worth detecting: no signature (after a `-- ` line), no
/// `>` quoted lines, no links, addresses or numbers. Capped at [`MAX_CHARS`].
pub fn detection_text(plain: &str) -> String {
    let mut out = String::with_capacity(plain.len().min(MAX_CHARS * 4));
    let mut chars = 0usize;
    for line in plain.lines() {
        let t = line.trim();
        if t == "--" || t == "-- " || line.starts_with("-- ") || t == "—" {
            break; // signature
        }
        if t.starts_with('>') {
            continue;
        }
        for w in t.split_whitespace() {
            let lw = w.to_ascii_lowercase();
            if lw.starts_with("http://") || lw.starts_with("https://") || lw.starts_with("www.") || w.contains('@') {
                continue;
            }
            if !w.chars().any(char::is_alphabetic) {
                continue; // numbers, amounts, dates, punctuation
            }
            if !out.is_empty() {
                out.push(' ');
            }
            out.push_str(w);
            chars += w.chars().count() + 1;
            if chars >= MAX_CHARS {
                return out;
            }
        }
        out.push('\n');
    }
    out
}

fn is_devanagari(c: char) -> bool {
    ('\u{0900}'..='\u{097F}').contains(&c) || ('\u{A8E0}'..='\u{A8FF}').contains(&c)
}

fn is_latin(c: char) -> bool {
    c.is_ascii_alphabetic() || (('\u{00C0}'..='\u{024F}').contains(&c) && c.is_alphabetic())
}

fn english_words() -> &'static HashSet<&'static str> {
    static W: OnceLock<HashSet<&'static str>> = OnceLock::new();
    W.get_or_init(|| {
        "the a an and or but of to in on at for from with by about as is are was were be been being have has had \
         do does did will would can could should may might must shall i you he she it we they me him her us them my \
         your his its our their this that these those there here what which who when where why how not no yes all \
         any some if then than so just also very please thanks thank hi hello dear regards best let know get got \
         make made see send sent attached find below above up out into over after before next today tomorrow \
         week meeting call email reply"
            .split_whitespace()
            .collect()
    })
}

/// Very common Devanagari words that mark Nepali or Hindi (each list absent from the other).
const NEPALI_MARKERS: &[&str] = &[
    "छ", "छन्", "छु", "छौं", "हो", "होइन", "थियो", "गर्न", "गर्नु", "गर्नुहोस्", "हुन्छ", "हुनुहुन्छ", "भयो", "पनि", "तपाईं", "तपाईँ",
    "तपाईंको", "मेरो", "हाम्रो", "यो", "त्यो", "लागि", "सक्नुहुन्छ", "धन्यवाद", "नमस्ते", "बैठक", "भने", "गरेर", "गरेको", "गरौं",
];
const HINDI_MARKERS: &[&str] = &[
    "है", "हैं", "था", "थे", "में", "नहीं", "और", "का", "की", "के", "को", "आप", "आपका", "आपकी", "हम", "मैं", "यह", "वह", "लिए",
    "कर", "करें", "करना", "सकते", "रहा", "रही", "गया", "जी", "बहुत", "क्या", "भी",
];

fn devanagari(text: &str) -> Detected {
    let (mut ne, mut hi) = (0usize, 0usize);
    // The danda (।, ॥) is Devanagari punctuation: it ends a word.
    for w in text.split(|c: char| !((is_devanagari(c) && !matches!(c, '\u{0964}' | '\u{0965}')) || c.is_alphanumeric())) {
        if w.is_empty() {
            continue;
        }
        if NEPALI_MARKERS.contains(&w) {
            ne += 1;
        }
        if HINDI_MARKERS.contains(&w) {
            hi += 1;
        }
    }
    // Markers decide when one side clearly leads.
    if ne >= 2 && ne >= hi * 2 {
        return Detected::of(Lang::Nep);
    }
    if hi >= 2 && hi >= ne * 2 {
        return Detected::of(Lang::Hin);
    }
    let det = Detector::with_allowlist(vec![Lang::Nep, Lang::Hin, Lang::Mar]);
    match det.detect(text) {
        Some(i) if i.is_reliable() && i.lang() != Lang::Mar => Detected::of(i.lang()),
        Some(i) if i.is_reliable() && i.lang() == Lang::Mar && ne + hi == 0 => Detected::of(Lang::Mar),
        _ => Detected { code: "nep+hin".into(), name: "Nepali or Hindi".into(), english: false },
    }
}

/// Latin-script languages a Latin-script message may be named as (besides English). Anything
/// else whatlang might say for Latin text (Javanese, Tagalog, …) is far more likely to be a list
/// of names or romanised Hindi than mail in that language; Latin (legal phrases) counts as
/// English. Neither is offered.
const LATIN_LANGS: &[Lang] = &[Lang::Eng, Lang::Spa, Lang::Fra, Lang::Deu, Lang::Por, Lang::Ita, Lang::Nld, Lang::Lat];
/// Fewest words for whatlang to name a Latin-script language other than English.
const MIN_LATIN_WORDS: usize = 6;
/// Least whatlang confidence for that.
const MIN_LATIN_CONFIDENCE: f64 = 0.5;

/// Common words of Nepali and Hindi written in Latin letters (romanised: "bholi baithak cha",
/// "kal meeting hai"). Spellings vary; these are the frequent ones, and none is an English word.
const NEPALI_ROMAN: &[&str] = &[
    "cha", "chha", "chhu", "chu", "chan", "chhan", "chhaina", "chaina", "hunchha", "huncha", "hunuhunchha", "hunuhuncha",
    "garnu", "garnus", "garnuhos", "garnuhola", "garera", "gareko", "garne", "garchu", "garchhu", "garau", "tapai",
    "tapaai", "tapailai", "tapaiko", "hajur", "dai", "didi", "bholi", "bihana", "baithak", "bhane", "pani", "lai",
    "malai", "mero", "hamro", "hamilai", "timi", "timro", "thiyo", "bhayo", "huna", "hunu", "hola", "sakchha",
    "saknuhunchha", "saknuhuncha", "dhanyabad", "dhanyawad", "aauna", "aaunu", "aaja", "bhanda", "kura", "ramro",
];
const HINDI_ROMAN: &[&str] = &[
    "hai", "hain", "nahi", "nahin", "kya", "aap", "aapka", "aapki", "aapko", "mein", "kal", "aaj", "kab", "kaise",
    "kyun", "kyon", "accha", "acha", "achha", "theek", "thik", "bhi", "abhi", "jayega", "jayegi", "hoga", "hogi",
    "gaya", "gayi", "sakte", "sakta", "sakti", "chahiye", "bahut", "subah", "shaam", "karna", "karo", "kijiye",
    "dijiye", "raha", "rahe", "rahi", "tha", "thi", "kar", "dena", "lena", "wala", "wali", "matlab", "haan", "tak",
];
/// In both (counted for either).
const SHARED_ROMAN: &[&str] = &["namaste", "ji", "ko", "baje", "bhai", "ho"];

/// Romanised Nepali or Hindi: at least 3 marker words, a fifth of the words, and more of them
/// than common English words.
fn romanised(words: &[String], en: usize) -> Option<Detected> {
    let (mut ne, mut hi, mut both) = (0usize, 0usize, 0usize);
    for w in words {
        let w = w.as_str();
        if NEPALI_ROMAN.contains(&w) {
            ne += 1;
        } else if HINDI_ROMAN.contains(&w) {
            hi += 1;
        } else if SHARED_ROMAN.contains(&w) {
            both += 1;
        }
    }
    let r = ne + hi + both;
    if r < 3 || r * 5 < words.len() || r < en {
        return None;
    }
    let (code, name) = if ne >= 2 && ne >= hi * 2 {
        ("nep", "Nepali (romanised)")
    } else if hi >= 2 && hi >= ne * 2 {
        ("hin", "Hindi (romanised)")
    } else {
        ("nep+hin", "Nepali or Hindi (romanised)")
    };
    Some(Detected { code: code.into(), name: name.into(), english: false })
}

fn latin(text: &str) -> Option<Detected> {
    let raw: Vec<&str> = text.split(|c: char| !is_latin(c) && c != '\'').filter(|w| !w.is_empty()).collect();
    if raw.is_empty() {
        return None;
    }
    let words: Vec<String> = raw.iter().map(|w| w.to_lowercase()).collect();
    let en = words.iter().filter(|w| english_words().contains(w.as_str())).count();
    if let Some(d) = romanised(&words, en) {
        return Some(d);
    }
    // Typical English prose: ~40-50 % function words. A quarter is plenty, and short replies
    // ("Thanks, see you Monday") clear it too.
    if en * 4 >= words.len() {
        return Some(Detected::english());
    }
    // Mostly capitalised words: a list of names ("Nabil Bank, Himalayan Bank, …"), not prose.
    let caps = raw.iter().filter(|w| w.chars().next().is_some_and(char::is_uppercase)).count();
    if caps * 5 >= raw.len() * 3 || words.len() < MIN_LATIN_WORDS {
        return Some(Detected::english());
    }
    let latin_only: String = words.join(" ");
    match Detector::with_allowlist(LATIN_LANGS.to_vec()).detect(&latin_only) {
        Some(i) if i.is_reliable() && i.confidence() >= MIN_LATIN_CONFIDENCE && !matches!(i.lang(), Lang::Eng | Lang::Lat) => {
            Some(Detected::of(i.lang()))
        }
        // Not sure: never offer a translation on a guess (⇧T still translates on request).
        _ => Some(Detected::english()),
    }
}

/// The main language of `text` (already through [`detection_text`]), or `None` when it is too
/// short to tell.
pub fn detect(text: &str) -> Option<Detected> {
    let (mut lat, mut dev, mut other) = (0usize, 0usize, 0usize);
    for c in text.chars() {
        if is_latin(c) {
            lat += 1;
        } else if is_devanagari(c) {
            if c.is_alphabetic() || ('\u{093E}'..='\u{094D}').contains(&c) {
                dev += 1;
            }
        } else if c.is_alphabetic() {
            other += 1;
        }
    }
    let total = lat + dev + other;
    if total < MIN_LETTERS {
        return None;
    }
    // A non-Latin script that is a real share of the letters decides, even when Latin letters
    // outnumber it: code-mixed mail ("invoice पठाएको छु। Payment Friday सम्म …") is Nepali.
    let substantial = |n: usize| n * 4 >= total || n >= SUBSTANTIAL_LETTERS;
    if dev >= other && substantial(dev) {
        let only: String = text.chars().map(|c| if is_devanagari(c) { c } else { ' ' }).collect();
        return Some(devanagari(&only));
    }
    if other > dev && substantial(other) {
        // Another script (Cyrillic, Arabic, CJK, …): whatlang names it; the script alone
        // already says it is not English.
        let only: String = text.chars().filter(|c| !is_latin(*c)).collect();
        return match Detector::new().detect(&only) {
            Some(i) if i.script() != Script::Latin => Some(Detected::of(i.lang())),
            _ => Some(Detected { code: "und".into(), name: "another language".into(), english: false }),
        };
    }
    latin(text)
}

/// [`detection_text`] then [`detect`].
pub fn detect_plain(plain: &str) -> Option<Detected> {
    detect(&detection_text(plain))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn d(s: &str) -> Option<Detected> {
        detect_plain(s)
    }
    fn name(s: &str) -> String {
        d(s).map(|x| x.name).unwrap_or_else(|| "none".into())
    }

    const NEPALI: &str = "नमस्ते दाइ,\n\nभोलि बिहान १० बजे बैठक छ। तपाईं आउन सक्नुहुन्छ भने राम्रो हुन्छ। \
                          बजेटको बारेमा पनि छलफल गर्नुपर्ने छ।\n\nधन्यवाद,\nसीता";
    const HINDI: &str = "नमस्ते,\n\nकल सुबह दस बजे बैठक है। क्या आप आ सकते हैं? बजट के बारे में भी बात करनी है और \
                         हमें आपकी राय चाहिए।\n\nधन्यवाद,\nराहुल";

    #[test]
    fn english() {
        let e = d("Hi Sam,\n\nCan we move the review to Thursday afternoon? The numbers look better than we expected.\n\nBest,\nAna").unwrap();
        assert!(e.english, "{e:?}");
        assert_eq!(e.code, "eng");
        assert!(d("Thanks, see you on Monday!").unwrap().english, "short English reply");
    }

    #[test]
    fn nepali_and_hindi_in_devanagari() {
        let n = d(NEPALI).unwrap();
        assert!(!n.english);
        assert_eq!(n.name, "Nepali", "{n:?}");
        let h = d(HINDI).unwrap();
        assert!(!h.english);
        assert_eq!(h.name, "Hindi", "{h:?}");
    }

    #[test]
    fn devanagari_without_markers_is_nepali_or_hindi_or_a_confident_guess() {
        let n = name("राम्रो समाचार");
        assert!(["Nepali", "Hindi", "Nepali or Hindi", "Marathi"].contains(&n.as_str()), "{n}");
        assert!(!d("राम्रो समाचार साथीहरू").unwrap().english);
    }

    #[test]
    fn mixed_english_and_nepali_follows_the_main_script() {
        let mostly_nepali = format!("Hi team, {NEPALI} Meeting link below.");
        assert_eq!(name(&mostly_nepali), "Nepali");
        let mostly_english = "Hi Sita, thanks for the update on the budget. I will review the numbers tonight and \
                              send my comments before the meeting tomorrow. धन्यवाद";
        assert!(d(mostly_english).unwrap().english);
    }

    #[test]
    fn short_and_numbers_only_are_unknown() {
        assert_eq!(d(""), None);
        assert_eq!(d("OK"), None);
        assert_eq!(d("12,500.00 NPR\n2026-12-04 10:30\n+977 98 0000 0000"), None);
        assert_eq!(d("https://example.com/a/very/long/link/that/is/not/language sam@example.com"), None);
    }

    #[test]
    fn other_latin_languages_and_scripts() {
        let es = d("Hola Ana, ¿podemos mover la reunión al jueves por la tarde? Los números se ven mejor de lo que esperábamos y el equipo está contento.").unwrap();
        assert!(!es.english, "{es:?}");
        assert_eq!(es.name, "Spanish");
        let ru = d("Привет, можем ли мы перенести встречу на четверг? Цифры выглядят лучше, чем мы ожидали.").unwrap();
        assert!(!ru.english);
        assert_eq!(ru.name, "Russian");
    }

    #[test]
    fn code_mixed_devanagari_counts_when_it_is_a_real_share() {
        // Latin letters outnumber Devanagari ones, but a quarter or more is Devanagari.
        let mixed = "Sir, invoice पठाएको छु। Payment Friday सम्म गरिदिनुहोला। Bank details attachment मा छ। Please confirm गर्नुहोला।";
        let m = d(mixed).unwrap();
        assert!(!m.english, "{m:?}");
        assert_eq!(m.name, "Nepali", "{m:?}");
    }

    #[test]
    fn romanised_nepali_and_hindi() {
        let ne = d("Namaste dai, bholi bihana 10 baje baithak cha. Tapai aauna saknuhunchha bhane ramro hunchha. Budget ko bare ma pani kura garnu parne cha.").unwrap();
        assert!(!ne.english, "{ne:?}");
        assert_eq!(ne.name, "Nepali (romanised)");
        let hi = d("Namaste ji, kal subah das baje meeting hai. Kya aap aa sakte hain? Budget ke baare mein bhi baat karni hai.").unwrap();
        assert!(!hi.english, "{hi:?}");
        assert_eq!(hi.name, "Hindi (romanised)");
        let hinglish = d("Sir ji payment kab tak ho jayega? Invoice last week bheja tha, abhi tak kuch update nahi aaya.").unwrap();
        assert!(!hinglish.english, "{hinglish:?}");
        assert!(hinglish.name.contains("Hindi"), "{hinglish:?}");
        assert_ne!(hinglish.name, "Javanese");
    }

    #[test]
    fn names_and_latin_phrases_are_not_offered() {
        let banks = d("Nabil Bank, Himalayan Bank, Kumari Bank, Siddhartha Bank, Sanima Bank, Prabhu Bank, Machhapuchchhre Bank").unwrap();
        assert!(banks.english, "{banks:?}");
        let legal = d("Per our MoU, quantum meruit applies pro rata; inter alia, vide clause 4, mutatis mutandis.").unwrap();
        assert!(legal.english, "{legal:?}");
        for s in [
            "Your OTP is 482913. Do not share it with anyone. Nabil Bank Ltd.",
            "Receipt #1042 · Total NPR 12,500 · Paid by card ending 4242 · Thank you for shopping with Bhatbhateni",
            "Ram Prasad Sharma\nDirector, Finance\nHimalayan Traders Pvt. Ltd.\nKathmandu, Nepal",
            "Thanks Ram ji, will do.",
            "Hi Didi, the meeting is at ten tomorrow. Let me know if that works for you.",
        ] {
            let x = d(s);
            assert!(x.as_ref().is_none_or(|x| x.english), "{s}: {x:?}");
        }
    }

    #[test]
    fn devanagari_short_reply_is_unknown_not_english() {
        // Too short to tell: no offer, but ⇧T still translates it on request.
        assert_eq!(d("ठिक छ, धन्यवाद"), None);
    }

    #[test]
    fn signature_quotes_and_links_are_ignored() {
        let t = "Thanks, that works for me. I'll send the revised numbers by Thursday.\n> पुरानो सन्देश यहाँ छ र यो धेरै लामो छ\n-- \nसीता शर्मा\nकाठमाडौं, नेपाल";
        assert!(d(t).unwrap().english);
        assert_eq!(detection_text("a https://x.y/z b@c.d 123 hello"), "a hello\n");
    }

    #[test]
    fn caps_the_text_looked_at() {
        let long = "word ".repeat(5000);
        assert!(detection_text(&long).chars().count() <= MAX_CHARS + 8);
    }

    /// < 2 ms per message (release and debug alike for this size).
    #[test]
    fn timing() {
        let long_nepali = NEPALI.repeat(40);
        let long_english = "The numbers look better than we expected, mostly thanks to the new onboarding. ".repeat(60);
        let texts = [NEPALI.to_string(), HINDI.to_string(), long_nepali, long_english];
        let _ = d(NEPALI); // warm the trigram tables
        let n = 50;
        let t0 = std::time::Instant::now();
        for _ in 0..n {
            for t in &texts {
                std::hint::black_box(d(t));
            }
        }
        let per = t0.elapsed().as_secs_f64() * 1000.0 / (n * texts.len()) as f64;
        println!("lang.detect per message: {per:.3} ms");
        let limit = if cfg!(debug_assertions) { 20.0 } else { 2.0 };
        assert!(per < limit, "{per:.3} ms per message");
    }

    /// scripts/bench.sh (`ai.lang_detect`): one message's detection, from its plain text, over
    /// a mix of short and long English, Nepali, Hindi and mixed messages.
    #[test]
    #[ignore]
    fn timing_bench() {
        let texts = [
            NEPALI.to_string(),
            HINDI.to_string(),
            NEPALI.repeat(40),
            "The numbers look better than we expected, mostly thanks to the new onboarding. ".repeat(60),
            format!("Hi team, {NEPALI} Meeting link https://meet.example/abc below."),
            "Thanks, see you on Monday!".to_string(),
        ];
        let _ = d(NEPALI);
        let mut ms: Vec<f64> = Vec::new();
        for _ in 0..200 {
            for t in &texts {
                let t0 = std::time::Instant::now();
                std::hint::black_box(d(t));
                ms.push(t0.elapsed().as_secs_f64() * 1000.0);
            }
        }
        ms.sort_by(|a, b| a.partial_cmp(b).unwrap());
        let at = |q: f64| ms[((ms.len() - 1) as f64 * q) as usize];
        println!("BENCH ai.lang_detect p50 {:.4} ms p95 {:.4} ms max {:.4} ms", at(0.5), at(0.95), ms[ms.len() - 1]);
    }
}
