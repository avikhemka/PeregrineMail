// Local-calendar date math. Everything uses the Date local-zone getters and the
// local-time Date constructor, so the system zone (including DST) is respected.
// Nothing here caches the zone, so changing process.env.TZ in tests works.

import type { ResolvedOptions } from "./options";

export const MINUTE_MS = 60_000;

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * Local wall-clock time `min` minutes after local midnight on calendar day
 * (y, m, d). `m` is 0-based. Out-of-range d and m roll over. A time inside a
 * spring-forward gap lands after the gap; a repeated fall-back time resolves to
 * its first occurrence (this is what the Date constructor does).
 */
export function localAt(y: number, m: number, d: number, min: number): Date {
  return new Date(y, m, d, Math.floor(min / 60), min % 60, 0, 0);
}

export function minutesOfDay(d: Date): number {
  return d.getHours() * 60 + d.getMinutes();
}

/** Whole local calendar days since an arbitrary epoch, DST-safe. */
export function dayNumber(d: Date): number {
  return Math.round(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86_400_000);
}

export function truncMinute(d: Date): Date {
  const t = new Date(d.getTime());
  t.setSeconds(0, 0);
  return t;
}

/** Same wall-clock time, `n` calendar days later (23/25 h across DST). */
export function addCalendarDays(d: Date, n: number): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n, d.getHours(), d.getMinutes(), d.getSeconds(), d.getMilliseconds());
}

/** Same wall-clock time, `n` calendar months later, clamping the day (Jan 31 + 1 month = Feb 28). */
export function addCalendarMonths(d: Date, n: number): Date {
  const total = d.getMonth() + n;
  const y = d.getFullYear() + Math.floor(total / 12);
  const m = ((total % 12) + 12) % 12;
  const last = new Date(y, m + 1, 0).getDate();
  return new Date(y, m, Math.min(d.getDate(), last), d.getHours(), d.getMinutes(), d.getSeconds(), d.getMilliseconds());
}

/** True when (y, mo, d) is a real calendar date. Years below 1000 are rejected. */
export function validYMD(y: number, mo: number, d: number): boolean {
  if (y < 1000 || y > 9999) return false;
  const t = new Date(y, mo, d);
  return t.getFullYear() === y && t.getMonth() === mo && t.getDate() === d;
}

/** The first instant strictly after `now` whose local time of day is `min`. */
export function nextTimeOfDay(now: Date, min: number): Date {
  const c = localAt(now.getFullYear(), now.getMonth(), now.getDate(), min);
  return c.getTime() > now.getTime() ? c : localAt(now.getFullYear(), now.getMonth(), now.getDate() + 1, min);
}

/**
 * The first instant strictly after `now` that falls on weekday `wd` (0 = Sunday)
 * at local time of day `min`. With `skipToday`, today never counts, even if
 * `min` is still ahead.
 */
export function nextWeekday(now: Date, wd: number, min: number, skipToday: boolean): Date {
  const y = now.getFullYear();
  const m = now.getMonth();
  const d = now.getDate();
  let delta = (wd - now.getDay() + 7) % 7;
  if (skipToday && delta === 0) delta = 7;
  const c = localAt(y, m, d + delta, min);
  return c.getTime() > now.getTime() ? c : localAt(y, m, d + delta + 7, min);
}

/** Days from today to the next start of the week (1..7). Today is never the answer. */
export function daysToNextWeekStart(now: Date, weekStart: number): number {
  return ((weekStart - now.getDay() + 7) % 7) || 7;
}

export interface LaterToday {
  at: Date;
  /** True when it was too late in the day and the result is tomorrow morning. */
  rolled: boolean;
}

/**
 * "Later today": now plus laterTodayHours, rounded up to the next step on the
 * local clock (so +05:45 zones still land on :00 and :30 local). If that is
 * after the cutoff, or no longer today, it becomes tomorrow morning.
 */
export function laterToday(now: Date, o: ResolvedOptions): LaterToday {
  const t0 = new Date(now.getTime() + o.laterTodayHours * 3_600_000);
  const sec = minutesOfDay(t0) * 60 + t0.getSeconds() + t0.getMilliseconds() / 1000;
  const step = o.laterTodayStepMinutes * 60;
  const up = Math.ceil(sec / step) * step - sec;
  const t = new Date(t0.getTime() + Math.round(up * 1000));
  const sameDay = dayNumber(t) === dayNumber(now);
  if (!sameDay || minutesOfDay(t) > o.laterTodayCutoff) {
    return { at: localAt(now.getFullYear(), now.getMonth(), now.getDate() + 1, o.morning), rolled: true };
  }
  return { at: t, rolled: false };
}

const pad2 = (n: number) => (n < 10 ? `0${n}` : String(n));

/** "9:00 AM". Fixed en-US shape, no Intl, so output never varies by ICU version. */
export function formatTime(d: Date): string {
  const h = d.getHours();
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${pad2(d.getMinutes())} ${h < 12 ? "AM" : "PM"}`;
}

/**
 * Human label relative to `now`:
 *   same day            "Today 5:30 PM"
 *   next day            "Tomorrow 8:00 AM"
 *   2..6 days ahead     "Mon 9:00 AM"
 *   later this year     "Thu, Dec 24, 8:00 AM"
 *   other years / past  "Dec 24, 2027, 8:00 AM"
 */
export function formatWhen(at: Date, now: Date): string {
  const diff = dayNumber(at) - dayNumber(now);
  const time = formatTime(at);
  if (diff === 0) return `Today ${time}`;
  if (diff === 1) return `Tomorrow ${time}`;
  if (diff >= 2 && diff <= 6) return `${WEEKDAYS[at.getDay()]} ${time}`;
  const md = `${MONTHS[at.getMonth()]} ${at.getDate()}`;
  if (diff > 6 && at.getFullYear() === now.getFullYear()) return `${WEEKDAYS[at.getDay()]}, ${md}, ${time}`;
  return `${md}, ${at.getFullYear()}, ${time}`;
}
