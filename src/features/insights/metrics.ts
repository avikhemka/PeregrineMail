// Every Insights figure (docs/insights.md §3), worked out from the daily rows the core returns:
// D&F's ledger (activity_count / activity_day / activity.start / the lifetime rollup) and
// `mail_day`. Pure functions: a range switch recomputes from the cached rows with no bridge
// call, and the tests drive them directly. Time figures come only from timeModel.ts.

import { duration, insights as C, longDay, replyTime, shortDay, monthYear } from "../delight/copy";
import { DECISION_KINDS, handled, saved, type Baseline, type CountLike } from "../delight/timeModel";
import type { CountRow, DayRow } from "../delight/api";
import type { ChapterJson, InsightRecord, InsightsData, MailDay, People, Records } from "./api";
import { traitLine, traits, type Trait, type TraitInputs } from "./traits";
import { projectionLine } from "../delight/momentum";

export type Range = "week" | "month" | "year" | "all";
export const RANGES: Range[] = ["week", "month", "year", "all"];

// ── constants (each has a test) ────────────────────────────────────────────────────────
export const EMPTY_TIME_DECISIONS = 10;
export const MONTH_MIN_ACTIVE = 5;
export const WORKDAY_SECS = 8 * 3600;
export const INBOX_EQUIV_MIN = 200;
export const TIP_MIN_CLICKS = 10;
export const MAP_WEEKS = 53;
export const MAP_HANDLED_DAYS = 14;
export const MAP_EMPTY_ACTIVE = 3;
export const INOUT_MIN_ACTIVE = 7;
export const REPLY_GATE = 10;
export const REPLY_EMPTY = 5;
export const REPLY_WEEK_MIN = 3;
export const BEFORE_DAYS = 90;
export const WORDS_PER_PAGE = 250;
export const PAGES_FROM = 500;
export const WORDS_PER_BOOK = 90_000;
export const PROFILE_DAYS = 90;
export const PROFILE_MAIL_DAYS = 14;
export const SENDERS_MIN_SHARE = 0.3;
export const ATTACH_MIN_SHARE = 0.4;
export const HOUR_MIN_SENT = 30;
export const CHAPTER_FIRST = 500;
export const CHAPTER_EVERY = 2500;
export const RECORD_REPLY_WEEK_MIN = 5;
export const RECAP_MIN_DECISIONS = 20;
export const MILESTONES = [100, 500, 1000, 2500, 5000, 10000];
/** The fastest reply week's record id. "fastestReplyWeek" was the rolling-block version, which
 *  could ratchet to a lucky alignment: a stored one is ignored, never shown. */
export const FASTEST_WEEK = "fastestWeek";
/** Reply buckets' upper edges in seconds (the Rust REPLY_EDGES); the last bucket is open. */
export const REPLY_EDGES = [900, 1800, 3600, 7200, 14400, 28800, 43200, 86400, 129600, 172800, 259200, 345600, 604800, 1209600, 2592000];

// ── days ───────────────────────────────────────────────────────────────────────────────
/** 'YYYY-MM-DD' → days since 1970-01-01 (UTC arithmetic: no zone involved). */
export function dayNum(day: string): number {
  const [y, m, d] = day.split("-").map(Number);
  return Math.floor(Date.UTC(y, m - 1, d) / 86_400_000);
}
export function numDay(n: number): string {
  const d = new Date(n * 86_400_000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}
export const addDays = (day: string, k: number) => numDay(dayNum(day) + k);
/** 0 = Sunday. */
export const weekday = (day: string) => (dayNum(day) + 4) % 7;

/** The first day of a range ending today; null for All. */
export function rangeFrom(today: string, range: Range): string | null {
  if (range === "week") return addDays(today, -6);
  if (range === "month") return addDays(today, -29);
  if (range === "year") return addDays(today, -364);
  return null;
}

const sum = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0);

/** The ledger rows of a range (All: the lifetime rollup, which outlives the 400-day prune). */
export function rangeRows(d: InsightsData, range: Range): CountLike[] {
  if (range === "all") return d.activity.rollup.length ? d.activity.rollup : d.activity.counts;
  const from = rangeFrom(d.today, range)!;
  return d.activity.counts.filter((c) => c.day >= from && c.day <= d.today);
}

export function lifetimeDecisions(d: InsightsData): number {
  return handled(d.activity.rollup.length ? d.activity.rollup : d.activity.counts);
}

/** Decisions + replies per day. */
export function perDay(counts: readonly CountRow[]): Map<string, { decided: number; replied: number }> {
  const m = new Map<string, { decided: number; replied: number }>();
  for (const c of counts) {
    if (c.n <= 0) continue;
    const isD = DECISION_KINDS.has(c.kind);
    if (!isD && c.kind !== "replied") continue;
    const e = m.get(c.day) ?? { decided: 0, replied: 0 };
    if (isD) e.decided += c.n;
    else e.replied += c.n;
    m.set(c.day, e);
  }
  return m;
}

