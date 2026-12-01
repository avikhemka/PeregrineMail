// Natural-language time parser for the snooze (SNZ-1) and send-later (SND-2) picker.
//
//   parseWhen(input, now, opts?) -> { at: Date, label: string } | null
//
// Pure: `now` is injected and every calculation uses the system local zone
// through Date (DST-aware). The result is always strictly after `now`; past,
// ambiguous or unrecognised input returns null. Seconds are always zero.
//
// GRAMMAR (case-insensitive; commas, "at", "on", "in", "the", "of", "from now" are ignored)
//
//   Relative      2h  30m  3d  1w  2mo  1h30m  1h 30m  1h30  1.5h  90m  in 2 hours
//                 an hour  a day  half an hour  1 week 2 days  2 weeks from now
//                 Hours and minutes are elapsed time (now + 2h). Days, weeks and
//                 months are calendar steps that keep the clock time ("3d" at
//                 21:24 is 21:24 three days on, even across DST) and accept a
//                 time: "3d 9am", "in 2 weeks at 8:30".
//   Keywords      today (= later today)  later today  tonight  this evening
//                 this morning  tomorrow (tmrw, tmr)  weekend  this weekend
//                 next weekend  next week
//   Day parts     morning 08:00, afternoon 13:00, evening 18:00, night 20:00
//                 (tonight = night), noon, midnight. Usable alone ("evening" =
//                 next 6 PM) or with a day: "tomorrow evening", "fri afternoon".
//   Weekdays      mon  monday  tue tues  wed weds  thu thur thurs  fri  sat  sun
//                 [this|next] <weekday> [time]    "mon 9am", "next fri", "fri 5:30pm"
//                 <weekday> next week [time]      "fri next week" = Friday of next week
//                 "mon" / "this mon" = the next time it is Monday at that time
//                 (today counts if the time is still ahead; the default time is
//                 the morning, so "mon" on Monday at 10:00 is next Monday 8:00).
//                 "next mon" never means today: it is the first one after today.
//   Dates         dec 24  24 dec  december 24th  dec 24 2027  24 dec 3pm
//                 2026-12-24  2026-12-24 09:00  2026-12-24T09:00  24/12  24/12/2026
//                 24.12.2026  12/24
//                 Without a year it is the next such date; a date that is today
//                 but whose time has passed is rejected rather than pushed a year
//                 out. Feb 29 skips ahead to the next leap year. A leading weekday
//                 is checked ("thu dec 24"), so a label can be parsed back.
//   Times         9am  9 am  9a  9:30pm  9.30am  17:30  9:30  noon  midnight  "at 9"
//                 A bare "9" or "tomorrow 8" needs a day word. An hour without
//                 am/pm from 1 to 6 is PM, from 7 to 11 is AM, 12 is noon, 13+ is
//                 24-hour (bareHourPmMax option). A time written H:MM with a leading
//                 zero ("05:30") or an hour above 12 is 24-hour. A time alone means
//                 its next occurrence (tomorrow if it has passed today).
//   Default time  morning (08:00) for tomorrow, weekdays, next week and dates;
//                 weekendTime (09:00) for the weekend.
//
//   AMBIGUOUS NUMERIC DATES: day first. "5/6" and "05-06" are 5 June, because the
//   owner is in Nepal. If the first number cannot be a day-of-month and the second
//   can, it is month first: "12/24" is Dec 24. Set dateOrder: "mdy" to prefer
//   month first ("5/6" = May 6). Year-first ISO (2026-12-24) is never ambiguous.
//
// Rejected (null): empty or unknown words ("yesterday", "asdf"), impossible dates
// (Feb 30, 25:00, 13pm), a time that has already passed with "today", two
// conflicting day or time words ("mon tue", "tomorrow today"), "2h 9am", a bare
// "9", zero durations, and anything beyond maxDays.

import {
  addCalendarDays,
  addCalendarMonths,
  daysToNextWeekStart,
  dayNumber,
  formatWhen,
  laterToday,
  localAt,
  MINUTE_MS,
  nextTimeOfDay,
  nextWeekday,
  truncMinute,
  validYMD,
} from "./calc";
import { resolveOptions, type ResolvedOptions, type WhenOptions } from "./options";

export interface WhenResult {
  at: Date;
  label: string;
}

// ---------------------------------------------------------------------------
// Vocabulary

