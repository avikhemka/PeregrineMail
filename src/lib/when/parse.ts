// Natural-language time parser for Snooze (SNZ-1), Send later (SND-2) and Remind (SNZ-5).
//
//   parseWhen(input, now, opts?) -> WhenOk | { error }
//
// Pure: `now` is injected. Days are named in the home zone (opts.homeZone, default
// the system zone); a typed zone sets the clock: "the day is the one you would
// name at home, the clock is theirs". The result is always strictly after now,
// seconds zero. Every guess is shown: `flags` lists each one, `preview` is the
// line the picker shows.
//
// GRAMMAR (case-insensitive; commas, @, at, on, in, the, of, "from now" and a
// "time" after a zone are ignored; at most 80 characters and 12 tokens)
//
//   Today         td tdy today (alone = later)       later, later today
//   Tomorrow      tom tmr tmrw tmw tomo tomorrow (alone = morning)
//   Day parts     morn morning mrng 09:00, aft afternoon 14:00, eve evening 18:00,
//                 night nite 21:00, tonight tonite, noon, midnight
//   Weekdays      mon .. sun and full names; this/next <weekday>, next week,
//                 <weekday> next week, weekend, next weekend, next month
//   Durations     30m 2h 3d 1w 1mo, long forms, in N …, 1h30m, 1h30, 1.5h, a day,
//                 half an hour. Hours/minutes are elapsed; days/weeks/months keep
//                 the clock time and take a time ("2d3pm", "2d morn").
//   Clock         3p 3pm 3 pm 9.30pm 15:00 9:30 1500 930, bare 10
//   Dates         12 dec, dec 12, 12 dec 2027, 12/12, 24.12.2026, 2026-12-24,
//                 2026-12-24T09:00, optional leading weekday (checked)
//   Zones         gmt utc z (fixed UTC), bst london uk, edt est et ny nyc "new york",
//                 cdt cst ct chicago, mdt mst denver, pdt pst pt sf la, cet cest paris
//                 berlin, ist india delhi mumbai, npt ktm kathmandu nepal, gst dubai
//                 uae, riyadh doha kuwait bahrain, sgt sg singapore, hkt hk "hong
//                 kong", jst tokyo japan, aest aedt sydney; +5:45 +0530 -5 utc+8 gmt-5
//
// Attached forms split on their own: "td3p", "2d3pm", "tom10edt". A letter run
// that is not a word splits longest-prefix-first against the vocabulary
// ("pmgmt" = pm + gmt); a run that is a word wins whole ("3pst" = 3 + PST).
//
// A bare hour (no am/pm, no leading zero) has candidates h and h+12; the
// preferred ones fall in workStart–workEnd (07:00–20:00). No day: the earliest
// future preferred one. Explicit today: the earliest future preferred, else the
// earliest future other (flagged). Any other day: the earliest preferred.

import { addMonthsDay, atDay, daysToNextWeekStart, dayIn, formatDayMonth, formatWall, formatWhen, hhmm, laterAt, MINUTE_MS, WEEKDAY_NAMES } from "./calc";
import { resolveOptions, type ResolvedOptions, type WhenOptions } from "./options";
import { dayNum, fixedZone, fromDayNum, isDst, offsetAt, offsetLabel, wallOf, zoneAbbr, zoneCity, type ZoneId } from "./zone";

export interface WhenOk {
  at: Date;
  /** List-row label in the system zone: "Tomorrow 9:00 AM". */
  label: string;
  /** The typed zone, when there was one. `wall` is "Sat 5 Dec, 09:00". */
  zone?: { iana: ZoneId; abbr: string; wall: string };
  /** The time at home: "Sat 5 Dec, 06:45". */
  home: string;
  /** One line per guess the parser made (zone reading, DST, month-first date, …). */
  flags: string[];
  /** The picker's preview line: "Sat 5 Dec, 09:00 SGT · 06:45 your time (Kathmandu)". */
  preview: string;
}

export interface WhenErr {
  error: string;
}

export type WhenResult = WhenOk | WhenErr;

export const isWhenOk = (r: WhenResult | null | undefined): r is WhenOk => !!r && "at" in r;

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

type Part = "morning" | "afternoon" | "evening" | "night";
const PARTS: Record<string, Part> = dict({
  morn: "morning", morning: "morning", mrng: "morning",
  aft: "afternoon", afternoon: "afternoon",
  eve: "evening", evening: "evening",
  night: "night", nite: "night",
});

const TODAY = new Set(["td", "tdy", "today"]);
const TOMORROW = new Set(["tom", "tmr", "tmrw", "tmw", "tomo", "tomorrow"]);
const MERIDIEM = new Set(["am", "pm", "a", "p"]);
const FILLER = new Set(["in", "at", "on", "the", "of", "around", "and", "for", "from", "now"]);
const OTHER = new Set(["tonight", "tonite", "noon", "midnight", "later", "this", "next", "weekend", "weekends", "year", "half", "an", "time"]);

interface ZoneWord {
  id: ZoneId;
  /** Shown instead of the computed abbreviation (GMT and UTC are the same zone). */
  abbr?: string;
  /** For a seasonal abbreviation: whether it names daylight time. */
  dst?: boolean;
  /** Region named in the seasonal flag. */
  region?: string;
  /** Flag for an ambiguous abbreviation. */
  note?: string;
}