/** Keyboard share over decisions and replies: by key ÷ by key or click (bulk and auto left out). */
export function keyShare(rows: readonly CountLike[]): number | null {
  let key = 0;
  let both = 0;
  for (const r of rows) {
    if (!(DECISION_KINDS.has(r.kind) || r.kind === "replied") || r.n <= 0) continue;
    if (r.via === "key") key += r.n;
    if (r.via === "key" || r.via === "click") both += r.n;
  }
  return both ? key / both : null;
}

// ── card 1 ─────────────────────────────────────────────────────────────────────────────
export const TIP_CMD: Record<string, string> = {
  done: "triage.archive",
  trash: "triage.trash",
  spam: "triage.spam",
  moved: "triage.move",
  muted: "thread.mute",
  snoozed: "snooze.open",
  thinking: "thinkLater.toggle",
};
const TIP_VERB: Record<string, string> = {
  done: "marked {n} done",
  trash: "trashed {n}",
  spam: "marked {n} as spam",
  moved: "moved {n}",
  muted: "muted {n}",
  snoozed: "set reminders on {n}",
  thinking: "put {n} on Think later",
};

export interface TimeCard {
  empty: boolean;
  /** Baseline "none": the main figure is the decisions count. */
  decisionsMode: boolean;
  main: string;
  secs: number;
  clicks: number | null;
  decisions: number;
  line2: string;
  keyShare: number | null;
  months: string | null;
  equivalence: string | null;
  tip: { kind: string; count: number; cmd: string; text: string } | null;
}

function monthRows(d: InsightsData, offset: 0 | 1): { rows: CountRow[]; active: number } {
  const [y, m] = d.today.split("-").map(Number);
  const mm = m - 1 - offset;
  const yy = y + Math.floor(mm / 12);
  const mo = ((mm % 12) + 12) % 12;
  const prefix = `${yy}-${String(mo + 1).padStart(2, "0")}-`;
  const rows = d.activity.counts.filter((c) => c.day.startsWith(prefix));
  const active = [...perDay(rows).values()].filter((x) => x.decided + x.replied > 0).length;
  return { rows, active };
}

export function timeCard(d: InsightsData, range: Range, baseline: Baseline, dismissed: readonly string[]): TimeCard {
  const rows = rangeRows(d, range);
  const decisions = handled(rows);
  const life = lifetimeDecisions(d);
  const sv = saved(rows, baseline);
  const secs = sv?.secs ?? 0;
  const clicks = baseline === "mouse" ? (sv?.clicks ?? 0) : null;
  const decisionsMode = baseline === "none";
  let months: string | null = null;
  if (!decisionsMode && (range === "month" || range === "year")) {
    const cur = monthRows(d, 0);
    const prev = monthRows(d, 1);
    if (prev.active >= MONTH_MIN_ACTIVE) months = C.months(duration(saved(cur.rows, baseline)?.secs ?? 0), duration(saved(prev.rows, baseline)?.secs ?? 0));
  }
  let equivalence: string | null = null;
  const start = d.activity.start;
  if (!decisionsMode && secs >= WORKDAY_SECS) equivalence = C.workingDays(Math.floor(secs / WORKDAY_SECS));
  else if (start && start.inbox >= INBOX_EQUIV_MIN && life >= start.inbox) equivalence = C.inboxEquivalence(shortDay(start.day), start.inbox);
  // The tip: the decision kind done most with the mouse in range (10 or more), not dismissed.
  const byKind = new Map<string, number>();
  for (const r of rows) if (DECISION_KINDS.has(r.kind) && r.via === "click" && r.n > 0) byKind.set(r.kind, (byKind.get(r.kind) ?? 0) + r.n);
  let tip: TimeCard["tip"] = null;
  const best = [...byKind.entries()].filter(([k, v]) => v >= TIP_MIN_CLICKS && !dismissed.includes(k) && TIP_CMD[k]).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
  if (best) tip = { kind: best[0], count: best[1], cmd: TIP_CMD[best[0]], text: C.tip(TIP_VERB[best[0]], best[1]) };
  return {
    empty: life < EMPTY_TIME_DECISIONS,
    decisionsMode,
    main: decisionsMode ? C.decisionsMain(decisions) : duration(secs),
    secs,
    clicks,
    decisions,
    line2: C.clicksDecisions(decisionsMode ? null : clicks, decisions),
    keyShare: keyShare(rows),
    months,
    equivalence,
    tip,
  };
}

// ── card 2: your year ──────────────────────────────────────────────────────────────────
export interface MapCell {
  day: string;
  /** -1: after today; -2: before counting began (Handled); -3: mail not read yet (Mail); 0:
   *  nothing; 1-4: shade. */
  level: number;
  value: number;
  zero: boolean;
  caughtUp: boolean;
}

