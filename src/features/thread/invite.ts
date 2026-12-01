// READ-7: formatting for the read-only invitation card (pure; tested in thread.test.tsx).
// Times are shown in the local zone; when the invitation was written in another zone that zone's
// wall time is shown too. Unknown or invalid zones fall back to the written wall time.

import type { InvitePerson, InviteTime, InviteView } from "../../lib/api";

export interface FormatOpts {
  /** BCP 47 locale (default: the system's). */
  locale?: string;
  /** IANA zone to show times in (default: the system's). */
  zone?: string;
}

const validZone = (tz: string): boolean => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};

/** Offset (ms) of `tz` from UTC at instant `ms`. */
function zoneOffset(ms: number, tz: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(ms));
  const n = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  return Date.UTC(n("year"), n("month") - 1, n("day"), n("hour") % 24, n("minute"), n("second")) - Math.floor(ms / 1000) * 1000;
}

function wallParts(t: InviteTime): [number, number, number, number, number] | null {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(t.date);
  if (!d) return null;
  const tm = t.time ? /^(\d{2}):(\d{2})$/.exec(t.time) : null;
  return [Number(d[1]), Number(d[2]) - 1, Number(d[3]), tm ? Number(tm[1]) : 0, tm ? Number(tm[2]) : 0];
}

/** The instant of a timed InviteTime in ms, or null when it can't be placed. */
export function instantOf(t: InviteTime, opts: FormatOpts = {}): number | null {
  if (t.epoch !== null && t.epoch !== undefined) return t.epoch * 1000;
  const w = wallParts(t);
  if (!w || !t.time) return null;
  const guess = Date.UTC(...w);
  if (t.tzid) {
    if (!validZone(t.tzid)) return null;
    // Two passes settle the offset across a DST change.
    let ms = guess - zoneOffset(guess, t.tzid);
    ms = guess - zoneOffset(ms, t.tzid);
    return ms;
  }
  // Floating time: the same wall clock in the viewer's zone.
  if (opts.zone && validZone(opts.zone)) {
    let ms = guess - zoneOffset(guess, opts.zone);
    ms = guess - zoneOffset(ms, opts.zone);
    return ms;
  }
  return new Date(...w).getTime();
}

const dayFmt = (locale: string | undefined, zone: string | undefined) =>
  new Intl.DateTimeFormat(locale, { weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: zone });
const timeFmt = (locale: string | undefined, zone: string | undefined) =>
  new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit", timeZone: zone });
const dayKey = (ms: number, zone: string | undefined) =>
  new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit", timeZone: zone }).format(new Date(ms));

/** Friendly zone label: "New York", "UTC". */
export function zoneLabel(tz: string): string {
  if (/^(UTC|Etc\/UTC|GMT|Etc\/GMT)$/i.test(tz)) return "UTC";
  const last = tz.split("/").pop() ?? tz;
  return last.replace(/_/g, " ");
}

export interface When {
  /** Date line in the viewer's zone ("Thu, 3 Dec 2026"). */
  day: string;
  /** Time range in the viewer's zone ("14:00 – 15:00"); null for all-day. */
  time: string | null;
  /** The same time in the invitation's own zone when that differs ("08:00 – 09:00 New York"). */
  source: string | null;
  /** For the calendar tile: month (short) and day of month in the viewer's zone. */
  tile: { month: string; day: string };
}

/** When the event is, for the card; null when there is no usable start. Never throws: a value
 *  `Intl` rejects must not take the conversation view down with it. */
export function formatWhen(inv: InviteView, opts: FormatOpts = {}): When | null {
  try {
    return whenOf(inv, opts);
  } catch {
    return null;
  }
}

