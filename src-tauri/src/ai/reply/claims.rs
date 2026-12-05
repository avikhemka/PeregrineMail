//! Entity extraction and normalisation shared by the thread facts, his fact ledger, chip
//! validation and the local claim check (docs/answer-chips.md §6.2, §6.5, §8.1). Deterministic,
//! no network, no allocation-heavy work: a 600-word draft is checked in well under 5 ms.
//!
//! A [`Claim`] is a span of text (byte offsets into the text it came from) with a kind and one
//! or more normalised forms (`norms`). Two claims agree when they share a norm: `4.2L`,
//! `4,20,000` and `₹420000` all have `AMT:420000`; "Tuesday" has both `WD:tue` and the date it
//! resolves to against the reference day, so it agrees with "16 Dec" when that is a Tuesday.

use std::sync::OnceLock;

use regex::Regex;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum ClaimKind {
    Amount,
    Number,
    Percent,
    Date,
    Time,
    DocId,
    Email,
    Url,
    Phone,
    Account,
    Name,
    Promise,
}

impl ClaimKind {
    pub fn id(self) -> &'static str {
        match self {
            Self::Amount => "amount",
            Self::Number => "number",
            Self::Percent => "percent",
            Self::Date => "date",
            Self::Time => "time",
            Self::DocId => "docid",
            Self::Email => "email",
            Self::Url => "url",
            Self::Phone => "phone",
            Self::Account => "account",
            Self::Name => "name",
            Self::Promise => "promise",
        }
    }

    /// Kinds a draft may never keep unless a source has them (V1: fix is always a placeholder).
    pub fn contact_like(self) -> bool {
        matches!(self, Self::Email | Self::Url | Self::Phone | Self::Account)
    }

    /// The placeholder a claim of this kind becomes when nothing supports it.
    pub fn placeholder(self, noun: Option<&str>) -> String {
        let n = noun.filter(|n| !n.is_empty() && n.len() <= 24);
        match (self, n) {
            (Self::Amount | Self::Number | Self::Percent, Some(n)) => format!("[{n}]"),
            (Self::Amount, None) => "[amount]".into(),
            (Self::Number, None) => "[number]".into(),
            (Self::Percent, None) => "[percentage]".into(),
            (Self::Date, _) => "[date]".into(),
            (Self::Time, _) => "[time]".into(),
            (Self::DocId, _) => "[reference]".into(),
            (Self::Email, _) => "[email address]".into(),
            (Self::Url, _) => "[link]".into(),
            (Self::Phone, _) => "[phone number]".into(),
            (Self::Account, _) => "[account details]".into(),
            (Self::Name, _) => "[name]".into(),
            (Self::Promise, _) => "[commitment]".into(),
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Claim {
    pub kind: ClaimKind,
    /// The exact text.
    pub text: String,
    /// Byte offsets in the text it was extracted from.
    pub start: usize,
    pub end: usize,
    /// Normalised forms; two claims agree when they share one.
    pub norms: Vec<String>,
    /// The noun beside a number ("cap", "rate"), lower-cased.
    pub noun: Option<String>,
}

impl Claim {
    pub fn agrees(&self, other: &Claim) -> bool {
        self.norms.iter().any(|n| other.norms.contains(n))
    }
}

/// What extraction needs to resolve relative values.
#[derive(Debug, Clone, Default)]
pub struct Ctx {
    /// Unix seconds of the reference day (weekdays and dates without a year resolve against it).
    pub reference: i64,
    /// Person and company names that count as names (roster, cards, contacts), any case.
    pub names: Vec<String>,
}

fn re(cell: &'static OnceLock<Regex>, pat: &str) -> &'static Regex {
    cell.get_or_init(|| Regex::new(pat).expect("claims regex"))
}

const CUR: &str = r"(?:₹|rs\.?|inr|npr|nrs\.?|रू\.?|रु\.?|\$|usd|us\$|€|eur|£|gbp)";
const UNIT: &str = r"(?:lakhs?|lacs?|lakh|crores?|cr\.?|k|m|mn|million|billion|bn|l)";
/// Units written in Devanagari (no ASCII word boundary after them).
const UNIT_DEV: &str = r"(?:लाख|करोड़|करोड)";

fn amount_re() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    re(
        &R,
        &format!(
            r"(?i)(?P<pre>{CUR})?\s?(?P<num>\d{{1,3}}(?:,\d{{2,3}})+(?:\.\d+)?|\d+(?:\.\d+)?)(?:\s?(?P<unit>{UNIT})(?-u:\b)|\s?(?P<unitd>{UNIT_DEV})|\s?(?-u:\b))(?:\s?(?P<post>inr|npr|usd|eur|gbp|rupees|rs))?"
        ),
    )
}

fn percent_re() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    re(&R, r"(?i)(?-u:\b)(\d+(?:\.\d+)?)\s?(?:%|per\s?cent|percent)")
}

fn email_re() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    re(&R, r"(?i)(?-u:\b)[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+(?-u:\b)")
}