export interface YearMap {
  mode: "handled" | "mail";
  cells: MapCell[];
  /** Month label per column (null when the column does not start a month). */
  months: (string | null)[];
  todayIndex: number;
  above: string;
  below: string;
  empty: boolean;
  defaultMode: "handled" | "mail";
  quartiles: [number, number, number];
}

/** Shade thresholds: the quartiles of the shown year's non-zero values. */
export function quartiles(values: readonly number[]): [number, number, number] {
  const v = values.filter((x) => x > 0).sort((a, b) => a - b);
  if (!v.length) return [0, 0, 0];
  const q = (p: number) => v[Math.min(v.length - 1, Math.floor(p * v.length))];
  return [q(0.25), q(0.5), q(0.75)];
}

export function shade(v: number, q: [number, number, number]): number {
  if (v <= 0) return 0;
  if (v <= q[0]) return 1;
  if (v <= q[1]) return 2;
  if (v <= q[2]) return 3;
  return 4;
}

/** Days with any ledger row (the map's default mode needs 14). */
export function ledgerDays(d: InsightsData): number {
  const s = new Set<string>();
  for (const c of d.activity.counts) if (c.n > 0) s.add(c.day);
  return s.size;
}

export function yearMap(d: InsightsData, mode: "handled" | "mail" | null, firstWeekday: number): YearMap {
  const defaultMode = ledgerDays(d) >= MAP_HANDLED_DAYS ? "handled" : "mail";
  const m = mode ?? defaultMode;
  const today = d.today;
  // The grid starts on the locale's first weekday of the week 52 weeks before today's.
  const back = (weekday(today) - firstWeekday + 7) % 7;
  const first = addDays(today, -back - (MAP_WEEKS - 1) * 7);
  const per = perDay(d.activity.counts);
  const days = new Map(d.activity.days.map((x) => [x.day, x]));
  const mail = new Map(d.mail.map((x) => [x.day, x]));
  const startDay = d.activity.start?.day ?? null;
  // Mail: days the first read has not reached yet are told apart from days with no mail.
  const readFrom = d.mailDone ? null : d.mailReady ? (d.mailBackTo ?? today) : addDays(today, 1);
  const values: number[] = [];
  const cells: MapCell[] = [];
  for (let i = 0; i < MAP_WEEKS * 7; i++) {
    const day = addDays(first, i);
    const ad = days.get(day);
    let value = 0;
    let level = 0;
    if (day > today) level = -1;
    else if (m === "handled") {
      if (!startDay || day < startDay) level = -2;
      const p = per.get(day);
      value = p ? p.decided + p.replied : 0;
    } else {
      if (readFrom && day < readFrom) level = -3;
      const md = mail.get(day);
      value = md ? md.recv + md.sent : 0;
    }
    if (level === 0) values.push(value);
    cells.push({ day, level, value, zero: m === "handled" && ad?.inboxLow === 0, caughtUp: m === "handled" && !!ad?.caughtUp });
  }
  const q = quartiles(values);
  for (const c of cells) if (c.level === 0) c.level = shade(c.value, q);
  const months: (string | null)[] = [];
  for (let w = 0; w < MAP_WEEKS; w++) {
    const col = cells.slice(w * 7, w * 7 + 7).map((c) => c.day);
    const starts = col.find((x) => x.endsWith("-01"));
    months.push(starts || w === 0 ? monthYear(starts ?? col[0]).split(" ")[0] : null);
  }
  const yearFrom = addDays(today, -364);
  const yearCounts = d.activity.counts.filter((c) => c.day >= yearFrom);
  const activeDays = (from: string) => [...perDay(d.activity.counts).entries()].filter(([k, v]) => k >= from && k <= today && v.decided + v.replied > 0).length;
  const handledYear = sum([...perDay(yearCounts).values()].map((x) => x.decided + x.replied));
  let above: string;
  if (m === "handled") above = handledYear > 0 ? C.handledYear(handledYear, activeDays(yearFrom)) : "";
  else {
    const ms = d.mail.filter((x) => x.day >= yearFrom);
    const [r, snt] = [sum(ms.map((x) => x.recv)), sum(ms.map((x) => x.sent))];
    // No zeros in an empty state: nothing read yet says nothing.
    above = r + snt > 0 ? C.mailYear(r, snt) : "";
  }
  const parts: string[] = [];
  const a30 = activeDays(addDays(today, -29));
  if (a30) parts.push(C.activeOf(a30, 30));
  const c7 = d.activity.days.filter((x) => x.day >= addDays(today, -6) && x.caughtUp).length;
  if (c7) parts.push(C.caughtUpOf(c7, 7));
  const z = d.activity.days.filter((x) => x.day >= yearFrom && x.inboxLow === 0).length;
  if (z) parts.push(C.zeroDays(z));
  return {
    mode: m,
    cells,
    months,
    todayIndex: cells.findIndex((c) => c.day === today),
    above,
    below: parts.join(" · "),
    empty: m === "handled" && activeDays(yearFrom) < MAP_EMPTY_ACTIVE,
    defaultMode,
    quartiles: q,
  };
}

