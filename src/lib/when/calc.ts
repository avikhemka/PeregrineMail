// Calendar math for the time picker. Days are civil day numbers in the home zone
// (options.homeZone, default the system zone); instants come from wallToUtc, so
// DST in any zone is respected. formatWhen / formatTime keep the system zone:
// they label list rows elsewhere in the app.

import type { ResolvedOptions } from "./options";
import { dayNum, fromDayNum, wallOf, wallToUtc, type WallToUtc, type ZoneId } from "./zone";

export const MINUTE_MS = 60_000;

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Wall time `min` minutes after midnight on civil day `dn` in `zone`. */
export function atDay(zone: ZoneId, dn: number, min: number): WallToUtc {
  const c = fromDayNum(dn);
  return wallToUtc(zone, c.y, c.m, c.d, min);
}

/** Civil day number of `ms` in `zone`. */
export function dayIn(zone: ZoneId, ms: number): number {
  const w = wallOf(zone, ms);
  return dayNum(w.y, w.m, w.d);
}

/** Days from today to the next start of the week (1..7). Today is never the answer. */
export function daysToNextWeekStart(todayDow: number, weekStart: number): number {
  return ((weekStart - todayDow + 7) % 7) || 7;
}

/** Same wall date `months` later in the civil calendar, clamping the day (31 Jan + 1 = 28 Feb). */
export function addMonthsDay(dn: number, months: number): number {
  const c = fromDayNum(dn);
  const total = c.m + months;
  const y = c.y + Math.floor(total / 12);
  const m = ((total % 12) + 12) % 12;
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return dayNum(y, m, Math.min(c.d, last));
}

/** The first instant strictly after `nowMs` on weekday `wd` at `min` in `zone`, counting days in `home`. */
export function nextWeekdayMs(home: ZoneId, zone: ZoneId, nowMs: number, wd: number, min: number, skipToday: boolean): number {
  const today = dayIn(home, nowMs);
  const dow = fromDayNum(today).dow;
  let delta = (wd - dow + 7) % 7;
  if (skipToday && delta === 0) delta = 7;
  const c = atDay(zone, today + delta, min).ms;
  return c > nowMs ? c : atDay(zone, today + delta + 7, min).ms;
}

export interface Later {
  at: Date;
  /** True when it was too late in the day and the result is tomorrow morning. */
  rolled: boolean;
}

/**
 * "later": now + laterHours, rounded up to the next laterStepMinutes on the home
 * clock. The evening time wins when it is sooner and at least 60 min away. A
 * result before the morning time is raised to it (00:30 + 3 h is not useful).
 * Past laterLimit, or no longer today, it becomes tomorrow morning.
 */
export function laterAt(now: Date, o: ResolvedOptions): Later {
  const H = o.homeZone;
  const nowMs = now.getTime();
  const today = dayIn(H, nowMs);
  const t0 = nowMs + o.laterHours * 3_600_000;
  const w = wallOf(H, t0);
  const sec = w.min * 60 + (((t0 % 60_000) + 60_000) % 60_000) / 1000;
  const step = o.laterStepMinutes * 60;
  const upMin = Math.round(Math.ceil(sec / step - 1e-9) * step / 60);
  let at = atDay(H, dayNum(w.y, w.m, w.d), upMin).ms;
  const eve = atDay(H, today, o.evening).ms;
  if (eve - nowMs >= 60 * MINUTE_MS && eve < at) at = eve;
  const morning = atDay(H, today, o.morning).ms;
  if (at < morning) at = morning;
  const limit = atDay(H, today, o.laterLimit).ms;
  if (at > limit || dayIn(H, at) !== today) return { at: new Date(atDay(H, today + 1, o.morning).ms), rolled: true };
  return { at: new Date(at), rolled: false };
}

const pad2 = (n: number) => (n < 10 ? `0${n}` : String(n));

/** "Sat 5 Dec, 09:00" in `zone`; the year after the month when it is not `yearNow`. */
export function formatWall(zone: ZoneId, ms: number, yearNow: number): string {
  const w = wallOf(zone, ms);
  const yr = w.y !== yearNow ? ` ${w.y}` : "";
  return `${WEEKDAYS[w.dow]} ${w.d} ${MONTHS[w.m]}${yr}, ${hhmm(w.min)}`;
}

/** "09:05". */
export function hhmm(min: number): string {
  const m = ((min % 1440) + 1440) % 1440;
  return `${pad2(Math.floor(m / 60))}:${pad2(m % 60)}`;
}

/** "4 Dec". */
export function formatDayMonth(dn: number): string {
  const c = fromDayNum(dn);
  return `${c.d} ${MONTHS[c.m]}`;
}

export const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

// ---------------------------------------------------------------------------
// System-zone labels for list rows (unchanged since 0.2.8).

function localDayNumber(d: Date): number {
  return Math.round(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86_400_000);
}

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
  const diff = localDayNumber(at) - localDayNumber(now);
  const time = formatTime(at);
  if (diff === 0) return `Today ${time}`;
  if (diff === 1) return `Tomorrow ${time}`;
  if (diff >= 2 && diff <= 6) return `${WEEKDAYS[at.getDay()]} ${time}`;
  const md = `${MONTHS[at.getMonth()]} ${at.getDate()}`;
  if (diff > 6 && at.getFullYear() === now.getFullYear()) return `${WEEKDAYS[at.getDay()]}, ${md}, ${time}`;
  return `${md}, ${at.getFullYear()}, ${time}`;
}
