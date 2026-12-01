//! READ-7: read-only display of calendar invitations.
//!
//! The engine stores a `text/calendar` part (or an `.ics` attachment) as an ordinary File row
//! and writes its bytes under `files/` when it fetches the message body (`File.cpp` names an
//! unnamed one "Event.ics"). `thread_get` reads that file from disk — only when the body is
//! already downloaded, never over the network — and parses the first VEVENT with the small
//! RFC 5545 reader below. Nothing in the invitation is executed or fetched: the UI gets plain
//! text fields and at most one https video-meeting link from a fixed host list.
//!
//! The parser never fails loudly: oversized, truncated or malformed input gives `None`.
//! Times: UTC values and `TZID` values whose zone the file defines in a `VTIMEZONE` get an
//! exact `epoch`; a `TZID` the file doesn't define is passed through (Windows names mapped to
//! IANA) for the UI to resolve with `Intl`; floating times have neither.

use std::collections::HashMap;
use std::io::Read;
use std::path::Path;

use parking_lot::Mutex;
use rusqlite::Connection;

use super::files;
use crate::types::{FileRef, InvitePerson, InviteTime, InviteView, ThreadDetail};

/// Larger calendar files are not parsed (a real invitation is a few KB).
pub const MAX_ICS_BYTES: u64 = 512 * 1024;
const MAX_LINES: usize = 20_000;
const MAX_ATTENDEES: usize = 200;
const MAX_TEXT: usize = 2_000;
/// Event properties kept besides attendees (a real event has a few dozen).
const MAX_EVENT_PROPS: usize = 400;
/// Parsed invitations remembered, keyed by file id.
const CACHE_CAP: usize = 512;

/// A File row that carries an invitation.
pub fn is_calendar(content_type: &str, filename: &str) -> bool {
    let ct = content_type.trim().to_ascii_lowercase();
    let ct = ct.split(';').next().unwrap_or("").trim();
    matches!(ct, "text/calendar" | "application/ics" | "text/x-vcalendar")
        || filename.trim().to_ascii_lowercase().ends_with(".ics")
}

/// The invitation of a message, from its first calendar file that is on disk.
/// `None` when there is no calendar file, it isn't downloaded yet, or it doesn't parse.
#[cfg(test)]
pub fn for_message(c: &Connection, files_root: &Path, refs: &[FileRef]) -> Option<InviteView> {
    candidates(refs).into_iter().find_map(|f| {
        let info = files::lookup(c, &f.id).ok().flatten()?;
        let path = files::local_path(files_root, &info)?;
        read_and_parse(&path)
    })
}

/// The calendar files of a message, a text/calendar part (the invitation itself) before a
/// forwarded .ics attachment.
fn candidates(refs: &[FileRef]) -> Vec<&FileRef> {
    let mut cands: Vec<&FileRef> = refs.iter().filter(|f| is_calendar(&f.content_type, &f.filename)).collect();
    cands.sort_by_key(|f| !f.content_type.trim().to_ascii_lowercase().starts_with("text/calendar"));
    cands
}

pub fn read_and_parse(path: &Path) -> Option<InviteView> {
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > MAX_ICS_BYTES {
        return None;
    }
    // Bounded even if the file grows between the size check and the read.
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    std::fs::File::open(path).ok()?.take(MAX_ICS_BYTES + 1).read_to_end(&mut bytes).ok()?;
    parse(&String::from_utf8_lossy(&bytes))
}

/// Parsed invitations per calendar file id (`None` = on disk but not an invitation), so that
/// reopening a conversation costs no file read. A file that is not on disk yet is not
/// remembered: the engine writes it with the body, and a later `thread_get` picks it up.
#[derive(Default)]
pub struct Cache(Mutex<HashMap<String, Option<InviteView>>>);

impl Cache {
    /// Some downloaded message carries a calendar file (the cheap check before taking a
    /// connection; most conversations have none).
    pub fn wanted(d: &ThreadDetail) -> bool {
        d.messages.iter().any(|m| m.body_html.is_some() && m.files.iter().any(|f| is_calendar(&f.content_type, &f.filename)))
    }