/** Prototype-less lookup table, so input like "constructor" is not a word. */
function dict<T>(o: Record<string, T>): Record<string, T> {
  return Object.assign(Object.create(null) as Record<string, T>, o);
}

const WEEKDAYS: Record<string, number> = dict({
  sun: 0, sunday: 0,
  mon: 1, monday: 1,
  tue: 2, tues: 2, tuesday: 2,
  wed: 3, weds: 3, wednesday: 3,
  thu: 4, thur: 4, thurs: 4, thursday: 4,
  fri: 5, friday: 5,
  sat: 6, saturday: 6,
});

const MONTHS: Record<string, number> = dict({
  jan: 0, january: 0,
  feb: 1, february: 1,
  mar: 2, march: 2,
  apr: 3, april: 3,
  may: 4,
  jun: 5, june: 5,
  jul: 6, july: 6,
  aug: 7, august: 7,
  sep: 8, sept: 8, september: 8,
  oct: 9, october: 9,
  nov: 10, november: 10,
  dec: 11, december: 11,
});

type Unit = "min" | "hour" | "day" | "week" | "month";
const UNITS: Record<string, Unit> = dict({
  m: "min", min: "min", mins: "min", minute: "min", minutes: "min",
  h: "hour", hr: "hour", hrs: "hour", hour: "hour", hours: "hour",
  d: "day", day: "day", days: "day",
  w: "week", wk: "week", wks: "week", week: "week", weeks: "week",
  mo: "month", mos: "month", month: "month", months: "month",
});

const FILLER = new Set(["in", "at", "on", "the", "of", "around", "and", "for", "from", "now"]);
const MAX_DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

// ---------------------------------------------------------------------------
// Lexer

type Tok =
  | { k: "iso"; y: number; mo: number; d: number }
  | { k: "nd"; a: number; b: number; c?: string } // a/b[/c] numeric date
  | { k: "clock"; h: number; m: number; raw: string } // 9:30
  | { k: "dec"; i: string; f: string } // 9.30 or 1.5
  | { k: "num"; v: number; raw: string }
  | { k: "word"; w: string };

const TOKEN_RE =
  /(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?!\d)|(\d{1,2})\.(\d{1,2})\.(\d{2,4})(?!\d)|(\d{1,2})[/-](\d{1,2})(?:[/-](\d{2,4}))?(?!\d)|(\d{1,2}):(\d{2})(?::\d{2})?(?!\d)|(\d+)\.(\d+)|(\d+)|([a-z]+)|(\S)/g;

function lex(s: string): Tok[] | null {
  const out: Tok[] = [];
  TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TOKEN_RE.exec(s))) {
    if (m[1] !== undefined) out.push({ k: "iso", y: +m[1], mo: +m[2], d: +m[3] });
    else if (m[4] !== undefined) out.push({ k: "nd", a: +m[4], b: +m[5], c: m[6] });
    else if (m[7] !== undefined) out.push({ k: "nd", a: +m[7], b: +m[8], c: m[9] });
    else if (m[10] !== undefined) out.push({ k: "clock", h: +m[10], m: +m[11], raw: m[0] });
    else if (m[12] !== undefined) out.push({ k: "dec", i: m[12], f: m[13] });
    else if (m[14] !== undefined) out.push({ k: "num", v: +m[14], raw: m[14] });
    else if (m[15] !== undefined) out.push({ k: "word", w: m[15] });
    else return null; // stray punctuation or non-ASCII
  }
  return out;
}

function normalize(input: string): string {
  return input
    .toLowerCase()
    .replace(/\b([ap])\.\s?m\b\.?/g, "$1m")
    .replace(/([a-z])\./g, "$1") // "mon." "dec."
    .replace(/(\d)(?:st|nd|rd|th)\b/g, "$1")
    .replace(/[,;@]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.!?]+$/, "")
    .trim();
}

// ---------------------------------------------------------------------------
// Slot filling

type Day =
  | { k: "today" }
  | { k: "tomorrow" }
  | { k: "weekday"; wd: number; mod: "this" | "next" | null; nextWeek: boolean }
  | { k: "nextweek" }
  | { k: "weekend"; mod: "this" | "next" | null }
  | { k: "date"; y?: number; mo: number; d: number; dow?: number };