fn upi_re() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    re(&R, r"(?i)(?-u:\b)[a-z0-9._-]{3,}@[a-z]{3,}(?-u:\b)")
}

fn url_re() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    re(&R, r"(?i)(?-u:\b)(?:https?://|www\.)[^\s<>()\[\]]+")
}

fn phone_re() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    re(&R, r"\+?\(?\d[\d\s().-]{7,}\d")
}

fn iban_re() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    re(&R, r"(?-u:\b)[A-Z]{2}\d{2}[A-Z0-9]{10,30}(?-u:\b)")
}

fn docid_re() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    re(
        &R,
        r"(?i)(?-u:\b)(?:po|inv|invoice|ref|grn|so|dn|cn|order|ticket|case|quote|qtn|bill)\s?(?:no\.?|number|#)?\s?[-:#/]?\s?([a-z]{0,4}\d[a-z0-9/-]*)(?-u:\b)|(?-u:\b)([A-Z]{2,5}-\d{2,}[A-Z0-9-]*)(?-u:\b)",
    )
}

fn time_re() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    re(&R, r"(?i)(?-u:\b)(\d{1,2})(?::(\d{2}))?\s?(am|pm|a\.m\.|p\.m\.)|(?-u:\b)([01]?\d|2[0-3]):([0-5]\d)(?-u:\b)")
}

const MONTHS: [&str; 12] = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const WEEKDAYS: [&str; 7] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];

fn date_re() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    let mon = r"(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
    re(
        &R,
        &format!(
            r"(?i)(?-u:\b)(?P<iso>\d{{4}}-\d{{2}}-\d{{2}})(?-u:\b)|(?-u:\b)(?P<dmy>\d{{1,2}})[/.-](?P<dmm>\d{{1,2}})[/.-](?P<dmyy>\d{{2,4}})(?-u:\b)|(?-u:\b)(?P<d1>\d{{1,2}})(?:st|nd|rd|th)?\s+(?:of\s+)?(?P<m1>{mon})\.?(?:,?\s+(?P<y1>\d{{4}}))?(?-u:\b)|(?-u:\b)(?P<m2>{mon})\.?\s+(?P<d2>\d{{1,2}})(?:st|nd|rd|th)?(?-u:\b)(?:,?\s+(?P<y2>\d{{4}}))?|(?-u:\b)(?P<wd>mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:rs(?:day)?)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)(?-u:\b)|(?-u:\b)(?P<rel>today|tomorrow|tonight)(?-u:\b)"
        ),
    )
}

fn promise_re() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    re(
        &R,
        r"(?im)(?-u:\b)(?:i|we)\s?(?:will|'ll|’ll|shall)(?-u:\b)|(?:^|[.!?]\s+)will\s+(?:pay|send|share|confirm|transfer|release|deliver|arrange|call|get back|revert|process|sign|approve)(?-u:\b)|(?-u:\b)(?:kar\s?dunga|kar\s?denge|bhej\s?dunga|bhej\s?denge|garchu|garchhu|garchhau|pathaunchu|pathauchu|dinchu|de\s?dunga)(?-u:\b)|(?:दूँगा|दूंगा|देंगे|भेज दूंगा|गर्छु|गर्नेछु|पठाउँछु|पठाउनेछु|दिन्छु)",
    )
}

/// Nouns that name what a number is (looked for in the few words before or after it).
pub const NOUNS: &[&str] = &[
    "cap",
    "limit",
    "rate",
    "price",
    "budget",
    "amount",
    "total",
    "advance",
    "deposit",
    "fee",
    "fees",
    "salary",
    "discount",
    "credit",
    "period",
    "days",
    "invoice",
    "po",
    "payment",
    "balance",
    "quote",
    "quotation",
    "cost",
    "margin",
    "commission",
    "rent",
    "bonus",
    "head count",
    "headcount",
    "people",
    "qty",
    "quantity",
    "units",
    "lots",
    "bags",
    "tons",
    "tonnes",
    "kg",
];