const NY = "America/New_York";
const CHI = "America/Chicago";
const DEN = "America/Denver";
const LA = "America/Los_Angeles";
const LON = "Europe/London";
const BER = "Europe/Berlin";
const KOL = "Asia/Kolkata";
const KTM = "Asia/Kathmandu";
const DXB = "Asia/Dubai";
const RUH = "Asia/Riyadh";
const SIN = "Asia/Singapore";
const HKG = "Asia/Hong_Kong";
const TYO = "Asia/Tokyo";
const SYD = "Australia/Sydney";

const ZONES: Record<string, ZoneWord> = dict({
  gmt: { id: "UTC", abbr: "GMT" }, utc: { id: "UTC", abbr: "UTC" }, z: { id: "UTC", abbr: "UTC" },
  bst: { id: LON, dst: true, region: "London" }, london: { id: LON }, uk: { id: LON },
  edt: { id: NY, dst: true, region: "New York" }, est: { id: NY, dst: false, region: "New York" },
  et: { id: NY }, ny: { id: NY }, nyc: { id: NY }, newyork: { id: NY },
  cdt: { id: CHI, dst: true, region: "Chicago" },
  cst: { id: CHI, dst: false, region: "Chicago", note: "CST read as US Central (Chicago)" },
  ct: { id: CHI }, chicago: { id: CHI },
  mdt: { id: DEN, dst: true, region: "Denver" }, mst: { id: DEN, dst: false, region: "Denver" }, denver: { id: DEN },
  pdt: { id: LA, dst: true, region: "Los Angeles" }, pst: { id: LA, dst: false, region: "Los Angeles" },
  pt: { id: LA }, sf: { id: LA }, la: { id: LA },
  cet: { id: BER, dst: false, region: "Central Europe" }, cest: { id: BER, dst: true, region: "Central Europe" },
  paris: { id: BER }, berlin: { id: BER },
  ist: { id: KOL, note: "IST read as India (UTC+5:30)" }, india: { id: KOL }, delhi: { id: KOL }, mumbai: { id: KOL },
  npt: { id: KTM }, ktm: { id: KTM }, kathmandu: { id: KTM }, nepal: { id: KTM },
  gst: { id: DXB, note: "GST read as Gulf (Dubai)" }, dubai: { id: DXB }, uae: { id: DXB },
  riyadh: { id: RUH }, doha: { id: RUH }, kuwait: { id: RUH }, bahrain: { id: RUH },
  sgt: { id: SIN }, sg: { id: SIN }, singapore: { id: SIN },
  hkt: { id: HKG }, hk: { id: HKG }, hongkong: { id: HKG },
  jst: { id: TYO }, tokyo: { id: TYO }, japan: { id: TYO },
  aest: { id: SYD, dst: false, region: "Sydney" }, aedt: { id: SYD, dst: true, region: "Sydney" }, sydney: { id: SYD },
});

const isWord = (w: string): boolean =>
  w in WEEKDAYS || w in MONTHS || w in UNITS || w in PARTS || w in ZONES ||
  TODAY.has(w) || TOMORROW.has(w) || MERIDIEM.has(w) || FILLER.has(w) || OTHER.has(w);

/** Words a run may be split into. Fillers and articles are left out so garbage does not split into them. */
const splittable = (w: string): boolean =>
  isWord(w) && !FILLER.has(w) && w !== "an" && w !== "half" && w !== "time" && w !== "year";

const MAX_DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

// ---------------------------------------------------------------------------
// Lexer

type Tok =
  | { k: "iso"; y: number; mo: number; d: number }
  | { k: "nd"; a: number; b: number; c?: string } // a/b[/c] numeric date
  | { k: "off"; min: number } // +5:45, utc+8
  | { k: "clock"; h: number; m: number; raw: string } // 9:30
  | { k: "dec"; i: string; f: string } // 9.30 or 1.5
  | { k: "num"; v: number; raw: string; ord?: boolean }
  | { k: "word"; w: string };

const TOKEN_RE =
  /(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?!\d)|(\d{1,2})\.(\d{1,2})\.(\d{2,4})(?!\d)|(\d{1,2})[/-](\d{1,2})(?:[/-](\d{2,4}))?(?!\d)|(?:utc|gmt)?([+-])(\d{1,2})(?::?(\d{2}))?(?![\d:a-z])|(\d{1,2}):(\d{2})(?::\d{2})?(?!\d)|(\d+)\.(\d+)|(\d+)|([a-z]+)|(\s+)|(\S)/gu;

class ParseError {
  constructor(readonly reason: string) {}
}
const fail = (reason: string): never => {
  throw new ParseError(reason);
};

/**
 * Split a letter run that is not a word, longest prefix first; null if it cannot be split.
 * Memoised by start index (a suffix that cannot be split fails for every prefix), so a long
 * run such as "amamam…x" is linear-ish, not exponential.
 */
function segment(w: string): string[] | null {
  const memo = new Map<number, string[] | null>();
  const go = (i: number): string[] | null => {
    if (i === w.length) return [];
    const hit = memo.get(i);
    if (hit !== undefined) return hit;
    let res: string[] | null = null;
    for (let n = w.length; n > i; n--) {
      const head = w.slice(i, n);
      if (!splittable(head)) continue;
      const rest = go(n);
      if (rest) {
        res = [head, ...rest];
        break;
      }
    }
    memo.set(i, res);
    return res;
  };
  return go(0);
}