/** The read-out for one cell. */
export function readOut(d: InsightsData, cell: MapCell, mode: "handled" | "mail"): string {
  if (mode === "mail") {
    if (cell.level === -3) return C.readNotRead(cell.day);
    const md = d.mail.find((x) => x.day === cell.day);
    return C.readMail(cell.day, md?.recv ?? 0, md?.sent ?? 0);
  }
  if (cell.level === -2) return C.readBefore(cell.day);
  const p = perDay(d.activity.counts.filter((c) => c.day === cell.day)).get(cell.day) ?? { decided: 0, replied: 0 };
  const ad = d.activity.days.find((x) => x.day === cell.day);
  return C.readHandled(cell.day, p.decided, p.replied, Math.floor((ad?.focusMs ?? 0) / 60_000), !!ad?.caughtUp);
}

// ── card 3: inbox ──────────────────────────────────────────────────────────────────────
/** Mail days in [from, to] with any mail: the one denominator for "a day" on cards 3 and 6. */
export function mailWithMail(mail: readonly MailDay[], from: string, to: string): MailDay[] {
  return mail.filter((x) => x.day >= from && x.day <= to && x.recv + x.sent > 0);
}

/** D&F's pace (the core's `pace7`, worked out here from the same rows): the median decisions
 *  and Focus minutes over the active days of the last 7. */
export function pace7(d: InsightsData): { activeDays: number; decisionsPerDay: number; focusMinPerDay: number } {
  const from = addDays(d.today, -6);
  const per = new Map<string, number>();
  for (const c of d.activity.counts) if (c.day >= from && c.day <= d.today && DECISION_KINDS.has(c.kind)) per.set(c.day, (per.get(c.day) ?? 0) + c.n);
  const active = [...per.entries()].filter(([, n]) => n > 0).map(([k]) => k);
  return {
    activeDays: active.length,
    decisionsPerDay: median(active.map((k) => per.get(k)!)),
    focusMinPerDay: median(active.map((k) => (d.activity.days.find((x) => x.day === k)?.focusMs ?? 0) / 60_000)),
  };
}

/** Card 3's projection: D&F §9.2.5 unchanged (the end card's own function), on the latest
 *  backlog sample. */
export function inboxProjection(d: InsightsData): string | null {
  const backlog = [...d.activity.days].reverse().find((x) => x.backlogClose !== null)?.backlogClose ?? null;
  return projectionLine(pace7(d), backlog);
}

export interface InboxCard {
  zeroMode: boolean;
  sampledOnly: boolean;
  from: number | null;
  to: number | null;
  sinceDay: string | null;
  zeroDays: number;
  points: { day: string; inbox: number | null; backlog: number | null }[];
  lowest: { value: number; day: string } | null;
  inOut: string | null;
  ahead: boolean;
  projection: string | null;
  backlogGone: string | null;
}

export function inboxCard(d: InsightsData, range: Range, projection: (days: DayRow[]) => string | null): InboxCard {
  const start = d.activity.start;
  const from = rangeFrom(d.today, range) ?? (d.activity.days[0]?.day ?? d.today);
  const days = d.activity.days.filter((x) => x.day >= from && x.day <= d.today);
  const samples = d.activity.days.filter((x) => x.inboxClose !== null);
  const pts: InboxCard["points"] = [];
  for (let k = dayNum(from); k <= dayNum(d.today); k++) {
    const day = numDay(k);
    const r = days.find((x) => x.day === day);
    pts.push({ day, inbox: r?.inboxClose ?? null, backlog: r?.backlogClose ?? null });
  }
  let lowest: InboxCard["lowest"] = null;
  for (const p of pts) if (p.inbox !== null && (!lowest || p.inbox < lowest.value)) lowest = { value: p.inbox, day: p.day };
  const last = [...samples].reverse()[0];
  // In and out: what arrived and what was decided over the same days (every day in range with
  // mail, since counting began), so mail on a day off still counts against you. Shown from 7
  // active days; "ahead" compares the range's totals.
  const per = perDay(d.activity.counts.filter((c) => c.day >= from && c.day <= d.today));
  const active = [...per.entries()].filter(([, v]) => v.decided > 0).map(([k]) => k);
  let inOut: string | null = null;
  let ahead = false;
  const since = start && start.day > from ? start.day : from;
  const mailDays = mailWithMail(d.mail, since, d.today);
  if (active.length >= INOUT_MIN_ACTIVE && mailDays.length) {
    const arrived = sum(mailDays.map((x) => x.recv));
    const people = sum(mailDays.map((x) => x.recvPerson));
    const decided = sum([...per.entries()].filter(([k]) => k >= since).map(([, v]) => v.decided));
    const n = mailDays.length;
    inOut = C.inOut(Math.round(arrived / n), Math.round(people / n), Math.round(decided / n));
    ahead = decided >= arrived;
  }
  const gone = d.records.backlogGone?.day ?? null;
  return {
    zeroMode: !start || start.inbox < INBOX_EQUIV_MIN,
    sampledOnly: samples.length < 2,
    from: start?.inbox ?? null,
    to: last?.inboxClose ?? null,
    sinceDay: start?.day ?? null,
    zeroDays: days.filter((x) => x.inboxLow === 0).length,
    points: pts,
    lowest,
    inOut,
    ahead,
    projection: projection(d.activity.days),
    backlogGone: gone ? C.backlogGone(gone) : null,
  };
}