interface Slots {
  dur: { min: number; day: number; month: number; sub: boolean } | null;
  day: Day | null;
  /** Minutes after midnight. `explicit` is false for a bare hour like the 8 in "tomorrow 8". */
  time: { min: number; explicit: boolean } | null;
  later: boolean;
  mod: "this" | "next" | null;
}

const isMeridiem = (t: Tok | undefined): boolean =>
  !!t && t.k === "word" && (t.w === "am" || t.w === "pm" || t.w === "a" || t.w === "p");
const isPm = (t: Tok | undefined): boolean => !!t && t.k === "word" && t.w[0] === "p";
const unitOf = (t: Tok | undefined): Unit | undefined => (t && t.k === "word" ? UNITS[t.w] : undefined);

/** Hour 1..12 plus am/pm to minutes after midnight, or null if invalid. */
function meridiemMinutes(h: number, m: number, pm: boolean): number | null {
  if (h < 1 || h > 12 || m < 0 || m > 59) return null;
  return ((h % 12) + (pm ? 12 : 0)) * 60 + m;
}

/** Hour typed without am/pm. See bareHourPmMax. */
function bareMinutes(h: number, m: number, raw24: boolean, o: ResolvedOptions): number | null {
  if (h > 23 || m > 59) return null;
  if (raw24 || h === 0 || h > 12) return h * 60 + m;
  if (h === 12) return 12 * 60 + m;
  return (h <= o.bareHourPmMax ? h + 12 : h) * 60 + m;
}

function plausible(mo: number, d: number): boolean {
  return mo >= 1 && mo <= 12 && d >= 1 && d <= MAX_DAYS_IN_MONTH[mo - 1];
}