function lex(s: string): Tok[] {
  const out: Tok[] = [];
  TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TOKEN_RE.exec(s))) {
    if (m[1] !== undefined) out.push({ k: "iso", y: +m[1], mo: +m[2], d: +m[3] });
    else if (m[4] !== undefined) out.push({ k: "nd", a: +m[4], b: +m[5], c: m[6] });
    else if (m[7] !== undefined) out.push({ k: "nd", a: +m[7], b: +m[8], c: m[9] });
    else if (m[10] !== undefined) {
      const v = Number(m[11]) * 60 + (m[12] ? Number(m[12]) : 0);
      if (m[12] && Number(m[12]) > 59) fail("not an offset");
      out.push({ k: "off", min: m[10] === "-" ? -v : v });
    } else if (m[13] !== undefined) out.push({ k: "clock", h: +m[13], m: +m[14], raw: m[0] });
    else if (m[15] !== undefined) out.push({ k: "dec", i: m[15], f: m[16] });
    else if (m[17] !== undefined) {
      const ord = s[TOKEN_RE.lastIndex] === ORD;
      if (ord) TOKEN_RE.lastIndex++;
      out.push(ord ? { k: "num", v: +m[17], raw: m[17], ord } : { k: "num", v: +m[17], raw: m[17] });
    }
    else if (m[18] !== undefined) {
      const w = m[18];
      if (isWord(w) || (w === "t" && out[out.length - 1]?.k === "iso")) out.push({ k: "word", w });
      else {
        const parts = segment(w);
        if (!parts) fail(`unknown word ‘${w}’`);
        for (const p of parts as string[]) out.push({ k: "word", w: p });
      }
    } else if (m[19] !== undefined) continue;
    else if (m[20] === ORD) fail("not a day of the month");
    else fail(m[20] === "-" || m[20] === "+" ? `stray ‘${m[20]}’` : `unknown character ‘${m[20]}’`);
  }
  return out;
}

/** Marks an ordinal ("15th") through lexing; never typed (control characters are stripped first). */
const ORD = "\u0001";