    /// Fill `invite` for every message whose body is downloaded, from its first calendar file
    /// that is on disk and parses. Reads local files only.
    pub fn attach(&self, c: &Connection, files_root: &Path, d: &mut ThreadDetail) {
        for m in &mut d.messages {
            if m.body_html.is_none() {
                continue;
            }
            for f in candidates(&m.files) {
                let hit = self.0.lock().get(&f.id).cloned();
                let parsed = match hit {
                    Some(v) => v,
                    None => {
                        let Some(info) = files::lookup(c, &f.id).ok().flatten() else { continue };
                        let Some(path) = files::local_path(files_root, &info) else { continue };
                        if !files::is_present(&path, &info) {
                            continue;
                        }
                        let v = read_and_parse(&path);
                        let mut cache = self.0.lock();
                        if cache.len() >= CACHE_CAP {
                            cache.clear();
                        }
                        cache.insert(f.id.clone(), v.clone());
                        v
                    }
                };
                if parsed.is_some() {
                    m.reading.invite = parsed;
                    break;
                }
            }
        }
    }

    #[cfg(test)]
    pub fn len(&self) -> usize {
        self.0.lock().len()
    }
}

// ---------------------------------------------------------------------------- content lines

#[derive(Debug, Clone)]
struct Prop {
    name: String,
    params: Vec<(String, String)>,
    value: String,
}

impl Prop {
    fn param(&self, key: &str) -> Option<&str> {
        self.params.iter().find(|(k, _)| k == key).map(|(_, v)| v.as_str()).filter(|v| !v.is_empty())
    }
}

/// RFC 5545 §3.1: a CRLF (or bare LF) followed by one space or tab continues the line.
fn unfold(src: &str) -> Option<Vec<String>> {
    let mut out: Vec<String> = Vec::new();
    for raw in src.split('\n') {
        let line = raw.strip_suffix('\r').unwrap_or(raw);
        if let Some(rest) = line.strip_prefix([' ', '\t']) {
            if let Some(last) = out.last_mut() {
                last.push_str(rest);
            }
            continue;
        }
        if line.is_empty() {
            continue;
        }
        if out.len() >= MAX_LINES {
            return None;
        }
        out.push(line.to_string());
    }
    Some(out)
}

/// `NAME;P1=v;P2="q:v",w:value`; None when there is no `:` outside quotes.
fn parse_line(line: &str) -> Option<Prop> {
    let mut in_q = false;
    let mut colon = None;
    for (i, ch) in line.char_indices() {
        match ch {
            '"' => in_q = !in_q,
            ':' if !in_q => {
                colon = Some(i);
                break;
            }
            _ => {}
        }
    }
    let colon = colon?;
    let (head, value) = (&line[..colon], &line[colon + 1..]);
    let mut parts = split_unquoted(head, ';').into_iter();
    let name = parts.next()?.trim().to_ascii_uppercase();
    if name.is_empty() || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return None;
    }
    let params = parts
        .filter_map(|p| {
            let (k, v) = p.split_once('=')?;
            let v = v.trim();
            let v = v.strip_prefix('"').and_then(|v| v.strip_suffix('"')).unwrap_or(v);
            Some((k.trim().to_ascii_uppercase(), v.to_string()))
        })
        .collect();
    Some(Prop { name, params, value: value.to_string() })
}

fn split_unquoted(s: &str, sep: char) -> Vec<&str> {
    let mut out = Vec::new();
    let mut in_q = false;
    let mut start = 0;
    for (i, ch) in s.char_indices() {
        if ch == '"' {
            in_q = !in_q;
        } else if ch == sep && !in_q {
            out.push(&s[start..i]);
            start = i + ch.len_utf8();
        }
    }
    out.push(&s[start..]);
    out
}

/// TEXT value: `\n` `\N` `\,` `\;` `\\` escapes; control characters dropped; length capped.
fn text(v: &str) -> String {
    let out = unescape(v);
    let t = out.trim();
    if t.chars().count() > MAX_TEXT { t.chars().take(MAX_TEXT).collect::<String>() + "…" } else { t.to_string() }
}

/// TEXT escapes resolved and control characters dropped, without the length cap.
fn unescape(v: &str) -> String {
    let mut out = String::with_capacity(v.len());
    let mut it = v.chars();
    while let Some(c) = it.next() {
        if c == '\\' {
            match it.next() {
                Some('n' | 'N') => out.push('\n'),
                Some(o) => out.push(o),
                None => {}
            }
        } else if !c.is_control() || c == '\n' || c == '\t' {
            out.push(c);
        }
    }
    out
}

fn opt_text(v: &str) -> Option<String> {
    Some(text(v)).filter(|s| !s.is_empty())
}

// ---------------------------------------------------------------------------- components

#[derive(Default)]
struct Calendar {
    method: Option<String>,
    events: Vec<Event>,
    zones: HashMap<String, Vec<ZoneRule>>,
}