function fill(toks: Tok[], o: ResolvedOptions): Slots | null {
  const s: Slots = { dur: null, day: null, time: null, later: false, mod: null };
  let lastUnit = null as Unit | null;

  const addDur = (n: number, u: Unit): boolean => {
    if (!s.dur) s.dur = { min: 0, day: 0, month: 0, sub: false };
    if (u === "min") { s.dur.min += n; s.dur.sub = true; }
    else if (u === "hour") { s.dur.min += n * 60; s.dur.sub = true; }
    else if (u === "day") s.dur.day += n;
    else if (u === "week") s.dur.day += n * 7;
    else s.dur.month += n;
    lastUnit = u;
    return true;
  };
  const setTime = (min: number | null, explicit: boolean): boolean => {
    if (min === null || s.time) return false;
    s.time = { min, explicit };
    return true;
  };
  const setDay = (d: Day): boolean => {
    if (!s.day) { s.day = d; return true; }
    // "thu dec 24": a plain weekday next to a date is a consistency check.
    if (d.k === "date" && s.day.k === "weekday" && !s.day.mod && !s.day.nextWeek) {
      s.day = { ...d, dow: s.day.wd };
      return true;
    }
    if (d.k === "weekday" && !d.mod && !d.nextWeek && s.day.k === "date" && s.day.dow === undefined) {
      s.day = { ...s.day, dow: d.wd };
      return true;
    }
    return false;
  };
  const setWeekday = (wd: number): boolean => {
    const mod = s.mod;
    s.mod = null;
    if (s.day && s.day.k === "nextweek" && !mod) { s.day = { k: "weekday", wd, mod: null, nextWeek: true }; return true; }
    return setDay({ k: "weekday", wd, mod, nextWeek: false });
  };
  const setNextWeek = (): boolean => {
    s.mod = null;
    if (!s.day) { s.day = { k: "nextweek" }; return true; }
    if (s.day.k === "weekday" && !s.day.mod && !s.day.nextWeek) { s.day = { ...s.day, nextWeek: true }; return true; }
    return false;
  };
  const setNumericDate = (a: number, b: number, c: string | undefined): boolean => {
    let y: number | undefined;
    if (c !== undefined) {
      if (c.length === 3) return false;
      y = c.length === 2 ? 2000 + Number(c) : Number(c);
    }
    const dayFirst: Array<[number, number]> = [[b, a]]; // [month, day]
    const monthFirst: Array<[number, number]> = [[a, b]];
    const order = o.dateOrder === "dmy" ? [...dayFirst, ...monthFirst] : [...monthFirst, ...dayFirst];
    for (const [mo, d] of order) {
      if (plausible(mo, d)) return setDay({ k: "date", y, mo: mo - 1, d });
    }
    return false;
  };

  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    const next = toks[i + 1];
    switch (t.k) {
      case "iso": {
        if (t.mo < 1 || t.mo > 12 || t.d < 1 || t.d > 31) return null;
        if (!setDay({ k: "date", y: t.y, mo: t.mo - 1, d: t.d })) return null;
        if (next && next.k === "word" && next.w === "t") i++;
        break;
      }
      case "nd": {
        if (!setNumericDate(t.a, t.b, t.c)) return null;
        break;
      }
      case "clock": {
        let min: number | null;
        if (isMeridiem(next)) { min = meridiemMinutes(t.h, t.m, isPm(next)); i++; }
        else min = bareMinutes(t.h, t.m, /^0\d:/.test(t.raw), o);
        if (!setTime(min, true)) return null;
        break;
      }
      case "dec": {
        const u = unitOf(next);
        if (isMeridiem(next) && t.f.length === 2) {
          if (!setTime(meridiemMinutes(Number(t.i), Number(t.f), isPm(next)), true)) return null;
          i++;
        } else if (u === "hour") {
          // Fractional hours only: "1.5h".
          if (!addDur(Math.round(Number(`${t.i}.${t.f}`) * 60), "min")) return null;
          i++;
        } else return null;
        break;
      }
      case "num": {
        const u = unitOf(next);
        if (isMeridiem(next)) {
          if (!setTime(meridiemMinutes(t.v, 0, isPm(next)), true)) return null;
          i++;
        } else if (u) {
          addDur(t.v, u);
          i++;
        } else if (next && next.k === "word" && next.w in MONTHS) {
          // "24 dec" [2027]
          if (t.v < 1 || t.v > 31) return null;
          let y: number | undefined;
          const after = toks[i + 2];
          if (after && after.k === "num" && after.raw.length === 4) { y = after.v; i++; }
          if (!setDay({ k: "date", y, mo: MONTHS[next.w], d: t.v })) return null;
          i++;
        } else if (lastUnit === "hour" && s.dur && !s.time && t.v < 60 && !next) {
          addDur(t.v, "min"); // "1h30"
        } else {
          if (!setTime(bareMinutes(t.v, 0, t.raw.length === 2 && t.raw[0] === "0", o), false)) return null;
        }
        break;
      }
      case "word": {
        const w = t.w;
        if (FILLER.has(w)) break;
        if (w === "a" || w === "an") {
          const u = unitOf(next);
          if (!u) return null;
          addDur(1, u);
          i++;
        } else if (w === "half") {
          let j = i + 1;
          const art = toks[j];
          if (art && art.k === "word" && (art.w === "an" || art.w === "a")) j++;
          if (unitOf(toks[j]) !== "hour") return null;
          addDur(30, "min");
          i = j;
        } else if (w === "today") {
          if (!setDay({ k: "today" })) return null;
        } else if (w === "tomorrow" || w === "tmrw" || w === "tmr") {
          if (!setDay({ k: "tomorrow" })) return null;
        } else if (w === "tonight" || w === "tonite") {
          if (s.day || s.time) return null;
          s.day = { k: "today" };
          s.time = { min: o.night, explicit: true };
        } else if (w === "later") {
          if (s.later) return null;
          s.later = true;
          if (next && next.k === "word" && next.w === "today") i++;
        } else if (w === "this" || w === "next") {
          if (s.mod) return null;
          s.mod = w;
        } else if (w === "week") {
          if (s.mod !== "next" || !setNextWeek()) return null;
        } else if (w === "weekend" || w === "weekends") {
          const mod = s.mod;
          s.mod = null;
          if (!setDay({ k: "weekend", mod })) return null;
        } else if (w in WEEKDAYS) {
          if (!setWeekday(WEEKDAYS[w])) return null;
        } else if (w === "morning" || w === "afternoon" || w === "evening" || w === "night") {
          if (s.mod === "next") return null;
          if (s.mod === "this") {
            if (s.day) return null;
            s.day = { k: "today" };
            s.mod = null;
          }
          if (!setTime(o[w], true)) return null;
        } else if (w === "noon") {
          if (!setTime(12 * 60, true)) return null;
        } else if (w === "midnight") {
          if (!setTime(0, true)) return null;
        } else if (w in MONTHS) {
          // "dec 24" [2027]; a number followed by am/pm or a unit is a time or duration, not a day.
          const dn = next && next.k === "num" ? next : null;
          const after = toks[i + 2];
          if (!dn || dn.v < 1 || dn.v > 31 || isMeridiem(after) || unitOf(after)) return null;
          let y: number | undefined;
          let used = 1;
          if (after && after.k === "num" && after.raw.length === 4) { y = after.v; used = 2; }
          if (!setDay({ k: "date", y, mo: MONTHS[w], d: dn.v })) return null;
          i += used;
        } else return null;
        break;
      }
    }
  }
  if (s.mod) return null;
  return s;
}

