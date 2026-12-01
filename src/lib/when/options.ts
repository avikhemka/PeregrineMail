// Configurable defaults for the time picker parser (snooze SNZ-1, send later SND-2).
// Times of day are "HH:MM" 24-hour strings so they can live in a settings JSON file.
// Invalid values silently fall back to the default; nothing here throws.

/** "HH:MM", 24-hour, local time. */
export type Clock = string;

export interface WhenOptions {
  /** Default time for "tomorrow", "mon", "next week", "dec 24" and "morning". Default "08:00". */
  morning?: Clock;
  /** Time for the word "afternoon". Default "13:00". */
  afternoon?: Clock;
  /** Time for "evening" and "this evening". Default "18:00". */
  evening?: Clock;
  /** Time for "tonight" and "night". Default "20:00". */
  night?: Clock;
  /** Day of week for "weekend", 0 = Sunday .. 6 = Saturday. Default 6. */
  weekendDay?: number;
  /** Time for "weekend". Default "09:00". */
  weekendTime?: Clock;
  /** First day of the week, used by "next week". 0 = Sunday, 1 = Monday. Default 1. */
  weekStart?: number;
  /** "later today" adds this many hours before rounding. Default 3. */
  laterTodayHours?: number;
  /** "later today" rounds up to a multiple of this many minutes (1..180). Default 30. */
  laterTodayStepMinutes?: number;
  /** "later today" past this local time becomes tomorrow morning. Default "18:00". */
  laterTodayCutoff?: Clock;
  /**
   * Order for ambiguous numeric dates such as "5/6". Default "dmy" (day first;
   * the owner is in Nepal). A number above 12 always disambiguates: "12/24" is
   * Dec 24 and "24/12" is also Dec 24 under either setting.
   */
  dateOrder?: "dmy" | "mdy";
  /**
   * An hour typed without am/pm (the "8" in "tomorrow 8") from 1 up to this
   * value means PM; above it means AM. Default 6, so "5" is 5 PM and "8" is 8 AM.
   */
  bareHourPmMax?: number;
  /** Reject anything further out than this many days. Default 1827 (five years). */
  maxDays?: number;
}

export const DEFAULT_WHEN_OPTIONS: Readonly<Required<WhenOptions>> = {
  morning: "08:00",
  afternoon: "13:00",
  evening: "18:00",
  night: "20:00",
  weekendDay: 6,
  weekendTime: "09:00",
  weekStart: 1,
  laterTodayHours: 3,
  laterTodayStepMinutes: 30,
  laterTodayCutoff: "18:00",
  dateOrder: "dmy",
  bareHourPmMax: 6,
  maxDays: 1827,
};

/** Options normalised for the parser. Times of day are minutes after local midnight. */
export interface ResolvedOptions {
  morning: number;
  afternoon: number;
  evening: number;
  night: number;
  weekendDay: number;
  weekendTime: number;
  weekStart: number;
  laterTodayHours: number;
  laterTodayStepMinutes: number;
  laterTodayCutoff: number;
  dateOrder: "dmy" | "mdy";
  bareHourPmMax: number;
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
  const hours = o.laterTodayHours;
  return {
    morning: clock(o.morning, d.morning),
    afternoon: clock(o.afternoon, d.afternoon),
    evening: clock(o.evening, d.evening),
    night: clock(o.night, d.night),
    weekendDay: intIn(o.weekendDay, 0, 6, d.weekendDay),
    weekendTime: clock(o.weekendTime, d.weekendTime),
    weekStart: intIn(o.weekStart, 0, 6, d.weekStart),
    laterTodayHours:
      typeof hours === "number" && Number.isFinite(hours) && hours >= 0 && hours <= 24 ? hours : d.laterTodayHours,
    laterTodayStepMinutes: intIn(o.laterTodayStepMinutes, 1, 180, d.laterTodayStepMinutes),
    laterTodayCutoff: clock(o.laterTodayCutoff, d.laterTodayCutoff),
    dateOrder: o.dateOrder === "mdy" ? "mdy" : "dmy",
    bareHourPmMax: intIn(o.bareHourPmMax, 0, 11, d.bareHourPmMax),
    maxDays: intIn(o.maxDays, 1, 36500, d.maxDays),
  };
}