#[derive(Default)]
struct Event {
    props: Vec<Prop>,
    /// First `MAX_ATTENDEES` ATTENDEE lines; `attendee_total` counts all of them.
    attendees: Vec<Prop>,
    attendee_total: u32,
}

#[derive(Debug, Clone)]
struct ZoneRule {
    /// Local wall time (seconds since 1970 as if UTC) of the first onset.
    start: i64,
    offset_to: i64,
    rrule: Option<String>,
}

fn components(lines: &[String]) -> Option<Calendar> {
    let mut cal = Calendar::default();
    let mut stack: Vec<String> = Vec::new();
    let mut seen_cal = false;
    let mut event: Option<Event> = None;
    let mut zone_id: Option<String> = None;
    let mut zone_rules: Vec<ZoneRule> = Vec::new();
    let mut sub: Option<Vec<Prop>> = None;
    for line in lines {
        let Some(p) = parse_line(line) else { continue };
        match p.name.as_str() {
            "BEGIN" => {
                let what = p.value.trim().to_ascii_uppercase();
                if stack.len() > 8 {
                    return None;
                }
                match (stack.last().map(String::as_str), what.as_str()) {
                    (None, "VCALENDAR") => seen_cal = true,
                    (Some("VCALENDAR"), "VEVENT") => event = Some(Event::default()),
                    (Some("VCALENDAR"), "VTIMEZONE") => {
                        zone_id = None;
                        zone_rules = Vec::new();
                    }
                    (Some("VTIMEZONE"), "STANDARD" | "DAYLIGHT") => sub = Some(Vec::new()),
                    _ => {}
                }
                stack.push(what);
            }
            "END" => {
                let what = p.value.trim().to_ascii_uppercase();
                // Tolerate a missing END of an inner component.
                let Some(pos) = stack.iter().rposition(|s| *s == what) else { continue };
                stack.truncate(pos);
                match what.as_str() {
                    "VEVENT" => {
                        if let Some(e) = event.take() {
                            cal.events.push(e);
                        }
                    }
                    "STANDARD" | "DAYLIGHT" => {
                        if let Some(r) = sub.take().and_then(|s| zone_rule(&s)) {
                            zone_rules.push(r);
                        }
                    }
                    "VTIMEZONE" => {
                        if let Some(id) = zone_id.take()
                            && !zone_rules.is_empty()
                        {
                            cal.zones.insert(id, std::mem::take(&mut zone_rules));
                        }
                    }
                    _ => {}
                }
            }
            _ => match stack.last().map(String::as_str) {
                Some("VCALENDAR") if p.name == "METHOD" => cal.method = Some(p.value.trim().to_ascii_uppercase()),
                Some("VEVENT") => {
                    if let Some(e) = event.as_mut() {
                        // Attendees and the rest are capped apart, so a huge guest list cannot
                        // push out the title or the start however the file orders them.
                        if p.name == "ATTENDEE" {
                            e.attendee_total += 1;
                            if e.attendees.len() < MAX_ATTENDEES {
                                e.attendees.push(p);
                            }
                        } else if e.props.len() < MAX_EVENT_PROPS {
                            e.props.push(p);
                        }
                    }
                }
                Some("VTIMEZONE") if p.name == "TZID" => zone_id = Some(p.value.trim().to_string()),
                Some("STANDARD" | "DAYLIGHT") => {
                    if let Some(s) = sub.as_mut() {
                        s.push(p);
                    }
                }
                _ => {}
            },
        }
    }
    seen_cal.then_some(cal)
}

fn zone_rule(props: &[Prop]) -> Option<ZoneRule> {
    let get = |n: &str| props.iter().find(|p| p.name == n);
    let start = get("DTSTART").and_then(|p| parse_dt(&p.value)).map(|d| d.local_secs())?;
    let offset_to = get("TZOFFSETTO").and_then(|p| parse_offset(&p.value))?;
    Some(ZoneRule { start, offset_to, rrule: get("RRULE").map(|p| p.value.clone()) })
}

// ---------------------------------------------------------------------------- dates

#[derive(Debug, Clone, Copy, PartialEq)]
struct Dt {
    y: i64,
    m: u32,
    d: u32,
    /// Seconds into the day; None for a DATE value.
    secs: Option<u32>,
    utc: bool,
}

impl Dt {
    fn days(&self) -> i64 {
        days_from_civil(self.y, self.m, self.d)
    }
    fn local_secs(&self) -> i64 {
        self.days() * 86_400 + self.secs.unwrap_or(0) as i64
    }
    fn from_local_secs(s: i64, keep_time: bool) -> Dt {
        let days = s.div_euclid(86_400);
        let (y, m, d) = civil_from_days(days);
        Dt { y, m, d, secs: keep_time.then_some(s.rem_euclid(86_400) as u32), utc: false }
    }
}