function normalize(input: string): string {
  return input
    .replace(/[\u0000-\u001f]/g, " ")
    .toLowerCase()
    .replace(/\b([ap])\.\s?m\b\.?/g, "$1m")
    .replace(/([a-z])\./g, "$1") // "mon." "dec."
    .replace(/(\d)(?:st|nd|rd|th)\b/g, `$1${ORD}`)
    .replace(/\bnew\s+york\b/g, "newyork")
    .replace(/\bhong\s+kong\b/g, "hongkong")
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
  | { k: "nextmonth" }
  | { k: "weekend"; mod: "this" | "next" | null }
  | { k: "date"; y?: number; mo: number; d: number; dow?: number; monthFirst?: boolean }
  /** An ordinal with no month ("the 15th"): the next 15th. */
  | { k: "dom"; d: number; dow?: number };

/** Minutes after midnight: one exact value, or bare-hour candidates (h and h+12). */
type Time = { k: "exact"; min: number; word?: boolean } | { k: "bare"; cands: number[] };

/** Hours a part of day may qualify ("tom eve 8" = 20:00): [from, to) in minutes. */
const PART_RANGE: Record<Part, [number, number]> = {
  morning: [4 * 60, 12 * 60],
  afternoon: [12 * 60, 18 * 60],
  evening: [16 * 60, 24 * 60],
  night: [18 * 60, 24 * 60],
};

interface Slots {
  dur: { min: number; day: number; month: number; sub: boolean; cal: boolean } | null;
  day: Day | null;
  time: Time | null;
  later: boolean;
  mod: "this" | "next" | null;
  zone: (ZoneWord & { typed: string }) | null;
  /** A part of day ("eve", "tonight"): the time, or which half of a bare hour. */
  part: { kind: Part; tonight: boolean } | null;
}

const isMeridiem = (t: Tok | undefined): boolean => !!t && t.k === "word" && MERIDIEM.has(t.w);
const isPm = (t: Tok | undefined): boolean => !!t && t.k === "word" && t.w[0] === "p";
const unitOf = (t: Tok | undefined): Unit | undefined => (t && t.k === "word" ? UNITS[t.w] : undefined);

/** Hour 1..12 plus am/pm to minutes after midnight. */
function meridiemMinutes(h: number, m: number, pm: boolean): number {
  if (h < 1 || h > 12 || m < 0 || m > 59) fail("not a time");
  return ((h % 12) + (pm ? 12 : 0)) * 60 + m;
}

/** An hour typed without am/pm. `zeroLed` ("09", "09:30") or 0 or 13+ is 24-hour. */
function bareTime(h: number, m: number, zeroLed: boolean): Time {
  if (m > 59) fail("not a time");
  if (h > 23) fail("not an hour");
  if (zeroLed || h === 0 || h > 12) return { k: "exact", min: h * 60 + m };
  if (h === 12) return { k: "bare", cands: [m, 12 * 60 + m] };
  return { k: "bare", cands: [h * 60 + m, (h + 12) * 60 + m] };
}

function plausible(mo: number, d: number): boolean {
  return mo >= 1 && mo <= 12 && d >= 1 && d <= MAX_DAYS_IN_MONTH[mo - 1];
}

/** A 4-digit number in a year position: this year to 2099 (earlier is HHMM, "12 dec 2015" = 20:15). */
const yearTok = (t: Tok | undefined, yearNow: number): number | undefined =>
  t && t.k === "num" && !t.ord && t.raw.length === 4 && t.v >= yearNow && t.v <= 2099 ? t.v : undefined;

const isMonth = (t: Tok | undefined): boolean => !!t && t.k === "word" && t.w in MONTHS;

function fill(toks: Tok[], o: ResolvedOptions, yearNow: number): Slots {
  const s: Slots = { dur: null, day: null, time: null, later: false, mod: null, zone: null, part: null };
  let lastUnit = null as Unit | null;

  const addDur = (n: number, u: Unit) => {
    if (!s.dur) s.dur = { min: 0, day: 0, month: 0, sub: false, cal: false };
    if (u === "min") { s.dur.min += n; s.dur.sub = true; }
    else if (u === "hour") { s.dur.min += n * 60; s.dur.sub = true; }
    else if (u === "day") { s.dur.day += n; s.dur.cal = true; }
    else if (u === "week") { s.dur.day += n * 7; s.dur.cal = true; }
    else { s.dur.month += n; s.dur.cal = true; }
    lastUnit = u;
  };
  const setTime = (t: Time) => {
    if (s.time) {
      // "12 noon", "12 midnight": the word settles a bare 12.
      const merge = (x: Time, y: Time): Time | null =>
        x.k === "bare" && y.k === "exact" && y.word && x.cands.includes(y.min) ? y : null;
      const m = merge(s.time, t) ?? merge(t, s.time);
      if (!m) fail("two times");
      s.time = m;
      return;
    }
    s.time = t;
  };
  const setPart = (kind: Part, tonight: boolean) => {
    if (s.part) fail("two times");
    s.part = { kind, tonight };
  };
  const setDay = (d: Day) => {
    if (!s.day) { s.day = d; return; }
    // "thu dec 24", "sat the 5th": a plain weekday next to a date is a consistency check.
    if ((d.k === "date" || d.k === "dom") && s.day.k === "weekday" && !s.day.mod && !s.day.nextWeek) { s.day = { ...d, dow: s.day.wd }; return; }
    if (d.k === "weekday" && !d.mod && !d.nextWeek && (s.day.k === "date" || s.day.k === "dom") && s.day.dow === undefined) { s.day = { ...s.day, dow: d.wd }; return; }
    fail("two days");
  };
  const setZone = (z: ZoneWord, typed: string) => {
    if (s.zone) fail("two zones");
    s.zone = { ...z, typed };
  };
  const setNumericDate = (a: number, b: number, c: string | undefined) => {
    let y: number | undefined;
    if (c !== undefined) {
      if (c.length === 3) fail("no such date");
      y = c.length === 2 ? 2000 + Number(c) : Number(c);
    }
    const dmy: [number, number] = [b, a]; // [month, day]
    const mdy: [number, number] = [a, b];
    const [first, second] = o.dateOrder === "dmy" ? [dmy, mdy] : [mdy, dmy];
    if (plausible(first[0], first[1])) return setDay({ k: "date", y, mo: first[0] - 1, d: first[1] });
    if (plausible(second[0], second[1])) return setDay({ k: "date", y, mo: second[0] - 1, d: second[1], monthFirst: o.dateOrder === "dmy" });
    fail("no such date");
  };

  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    const next = toks[i + 1];
    switch (t.k) {
      case "iso": {
        if (!plausible(t.mo, t.d)) fail("no such date");
        setDay({ k: "date", y: t.y, mo: t.mo - 1, d: t.d });
        if (next && next.k === "word" && next.w === "t") i++;
        break;
      }
      case "nd":
        setNumericDate(t.a, t.b, t.c);
        break;
      case "off": {
        if (t.min < -12 * 60 || t.min > 14 * 60) fail("offset out of range");
        setZone({ id: fixedZone(t.min) }, offsetLabel(t.min));
        break;
      }
      case "clock": {
        if (isMeridiem(next)) { setTime({ k: "exact", min: meridiemMinutes(t.h, t.m, isPm(next)) }); i++; }
        else setTime(bareTime(t.h, t.m, /^0\d:/.test(t.raw)));
        break;
      }
      case "dec": {
        const u = unitOf(next);
        if (u === "hour") {
          addDur(Math.round(Number(`${t.i}.${t.f}`) * 60), "min");
          i++;
        } else if (t.f.length === 2 && t.i.length <= 2) {
          if (isMeridiem(next)) { setTime({ k: "exact", min: meridiemMinutes(Number(t.i), Number(t.f), isPm(next)) }); i++; }
          else setTime(bareTime(Number(t.i), Number(t.f), t.i.length === 2 && t.i[0] === "0"));
        } else fail("not a time");
        break;
      }
      case "num": {
        const u = unitOf(next);
        if (t.ord && !isMonth(next)) {
          // "the 15th", "sat the 5th": a day of the month, never a clock hour.
          if (t.raw.length > 2 || t.v < 1 || t.v > 31) fail("no such date");
          if (isMeridiem(next) || u) fail("not a time");
          setDay({ k: "dom", d: t.v });
          break;
        }
        if (isMeridiem(next)) {
          if (t.raw.length >= 3 && t.raw.length <= 4) setTime({ k: "exact", min: meridiemMinutes(Math.floor(t.v / 100), t.v % 100, isPm(next)) });
          else if (t.raw.length <= 2) setTime({ k: "exact", min: meridiemMinutes(t.v, 0, isPm(next)) });
          else fail("not a time");
          i++;
        } else if (u) {
          addDur(t.v, u);
          i++;
        } else if (next && next.k === "word" && next.w in MONTHS) {
          // "24 dec" [2027]
          if (t.raw.length > 2 || !plausible(MONTHS[next.w] + 1, t.v)) fail("no such date");
          const y = yearTok(toks[i + 2], yearNow);
          setDay({ k: "date", y, mo: MONTHS[next.w], d: t.v });
          i += y !== undefined ? 2 : 1;
        } else if (lastUnit === "hour" && s.dur && !s.time && t.v < 60 && !next) {
          addDur(t.v, "min"); // "1h30"
        } else if (t.raw.length === 4) {
          const h = Math.floor(t.v / 100);
          const m = t.v % 100;
          if (h > 23 || m > 59) fail("not a time");
          setTime({ k: "exact", min: h * 60 + m });
        } else if (t.raw.length === 3) {
          setTime(bareTime(Math.floor(t.v / 100), t.v % 100, false));
        } else if (t.raw.length <= 2) {
          setTime(bareTime(t.v, 0, t.raw.length === 2 && t.raw[0] === "0"));
        } else fail("not a time");
        break;
      }
      case "word": {
        const w = t.w;
        const prev = toks[i - 1];
        if (FILLER.has(w)) break;
        if (w === "time") {
          if (prev && ((prev.k === "word" && prev.w in ZONES) || prev.k === "off")) break;
          fail("unknown word ‘time’");
        }
        if (w === "a" || w === "an") {
          const u = unitOf(next);
          if (!u) fail(`unknown word ‘${w}’`);
          addDur(1, u as Unit);
          i++;
        } else if (w === "half") {
          let j = i + 1;
          const art = toks[j];
          if (art && art.k === "word" && (art.w === "an" || art.w === "a")) j++;
          if (unitOf(toks[j]) !== "hour") fail("unknown word ‘half’");
          addDur(30, "min");
          i = j;
        } else if (TODAY.has(w)) {
          setDay({ k: "today" });
        } else if (TOMORROW.has(w)) {
          setDay({ k: "tomorrow" });
        } else if (w === "tonight" || w === "tonite") {
          setDay({ k: "today" });
          setPart("night", true);
        } else if (w === "later") {
          if (s.later) fail("two times");
          s.later = true;
          if (next && next.k === "word" && TODAY.has(next.w)) i++;
        } else if (w === "this" || w === "next") {
          if (s.mod) fail("incomplete");
          s.mod = w;
        } else if (w === "week" && s.mod) {
          const mod = s.mod;
          s.mod = null;
          if (mod !== "next") fail("unsupported: ‘this week’");
          if (!s.day) s.day = { k: "nextweek" };
          else if (s.day.k === "weekday" && !s.day.mod && !s.day.nextWeek) s.day = { ...s.day, nextWeek: true };
          else fail("two days");
        } else if (w === "month" && s.mod) {
          const mod = s.mod;
          s.mod = null;
          if (mod !== "next") fail("unsupported: ‘this month’");
          setDay({ k: "nextmonth" });
        } else if (w === "year") {
          fail("unsupported: years");
        } else if (w === "weekend" || w === "weekends") {
          const mod = s.mod;
          s.mod = null;
          setDay({ k: "weekend", mod });
        } else if (w in WEEKDAYS) {
          const mod = s.mod;
          s.mod = null;
          const wd = WEEKDAYS[w];
          if (s.day && s.day.k === "nextweek" && !mod) s.day = { k: "weekday", wd, mod: null, nextWeek: true };
          else setDay({ k: "weekday", wd, mod, nextWeek: false });
        } else if (w in PARTS) {
          if (s.mod === "next") fail("incomplete");
          if (s.mod === "this") {
            setDay({ k: "today" });
            s.mod = null;
          }
          setPart(PARTS[w], false);
        } else if (w === "noon") {
          setTime({ k: "exact", min: 12 * 60, word: true });
        } else if (w === "midnight") {
          setTime({ k: "exact", min: 0, word: true });
        } else if (w in MONTHS) {
          // "dec 24" [2027]; a number followed by am/pm or a unit is a time or duration, not a day.
          const dn = next && next.k === "num" && next.raw.length <= 2 ? next : null;
          const after = toks[i + 2];
          if (!dn || isMeridiem(after) || unitOf(after)) fail("incomplete date");
          const day = (dn as Extract<Tok, { k: "num" }>).v;
          if (!plausible(MONTHS[w] + 1, day)) fail("no such date");
          const y = yearTok(after, yearNow);
          setDay({ k: "date", y, mo: MONTHS[w], d: day });
          i += y !== undefined ? 2 : 1;
        } else if (w in ZONES) {
          // "utc +8", "gmt -5": the offset that follows is the zone.
          if ((w === "utc" || w === "gmt") && next && next.k === "off") break;
          setZone(ZONES[w], w);
        } else fail(`unknown word ‘${w}’`);
        break;
      }
    }
  }
  if (s.mod) fail("incomplete");
  if (s.part) {
    // A part of day alone is its time; with a clock time it picks the half of a bare hour
    // ("tonight 10" = 22:00, "tom morning 8" = 08:00) or must agree with it.
    const p = s.part;
    const [lo, hi] = PART_RANGE[p.kind];
    const inR = (m: number) => m >= lo && m < hi;
    const t = s.time;
    if (!t) s.time = { k: "exact", min: o[p.kind] };
    else if (t.k === "bare") {
      const c = t.cands.find(inR);
      if (c === undefined) fail(`${hhmm(t.cands[0])} is not in the ${p.kind}`);
      s.time = { k: "exact", min: c as number };
    } else if (t.min === 0 && p.tonight) {
      s.day = { k: "tomorrow" }; // "midnight tonight": the coming midnight
    } else if (!inR(t.min)) fail(`${hhmm(t.min)} is not in the ${p.kind}`);
  }
  if (!s.dur && !s.day && !s.time && !s.later && !s.zone) fail("incomplete");
  return s;
}