// ---------------------------------------------------------------------------
// Resolution

function resolveDate(day: Extract<Day, { k: "date" }>, min: number, now: Date): Date | null {
  const attempt = (yy: number): Date | null => {
    if (!validYMD(yy, day.mo, day.d)) return null;
    if (day.dow !== undefined && new Date(yy, day.mo, day.d).getDay() !== day.dow) return null;
    return localAt(yy, day.mo, day.d, min);
  };
  if (day.y !== undefined) return attempt(day.y);
  const y0 = now.getFullYear();
  for (let yy = y0; yy <= y0 + 8; yy++) {
    const c = attempt(yy);
    if (!c) continue;
    if (c.getTime() > now.getTime()) return c;
    // Today's date with the time already gone: do not jump a year.
    if (dayNumber(c) === dayNumber(now)) return null;
  }
  return null;
}

function resolve(s: Slots, now: Date, o: ResolvedOptions): Date | null {
  const y = now.getFullYear();
  const m = now.getMonth();
  const d = now.getDate();

  if (s.later) {
    if (s.dur || s.day || s.time) return null;
    return laterToday(now, o).at;
  }

  if (s.dur) {
    const { min, day, month, sub } = s.dur;
    if (s.day || (min === 0 && day === 0 && month === 0)) return null;
    if (sub) {
      if (s.time) return null; // "2h 9am"
      const base = addCalendarDays(addCalendarMonths(truncMinute(now), month), day);
      return new Date(base.getTime() + min * MINUTE_MS);
    }
    const base = addCalendarDays(addCalendarMonths(truncMinute(now), month), day);
    if (!s.time) return base;
    return localAt(base.getFullYear(), base.getMonth(), base.getDate(), s.time.min);
  }

  const time = s.time;
  if (!s.day) {
    if (!time || !time.explicit) return null; // a bare "9" is not enough on its own
    return nextTimeOfDay(now, time.min);
  }

  const day = s.day;
  switch (day.k) {
    case "today":
      return time ? localAt(y, m, d, time.min) : laterToday(now, o).at;
    case "tomorrow":
      return localAt(y, m, d + 1, time ? time.min : o.morning);
    case "nextweek":
      return localAt(y, m, d + daysToNextWeekStart(now, o.weekStart), time ? time.min : o.morning);
    case "weekday": {
      const min = time ? time.min : o.morning;
      if (day.nextWeek) {
        const offset = (day.wd - o.weekStart + 7) % 7;
        return localAt(y, m, d + daysToNextWeekStart(now, o.weekStart) + offset, min);
      }
      return nextWeekday(now, day.wd, min, day.mod === "next");
    }
    case "weekend": {
      const min = time ? time.min : o.weekendTime;
      const first = nextWeekday(now, o.weekendDay, min, false);
      return day.mod === "next" ? localAt(first.getFullYear(), first.getMonth(), first.getDate() + 7, min) : first;
    }
    case "date":
      return resolveDate(day, time ? time.min : o.morning, now);
  }
}

/**
 * Parse a typed time. Returns the earliest matching future instant and a
 * human label, or null when the text is not a time or is not in the future.
 */
export function parseWhen(input: string, now: Date, opts?: WhenOptions): WhenResult | null {
  if (typeof input !== "string" || !(now instanceof Date) || Number.isNaN(now.getTime())) return null;
  const text = normalize(input);
  if (!text || text.length > 80) return null;
  const toks = lex(text);
  if (!toks || toks.length === 0 || toks.length > 12) return null;
  const o = resolveOptions(opts);
  const slots = fill(toks, o);
  if (!slots) return null;
  const at = resolve(slots, now, o);
  if (!at || Number.isNaN(at.getTime())) return null;
  if (at.getTime() <= now.getTime()) return null;
  if (dayNumber(at) - dayNumber(now) > o.maxDays) return null;
  return { at, label: formatWhen(at, now) };
}