/// `YYYYMMDD` or `YYYYMMDDTHHMMSS[Z]`.
fn parse_dt(v: &str) -> Option<Dt> {
    let v = v.trim();
    let (date, time) = match v.split_once(['T', 't']) {
        Some((d, t)) => (d, Some(t)),
        None => (v, None),
    };
    if date.len() != 8 || !date.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let y: i64 = date[0..4].parse().ok()?;
    let m: u32 = date[4..6].parse().ok()?;
    let d: u32 = date[6..8].parse().ok()?;
    if !(1..=12).contains(&m) || d == 0 || d > days_in_month(y, m) {
        return None;
    }
    let (secs, utc) = match time {
        None => (None, false),
        Some(t) => {
            let (t, utc) = match t.strip_suffix(['Z', 'z']) {
                Some(t) => (t, true),
                None => (t, false),
            };
            if t.len() < 4 || t.len() > 6 || !t.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            let h: u32 = t[0..2].parse().ok()?;
            let mi: u32 = t[2..4].parse().ok()?;
            let s: u32 = if t.len() >= 6 { t[4..6].parse().ok()? } else { 0 };
            if h > 23 || mi > 59 || s > 60 {
                return None;
            }
            (Some(h * 3600 + mi * 60 + s.min(59)), utc)
        }
    };
    Some(Dt { y, m, d, secs, utc })
}

fn is_leap(y: i64) -> bool {
    (y % 4 == 0 && y % 100 != 0) || y % 400 == 0
}

fn days_in_month(y: i64, m: u32) -> u32 {
    match m {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if is_leap(y) => 29,
        2 => 28,
        _ => 0,
    }
}