// ---------------------------------------------------------------------------
// Resolution

interface Ctx {
  o: ResolvedOptions;
  H: ZoneId;
  Z: ZoneId;
  nowMs: number;
  today: number;
  flags: string[];
  /** Name of the zone for messages: " SGT" or "". */
  zname: string;
}

const inWork = (min: number, o: ResolvedOptions) => min >= o.workStart && min <= o.workEnd;

/** Instant for (day, min) in the target zone, noting a DST gap or overlap. */
function at(c: Ctx, dn: number, min: number): number {
  const r = atDay(c.Z, dn, min);
  if (r.gap) {
    const cd = fromDayNum(dn);
    c.flags.push(`${hhmm(min)} does not exist on ${WEEKDAY_NAMES[cd.dow].slice(0, 3)} ${formatDayMonth(dn)} in ${zoneCity(c.Z)}: moved to ${hhmm(wallOf(c.Z, r.ms).min)} ${zoneAbbr(c.Z, r.ms)}`);
  } else if (r.overlap) {
    c.flags.push(`${hhmm(min)} happens twice that night in ${zoneCity(c.Z)}: the first (${zoneAbbr(c.Z, r.ms)})`);
  }
  return r.ms;
}

/** The clock time on a named day that is not today: exact, or the earliest preferred bare candidate. */
function dayMinute(c: Ctx, t: Time | null, fallback: number): number {
  if (!t) return fallback;
  if (t.k === "exact") return t.min;
  const pref = t.cands.filter((m) => inWork(m, c.o)).sort((a, b) => a - b);
  if (pref.length) return pref[0];
  c.flags.push(`${hhmm(t.cands[0])} is outside ${hhmm(c.o.workStart)}–${hhmm(c.o.workEnd)}`);
  return t.cands[0];
}