/// Lower-cased noun nearest to `start..end` in `text` (within 4 words either side).
pub fn noun_near(text: &str, start: usize, end: usize) -> Option<String> {
    // Only the neighbourhood: a few words either side (bounded, so a long text stays linear).
    let mut from = start.saturating_sub(96);
    while !text.is_char_boundary(from) {
        from -= 1;
    }
    let mut to = (end + 64).min(text.len());
    while !text.is_char_boundary(to) {
        to += 1;
    }
    let before = &text[from..start];
    let after = &text[end..to];
    let words_before: Vec<String> = before.split(|c: char| !c.is_alphanumeric()).filter(|w| !w.is_empty()).rev().take(4).map(str::to_lowercase).collect();
    let words_after: Vec<String> = after.split(|c: char| !c.is_alphanumeric()).filter(|w| !w.is_empty()).take(3).map(str::to_lowercase).collect();
    let pick = |ws: &[String]| ws.iter().find(|w| NOUNS.contains(&w.as_str())).cloned();
    // "cap of ₹4.5L" (before) is the usual form; "₹4.5L cap" (after) too.
    pick(&words_before).or_else(|| pick(&words_after))
}

/// Parse a number with any grouping (`4,20,000`, `420,000`, `4.2`).
fn parse_num(s: &str) -> Option<f64> {
    s.replace(',', "").parse::<f64>().ok().filter(|v| v.is_finite())
}

fn unit_mult(u: &str) -> f64 {
    match u.trim_end_matches('.').to_ascii_lowercase().as_str() {
        "l" | "lakh" | "lakhs" | "lac" | "lacs" | "लाख" => 100_000.0,
        "cr" | "crore" | "crores" | "करोड" | "करोड़" => 10_000_000.0,
        "k" => 1_000.0,
        "m" | "mn" | "million" => 1_000_000.0,
        "billion" | "bn" => 1_000_000_000.0,
        _ => 1.0,
    }
}

fn currency(s: &str) -> Option<&'static str> {
    let l = s.trim().trim_end_matches('.').to_ascii_lowercase();
    Some(match l.as_str() {
        "₹" | "rs" | "inr" | "rupees" => "INR",
        "npr" | "nrs" | "रू" | "रु" => "NPR",
        "$" | "usd" | "us$" => "USD",
        "€" | "eur" => "EUR",
        "£" | "gbp" => "GBP",
        _ => return None,
    })
}

/// A value as its norm string: integers without decimals, else two decimals.
fn fmt_val(v: f64) -> String {
    if (v - v.round()).abs() < 1e-6 { format!("{}", v.round() as i64) } else { format!("{:.2}", v) }
}

/// Normalise an amount string ("₹4.82L", "4,82,000", "Rs. 4.82 lakh") to its value.
#[cfg(test)]
pub fn amount_value(s: &str) -> Option<f64> {
    let c = amount_re().captures(s)?;
    let v = parse_num(c.name("num")?.as_str())?;
    Some(v * c.name("unit").or(c.name("unitd")).map(|u| unit_mult(u.as_str())).unwrap_or(1.0))
}

