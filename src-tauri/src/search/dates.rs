//! Date values for `before:` / `after:` and their resolution to unix seconds.
//!
//! Accepted: `2026-12-01`, `2026/12/01`, `2026-12`, `2026`, `dec 2026` / `december 2026`
//! (quoted, or as two words), `dec` (most recent December), `today`, `yesterday`, and
//! relative `12h`, `7d`, `2w`, `3m` (30 days), `1y` (365 days).

use super::ast::DateSpec;

const MONTHS: [&str; 12] = [
    "january", "february", "march", "april", "may", "june", "july", "august", "september",
    "october", "november", "december",
];

/// `jan`, `janu`, `january`, `sept` → 1..=12. At least three letters.
pub fn month_from_name(s: &str) -> Option<u32> {
    let s = s.to_ascii_lowercase();
    if s.len() < 3 || !s.chars().all(|c| c.is_ascii_alphabetic()) {
        return None;
    }
    MONTHS.iter().position(|m| m.starts_with(&s)).map(|i| i as u32 + 1)
}

fn parse_year(s: &str) -> Option<i32> {
    if s.len() == 4 && s.chars().all(|c| c.is_ascii_digit()) {
        let y: i32 = s.parse().ok()?;
        (1970..=9999).contains(&y).then_some(y)
    } else {
        None
    }
}

pub fn is_year(s: &str) -> bool {
    parse_year(s).is_some()
}

fn days_in_month(y: i32, m: u32) -> u32 {
    match m {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        _ => {
            if (y % 4 == 0 && y % 100 != 0) || y % 400 == 0 {
                29
            } else {
                28
            }
        }
    }
}

/// Parses one date value. `value` may contain a space (`"dec 2026"` from a quoted phrase
/// or from the parser joining two words).
pub fn parse_date(value: &str) -> Option<DateSpec> {
    let v = value.trim().to_ascii_lowercase();
    if v.is_empty() {
        return None;
    }
    match v.as_str() {
        "today" => return Some(DateSpec::Today),
        "yesterday" => return Some(DateSpec::Yesterday),
        _ => {}
    }
    // Relative: <digits><unit>
    if let Some(unit) = v.chars().last() {
        let digits = &v[..v.len() - unit.len_utf8()];
        if unit.is_ascii_alphabetic() && !digits.is_empty() && digits.len() <= 6 && digits.chars().all(|c| c.is_ascii_digit()) {
            let n: i64 = digits.parse().ok()?;
            let secs = match unit {
                'h' => 3600,
                'd' => 86_400,
                'w' => 7 * 86_400,
                'm' => 30 * 86_400,
                'y' => 365 * 86_400,
                _ => return None,
            };
            return Some(DateSpec::Ago(n * secs));
        }
    }
    // "dec 2026", "2026 dec", "dec"
    let words: Vec<&str> = v.split(|c: char| c.is_whitespace() || c == ',').filter(|w| !w.is_empty()).collect();
    match words.as_slice() {
        [a, b] => {
            if let (Some(m), Some(y)) = (month_from_name(a), parse_year(b)) {
                return Some(DateSpec::Month { y, m });
            }
            if let (Some(y), Some(m)) = (parse_year(a), month_from_name(b)) {
                return Some(DateSpec::Month { y, m });
            }
            return None;
        }
        [a] => {
            if let Some(m) = month_from_name(a) {
                return Some(DateSpec::MonthOnly { m });
            }
        }
        _ => return None,
    }
    // Numeric: YYYY, YYYY-MM, YYYY-MM-DD (separator - / or .)
    let parts: Vec<&str> = v.split(['-', '/', '.']).collect();
    let y = parse_year(parts.first()?)?;
    let num = |s: &str| -> Option<u32> {
        (!s.is_empty() && s.len() <= 2 && s.chars().all(|c| c.is_ascii_digit())).then(|| s.parse().ok()).flatten()
    };
    match parts.len() {
        1 => Some(DateSpec::Year(y)),
        2 => {
            let m = num(parts[1]).filter(|m| (1..=12).contains(m))?;
            Some(DateSpec::Month { y, m })
        }
        3 => {
            let m = num(parts[1]).filter(|m| (1..=12).contains(m))?;
            let d = num(parts[2]).filter(|d| *d >= 1 && *d <= days_in_month(y, m))?;
            Some(DateSpec::Day { y, m, d })
        }
        _ => None,
    }
}

/// Time zone used to turn calendar dates into instants.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tz {
    Utc,
    /// The process's local zone (libc `mktime` / `localtime_r`, DST-aware).
    Local,
}

/// Days since 1970-01-01 for a proleptic Gregorian date (Howard Hinnant's algorithm).
fn days_from_civil(y: i32, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y } as i64;
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let m = m as i64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn civil_from_days(z: i64) -> (i32, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    ((if m <= 2 { y + 1 } else { y }) as i32, m, d)
}

fn midnight(tz: Tz, y: i32, m: u32, d: u32) -> i64 {
    match tz {
        Tz::Utc => days_from_civil(y, m, d) * 86_400,
        Tz::Local => {
            // SAFETY: plain libc call on a zeroed, fully owned `tm`.
            let t = unsafe {
                let mut tm: libc::tm = std::mem::zeroed();
                tm.tm_year = y - 1900;
                tm.tm_mon = m as i32 - 1;
                tm.tm_mday = d as i32;
                tm.tm_isdst = -1;
                libc::mktime(&mut tm)
            };
            if t == -1 { days_from_civil(y, m, d) * 86_400 } else { t as i64 }
        }
    }
}