/** "15:00 today has passed", "17:00 SGT today (14:45 here) has passed". */
function passed(c: Ctx, min: number, ms: number): string {
  if (c.Z === c.H) return `${hhmm(min)} today has passed`;
  return `${hhmm(min)}${c.zname} today (${hhmm(wallOf(c.H, ms).min)} here) has passed`;
}

function resolveToday(c: Ctx, t: Time): number {
  if (t.k === "exact") {
    const ms = atDay(c.Z, c.today, t.min).ms;
    if (ms <= c.nowMs) fail(passed(c, t.min, ms));
    return at(c, c.today, t.min);
  }
  const sorted = [...t.cands].sort((a, b) => a - b);
  const future = sorted.filter((m) => atDay(c.Z, c.today, m).ms > c.nowMs);
  const pref = future.filter((m) => inWork(m, c.o));
  if (pref.length) return at(c, c.today, pref[0]);
  if (future.length) {
    c.flags.push(`${hhmm(future[0])}: ${hhmm(sorted[0])} has passed; ${hhmm(future[0])} is outside ${hhmm(c.o.workStart)}–${hhmm(c.o.workEnd)}`);
    return at(c, c.today, future[0]);
  }
  fail(`${sorted.map(hhmm).join(" and ")}${c.zname} today have passed`);
  return 0;
}

/** A time with no day: its next occurrence in the target zone (earliest future preferred candidate). */
function resolveNext(c: Ctx, t: Time): number {
  const zw = wallOf(c.Z, c.nowMs);
  const zToday = dayNum(zw.y, zw.m, zw.d);
  const cands = t.k === "exact" ? [t.min] : t.cands.filter((m) => inWork(m, c.o));
  const pool = cands.length ? cands : (t as Extract<Time, { k: "bare" }>).cands;
  let best: { dn: number; min: number; ms: number } | null = null;
  for (let dn = zToday; dn <= zToday + 2; dn++) {
    for (const min of pool) {
      const ms = atDay(c.Z, dn, min).ms;
      if (ms > c.nowMs && (!best || ms < best.ms)) best = { dn, min, ms };
    }
    if (best) break;
  }
  if (!best) fail("that time has passed");
  const b = best as { dn: number; min: number };
  if (!cands.length) c.flags.push(`${hhmm(b.min)} is outside ${hhmm(c.o.workStart)}–${hhmm(c.o.workEnd)}`);
  return at(c, b.dn, b.min);
}

/**
 * A named day (date, day of month, weekday) at `t`. When that day is today a bare hour
 * follows the explicit-today rule ("4 dec 8" at 15:30 = 20:00); a time gone fails.
 */
function onDay(c: Ctx, dn: number, t: Time | null, fallback: number): number {
  if (dn === c.today && t && t.k === "bare") return resolveToday(c, t);
  const min = dayMinute(c, t, fallback);
  const ms = atDay(c.Z, dn, min).ms;
  if (ms <= c.nowMs) fail(dn === c.today ? `${formatDayMonth(dn)} ${hhmm(min)} has passed` : "in the past");
  return at(c, dn, min);
}

function checkDow(dn: number, dow: number | undefined) {
  if (dow === undefined) return;
  const cd = fromDayNum(dn);
  if (cd.dow !== dow) fail(`${formatDayMonth(dn)} ${cd.y} is a ${WEEKDAY_NAMES[cd.dow]}`);
}

/** "the 15th": the next 15th whose time is still ahead (today's, if so), flagged with its date. */
function resolveDom(c: Ctx, day: Extract<Day, { k: "dom" }>, t: Time | null): number {
  const cd = fromDayNum(c.today);
  for (let k = 0; k <= 12; k++) {
    const y = cd.y + Math.floor((cd.m + k) / 12);
    const m = (cd.m + k) % 12;
    if (new Date(Date.UTC(y, m + 1, 0)).getUTCDate() < day.d) continue;
    const dn = dayNum(y, m, day.d);
    if (dn < c.today) continue;
    checkDow(dn, day.dow);
    const ms = onDay(c, dn, t, c.o.morning);
    c.flags.push(`the ${day.d}${ordSuffix(day.d)} = ${WEEKDAY_NAMES[fromDayNum(dn).dow].slice(0, 3)} ${formatDayMonth(dn)}${y !== cd.y ? ` ${y}` : ""}`);
    return ms;
  }
  fail("no such date");
  return 0;
}