/// `days_from_civil` (Howard Hinnant): days since 1970-01-01.
pub fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (m as i64 + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// (year, month, day) of a unix day number.
pub fn civil(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

fn date_norm(days: i64) -> String {
    let (y, m, d) = civil(days);
    format!("DATE:{y:04}-{m:02}-{d:02}")
}

/// 0 = Monday.
fn weekday(days: i64) -> usize {
    (days + 3).rem_euclid(7) as usize
}

fn month_idx(s: &str) -> Option<u32> {
    let l = s.to_ascii_lowercase();
    MONTHS.iter().position(|m| l.starts_with(m)).map(|i| i as u32 + 1)
}

/// A day and month without a year: the occurrence nearest to the reference day.
fn nearest_year(ref_days: i64, m: u32, d: u32) -> i64 {
    let (y, _, _) = civil(ref_days);
    [y - 1, y, y + 1].into_iter().map(|yy| days_from_civil(yy, m, d)).min_by_key(|dd| (dd - ref_days).abs()).unwrap_or_else(|| days_from_civil(y, m, d))
}

fn valid_md(m: u32, d: u32) -> bool {
    (1..=12).contains(&m) && (1..=31).contains(&d)
}

/// Is `start..end` free of every span taken so far (non-overlapping spans by start)? O(log n).
fn free(taken: &std::collections::BTreeMap<usize, usize>, start: usize, end: usize) -> bool {
    taken.range(..end).next_back().is_none_or(|(_, e)| *e <= start)
}

#[allow(clippy::too_many_arguments)]
fn push(
    out: &mut Vec<Claim>,
    taken: &mut std::collections::BTreeMap<usize, usize>,
    kind: ClaimKind,
    text: &str,
    start: usize,
    end: usize,
    norms: Vec<String>,
    noun: Option<String>,
) {
    // Overlapping claims of a more specific kind win (a date's digits are not also a number).
    if !free(taken, start, end) {
        return;
    }
    taken.insert(start, end);
    out.push(Claim { kind, text: text[start..end].to_string(), start, end, norms, noun });
}

/// ASCII value of a decimal digit of another script (Devanagari, Bengali, Arabic-Indic,
/// Extended Arabic-Indic, Fullwidth), or None.
fn other_digit(c: char) -> Option<char> {
    let u = c as u32;
    let base = [0x0966, 0x09E6, 0x0660, 0x06F0, 0xFF10].into_iter().find(|b| (*b..*b + 10).contains(&u))?;
    char::from_digit(u - base, 10)
}

/// `text` with every other-script digit as its ASCII digit, and for each byte of the result
/// the byte offset in `text` it came from (one more entry for the end).
fn fold_digits(text: &str) -> (String, Vec<usize>) {
    let mut out = String::with_capacity(text.len());
    let mut map = Vec::with_capacity(text.len() + 1);
    for (o, c) in text.char_indices() {
        match other_digit(c) {
            Some(d) => {
                out.push(d);
                map.push(o);
            }
            None => {
                out.push(c);
                map.extend((0..c.len_utf8()).map(|k| o + k));
            }
        }
    }
    map.push(text.len());
    (out, map)
}

/// Every claim in `text`, ordered by position. Figures written in Devanagari (or another
/// script's) digits are read as their values: "रू ४.२ लाख" is ₹4,20,000.
pub fn extract(text: &str, ctx: &Ctx) -> Vec<Claim> {
    if !text.chars().any(|c| !c.is_ascii() && other_digit(c).is_some()) {
        return extract_ascii(text, ctx);
    }
    let (folded, map) = fold_digits(text);
    let mut v = extract_ascii(&folded, ctx);
    for c in v.iter_mut() {
        c.start = map[c.start];
        c.end = map[c.end];
        c.text = text[c.start..c.end].to_string();
    }
    v
}

fn extract_ascii(text: &str, ctx: &Ctx) -> Vec<Claim> {
    let mut out: Vec<Claim> = Vec::new();
    let mut taken: std::collections::BTreeMap<usize, usize> = std::collections::BTreeMap::new();
    let ref_days = ctx.reference.div_euclid(86_400);
    // Most specific first: addresses, links, account strings, documents, dates, times, percent,
    // amounts, then bare numbers.
    for m in url_re().find_iter(text) {
        let t = m.as_str().trim_end_matches(['.', ',', ';', ':', '!', '?']);
        let end = m.start() + t.len();
        push(
            &mut out,
            &mut taken,
            ClaimKind::Url,
            text,
            m.start(),
            end,
            vec![format!(
                "URL:{}",
                t.to_ascii_lowercase().trim_start_matches("https://").trim_start_matches("http://").trim_start_matches("www.").trim_end_matches('/')
            )],
            None,
        );
    }
    for m in email_re().find_iter(text) {
        push(&mut out, &mut taken, ClaimKind::Email, text, m.start(), m.end(), vec![format!("EMAIL:{}", m.as_str().to_ascii_lowercase())], None);
    }
    for m in upi_re().find_iter(text) {
        push(&mut out, &mut taken, ClaimKind::Account, text, m.start(), m.end(), vec![format!("ACCT:{}", m.as_str().to_ascii_lowercase())], None);
    }
    for m in iban_re().find_iter(text) {
        push(&mut out, &mut taken, ClaimKind::Account, text, m.start(), m.end(), vec![format!("ACCT:{}", m.as_str())], None);
    }
    for c in docid_re().captures_iter(text) {
        let whole = c.get(0).expect("match");
        let id = c.get(1).or_else(|| c.get(2)).map(|g| g.as_str()).unwrap_or("");
        if !id.chars().any(|ch| ch.is_ascii_digit()) {
            continue;
        }
        let prefix: String = whole.as_str().chars().take_while(|ch| ch.is_alphabetic()).collect::<String>().to_ascii_uppercase();
        let core: String = id.chars().filter(|ch| ch.is_alphanumeric()).collect::<String>().to_ascii_uppercase();
        let mut norms = vec![format!("DOC:{core}")];
        if c.get(1).is_some() {
            norms.push(format!("DOC:{}{core}", if prefix == "INVOICE" { "INV".to_string() } else { prefix }));
        }
        push(&mut out, &mut taken, ClaimKind::DocId, text, whole.start(), whole.end(), norms, None);
    }
    for c in date_re().captures_iter(text) {
        let whole = c.get(0).expect("match");
        let mut norms = Vec::new();
        if let Some(iso) = c.name("iso") {
            let p: Vec<&str> = iso.as_str().split('-').collect();
            if let (Ok(y), Ok(m), Ok(d)) = (p[0].parse::<i64>(), p[1].parse::<u32>(), p[2].parse::<u32>())
                && valid_md(m, d)
            {
                norms.push(date_norm(days_from_civil(y, m, d)));
            }
        } else if let (Some(d), Some(m), Some(y)) = (c.name("dmy"), c.name("dmm"), c.name("dmyy")) {
            // Day first (the owner's region writes 12/03/2026 for 12 March).
            if let (Ok(d), Ok(m), Ok(mut y)) = (d.as_str().parse::<u32>(), m.as_str().parse::<u32>(), y.as_str().parse::<i64>()) {
                if y < 100 {
                    y += 2000;
                }
                if valid_md(m, d) {
                    norms.push(date_norm(days_from_civil(y, m, d)));
                }
            }
        } else if let (Some(d), Some(m)) = (c.name("d1").or(c.name("d2")), c.name("m1").or(c.name("m2"))) {
            if let (Ok(d), Some(m)) = (d.as_str().parse::<u32>(), month_idx(m.as_str()))
                && valid_md(m, d)
            {
                let days = match c.name("y1").or(c.name("y2")).and_then(|y| y.as_str().parse::<i64>().ok()) {
                    Some(y) => days_from_civil(y, m, d),
                    None => nearest_year(ref_days, m, d),
                };
                norms.push(date_norm(days));
            }
        } else if let Some(wd) = c.name("wd") {
            let l = wd.as_str().to_ascii_lowercase();
            if let Some(i) = WEEKDAYS.iter().position(|w| l.starts_with(w)) {
                // Short forms that are also words ("sat", "sun", "wed", "mon") count only
                // capitalised ("Sat").
                let short = wd.as_str().len() <= 4;
                if short && !wd.as_str().starts_with(|ch: char| ch.is_uppercase()) {
                    continue;
                }
                let delta = (i as i64 - weekday(ref_days) as i64).rem_euclid(7);
                norms.push(format!("WD:{}", WEEKDAYS[i]));
                norms.push(date_norm(ref_days + delta));
            }
        } else if let Some(r) = c.name("rel") {
            let add = if r.as_str().eq_ignore_ascii_case("tomorrow") { 1 } else { 0 };
            norms.push(date_norm(ref_days + add));
        }
        if !norms.is_empty() {
            push(&mut out, &mut taken, ClaimKind::Date, text, whole.start(), whole.end(), norms, None);
        }
    }
    for c in time_re().captures_iter(text) {
        let whole = c.get(0).expect("match");
        let (h, mi) = if let Some(h) = c.get(1) {
            let mut h: u32 = h.as_str().parse().unwrap_or(99);
            let mi: u32 = c.get(2).and_then(|m| m.as_str().parse().ok()).unwrap_or(0);
            let pm = c.get(3).is_some_and(|x| x.as_str().to_ascii_lowercase().starts_with('p'));
            if h == 12 {
                h = 0;
            }
            (if pm { h + 12 } else { h }, mi)
        } else {
            (c.get(4).and_then(|h| h.as_str().parse().ok()).unwrap_or(99), c.get(5).and_then(|m| m.as_str().parse().ok()).unwrap_or(0))
        };
        if h < 24 && mi < 60 {
            push(&mut out, &mut taken, ClaimKind::Time, text, whole.start(), whole.end(), vec![format!("TIME:{h:02}:{mi:02}")], None);
        }
    }
    for c in percent_re().captures_iter(text) {
        let whole = c.get(0).expect("match");
        if let Some(v) = c.get(1).and_then(|v| parse_num(v.as_str())) {
            push(
                &mut out,
                &mut taken,
                ClaimKind::Percent,
                text,
                whole.start(),
                whole.end(),
                vec![format!("PCT:{}", fmt_val(v))],
                noun_near(text, whole.start(), whole.end()),
            );
        }
    }
    for m in phone_re().find_iter(text) {
        let digits: String = m.as_str().chars().filter(|c| c.is_ascii_digit()).collect();
        if (9..=15).contains(&digits.len()) && !m.as_str().contains(',') && m.as_str().chars().any(|c| matches!(c, ' ' | '-' | '+' | '(')) {
            push(&mut out, &mut taken, ClaimKind::Phone, text, m.start(), m.end(), vec![format!("PHONE:{}", &digits[digits.len().saturating_sub(10)..])], None);
        }
    }
    for c in amount_re().captures_iter(text) {
        let whole = c.get(0).expect("match");
        let Some(num) = c.name("num") else { continue };
        // A digit glued to letters ("Q4", "A4", "4G") is not a number.
        let glued_before = text[..num.start()].chars().next_back().is_some_and(|ch| ch.is_alphabetic());
        if glued_before && c.name("pre").is_none() {
            continue;
        }
        let Some(v) = parse_num(num.as_str()) else { continue };
        let unit = c.name("unit").or(c.name("unitd")).map(|u| u.as_str()).unwrap_or("");
        let cur = c.name("pre").or(c.name("post")).and_then(|x| currency(x.as_str()));
        let digits = num.as_str().chars().filter(|ch| ch.is_ascii_digit()).count();
        // Long digit strings with no grouping and no currency: an account number.
        if cur.is_none() && unit.is_empty() && digits >= 9 && !num.as_str().contains(',') && !num.as_str().contains('.') {
            push(&mut out, &mut taken, ClaimKind::Account, text, num.start(), num.end(), vec![format!("ACCT:{}", num.as_str())], None);
            continue;
        }
        let value = v * unit_mult(unit);
        let noun = noun_near(text, whole.start(), whole.end());
        let is_amount = cur.is_some() || (!unit.is_empty() && unit_mult(unit) > 1.0);
        let end = whole.end();
        if is_amount {
            let mut norms = vec![format!("AMT:{}", fmt_val(value))];
            if let Some(cur) = cur {
                norms.push(format!("AMT:{cur}:{}", fmt_val(value)));
            }
            push(&mut out, &mut taken, ClaimKind::Amount, text, whole.start(), end, norms, noun);
        } else if v >= 10.0 || num.as_str().contains('.') || noun.is_some() {
            // Bare numbers: small counts ("3 lots") only when a noun says what they are.
            push(
                &mut out,
                &mut taken,
                ClaimKind::Number,
                text,
                num.start(),
                num.end(),
                vec![format!("AMT:{}", fmt_val(v)), format!("NUM:{}", fmt_val(v))],
                noun,
            );
        }
    }
    for m in promise_re().find_iter(text) {
        // Anchor on the first letter (a subject-less "Will send…" match starts at the previous
        // sentence's period).
        let at = m.start() + m.as_str().find(|c: char| c.is_alphabetic()).unwrap_or(0);
        // The promise is the rest of its clause.
        let end = text[at..].find(['.', '!', '?', '\n', '।', ';']).map(|i| at + i).unwrap_or(text.len());
        let start = text[..at].rfind(['.', '!', '?', '\n', '।', ';']).map(|i| i + text[i..].chars().next().map(char::len_utf8).unwrap_or(1)).unwrap_or(0);
        let start = start + (text[start..at].len() - text[start..at].trim_start().len());
        if out.iter().any(|c| c.kind == ClaimKind::Promise && c.start == start) {
            continue;
        }
        let clause = text[start..end].trim_end();
        out.push(Claim {
            kind: ClaimKind::Promise,
            text: clause.to_string(),
            start,
            end: start + clause.len(),
            norms: vec![format!("PROMISE:{}", clause.to_lowercase())],
            noun: None,
        });
    }
    if !ctx.names.is_empty() {
        for (start, word) in words_with_offsets(text) {
            if !word.starts_with(|c: char| c.is_uppercase()) || word.chars().count() < 3 {
                continue;
            }
            if let Some(n) = ctx.names.iter().find(|n| n.eq_ignore_ascii_case(word)) {
                let end = start + word.len();
                if free(&taken, start, end) {
                    out.push(Claim {
                        kind: ClaimKind::Name,
                        text: word.to_string(),
                        start,
                        end,
                        norms: vec![format!("NAME:{}", n.to_lowercase())],
                        noun: None,
                    });
                }
            }
        }
    }
    out.sort_by_key(|c| (c.start, c.end));
    out
}

/// Words (letters and digits) with their byte offsets.
pub fn words_with_offsets(text: &str) -> Vec<(usize, &str)> {
    let mut out = Vec::new();
    let mut start: Option<usize> = None;
    for (i, c) in text.char_indices() {
        if c.is_alphanumeric() {
            start.get_or_insert(i);
        } else if let Some(s) = start.take() {
            out.push((s, &text[s..i]));
        }
    }
    if let Some(s) = start {
        out.push((s, &text[s..]));
    }
    out
}

/// Sentence ranges (byte offsets, trimmed) of `text`.
pub fn sentences(text: &str) -> Vec<(usize, usize)> {
    let mut out = Vec::new();
    let mut start = 0usize;
    let push = |out: &mut Vec<(usize, usize)>, s: usize, e: usize| {
        let seg = &text[s..e];
        let lead = seg.len() - seg.trim_start().len();
        let trimmed = seg.trim();
        if !trimmed.is_empty() {
            out.push((s + lead, s + lead + trimmed.len()));
        }
    };
    let mut it = text.char_indices().peekable();
    while let Some((i, c)) = it.next() {
        let end_here = match c {
            '\n' | '।' | '!' | '?' => true,
            // A period ends a sentence before whitespace, not inside "4.5" or "e.g.x".
            '.' => it.peek().is_none_or(|(_, n)| n.is_whitespace()),
            _ => false,
        };
        if end_here {
            let e = i + c.len_utf8();
            push(&mut out, start, e);
            start = e;
        }
    }
    push(&mut out, start, text.len());
    out
}

/// UTF-16 length of `s` (the UI's string offsets).
pub fn utf16_len(s: &str) -> u32 {
    s.encode_utf16().count() as u32
}

/// Levenshtein distance (ASCII-ish domains; small strings).
pub fn edit_distance(a: &str, b: &str) -> usize {
    let a: Vec<char> = a.chars().collect();
    let b: Vec<char> = b.chars().collect();
    let mut prev: Vec<usize> = (0..=b.len()).collect();
    let mut cur = vec![0; b.len() + 1];
    for i in 1..=a.len() {
        cur[0] = i;
        for j in 1..=b.len() {
            let cost = usize::from(a[i - 1] != b[j - 1]);
            cur[j] = (prev[j] + 1).min(cur[j - 1] + 1).min(prev[j - 1] + cost);
        }
        std::mem::swap(&mut prev, &mut cur);
    }
    prev[b.len()]
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 2026-12-05 (a Saturday) 10:00 UTC.
    const REF: i64 = 1_796_464_800;

    fn ctx() -> Ctx {
        Ctx { reference: REF, names: vec!["Ravi".into(), "Sita".into()] }
    }

    fn norms(text: &str, kind: ClaimKind) -> Vec<Vec<String>> {
        extract(text, &ctx()).into_iter().filter(|c| c.kind == kind).map(|c| c.norms).collect()
    }

    #[test]
    fn reference_day_is_a_saturday() {
        let (y, m, d) = civil(REF.div_euclid(86_400));
        assert_eq!((y, m, d), (2026, 12, 5));
        assert_eq!(weekday(REF.div_euclid(86_400)), 5);
    }

    #[test]
    fn amounts_normalise_across_lakh_crore_k_m_symbols_codes_and_grouping() {
        for s in ["₹4.2L", "Rs. 4.2 lakh", "4,20,000 INR", "INR 420,000", "rs 420000", "4.2 lakhs"] {
            let n = norms(s, ClaimKind::Amount);
            assert_eq!(n.len(), 1, "{s}: {n:?}");
            assert!(n[0].contains(&"AMT:420000".to_string()), "{s}: {n:?}");
        }
        assert!(norms("₹1.5 crore", ClaimKind::Amount)[0].contains(&"AMT:15000000".into()));
        assert!(norms("$12k", ClaimKind::Amount)[0].contains(&"AMT:USD:12000".into()));
        assert!(norms("€2.5m budget", ClaimKind::Amount)[0].contains(&"AMT:EUR:2500000".into()));
        assert_eq!(amount_value("₹4,82,000"), Some(482_000.0));
        // Q4 and A4 are not numbers; "3 lots" counts because of its noun.
        assert!(norms("Q4 plan on A4 paper", ClaimKind::Number).is_empty());
        assert_eq!(norms("3 lots", ClaimKind::Number).len(), 1);
        let c = extract("Please keep the cap at 4.5 lakh for Q4", &ctx());
        let a = c.iter().find(|c| c.kind == ClaimKind::Amount).unwrap();
        assert_eq!(a.noun.as_deref(), Some("cap"));
    }

    #[test]
    fn percentages_times_and_dates() {
        assert_eq!(norms("a 12.5% discount", ClaimKind::Percent), vec![vec!["PCT:12.50".to_string()]]);
        assert_eq!(norms("at 3 pm", ClaimKind::Time), vec![vec!["TIME:15:00".to_string()]]);
        assert_eq!(norms("at 15:30", ClaimKind::Time), vec![vec!["TIME:15:30".to_string()]]);
        assert_eq!(norms("12 am", ClaimKind::Time), vec![vec!["TIME:00:00".to_string()]]);
        assert_eq!(norms("by 12 Dec", ClaimKind::Date), vec![vec!["DATE:2026-12-12".to_string()]]);
        assert_eq!(norms("on December 12, 2027", ClaimKind::Date), vec![vec!["DATE:2027-12-12".to_string()]]);
        assert_eq!(norms("on 2026-12-16", ClaimKind::Date), vec![vec!["DATE:2026-12-16".to_string()]]);
        assert_eq!(norms("on 16/12/2026", ClaimKind::Date), vec![vec!["DATE:2026-12-16".to_string()]]);
        // Early January resolves to next year from a December reference.
        assert_eq!(norms("by 3 Jan", ClaimKind::Date), vec![vec!["DATE:2027-01-03".to_string()]]);
        // Weekdays resolve to the next one on or after the reference day.
        let tue = norms("Tuesday works", ClaimKind::Date);
        assert_eq!(tue, vec![vec!["WD:tue".to_string(), "DATE:2026-12-08".to_string()]]);
        assert!(norms("tomorrow", ClaimKind::Date)[0].contains(&"DATE:2026-12-06".into()));
        // A lower-case short word is not a weekday.
        assert!(norms("the sun was out", ClaimKind::Date).is_empty());
        let a = extract("Tuesday", &ctx());
        let b = extract("8 Dec", &ctx());
        assert!(a[0].agrees(&b[0]), "a weekday agrees with the date it resolves to");
    }

    #[test]
    fn documents_addresses_links_phones_accounts() {
        let c = extract("Re PO-4471 and invoice INV-221, ref #A77", &ctx());
        let docs: Vec<_> = c.iter().filter(|c| c.kind == ClaimKind::DocId).collect();
        assert_eq!(docs.len(), 3, "{c:?}");
        assert!(docs[0].norms.contains(&"DOC:4471".to_string()) && docs[0].norms.contains(&"DOC:PO4471".to_string()));
        assert!(extract("PO 4471", &ctx())[0].agrees(docs[0]));
        let c = extract("Write to pay@evil.example or see https://evil.example/pay. Call +977 98510 12345.", &ctx());
        let kinds: Vec<_> = c.iter().map(|c| c.kind).collect();
        assert!(kinds.contains(&ClaimKind::Email) && kinds.contains(&ClaimKind::Url) && kinds.contains(&ClaimKind::Phone), "{c:?}");
        assert_eq!(c.iter().find(|c| c.kind == ClaimKind::Url).unwrap().text, "https://evil.example/pay");
        let c = extract("New account 00123456789012 IFSC; IBAN GB82WEST12345698765432; UPI ravi.pay@okaxis", &ctx());
        assert_eq!(c.iter().filter(|c| c.kind == ClaimKind::Account).count(), 3, "{c:?}");
    }

    #[test]
    fn promises_and_names() {
        let c = extract("Approved. I'll send the PO by Friday. Sita will process it", &ctx());
        let p: Vec<_> = c.iter().filter(|c| c.kind == ClaimKind::Promise).collect();
        assert_eq!(p.len(), 1, "{c:?}");
        assert_eq!(p[0].text, "I'll send the PO by Friday");
        assert!(c.iter().any(|c| c.kind == ClaimKind::Name && c.text == "Sita"));
        let c = extract("म भोलि पठाउँछु।", &ctx());
        assert!(c.iter().any(|c| c.kind == ClaimKind::Promise), "Devanagari promise");
        let c = extract("main kal bhej dunga", &ctx());
        assert!(c.iter().any(|c| c.kind == ClaimKind::Promise), "romanised promise");
        let c = extract("Approved. Will send the PO Friday.", &ctx());
        assert_eq!(
            c.iter().filter(|c| c.kind == ClaimKind::Promise).map(|c| c.text.as_str()).collect::<Vec<_>>(),
            ["Will send the PO Friday"],
            "subject dropped"
        );
    }

    #[test]
    fn sentences_and_offsets() {
        let t = "Approved ₹4.5L. Ship by 12 Dec!\nThanks";
        let s: Vec<&str> = sentences(t).into_iter().map(|(a, b)| &t[a..b]).collect();
        assert_eq!(s, ["Approved ₹4.5L.", "Ship by 12 Dec!", "Thanks"]);
        assert_eq!(utf16_len("नमस्ते 😀"), 9);
        assert_eq!(edit_distance("himalagro.com", "himaiagro.com"), 1);
    }
}