fn today(tz: Tz, now: i64) -> (i32, u32, u32) {
    match tz {
        Tz::Utc => civil_from_days(now.div_euclid(86_400)),
        Tz::Local => {
            // SAFETY: localtime_r writes into our zeroed `tm`; null return is handled.
            unsafe {
                let t = now as libc::time_t;
                let mut tm: libc::tm = std::mem::zeroed();
                if libc::localtime_r(&t, &mut tm).is_null() {
                    return civil_from_days(now.div_euclid(86_400));
                }
                (tm.tm_year + 1900, tm.tm_mon as u32 + 1, tm.tm_mday as u32)
            }
        }
    }
}

/// Calendar date of instant `ts` in `tz`.
pub fn date_of(ts: i64, tz: Tz) -> (i32, u32, u32) {
    today(tz, ts)
}

/// Start of the next calendar day in `tz` after instant `now` (the end of "today").
pub fn end_of_day(now: i64, tz: Tz) -> i64 {
    let (y, m, d) = today(tz, now);
    let (y, m, d) = next_day(y, m, d);
    midnight(tz, y, m, d)
}

/// The calendar day after `(y, m, d)`.
pub fn next_day(y: i32, m: u32, d: u32) -> (i32, u32, u32) {
    civil_from_days(days_from_civil(y, m, d) + 1)
}

/// Start instant (unix seconds) of the period `spec` names.
pub fn resolve(spec: DateSpec, now: i64, tz: Tz) -> i64 {
    match spec {
        DateSpec::Day { y, m, d } => midnight(tz, y, m, d),
        DateSpec::Month { y, m } => midnight(tz, y, m, 1),
        DateSpec::Year(y) => midnight(tz, y, 1, 1),
        DateSpec::MonthOnly { m } => {
            let (cy, cm, _) = today(tz, now);
            let y = if m <= cm { cy } else { cy - 1 };
            midnight(tz, y, m, 1)
        }
        DateSpec::Today => {
            let (y, m, d) = today(tz, now);
            midnight(tz, y, m, d)
        }
        DateSpec::Yesterday => {
            let (y, m, d) = today(tz, now);
            let (y, m, d) = civil_from_days(days_from_civil(y, m, d) - 1);
            midnight(tz, y, m, d)
        }
        DateSpec::Ago(secs) => now.saturating_sub(secs),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_formats() {
        assert_eq!(parse_date("2026-12-01"), Some(DateSpec::Day { y: 2026, m: 12, d: 1 }));
        assert_eq!(parse_date("2026/2/9"), Some(DateSpec::Day { y: 2026, m: 2, d: 9 }));
        assert_eq!(parse_date("2026-02-30"), None);
        assert_eq!(parse_date("2026-12"), Some(DateSpec::Month { y: 2026, m: 12 }));
        assert_eq!(parse_date("2026"), Some(DateSpec::Year(2026)));
        assert_eq!(parse_date("dec 2026"), Some(DateSpec::Month { y: 2026, m: 12 }));
        assert_eq!(parse_date("December, 2026"), Some(DateSpec::Month { y: 2026, m: 12 }));
        assert_eq!(parse_date("sept"), Some(DateSpec::MonthOnly { m: 9 }));
        assert_eq!(parse_date("ma"), None);
        assert_eq!(parse_date("7d"), Some(DateSpec::Ago(7 * 86_400)));
        assert_eq!(parse_date("2w"), Some(DateSpec::Ago(14 * 86_400)));
        assert_eq!(parse_date("7x"), None);
        assert_eq!(parse_date("d"), None);
        assert_eq!(parse_date("today"), Some(DateSpec::Today));
        assert_eq!(parse_date("2026-1é"), None);
        assert_eq!(parse_date("é"), None);
        assert_eq!(parse_date("99999999999d"), None);
    }

    #[test]
    fn resolves_utc() {
        // 2026-12-01T00:00:00Z
        let dec1 = 1_796_083_200;
        assert_eq!(resolve(DateSpec::Day { y: 2026, m: 12, d: 1 }, 0, Tz::Utc), dec1);
        assert_eq!(resolve(DateSpec::Month { y: 2026, m: 12 }, 0, Tz::Utc), dec1);
        let now = dec1 + 3600 * 15;
        assert_eq!(resolve(DateSpec::Today, now, Tz::Utc), dec1);
        assert_eq!(resolve(DateSpec::Yesterday, now, Tz::Utc), dec1 - 86_400);
        assert_eq!(resolve(DateSpec::MonthOnly { m: 12 }, now, Tz::Utc), dec1);
        assert_eq!(
            resolve(DateSpec::MonthOnly { m: 1 }, now, Tz::Utc),
            resolve(DateSpec::Month { y: 2026, m: 1 }, 0, Tz::Utc)
        );
        assert_eq!(resolve(DateSpec::Ago(86_400), now, Tz::Utc), now - 86_400);
        assert_eq!(civil_from_days(days_from_civil(2024, 2, 29)), (2024, 2, 29));
    }

    #[test]
    fn local_is_sane() {
        let utc = resolve(DateSpec::Day { y: 2026, m: 6, d: 15 }, 0, Tz::Utc);
        let local = resolve(DateSpec::Day { y: 2026, m: 6, d: 15 }, 0, Tz::Local);
        assert!((utc - local).abs() <= 14 * 3600);
    }
}