const ordSuffix = (d: number) => (d % 10 === 1 && d !== 11 ? "st" : d % 10 === 2 && d !== 12 ? "nd" : d % 10 === 3 && d !== 13 ? "rd" : "th");

function resolveDate(c: Ctx, day: Extract<Day, { k: "date" }>, t: Time | null): number {
  const homeYear = fromDayNum(c.today).y;
  const valid = (y: number) => {
    const dt = new Date(Date.UTC(y, day.mo, day.d));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === day.mo && dt.getUTCDate() === day.d;
  };
  if (day.monthFirst) c.flags.push(`read month first: ${formatDayMonth(dayNum(2000, day.mo, day.d))}`);
  if (day.y !== undefined) {
    if (!valid(day.y)) fail("no such date");
    const dn = dayNum(day.y, day.mo, day.d);
    checkDow(dn, day.dow);
    if (dn < c.today) fail("in the past");
    return onDay(c, dn, t, c.o.morning);
  }
  for (let y = homeYear; y <= homeYear + 8; y++) {
    if (!valid(y)) continue;
    const dn = dayNum(y, day.mo, day.d);
    if (dn < c.today) continue;
    // Today's date with the time already gone fails in onDay: never pushed a year.
    checkDow(dn, day.dow);
    const ms = onDay(c, dn, t, c.o.morning);
    if (y !== homeYear) c.flags.push(valid(homeYear) ? `${y}: ${formatDayMonth(dn)} has passed this year` : `next ${formatDayMonth(dn)} is in ${y}`);
    return ms;
  }
  fail("no such date");
  return 0;
}

function resolve(s: Slots, now: Date, o: ResolvedOptions, flags: string[]): number {
  const H = o.homeZone;
  const Z = s.zone ? s.zone.id : H;
  const nowMs = now.getTime();
  const c: Ctx = { o, H, Z, nowMs, today: dayIn(H, nowMs), flags, zname: s.zone ? ` ${s.zone.abbr ?? zoneAbbr(Z, nowMs)}` : "" };

  if (s.later || (s.day?.k === "today" && !s.time && !s.dur)) {
    if (s.zone) fail(s.later ? "‘later’ takes no zone" : "add a time");
    if (s.dur || s.time || (s.day && s.day.k !== "today") || (s.later && s.day && s.day.k !== "today")) fail("‘later’ takes no day or time");
    return laterAt(now, o).at.getTime();
  }

  if (s.dur) {
    const { min, day, month, sub, cal } = s.dur;
    if (s.day) fail("a duration takes no day");
    if (min === 0 && day === 0 && month === 0) fail("zero duration");
    // Bounded before any date math: "9999999999h" is refused, not overflowed.
    if (!Number.isFinite(min + day + month) || min > o.maxDays * 1440 || day > o.maxDays || month > Math.ceil(o.maxDays / 28)) {
      fail("more than 5 years ahead");
    }
    if (sub && !cal) {
      if (s.time) fail("hours/minutes cannot take a clock time");
      if (s.zone) fail("a duration in hours takes no zone");
      return Math.floor(nowMs / MINUTE_MS) * MINUTE_MS + min * MINUTE_MS;
    }
    if (sub && (s.time || s.zone)) fail("hours/minutes cannot take a clock time");
    const nw = wallOf(H, nowMs);
    const dn = addMonthsDay(c.today, month) + day;
    if (!Number.isFinite(dn) || dn - c.today > o.maxDays) fail("more than 5 years ahead");
    if (!s.time) {
      if (s.zone) fail(`add a time for ${s.zone.typed.toUpperCase()}`);
      // In the home zone; a wall time moved by DST or met twice is flagged like any other.
      return at(c, dn, nw.min) + min * MINUTE_MS;
    }
    return at(c, dn, dayMinute(c, s.time, o.morning));
  }

  if (!s.day) {
    if (!s.time) fail(s.zone ? "add a time" : "incomplete");
    return resolveNext(c, s.time as Time);
  }

  const day = s.day;
  const nowDow = fromDayNum(c.today).dow;
  switch (day.k) {
    case "today":
      return resolveToday(c, s.time as Time);
    case "tomorrow": {
      if (wallOf(H, nowMs).min < 4 * 60) flags.push(`tomorrow is ${WEEKDAY_NAMES[fromDayNum(c.today + 1).dow]}; for today, type td`);
      return at(c, c.today + 1, dayMinute(c, s.time, o.morning));
    }
    case "nextweek":
      return at(c, c.today + daysToNextWeekStart(nowDow, o.weekStart), dayMinute(c, s.time, o.morning));
    case "nextmonth": {
      const cd = fromDayNum(c.today);
      return at(c, dayNum(cd.y, cd.m + 1, 1), dayMinute(c, s.time, o.morning));
    }
    case "weekday": {
      if (day.nextWeek) {
        const offset = (day.wd - o.weekStart + 7) % 7;
        return at(c, c.today + daysToNextWeekStart(nowDow, o.weekStart) + offset, dayMinute(c, s.time, o.morning));
      }
      let delta = (day.wd - nowDow + 7) % 7;
      if (day.mod === "next" && delta === 0) delta = 7;
      const t = s.time;
      if (delta === 0 && t && t.k === "bare") {
        // Today is that weekday: today if a preferred reading of the hour is still ahead ("fri 8" = 20:00).
        const ahead = [...t.cands].sort((a, b) => a - b).filter((m) => inWork(m, o) && atDay(Z, c.today, m).ms > nowMs);
        if (ahead.length) return at(c, c.today, ahead[0]);
        delta = 7;
      }
      const min = dayMinute(c, t, o.morning);
      if (atDay(Z, c.today + delta, min).ms <= nowMs) delta += 7;
      if (day.mod === "next") flags.push(`next ${WEEKDAY_NAMES[day.wd]} = the first after today`);
      return at(c, c.today + delta, min);
    }
    case "weekend": {
      const min = dayMinute(c, s.time, o.weekendTime);
      let delta = (o.weekendDay - nowDow + 7) % 7;
      if (day.mod === "next") {
        // During a weekend (its first or second day) "next weekend" is the coming one;
        // on a weekday it is the one after this week's.
        const inWeekend = nowDow === o.weekendDay || nowDow === (o.weekendDay + 1) % 7;
        if (inWeekend) delta = delta === 0 ? 7 : delta;
        else delta += 7;
        return at(c, c.today + delta, min);
      }
      if (atDay(Z, c.today + delta, min).ms <= nowMs) delta += 7;
      return at(c, c.today + delta, min);
    }
    case "date":
      return resolveDate(c, day, s.time);
    case "dom":
      return resolveDom(c, day, s.time);
  }
}