/// Days since 1970-01-01 (H. Hinnant's algorithm).
fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (m as i64 + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// 0 = Sunday.
fn weekday(days: i64) -> u32 {
    (days + 4).rem_euclid(7) as u32
}

/// `+0530`, `-0800`, `+053000`.
fn parse_offset(v: &str) -> Option<i64> {
    let v = v.trim();
    let (sign, rest) = match v.as_bytes().first()? {
        b'+' => (1, &v[1..]),
        b'-' => (-1, &v[1..]),
        _ => return None,
    };
    if !(rest.len() == 4 || rest.len() == 6) || !rest.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let h: i64 = rest[0..2].parse().ok()?;
    let m: i64 = rest[2..4].parse().ok()?;
    let s: i64 = if rest.len() == 6 { rest[4..6].parse().ok()? } else { 0 };
    if h > 23 || m > 59 {
        return None;
    }
    Some(sign * (h * 3600 + m * 60 + s))
}

/// RFC 5545 DURATION in seconds (`P1W`, `PT1H30M`, `-P1DT2H`).
fn parse_duration(v: &str) -> Option<i64> {
    let v = v.trim();
    let (sign, v) = match v.as_bytes().first()? {
        b'-' => (-1, &v[1..]),
        b'+' => (1, &v[1..]),
        _ => (1, v),
    };
    let v = v.strip_prefix(['P', 'p'])?;
    let mut total: i64 = 0;
    let mut num = String::new();
    let mut in_time = false;
    let mut any = false;
    for c in v.chars() {
        match c.to_ascii_uppercase() {
            'T' => in_time = true,
            d if d.is_ascii_digit() => num.push(d),
            u => {
                let n: i64 = num.parse().ok()?;
                num.clear();
                let unit = match (u, in_time) {
                    ('W', false) => 604_800,
                    ('D', false) => 86_400,
                    ('H', true) => 3600,
                    ('M', true) => 60,
                    ('S', true) => 1,
                    _ => return None,
                };
                total = total.checked_add(n.checked_mul(unit)?)?;
                any = true;
            }
        }
    }
    // Longer than ten years is not a meeting.
    (any && num.is_empty() && total <= 3_660 * 86_400).then_some(sign * total)
}

// ---------------------------------------------------------------------------- time zones

/// RRULE parts as upper-case key → value.
fn rrule_parts(r: &str) -> HashMap<String, String> {
    r.split(';')
        .filter_map(|kv| kv.split_once('='))
        .map(|(k, v)| (k.trim().to_ascii_uppercase(), v.trim().to_ascii_uppercase()))
        .collect()
}

/// `BYDAY` entry such as `-1SU` → (ordinal, weekday 0=Sun).
fn parse_byday(s: &str) -> Option<(i32, u32)> {
    let s = s.trim();
    if s.len() < 2 || s.len() > 6 || !s.is_ascii() {
        return None;
    }
    let (n, day) = s.split_at(s.len() - 2);
    let wd = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"].iter().position(|d| *d == day)? as u32;
    let n: i32 = if n.is_empty() || n == "+" { 0 } else { n.trim_start_matches('+').parse().ok()? };
    // A month has at most 5 of each weekday (yearly rules may say up to 53; not needed here).
    (-5..=5).contains(&n).then_some((n, wd))
}

/// Day of month of the n-th (negative: from the end) `wd` in y/m.
fn nth_weekday(y: i64, m: u32, n: i32, wd: u32) -> Option<u32> {
    let dim = days_in_month(y, m);
    if n > 0 {
        let first = weekday(days_from_civil(y, m, 1));
        let d = 1 + (wd + 7 - first) % 7 + 7 * (n as u32 - 1);
        (d <= dim).then_some(d)
    } else if n < 0 {
        let last = weekday(days_from_civil(y, m, dim));
        let back = (last + 7 - wd) % 7 + 7 * ((-n) as u32 - 1);
        dim.checked_sub(back).filter(|d| *d >= 1)
    } else {
        None
    }
}

/// Latest onset of `r` at or before local time `t` (only yearly rules are expanded).
fn last_onset(r: &ZoneRule, t: i64) -> Option<i64> {
    if r.start > t {
        return None;
    }
    let Some(rule) = &r.rrule else { return Some(r.start) };
    let p = rrule_parts(rule);
    if p.get("FREQ").map(String::as_str) != Some("YEARLY") {
        return Some(r.start);
    }
    let until = p.get("UNTIL").and_then(|u| parse_dt(u)).map(|d| d.local_secs());
    let start = Dt::from_local_secs(r.start, true);
    let month: u32 = p
        .get("BYMONTH")
        .and_then(|m| m.split(',').next()?.parse().ok())
        .filter(|m| (1..=12).contains(m))
        .unwrap_or(start.m);
    let byday = p.get("BYDAY").and_then(|d| parse_byday(d.split(',').next()?));
    let year = Dt::from_local_secs(t, true).y;
    for y in [year, year - 1] {
        let day = match byday {
            Some((n, wd)) => nth_weekday(y, month, n, wd),
            None => Some(start.d.min(days_in_month(y, month))),
        };
        let Some(day) = day else { continue };
        let onset = days_from_civil(y, month, day) * 86_400 + start.secs.unwrap_or(0) as i64;
        if onset <= t && onset >= r.start && until.is_none_or(|u| onset <= u + 86_400) {
            return Some(onset);
        }
    }
    Some(r.start)
}

/// UTC offset in effect at local time `t` in a VTIMEZONE.
fn zone_offset(rules: &[ZoneRule], t: i64) -> Option<i64> {
    rules
        .iter()
        .filter_map(|r| last_onset(r, t).map(|o| (o, r.offset_to)))
        .max_by_key(|(o, _)| *o)
        .map(|(_, off)| off)
        // Before every onset: the earliest rule's offset is the best guess.
        .or_else(|| rules.iter().min_by_key(|r| r.start).map(|r| r.offset_to))
}

/// Common Windows zone names (Outlook / Exchange) → IANA, for the UI's `Intl` conversion.
fn windows_to_iana(name: &str) -> Option<&'static str> {
    Some(match name.trim() {
        "Pacific Standard Time" => "America/Los_Angeles",
        "Mountain Standard Time" => "America/Denver",
        "US Mountain Standard Time" => "America/Phoenix",
        "Central Standard Time" => "America/Chicago",
        "Eastern Standard Time" => "America/New_York",
        "Atlantic Standard Time" => "America/Halifax",
        "Alaskan Standard Time" => "America/Anchorage",
        "Hawaiian Standard Time" => "Pacific/Honolulu",
        "GMT Standard Time" => "Europe/London",
        "Greenwich Standard Time" => "Atlantic/Reykjavik",
        "W. Europe Standard Time" => "Europe/Berlin",
        "Romance Standard Time" => "Europe/Paris",
        "Central Europe Standard Time" => "Europe/Budapest",
        "Central European Standard Time" => "Europe/Warsaw",
        "E. Europe Standard Time" => "Europe/Chisinau",
        "FLE Standard Time" => "Europe/Kiev",
        "GTB Standard Time" => "Europe/Bucharest",
        "Russian Standard Time" => "Europe/Moscow",
        "Turkey Standard Time" => "Europe/Istanbul",
        "Israel Standard Time" => "Asia/Jerusalem",
        "Arabian Standard Time" => "Asia/Dubai",
        "India Standard Time" => "Asia/Kolkata",
        "Nepal Standard Time" => "Asia/Kathmandu",
        "Bangladesh Standard Time" => "Asia/Dhaka",
        "SE Asia Standard Time" => "Asia/Bangkok",
        "Singapore Standard Time" => "Asia/Singapore",
        "China Standard Time" => "Asia/Shanghai",
        "Tokyo Standard Time" => "Asia/Tokyo",
        "Korea Standard Time" => "Asia/Seoul",
        "AUS Eastern Standard Time" => "Australia/Sydney",
        "E. Australia Standard Time" => "Australia/Brisbane",
        "W. Australia Standard Time" => "Australia/Perth",
        "New Zealand Standard Time" => "Pacific/Auckland",
        "South Africa Standard Time" => "Africa/Johannesburg",
        "E. South America Standard Time" => "America/Sao_Paulo",
        "UTC" | "Coordinated Universal Time" => "UTC",
        _ => return None,
    })
}