// ── card 4: replies and words ──────────────────────────────────────────────────────────
/** The median of bucketed latencies, interpolated inside its bucket. null with no replies. */
export function histMedian(hist: readonly number[]): number | null {
  const total = sum(hist);
  if (!total) return null;
  const half = total / 2;
  let acc = 0;
  for (let i = 0; i < hist.length; i++) {
    const c = hist[i];
    if (!c) continue;
    if (acc + c >= half) {
      const lo = i === 0 ? 0 : REPLY_EDGES[i - 1];
      const hi = i < REPLY_EDGES.length ? REPLY_EDGES[i] : lo * 2;
      return lo + ((half - acc) / c) * (hi - lo);
    }
    acc += c;
  }
  return null;
}

export function addHists(days: readonly MailDay[]): number[] {
  const out = new Array(16).fill(0);
  for (const d of days) d.replyHist.forEach((v, i) => (out[i] += v));
  return out;
}

export interface RepliesCard {
  empty: boolean;
  typical: number | null;
  typicalText: string | null;
  withinDay: number | null;
  beforeAfter: string | null;
  /** Weekly medians over 12 weeks, oldest first (null: fewer than 3 replies). */
  spark: (number | null)[];
  words: number;
  wordsExtra: string | null;
}

export function repliesCard(d: InsightsData, range: Range): RepliesCard {
  const t = d.today;
  const win = (n: number) => d.mail.filter((x) => x.day > addDays(t, -n) && x.day <= t);
  let w = win(28);
  if (sum(w.map((x) => x.replies)) < REPLY_GATE) w = win(84);
  const hist = addHists(w);
  const n = sum(hist);
  const twelve = win(84);
  const n12 = sum(twelve.map((x) => x.replies));
  const typical = n >= REPLY_EMPTY ? histMedian(hist) : null;
  let beforeAfter: string | null = null;
  const start = d.activity.start?.day;
  if (start) {
    const before = d.mail.filter((x) => x.day < start && x.day >= addDays(start, -BEFORE_DAYS));
    const after = win(28);
    const hb = addHists(before);
    const ha = addHists(after);
    if (sum(hb) >= REPLY_GATE && sum(ha) >= REPLY_GATE) beforeAfter = C.beforeAfter(shortDay(start), replyTime(histMedian(hb)!), replyTime(histMedian(ha)!));
  }
  const spark: (number | null)[] = [];
  for (let k = 11; k >= 0; k--) {
    const wk = d.mail.filter((x) => x.day > addDays(t, -7 * (k + 1)) && x.day <= addDays(t, -7 * k));
    const h = addHists(wk);
    spark.push(sum(h) >= REPLY_WEEK_MIN ? histMedian(h) : null);
  }
  const rows = rangeRows(d, range);
  const words = sum(rows.filter((r) => r.kind === "words_sent").map((r) => r.n));
  let wordsExtra: string | null = null;
  if (words >= WORDS_PER_BOOK) wordsExtra = C.books(Math.floor(words / WORDS_PER_BOOK));
  else if (words >= PAGES_FROM) wordsExtra = C.pages(Math.floor(words / WORDS_PER_PAGE));
  return {
    empty: n12 < REPLY_EMPTY,
    typical,
    typicalText: typical === null ? null : replyTime(typical),
    withinDay: n ? (sum(hist.slice(0, 8)) / n) * 100 : null,
    beforeAfter,
    spark,
    words,
    wordsExtra,
  };
}

// ── card 5: done for you ───────────────────────────────────────────────────────────────
export interface DoneCard {
  hidden: boolean;
  chips: string | null;
  caught: string | null;
  flagged: string | null;
  summaries: string | null;
}

