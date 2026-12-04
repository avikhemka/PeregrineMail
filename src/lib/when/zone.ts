// Time-zone arithmetic for the time picker, with no dependency: the IANA data
// ships with every JS engine (WKWebView, Chromium, Node/vitest) and is reached
// through Intl.DateTimeFormat#formatToParts.
//
// A zone is either an IANA name ("Asia/Singapore") or a fixed offset written
// "UTC+05:45" / "UTC-05:00" / "UTC" (handled here, never passed to Intl, so
// every engine agrees on it).
//
// Civil dates are plain {y, m, d} (m 0-based) with no zone attached; they are
// turned into instants with wallToUtc in a named zone.

export type ZoneId = string;

const FIXED_RE = /^UTC(?:([+-])(\d{2}):(\d{2}))?$/;

/** "UTC+05:45" for +345 minutes, "UTC" for 0. */
export function fixedZone(minutes: number): ZoneId {
  if (minutes === 0) return "UTC";
  const a = Math.abs(minutes);
  return `UTC${minutes < 0 ? "-" : "+"}${String(Math.floor(a / 60)).padStart(2, "0")}:${String(a % 60).padStart(2, "0")}`;
}

function fixedMinutes(zone: ZoneId): number | null {
  const m = FIXED_RE.exec(zone);
  if (!m) return null;
  if (!m[1]) return 0;
  const v = Number(m[2]) * 60 + Number(m[3]);
  return m[1] === "-" ? -v : v;
}

const fmts = new Map<string, Intl.DateTimeFormat>();
function fmt(zone: string): Intl.DateTimeFormat {
  let f = fmts.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    fmts.set(zone, f);
  }
  return f;
}

/** True when the engine knows this zone. */
export function validZone(zone: string): boolean {
  if (fixedMinutes(zone) !== null) return true;
  try {
    fmt(zone);
    return true;
  } catch {
    return false;
  }
}