/// A TZID as the UI should see it: Mozilla-style `/mozilla.org/.../Europe/Paris` prefixes
/// dropped, Windows names mapped to IANA.
fn clean_tzid(id: &str) -> String {
    let id = id.trim().trim_matches('"');
    if let Some(i) = windows_to_iana(id) {
        return i.to_string();
    }
    match id.strip_prefix('/') {
        // "/mozilla.org/20070129_1/Europe/Paris" → "Europe/Paris"
        Some(s) => {
            let parts: Vec<&str> = s.split('/').collect();
            if parts.len() > 2 && parts[0].contains('.') { parts[2..].join("/") } else { s.to_string() }
        }
        None => id.to_string(),
    }
}

fn time_of(p: &Prop, cal: &Calendar) -> Option<(Dt, InviteTime)> {
    let dt = parse_dt(&p.value)?;
    let date_only = dt.secs.is_none() || p.param("VALUE").is_some_and(|v| v.eq_ignore_ascii_case("DATE"));
    let dt = if date_only { Dt { secs: None, utc: false, ..dt } } else { dt };
    Some((dt, describe(dt, p.param("TZID"), cal)))
}

fn describe(dt: Dt, tzid: Option<&str>, cal: &Calendar) -> InviteTime {
    let date = format!("{:04}-{:02}-{:02}", dt.y, dt.m, dt.d);
    let Some(secs) = dt.secs else {
        return InviteTime { date, time: None, tzid: None, epoch: None };
    };
    let time = Some(format!("{:02}:{:02}", secs / 3600, secs / 60 % 60));
    if dt.utc {
        return InviteTime { date, time, tzid: Some("UTC".into()), epoch: Some(dt.local_secs()) };
    }
    let Some(raw) = tzid else { return InviteTime { date, time, tzid: None, epoch: None } };
    let tz = clean_tzid(raw);
    let epoch = match cal.zones.get(raw.trim()) {
        Some(rules) => zone_offset(rules, dt.local_secs()).map(|off| dt.local_secs() - off),
        None if matches!(tz.as_str(), "UTC" | "Etc/UTC" | "GMT" | "Etc/GMT" | "Z") => Some(dt.local_secs()),
        None => None,
    };
    InviteTime { date, time, tzid: Some(tz).filter(|t| !t.is_empty()), epoch }
}

/// Wall time of `t` shifted by `secs`, keeping its zone; epoch shifted too.
fn shift(start: Dt, t: &InviteTime, secs: i64, cal: &Calendar, tzid: Option<&str>) -> InviteTime {
    let shifted = Dt::from_local_secs(start.local_secs() + secs, start.secs.is_some());
    let mut out = describe(Dt { utc: start.utc, ..shifted }, tzid, cal);
    // Across a DST change the zone rules give the right epoch; otherwise plain addition.
    if out.epoch.is_none() {
        out.epoch = t.epoch.map(|e| e + secs);
    }
    out
}

// ---------------------------------------------------------------------------- people, links