export function doneCard(d: InsightsData, range: Range): DoneCard {
  const rows = rangeRows(d, range);
  const k = (kind: string) => sum(rows.filter((r) => r.kind === kind).map((r) => r.n));
  const life = (kind: string) => sum((d.activity.rollup.length ? d.activity.rollup : d.activity.counts).filter((r) => r.kind === kind).map((r) => r.n));
  const kinds = ["chip_sent", "fix_fact", "fix_unsupported", "fix_style", "fix_promise", "summary_shown"];
  const hidden = kinds.every((x) => life(x) <= 0);
  const [fact, uns, style, prom] = [k("fix_fact"), k("fix_unsupported"), k("fix_style"), k("fix_promise")];
  // A flagged promise went out as written: it is told apart from what was caught.
  const caughtN = fact + uns + style;
  const parts = [fact ? C.caughtFact(fact) : null, uns ? C.caughtUnsupported(uns) : null, style ? C.caughtStyle(style) : null].filter((x): x is string => !!x);
  return {
    hidden,
    chips: k("chip_sent") ? C.chips(k("chip_sent"), k("chip_words")) : null,
    caught: caughtN ? C.caught(caughtN, parts) : null,
    flagged: prom ? C.flagged(prom) : null,
    summaries: k("summary_shown") ? C.summaries(k("summary_shown"), k("summary_msgs")) : null,
  };
}

export { keptWords } from "./kept";

// ── card 6: profile ────────────────────────────────────────────────────────────────────
export function median(xs: readonly number[]): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const n = s.length;
  return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
}

export interface Profile {
  sentences: string[];
  numbers: ChapterJson;
  traits: Trait[];
  traitLines: string[];
  decisions: number;
  enoughMail: boolean;
}

export function profile(d: InsightsData, people: People | null, replySecs: number | null): Profile {
  const t = d.today;
  const from = addDays(t, -(PROFILE_DAYS - 1));
  const mail = mailWithMail(d.mail, from, t);
  const numbers: ChapterJson = {};
  const sentences: string[] = [];
  const enoughMail = mail.length >= PROFILE_MAIL_DAYS;
  if (enoughMail) {
    // Same rule as card 3's "arrive a day": totals over the days with mail.
    const recv = Math.round(sum(mail.map((x) => x.recv)) / mail.length);
    const sent = Math.round(sum(mail.map((x) => x.sent)) / mail.length);
    sentences.push(C.recvSend(recv, sent));
    numbers.recvPerDay = recv;
    numbers.sentPerDay = sent;
  }
  if (people && people.halfShare >= SENDERS_MIN_SHARE && people.halfSenders > 0) {
    sentences.push(C.senders(people.halfSenders, people.halfShare * 100));
    numbers.halfSenders = people.halfSenders;
    numbers.halfSharePct = Math.round(people.halfShare * 100);
  }
  const all = d.mail.filter((x) => x.day >= from && x.day <= t);
  const recvAll = sum(all.map((x) => x.recv));
  if (recvAll && sum(all.map((x) => x.recvAttach)) / recvAll >= ATTACH_MIN_SHARE) {
    const pct = Math.round((sum(all.map((x) => x.recvAttach)) / recvAll) * 100);
    sentences.push(C.attachments(pct));
    numbers.attachPct = pct;
  }
  const hours = new Array(24).fill(0);
  for (const x of all) x.sentHours.forEach((v, i) => (hours[i] += v));
  if (sum(hours) >= HOUR_MIN_SENT) {
    const h = hours.indexOf(Math.max(...hours));
    sentences.push(C.writeHour(h));
    numbers.writeHour = h;
  }
  // Traits over the same 90 days of the ledger.
  const rows = d.activity.counts.filter((c) => c.day >= from && c.day <= t);
  const decisions = handled(rows);
  const dk = (kinds: string[]) => sum(rows.filter((r) => kinds.includes(r.kind)).map((r) => r.n));
  const focusDec = sum(rows.filter((r) => DECISION_KINDS.has(r.kind) && r.surface === "focus").map((r) => r.n));
  // Words per reply: the words of replies only (`words_replied`), over the replies of the days
  // that count them (a ledger from before the kind existed has replies without their words).
  const wordDays = new Set(rows.filter((r) => r.kind === "words_replied" && r.n > 0).map((r) => r.day));
  const replied = sum(rows.filter((r) => r.kind === "replied" && wordDays.has(r.day)).map((r) => r.n));
  const words = dk(["words_replied"]);
  const per = perDay(d.activity.counts);
  const active30 = [...per.entries()].filter(([k, v]) => k > addDays(t, -30) && k <= t && v.decided + v.replied > 0).length;
  const inputs: TraitInputs = {
    decisions,
    keyShare: keyShare(rows),
    focusShare: decisions ? focusDec / decisions : 0,
    doneTrashShare: decisions ? dk(["done", "trash"]) / decisions : 0,
    thinkShare: decisions ? dk(["thinking"]) / decisions : 0,
    wordsPerReply: replied >= 20 ? words / replied : null,
    replySecs,
    activeOf30: active30,
  };
  const tr = traits(inputs);
  numbers.decisions90 = decisions;
  numbers.traits = tr.map((x) => x.id);
  for (const x of tr) numbers[`trait_${x.id}`] = x.value;
  return { sentences, numbers, traits: tr, traitLines: tr.map((x) => traitLine(x, replyTime)), decisions, enoughMail };
}