function whenOf(inv: InviteView, opts: FormatOpts): When | null {
  const { locale, zone } = opts;
  const s = inv.start;
  if (!s) return null;
  if (inv.allDay || !s.time) {
    const w = wallParts(s);
    if (!w) return null;
    const utc = (t: InviteTime) => {
      const p = wallParts(t);
      return p ? Date.UTC(p[0], p[1], p[2]) : null;
    };
    const a = utc(s)!;
    const b = inv.end ? utc(inv.end) : null;
    const f = dayFmt(locale, "UTC");
    const day = b !== null && b > a ? `${f.format(a)} – ${f.format(b)}` : f.format(a);
    return {
      day,
      time: null,
      source: null,
      tile: tile(a, locale, "UTC"),
    };
  }
  const start = instantOf(s, opts);
  if (start === null) {
    // Unknown zone: show what the invitation says.
    const range = inv.end?.time && inv.end.date === s.date ? `${s.time} – ${inv.end.time}` : s.time;
    const w = wallParts(s)!;
    const a = Date.UTC(w[0], w[1], w[2]);
    return { day: dayFmt(locale, "UTC").format(a), time: range, source: s.tzid ? zoneLabel(s.tzid) : null, tile: tile(a, locale, "UTC") };
  }
  const end = inv.end ? instantOf(inv.end, opts) : null;
  const tf = timeFmt(locale, zone);
  const sameDay = end !== null && dayKey(start, zone) === dayKey(end, zone);
  let time = tf.format(start);
  let day = dayFmt(locale, zone).format(start);
  if (end !== null && end > start) {
    if (sameDay) time = `${time} – ${tf.format(end)}`;
    else {
      day = `${day}, ${time} –`;
      time = `${dayFmt(locale, zone).format(end)}, ${tf.format(end)}`;
    }
  }
  let source: string | null = null;
  const tz = s.tzid;
  if (tz && validZone(tz)) {
    const here = zone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (zoneOffset(start, tz) !== zoneOffset(start, here)) {
      const sf = timeFmt(locale, tz);
      const range = end !== null && end > start && dayKey(start, tz) === dayKey(end, tz) ? `${sf.format(start)} – ${sf.format(end)}` : sf.format(start);
      const otherDay = dayKey(start, tz) !== dayKey(start, zone);
      source = `${otherDay ? `${dayFmt(locale, tz).format(start)}, ` : ""}${range} ${zoneLabel(tz)}`;
    }
  }
  return { day, time, source, tile: tile(start, locale, zone) };
}

function tile(ms: number, locale: string | undefined, zone: string | undefined) {
  return {
    month: new Intl.DateTimeFormat(locale, { month: "short", timeZone: zone }).format(ms),
    day: new Intl.DateTimeFormat(locale, { day: "numeric", timeZone: zone }).format(ms),
  };
}

export function personLabel(p: InvitePerson): string {
  return p.name || p.email || "Unknown";
}

const STATUS_WORD: Record<string, string> = {
  accepted: "accepted",
  declined: "declined",
  tentative: "maybe",
  "needs-action": "no reply",
  delegated: "delegated",
};

export const statusWord = (s: string | null): string => (s ? STATUS_WORD[s] ?? s : "no reply");

/** "4 guests · 2 accepted, 1 declined". */
export function guestSummary(inv: InviteView): string {
  const n = inv.attendeeTotal;
  if (!n) return "No guests listed";
  const counts = new Map<string, number>();
  for (const a of inv.attendees) {
    const w = statusWord(a.status);
    if (w === "no reply") continue;
    counts.set(w, (counts.get(w) ?? 0) + 1);
  }
  const parts = [...counts].map(([w, c]) => `${c} ${w}`);
  return `${n} ${n === 1 ? "guest" : "guests"}${parts.length ? ` · ${parts.join(", ")}` : ""}`;
}

/** Badge text and tone for the card. */
export function badgeOf(inv: InviteView): { text: string; tone: "danger" | "accent" | "neutral" } {
  if (inv.cancelled) return { text: "Cancelled", tone: "danger" };
  switch (inv.kind) {
    case "updated":
      return { text: "Updated", tone: "accent" };
    case "request":
      return { text: "Invitation", tone: "neutral" };
    case "reply": {
      const a = inv.attendees[0];
      return { text: a ? `${personLabel(a)} ${statusWord(a.status)}` : "Reply", tone: "neutral" };
    }
    case "counter":
      return { text: "New time proposed", tone: "accent" };
    default:
      return { text: "Event", tone: "neutral" };
  }
}

/** "meet.google.com" style host for the Join link. */
export function linkHost(url: string): string {
  try {
    return new URL(url).host.replace(/^www\./, "");
  } catch {
    return "";
  }
}