fn person(p: &Prop) -> InvitePerson {
    let v = p.value.trim();
    let email = v
        .get(..7)
        .filter(|s| s.eq_ignore_ascii_case("mailto:"))
        .map(|_| v[7..].trim())
        .or_else(|| v.contains('@').then_some(v))
        .map(|e| e.to_string())
        .filter(|e| e.contains('@') && !e.contains(char::is_whitespace) && e.len() < 320);
    let name = p.param("CN").map(text).filter(|n| !n.is_empty() && Some(n) != email.as_ref());
    InvitePerson {
        name,
        email,
        status: p.param("PARTSTAT").map(|s| s.to_ascii_lowercase().replace('_', "-")),
        role: p.param("ROLE").map(|s| s.to_ascii_lowercase().replace('_', "-")),
    }
}

/// Video-meeting hosts whose links are shown as a "Join" link.
fn video_host(host: &str) -> bool {
    let h = host.to_ascii_lowercase();
    let under = |d: &str| h == d || h.ends_with(&format!(".{d}"));
    h == "meet.google.com"
        || under("teams.microsoft.com")
        || under("teams.live.com")
        || under("zoom.us")
        || under("webex.com")
        || h == "whereby.com"
        || h == "meet.jit.si"
}

fn video_url_in(s: &str) -> Option<String> {
    let mut rest = s;
    while let Some(i) = rest.find("https://") {
        let tail = &rest[i..];
        let end = tail.find(|c: char| c.is_whitespace() || "<>\"'\\`{}|^".contains(c)).unwrap_or(tail.len());
        let cand = tail[..end].trim_end_matches(['.', ',', ';', ')', ']', '>', '!', '?']);
        if let Ok(u) = url::Url::parse(cand)
            && u.scheme() == "https"
            && u.username().is_empty()
            && u.password().is_none()
            && u.host_str().is_some_and(video_host)
            && cand.len() <= 2048
        {
            return Some(u.to_string());
        }
        rest = &tail[8.min(tail.len())..];
    }
    None
}

// ---------------------------------------------------------------------------- recurrence

fn ordinal(n: i32) -> String {
    match n {
        -1 => "last".into(),
        -2 => "second to last".into(),
        n if n < 0 => format!("{} from last", ordinal(n.saturating_neg())),
        n => {
            let suf = match (n % 10, n % 100) {
                (1, 11) | (2, 12) | (3, 13) => "th",
                (1, _) => "st",
                (2, _) => "nd",
                (3, _) => "rd",
                _ => "th",
            };
            format!("{n}{suf}")
        }
    }
}

const DAY_NAMES: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/// RRULE as short English ("Every 2 weeks on Mon, Wed, until 31 Dec 2026"). Unknown parts
/// fall back to "Repeats".
pub fn recurrence_text(rule: &str) -> String {
    let p = rrule_parts(rule);
    let interval: u32 = p.get("INTERVAL").and_then(|i| i.parse().ok()).filter(|i| *i >= 1).unwrap_or(1);
    let days: Vec<(i32, u32)> = p.get("BYDAY").map(|d| d.split(',').filter_map(parse_byday).collect()).unwrap_or_default();
    let day_list = |ds: &[(i32, u32)]| ds.iter().map(|(_, w)| DAY_NAMES[*w as usize]).collect::<Vec<_>>().join(", ");
    let every = |one: &str, many: &str| if interval == 1 { one.to_string() } else { format!("Every {interval} {many}") };
    let mut s = match p.get("FREQ").map(String::as_str) {
        Some("DAILY") => every("Daily", "days"),
        Some("WEEKLY") => {
            let base = every("Weekly", "weeks");
            let weekdays = [1, 2, 3, 4, 5];
            if interval == 1 && days.len() == 5 && days.iter().all(|(_, w)| weekdays.contains(w)) {
                "Every weekday".to_string()
            } else if days.is_empty() {
                base
            } else {
                format!("{base} on {}", day_list(&days))
            }
        }
        Some("MONTHLY") => {
            let base = every("Monthly", "months");
            if let Some(md) = p.get("BYMONTHDAY").and_then(|d| d.split(',').next()?.parse::<i32>().ok()) {
                if md == -1 { format!("{base} on the last day") } else { format!("{base} on day {md}") }
            } else if let Some((n, w)) = days.first().copied().filter(|(n, _)| *n != 0) {
                format!("{base} on the {} {}", ordinal(n), DAY_NAMES[w as usize])
            } else if let Some(n) = p.get("BYSETPOS").and_then(|n| n.parse::<i32>().ok()).filter(|n| (-5..=5).contains(n) && *n != 0 && days.len() == 1) {
                format!("{base} on the {} {}", ordinal(n), DAY_NAMES[days[0].1 as usize])
            } else {
                base
            }
        }
        Some("YEARLY") => every("Yearly", "years"),
        Some("HOURLY") => every("Hourly", "hours"),
        _ => return "Repeats".into(),
    };
    if let Some(n) = p.get("COUNT").and_then(|c| c.parse::<u32>().ok()) {
        s.push_str(&format!(", {n} times"));
    } else if let Some(u) = p.get("UNTIL").and_then(|u| parse_dt(u)) {
        s.push_str(&format!(", until {} {} {}", u.d, MONTHS[(u.m - 1) as usize], u.y));
    }
    s
}