/** The chapter milestone a lifetime count has reached (0: none yet): 500, then every 2,500. */
export function chapterMilestone(decisions: number): number {
  if (decisions < CHAPTER_FIRST) return 0;
  return CHAPTER_FIRST + Math.floor((decisions - CHAPTER_FIRST) / CHAPTER_EVERY) * CHAPTER_EVERY;
}
export const nextChapter = (decisions: number) => (decisions < CHAPTER_FIRST ? CHAPTER_FIRST : chapterMilestone(decisions) + CHAPTER_EVERY);

// ── card 7: records ────────────────────────────────────────────────────────────────────
/** Every milestone up to `n`: 100, 500, 1,000, 2,500, 5,000, 10,000, then every 10,000. */
export function milestonesUpTo(n: number): number[] {
  const out = MILESTONES.filter((m) => m <= n);
  for (let m = 20_000; m <= n; m += 10_000) out.push(m);
  return out;
}
export function nextMilestone(n: number): number {
  const m = MILESTONES.find((x) => x > n);
  return m ?? (Math.floor(n / 10_000) + 1) * 10_000;
}

/** True when `day` was inside an off stretch (delight.level off records nothing). */
const offDay = (day: string, off: readonly [string, string][]) => off.some(([a, b]) => day >= a && day < b);

/** Longest run of consecutive active days; a day inside an off stretch neither breaks it nor
 *  counts. */
export function bestRun(activeDays: readonly string[], off: readonly [string, string][]): { len: number; first: string; last: string } | null {
  const set = new Set(activeDays);
  const sorted = [...set].sort();
  let best: { len: number; first: string; last: string } | null = null;
  let cur: { len: number; first: string; last: string } | null = null;
  let prevNum = -Infinity;
  for (const day of sorted) {
    const k = dayNum(day);
    let bridged = cur !== null;
    for (let g = prevNum + 1; g < k && bridged; g++) if (!offDay(numDay(g), off)) bridged = false;
    if (cur && bridged) cur = { len: cur.len + 1, first: cur.first, last: day };
    else cur = { len: 1, first: day, last: day };
    prevNum = k;
    if (!best || cur.len > best.len) best = { ...cur };
  }
  return best;
}

/** Records worked out from what is on this Mac now (the core keeps the best ever). */
export function computeRecords(d: InsightsData, firstWeekday = 0): Records {
  const out: Records = {};
  const per = perDay(d.activity.counts);
  for (const [day, v] of per) {
    const n = v.decided + v.replied;
    if (n > 0 && (!out.mostHandled || n > out.mostHandled.value)) out.mostHandled = { value: n, day };
  }
  for (const x of d.activity.days) {
    const min = Math.floor(x.focusMs / 60_000);
    if (min > 0 && (!out.longestFocus || min > out.longestFocus.value)) out.longestFocus = { value: min, day: x.day };
    if (x.inboxLow !== null && (!out.lowestInbox || x.inboxLow < out.lowestInbox.value)) out.lowestInbox = { value: x.inboxLow, day: x.day };
    if (x.inboxLow === 0 && !out.firstZero) out.firstZero = { value: 0, day: x.day };
    if (x.backlogClose === 0 && !out.backlogGone && (d.activity.start?.inbox ?? 0) >= INBOX_EQUIV_MIN) out.backlogGone = { value: 0, day: x.day };
  }
  const active = [...per.entries()].filter(([, v]) => v.decided + v.replied > 0).map(([k]) => k);
  const run = bestRun(active, d.offRanges);
  if (run && run.len > 1) out.bestRun = { value: run.len, day: run.last, extra: run.first };
  // Fastest reply week: whole calendar weeks (the locale's), from the first whole week after
  // counting began, never the week under way (fixed boundaries: no luckier alignment later).
  const startDay = d.activity.start?.day;
  if (d.mail.length && startDay) {
    const s0 = weekStart(startDay, firstWeekday);
    const first = s0 === startDay ? s0 : addDays(s0, 7);
    const current = weekStart(d.today, firstWeekday);
    for (let ws = first; ws < current; ws = addDays(ws, 7)) {
      const we = addDays(ws, 6);
      const h = addHists(d.mail.filter((x) => x.day >= ws && x.day <= we));
      if (sum(h) >= RECORD_REPLY_WEEK_MIN) {
        const m = histMedian(h)!;
        if (!out[FASTEST_WEEK] || m < out[FASTEST_WEEK].value) out[FASTEST_WEEK] = { value: Math.round(m), day: ws };
      }
    }
  }
  // Decision milestones and the day each was crossed.
  for (const [m, day] of crossings(d, milestonesUpTo(lifetimeDecisions(d)))) out[`d${m}`] = { value: 0, day };
  return out;
}

