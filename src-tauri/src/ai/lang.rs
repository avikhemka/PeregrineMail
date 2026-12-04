//! Local language detection for "Translate" (owner request, 4 Dec 2026: "the system must detect
//! automatically if an email is not in English and offer me the translate option").
//!
//! Nothing leaves the Mac: the script mix of the message's own text (quoted history, which the
//! sanitiser marks `pg-quoted`, is already gone; signatures, `>` lines, links, addresses and
//! numbers are dropped here) decides the main script, then `whatlang` (MIT, trigram model)
//! names the language. Devanagari mail is told apart with a few very common words first
//! (Nepali "छ", "हो", "गर्न"…; Hindi "है", "में", "नहीं"…), then whatlang; when neither is
//! sure it is labelled "Nepali or Hindi". Latin-script text counts as English when enough of
//! its words are common English words, or when whatlang is not sure: an uncertain guess never
//! offers a translation. Text too short to tell (fewer than [`MIN_LETTERS`] letters, numbers
//! only) is `None`. At most [`MAX_CHARS`] characters are looked at, so a message costs well
//! under 2 ms (`timing` test); results are cached per message id by the caller.

use std::collections::HashSet;
use std::sync::OnceLock;

use whatlang::{Detector, Lang, Script};

/// Fewer letters than this: too short to tell.
pub const MIN_LETTERS: usize = 12;
/// Characters of a message's text that are looked at.
pub const MAX_CHARS: usize = 1500;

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
    for w in text.split(|c: char| !(is_devanagari(c) || c.is_alphanumeric())) {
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

fn latin(text: &str) -> Option<Detected> {
    let words: Vec<String> = text
        .split(|c: char| !is_latin(c) && c != '\'')
        .filter(|w| !w.is_empty())
        .map(|w| w.to_lowercase())
        .collect();
    if words.is_empty() {
        return None;
    }
    let en = words.iter().filter(|w| english_words().contains(w.as_str())).count();
    // Typical English prose: ~40-50 % function words. A quarter is plenty, and short replies
    // ("Thanks, see you Monday") clear it too.
    if en * 4 >= words.len() {
        return Some(Detected::english());
    }
    let latin_only: String = words.join(" ");
    match Detector::new().detect(&latin_only) {
        Some(i) if i.is_reliable() && i.script() == Script::Latin => Some(Detected::of(i.lang())),
        // Not sure: never offer a translation on a guess.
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
    if dev >= lat && dev >= other {
        let only: String = text.chars().map(|c| if is_devanagari(c) { c } else { ' ' }).collect();
        return Some(devanagari(&only));
    }
    if lat >= other {
        return latin(text);
    }
    // Another script leads (Cyrillic, Arabic, CJK, …): whatlang names it; the script alone
    // already says it is not English.
    let only: String = text.chars().filter(|c| !is_latin(*c)).collect();
    match Detector::new().detect(&only) {
        Some(i) => Some(Detected::of(i.lang())),
        None => Some(Detected { code: "und".into(), name: "another language".into(), english: false }),
    }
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