// ---------------------------------------------------------------------------- the view

/// Parse an iCalendar object. `None` for anything that is not a VCALENDAR with a VEVENT that
/// has at least a start or a summary.
pub fn parse(src: &str) -> Option<InviteView> {
    if src.len() as u64 > MAX_ICS_BYTES {
        return None;
    }
    // A UTF-8 byte-order mark (some exporters write one) is not part of the first line.
    let lines = unfold(src.trim_start_matches('\u{feff}'))?;
    let cal = components(&lines)?;
    // The master event (no RECURRENCE-ID) when the file also carries overridden instances.
    let event =
        cal.events.iter().find(|e| !e.props.iter().any(|p| p.name == "RECURRENCE-ID")).or_else(|| cal.events.first())?;
    let ev = &event.props;
    let get = |n: &str| ev.iter().find(|p| p.name == n);

    let summary = get("SUMMARY").and_then(|p| opt_text(&p.value));
    let start = get("DTSTART").and_then(|p| time_of(p, &cal).map(|(dt, t)| (dt, t, p.param("TZID").map(str::to_string))));
    if summary.is_none() && start.is_none() {
        return None;
    }
    let all_day = start.as_ref().is_some_and(|(dt, _, _)| dt.secs.is_none());
    let end = match (&start, get("DTEND").and_then(|p| time_of(p, &cal)), get("DURATION").and_then(|p| parse_duration(&p.value))) {
        (Some((sdt, _, _)), Some((edt, _)), _) if all_day => {
            // DTEND of an all-day event is exclusive: show the last day.
            let last = (edt.days() - 1).max(sdt.days());
            Some(describe(Dt::from_local_secs(last * 86_400, false), None, &cal))
        }
        (_, Some((_, et)), _) => Some(et),
        (Some((sdt, st, tz)), None, Some(secs)) if all_day => {
            let days = (secs / 86_400 - 1).max(0);
            Some(shift(*sdt, st, days * 86_400, &cal, tz.as_deref()))
        }
        (Some((sdt, st, tz)), None, Some(secs)) => Some(shift(*sdt, st, secs, &cal, tz.as_deref())),
        _ => None,
    };
    let start = start.map(|(_, t, _)| t);
    // An all-day event whose last day is its first shows a single day.
    let end = end.filter(|e| !(all_day && start.as_ref().is_some_and(|s| s.date == e.date)));

    let method = cal.method.clone().unwrap_or_else(|| "PUBLISH".into());
    let status = get("STATUS").map(|p| p.value.trim().to_ascii_uppercase());
    let sequence: u32 = get("SEQUENCE").and_then(|p| p.value.trim().parse().ok()).unwrap_or(0);
    let cancelled = method == "CANCEL" || status.as_deref() == Some("CANCELLED");
    let kind = if cancelled {
        "cancelled"
    } else {
        match method.as_str() {
            "REQUEST" if sequence > 0 => "updated",
            "REQUEST" => "request",
            "REPLY" => "reply",
            "COUNTER" => "counter",
            _ => "event",
        }
    };

    let attendees: Vec<InvitePerson> = event.attendees.iter().map(person).collect();
    let organizer = get("ORGANIZER").map(person).filter(|o| o.email.is_some() || o.name.is_some());
    let location = get("LOCATION").and_then(|p| opt_text(&p.value));
    let video_url = ["X-GOOGLE-CONFERENCE", "X-MICROSOFT-SKYPETEAMSMEETINGURL", "URL", "LOCATION", "DESCRIPTION"]
        .iter()
        .flat_map(|n| ev.iter().filter(move |p| p.name == *n))
        // The whole value, not the display-capped text: Teams puts its link deep in DESCRIPTION.
        .find_map(|p| video_url_in(&unescape(&p.value)));
    let recurrence = get("RRULE").map(|p| recurrence_text(&p.value));

    Some(InviteView {
        method,
        kind: kind.into(),
        cancelled,
        sequence,
        summary,
        start,
        end,
        all_day,
        location,
        organizer,
        attendee_total: event.attendee_total,
        attendees,
        recurrence,
        video_url,
    })
}