/** The day the lifetime decision count reached each of `marks` (ascending); a mark reached
 *  before the daily rows begin is left out. The rollup's total minus what the daily rows hold
 *  is what came before them. */
export function crossings(d: InsightsData, marks: readonly number[]): [number, string][] {
  const per = perDay(d.activity.counts);
  const life = lifetimeDecisions(d);
  const inWindow = sum([...per.values()].map((v) => v.decided));
  let acc = Math.max(0, life - inWindow);
  const pending = marks.filter((m) => m > acc);
  const out: [number, string][] = [];
  for (const day of [...per.keys()].sort()) {
    acc += per.get(day)!.decided;
    while (pending.length && acc >= pending[0]) out.push([pending.shift()!, day]);
  }
  return out;
}

/** A chapter's number from its milestone (500 is 1, 3,000 is 2, …), so a chapter skipped while
 *  the page was closed never renumbers the others. */
export const chapterNumber = (decisions: number) => (decisions < CHAPTER_FIRST ? 0 : 1 + Math.floor((decisions - CHAPTER_FIRST) / CHAPTER_EVERY));

/** The day a chapter's milestone was reached (null: before the daily rows). */
export const chapterDay = (d: InsightsData, milestone: number): string | null => crossings(d, [milestone])[0]?.[1] ?? null;

export interface RecordRow {
  id: string;
  label: string;
  value: string;
  day: string;
  isNew: boolean;
}

export function recordRows(r: Records, range: Range, today: string): RecordRow[] {
  const from = rangeFrom(today, range);
  const isNew = (x: InsightRecord) => (from ? x.day >= from : false);
  const rows: RecordRow[] = [];
  const add = (id: string, label: string, value: (x: InsightRecord) => string) => {
    const x = r[id];
    if (x) rows.push({ id, label, value: value(x), day: x.day, isNew: isNew(x) });
  };
  add("mostHandled", C.recMostHandled, (x) => x.value.toLocaleString("en-US"));
  add("longestFocus", C.recLongestFocus, (x) => C.minutes(x.value));
  add("bestRun", C.recBestRun, (x) => C.days(x.value));
  add("lowestInbox", C.recLowestInbox, (x) => x.value.toLocaleString("en-US"));
  add("firstZero", C.recFirstZero, () => "");
  add("backlogGone", C.recBacklogGone, () => "");
  add(FASTEST_WEEK, C.recFastestWeek, (x) => replyTime(x.value));
  const ms = Object.keys(r)
    .filter((k) => /^d\d+$/.test(k))
    .map((k) => Number(k.slice(1)))
    .sort((a, b) => a - b);
  for (const m of ms) add(`d${m}`, C.recMilestone(m), () => "");
  return rows;
}

/** Same merge rule as the core's `merge_records` (shown in the same frame as a refresh). */
export function mergeRecords(stored: Records, fresh: Records, today: string): Records {
  const out: Records = { ...stored };
  for (const [id, f] of Object.entries(fresh)) {
    const s = out[id];
    if (!s) out[id] = f;
    else if (/^d\d+$|^firstZero$|^backlogGone$/.test(id)) continue;
    else if (s.day === today && f.day === today) out[id] = f;
    else if ((id === "lowestInbox" || id === FASTEST_WEEK ? f.value < s.value : f.value > s.value)) out[id] = f;
  }
  return out;
}

// ── recap ──────────────────────────────────────────────────────────────────────────────
/** The first day of the week holding `day` (locale first weekday, 0 = Sunday). */
export function weekStart(day: string, firstWeekday: number): string {
  return addDays(day, -((weekday(day) - firstWeekday + 7) % 7));
}

export function recap(d: InsightsData, baseline: Baseline, firstWeekday: number): { week: string; text: string } | null {
  const ws = weekStart(d.today, firstWeekday);
  if (d.recapWeek === ws) return null;
  const lastFrom = addDays(ws, -7);
  const rows = d.activity.counts.filter((c) => c.day >= lastFrom && c.day < ws);
  const n = handled(rows);
  if (n < RECAP_MIN_DECISIONS) return null;
  const sv = saved(rows, baseline);
  const ds = d.activity.days.filter((x) => x.day >= lastFrom && x.day < ws);
  const open = ds.find((x) => x.inboxOpen !== null)?.inboxOpen ?? null;
  const close = [...ds].reverse().find((x) => x.inboxClose !== null)?.inboxClose ?? null;
  return { week: ws, text: C.recap(n, sv && sv.secs >= 60 ? duration(sv.secs) : null, open, close) };
}

export const sinceLine = (d: InsightsData) => (d.activity.start ? C.since(d.activity.start.day) : C.sinceNoStart);
export const readingLine = (d: InsightsData) => {
  if (d.mailDone || !d.mailReady) return null;
  return C.reading(monthYear(d.mailBackTo ?? d.today));
};
export { longDay };