/** The system zone, read on every call so a zone change (or TZ in tests) is seen. */
export function systemZone(): ZoneId {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

// Offsets by (zone, minute): one keystroke resolves the same few instants many times.
const offCache = new Map<string, number>();

/** Offset of `zone` from UTC at instant `utcMs`, in minutes (Kathmandu: 345). */
export function offsetAt(zone: ZoneId, utcMs: number): number {
  const fixed = fixedMinutes(zone);
  if (fixed !== null) return fixed;
  const ms = Math.floor(utcMs / 60_000) * 60_000; // offsets are whole minutes in every zone in use
  const key = `${zone}|${ms}`;
  const hit = offCache.get(key);
  if (hit !== undefined) return hit;
  const v = offsetUncached(zone, ms);
  if (offCache.size > 4096) offCache.clear();
  offCache.set(key, v);
  return v;
}

function offsetUncached(zone: ZoneId, ms: number): number {
  let y = 0, mo = 0, d = 0, h = 0, mi = 0, s = 0;
  for (const p of fmt(zone).formatToParts(ms)) {
    switch (p.type) {
      case "year": y = Number(p.value); break;
      case "month": mo = Number(p.value); break;
      case "day": d = Number(p.value); break;
      case "hour": h = Number(p.value); break;
      case "minute": mi = Number(p.value); break;
      case "second": s = Number(p.value); break;
    }
  }
  const asUtc = Date.UTC(y, mo - 1, d, h === 24 ? 0 : h, mi, s);
  return Math.round((asUtc - ms) / 60_000);
}

export interface Wall {
  y: number;
  /** 0-based. */
  m: number;
  d: number;
  /** Minutes after midnight. */
  min: number;
  /** 0 = Sunday. */
  dow: number;
}

/** The wall clock in `zone` at instant `utcMs` (seconds dropped). */
export function wallOf(zone: ZoneId, utcMs: number): Wall {
  const t = new Date(utcMs + offsetAt(zone, utcMs) * 60_000);
  return { y: t.getUTCFullYear(), m: t.getUTCMonth(), d: t.getUTCDate(), min: t.getUTCHours() * 60 + t.getUTCMinutes(), dow: t.getUTCDay() };
}

export interface WallToUtc {
  ms: number;
  /** The wall time did not exist (spring forward); `ms` is moved forward by the gap. */
  gap: boolean;
  /** The wall time happened twice (fall back); `ms` is the first. */
  overlap: boolean;
}

/** Wall time (y, m, d, min) in `zone` to an instant. Out-of-range d and min roll over. */
export function wallToUtc(zone: ZoneId, y: number, m: number, d: number, min: number): WallToUtc {
  const w = Date.UTC(y, m, d, 0, min);
  const fixed = fixedMinutes(zone);
  if (fixed !== null) return { ms: w - fixed * 60_000, gap: false, overlap: false };
  const before = offsetAt(zone, w - 86_400_000);
  const after = offsetAt(zone, w + 86_400_000);
  const hits: number[] = [];
  for (const o of before === after ? [before] : [before, after]) {
    const t = w - o * 60_000;
    if (offsetAt(zone, t) === o) hits.push(t);
  }
  if (hits.length === 0) {
    // Recheck with the offset at the wall time read as UTC (a change within the day).
    const o = offsetAt(zone, w);
    const t = w - o * 60_000;
    if (offsetAt(zone, t) === o) return { ms: t, gap: false, overlap: false };
    return { ms: w - before * 60_000, gap: true, overlap: false };
  }
  hits.sort((a, b) => a - b);
  return { ms: hits[0], gap: false, overlap: hits.length > 1 };
}

/** Civil day number (days since 1970-01-01) for (y, m, d); rolls over like Date.UTC. */
export function dayNum(y: number, m: number, d: number): number {
  return Math.floor(Date.UTC(y, m, d) / 86_400_000);
}

/** (y, m, d, dow) for a civil day number. */
export function fromDayNum(n: number): { y: number; m: number; d: number; dow: number } {
  const t = new Date(n * 86_400_000);
  return { y: t.getUTCFullYear(), m: t.getUTCMonth(), d: t.getUTCDate(), dow: t.getUTCDay() };
}

// ---------------------------------------------------------------------------
// Abbreviations. A fixed table, so the shown name does not depend on the ICU
// version or locale (en-US calls London "GMT+1", en-GB calls it "BST").

const ABBR: Record<string, [string, string?]> = {
  "America/New_York": ["EST", "EDT"],
  "America/Chicago": ["CST", "CDT"],
  "America/Denver": ["MST", "MDT"],
  "America/Los_Angeles": ["PST", "PDT"],
  "Europe/London": ["GMT", "BST"],
  "Europe/Berlin": ["CET", "CEST"],
  "Europe/Paris": ["CET", "CEST"],
  "Asia/Kolkata": ["IST"],
  "Asia/Calcutta": ["IST"],
  "Asia/Kathmandu": ["NPT"],
  "Asia/Katmandu": ["NPT"],
  "Asia/Dubai": ["GST"],
  "Asia/Riyadh": ["AST"],
  "Asia/Singapore": ["SGT"],
  "Asia/Hong_Kong": ["HKT"],
  "Asia/Tokyo": ["JST"],
  "Australia/Sydney": ["AEST", "AEDT"],
  UTC: ["UTC"],
  "Etc/UTC": ["UTC"],
};

/** True when `zone` is on daylight time at `utcMs` (its offset is above its smaller seasonal offset). */
export function isDst(zone: ZoneId, utcMs: number): boolean {
  if (fixedMinutes(zone) !== null) return false;
  const y = new Date(utcMs).getUTCFullYear();
  const std = Math.min(offsetAt(zone, Date.UTC(y, 0, 1)), offsetAt(zone, Date.UTC(y, 6, 1)));
  return offsetAt(zone, utcMs) > std;
}

/** "UTC+5:45", "UTC-5", "UTC". */
export function offsetLabel(minutes: number): string {
  if (minutes === 0) return "UTC";
  const a = Math.abs(minutes);
  const h = Math.floor(a / 60);
  const mm = a % 60;
  return `UTC${minutes < 0 ? "-" : "+"}${h}${mm ? `:${String(mm).padStart(2, "0")}` : ""}`;
}

/** Short name of `zone` at `utcMs`: "EST", "BST", "SGT", "UTC+5:45". */
export function zoneAbbr(zone: ZoneId, utcMs: number): string {
  const fixed = fixedMinutes(zone);
  if (fixed !== null) return offsetLabel(fixed);
  const a = ABBR[zone];
  if (a) return isDst(zone, utcMs) && a[1] ? a[1] : a[0];
  try {
    const p = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "short" }).formatToParts(utcMs);
    const n = p.find((x) => x.type === "timeZoneName")?.value;
    if (n && !/^GMT[+-]/.test(n)) return n;
  } catch {
    /* fall through */
  }
  return offsetLabel(offsetAt(zone, utcMs));
}

const CITY_ALIAS: Record<string, string> = { Katmandu: "Kathmandu", Calcutta: "Kolkata", Saigon: "Ho Chi Minh" };

/** "Asia/Kathmandu" -> "Kathmandu"; "UTC+05:45" -> "UTC+5:45". */
export function zoneCity(zone: ZoneId): string {
  const fixed = fixedMinutes(zone);
  if (fixed !== null) return offsetLabel(fixed);
  const last = zone.split("/").pop() ?? zone;
  const city = last.replace(/_/g, " ");
  return CITY_ALIAS[city] ?? city;
}