function relWord(diff: number): string {
  if (diff === 0) return "today";
  if (diff === 1) return "tomorrow";
  if (diff < 14) return `in ${diff} days`;
  if (diff < 62) return `in ${Math.round(diff / 7)} weeks`;
  if (diff < 730) return `in ${Math.round(diff / 30.44)} months`;
  return `in ${Math.round(diff / 365.25)} years`;
}

/**
 * Parse a typed time. Returns the earliest matching future instant with its
 * preview and flags, or `{ error }` saying why the text was not read.
 */
export function parseWhen(input: string, now: Date, opts?: WhenOptions): WhenResult {
  if (typeof input !== "string" || !(now instanceof Date) || Number.isNaN(now.getTime())) return { error: "no input" };
  const text = normalize(input);
  if (!text) return { error: "empty" };
  if (text.length > 80) return { error: "too long" };
  try {
    return parseText(text, now, resolveOptions(opts));
  } catch (e) {
    // Never throws: a ParseError says why; anything else (an instant out of range) is "not a time".
    if (e instanceof ParseError) return { error: e.reason };
    return { error: "not a time" };
  }
}

function parseText(text: string, now: Date, o: ResolvedOptions): WhenResult {
  const flags: string[] = [];
  const all = lex(text);
  if (all.length > 12) return { error: "too long" };
  const toks = all.filter((t) => !(t.k === "word" && FILLER.has(t.w)));
  if (toks.length === 0) return { error: "incomplete" };
  const slots = fill(toks, o, fromDayNum(dayIn(o.homeZone, now.getTime())).y);
  let ms = resolve(slots, now, o, flags);
  const nowMs = now.getTime();
  if (!Number.isFinite(ms)) return { error: "not a time" };
  ms = Math.floor(ms / MINUTE_MS) * MINUTE_MS;
  if (ms <= nowMs) return { error: "that time has passed" };
  const H = o.homeZone;
  const today = dayIn(H, nowMs);
  const dn = dayIn(H, ms);
  if (dn - today > o.maxDays) return { error: "more than 5 years ahead" };

  const yearNow = fromDayNum(today).y;
  const home = formatWall(H, ms, yearNow);
  const atD = new Date(ms);
  const base = { at: atD, label: formatWhen(atD, now), home, flags };
  const z = slots.zone;
  // The home zone is not the Mac's (Settings → Your time zone while travelling): the chip,
  // toasts and rows show the Mac's time, so the preview names both.
  const mac = offsetAt(o.systemZone, ms) !== offsetAt(H, ms) ? o.systemZone : null;
  const onMac = (s: string) => {
    if (!mac) return s;
    const mw = wallOf(mac, ms);
    const same = dayNum(mw.y, mw.m, mw.d) === dn;
    return `${s} · ${same ? hhmm(mw.min) : formatWall(mac, ms, yearNow)} on this Mac`;
  };
  if (!z) return { ...base, preview: onMac(`${mac ? `${home} ${zoneAbbr(H, ms)}` : home} · ${relWord(dn - today)}`) };

  const abbr = z.abbr ?? zoneAbbr(z.id, ms);
  if (z.dst !== undefined && z.region && isDst(z.id, ms) !== z.dst) {
    flags.unshift(`typed ${z.typed.toUpperCase()}; ${z.region} is on ${abbr} that day`);
  }
  if (z.note) flags.push(z.note);
  const wall = formatWall(z.id, ms, yearNow);
  const zone = { iana: z.id, abbr, wall };
  if (offsetAt(z.id, ms) === offsetAt(H, ms)) return { ...base, zone, preview: `${wall} ${abbr} · ${relWord(dn - today)}` };
  const zw = wallOf(z.id, ms);
  const sameDay = dayNum(zw.y, zw.m, zw.d) === dn;
  const homeShort = sameDay ? hhmm(wallOf(H, ms).min) : home;
  return { ...base, zone, preview: `${wall} ${abbr} · ${homeShort} your time (${zoneCity(H)})` };
}
