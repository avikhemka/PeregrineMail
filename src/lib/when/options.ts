// Configurable defaults for the time picker parser (snooze SNZ-1, send later SND-2,
// remind SNZ-5). Times of day are "HH:MM" 24-hour strings so they can live in the
// settings store (Settings → Scheduling, keys `when.*`). Invalid values silently
// fall back to the default; nothing here throws.

import { systemZone, validZone, type ZoneId } from "./zone";

/** "HH:MM", 24-hour, local time. */
export type Clock = string;

export interface WhenOptions {
  /** Default time for "tomorrow", "mon", "next week", "dec 24" and "morning". Default "09:00". */
  morning?: Clock;
  /** Time for "afternoon" / "aft". Default "14:00". */
  afternoon?: Clock;
  /** Time for "evening" / "eve", and the evening stop of "later". Default "18:00". */
  evening?: Clock;
  /** Time for "night" and "tonight". Default "21:00". */
  night?: Clock;
  /**
   * Working hours used to read an hour typed without am/pm: of h and h+12 the one
   * inside workStart..workEnd (inclusive) is preferred. Default 07:00–20:00, so
   * 1–6 are PM, 9–11 AM, 12 noon, and 7 and 8 whichever comes next.
   */
  workStart?: Clock;
  workEnd?: Clock;
  /** Day of week for "weekend", 0 = Sunday .. 6 = Saturday. Default 6. */
  weekendDay?: number;
  /** Time for "weekend". Default "09:00". */
  weekendTime?: Clock;
  /** First day of the week, used by "next week". 0 = Sunday, 1 = Monday. Default 1. */
  weekStart?: number;
  /** "later" adds this many hours before rounding. Default 3. */
  laterHours?: number;
  /** "later" rounds up to a multiple of this many minutes (1..180). Default 15. */
  laterStepMinutes?: number;
  /** "later" past this time becomes tomorrow morning. Default "22:00". */
  laterLimit?: Clock;
  /**
   * Order for ambiguous numeric dates such as "5/6". Default "dmy" (day first;
   * the owner is in Nepal). A number above 12 always disambiguates.
   */
  dateOrder?: "dmy" | "mdy";
  /** The zone days are named in ("tom" is tomorrow here). Default: the system zone, read per call. */
  homeZone?: string;
  /** The Mac's zone (list rows, chips and toasts show times in it). Default: read per call; tests pin it. */
  systemZone?: string;
  /** Reject anything further out than this many days. Default 1827 (five years). */
  maxDays?: number;
}

export const DEFAULT_WHEN_OPTIONS: Readonly<Required<Omit<WhenOptions, "homeZone" | "systemZone">>> = {
  morning: "09:00",
  afternoon: "14:00",
  evening: "18:00",
  night: "21:00",
  workStart: "07:00",
  workEnd: "20:00",
  weekendDay: 6,
  weekendTime: "09:00",
  weekStart: 1,
  laterHours: 3,
  laterStepMinutes: 15,
  laterLimit: "22:00",
  dateOrder: "dmy",
  maxDays: 1827,
};

/** Options normalised for the parser. Times of day are minutes after midnight. */
export interface ResolvedOptions {
  morning: number;
  afternoon: number;
  evening: number;
  night: number;
  workStart: number;
  workEnd: number;
  weekendDay: number;
  weekendTime: number;
  weekStart: number;
  laterHours: number;
  laterStepMinutes: number;
  laterLimit: number;
  dateOrder: "dmy" | "mdy";
  homeZone: ZoneId;
  systemZone: ZoneId;
  maxDays: number;
}

/** "HH:MM" to minutes after midnight, or undefined if malformed. */
export function parseClock(s: unknown): number | undefined {
  if (typeof s !== "string") return undefined;
  const m = /^(\d{1,2}):(\d{2})$/.exec(s.trim());
  if (!m) return undefined;
  const h = Number(m[1]);
  const min = Number(m[2]);
  return h < 24 && min < 60 ? h * 60 + min : undefined;
}

function clock(v: unknown, fallback: Clock): number {
  return parseClock(v) ?? (parseClock(fallback) as number);
}

function intIn(v: unknown, lo: number, hi: number, fallback: number): number {
  return typeof v === "number" && Number.isInteger(v) && v >= lo && v <= hi ? v : fallback;
}

export function resolveOptions(o: WhenOptions = {}): ResolvedOptions {
  const d = DEFAULT_WHEN_OPTIONS;
  const hours = o.laterHours;
  const home = typeof o.homeZone === "string" && o.homeZone && validZone(o.homeZone) ? o.homeZone : systemZone();
  return {
    morning: clock(o.morning, d.morning),
    afternoon: clock(o.afternoon, d.afternoon),
    evening: clock(o.evening, d.evening),
    night: clock(o.night, d.night),
    workStart: clock(o.workStart, d.workStart),
    workEnd: clock(o.workEnd, d.workEnd),
    weekendDay: intIn(o.weekendDay, 0, 6, d.weekendDay),
    weekendTime: clock(o.weekendTime, d.weekendTime),
    weekStart: intIn(o.weekStart, 0, 6, d.weekStart),
    laterHours: typeof hours === "number" && Number.isFinite(hours) && hours >= 0 && hours <= 24 ? hours : d.laterHours,
    laterStepMinutes: intIn(o.laterStepMinutes, 1, 180, d.laterStepMinutes),
    laterLimit: clock(o.laterLimit, d.laterLimit),
    dateOrder: o.dateOrder === "mdy" ? "mdy" : "dmy",
    homeZone: home,
    systemZone: typeof o.systemZone === "string" && o.systemZone && validZone(o.systemZone) ? o.systemZone : systemZone(),
    maxDays: intIn(o.maxDays, 1, 36500, d.maxDays),
  };
}
