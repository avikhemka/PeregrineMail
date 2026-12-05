// Smart routing in TypeScript (docs/delight-and-focus.md §2): the same rules as Rust's
// `focus::build`, for the browser mock (`pnpm dev`, e2e, the UI bench) and the section help.
// Rust is the source of truth in the app; `routing.test` cases mirror `focus/tests.rs`.

import type { FocusOrder, FocusSignals } from "./api";

export const NEEDS_DAYS = 14;
export const BATCH_MIN = 3;
const DAY = 86_400;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export interface RouteRow {
  id: string;
  /** The view's own time (seconds). */
  ts: number;
  /** Last received (falls back to ts). */
  when: number;
  signals: FocusSignals;
  primary: string | null;
  /** Think later: [back at | null, parked at]. */
  pile?: [number | null, number];
}

export interface Clock {
  /** Session start, unix seconds. */
  t0: number;
  /** Minutes east of UTC. */
  tzMin: number;
}

const localDay = (c: Clock, t: number) => Math.floor((t + c.tzMin * 60) / DAY);
export const midnight = (c: Clock) => localDay(c, c.t0) * DAY - c.tzMin * 60;

function ym(c: Clock, t: number): [number, number] {
  const d = new Date(localDay(c, t) * DAY * 1000);
  return [d.getUTCFullYear(), d.getUTCMonth()];
}

export const waitingOnYou = (s: FocusSignals) => s.person === true && s.waiting && (s.direct === true || s.ask);

/** Smart's section id of a row. */
export function smartSection(r: RouteRow, c: Clock): string {
  if (r.pile) return r.pile[0] !== null ? "back" : "pile";
  if (waitingOnYou(r.signals) && r.when >= c.t0 - NEEDS_DAYS * DAY) return "needs";
  const mid = midnight(c);
  if (r.when >= mid) return "today";
  if (r.when >= mid - 7 * DAY) return "week";
  const [y, m] = ym(c, r.when);
  return `m:${y}-${String(m + 1).padStart(2, "0")}`;
}

function plainSection(r: RouteRow, c: Clock): string {
  if (r.ts >= midnight(c)) return "today";
  const [y, m] = ym(c, r.ts);
  return `m:${y}-${String(m + 1).padStart(2, "0")}`;
}

/** Walk order of sections: needs, today, week, newer months first, back, pile. */
function secRank(id: string): number {
  if (id === "needs") return -3e6;
  if (id === "today") return -2e6;
  if (id === "week") return -1e6;
  if (id === "back") return 1e6;
  if (id === "pile") return 2e6;
  const [y, m] = id.slice(2).split("-").map(Number);
  return -(y * 12 + m);
}

/** The bar's label (Rust's `Sec::label`). `plain`: Newest / Oldest, where a month holds recent
 *  mail too, so it reads "November", not "Backlog · Nov". */
export function sectionLabel(id: string, year: number, plain = false): string {
  if (id === "needs") return "Needs you";
  if (id === "today") return "New today";
  if (id === "week") return "This week";
  if (id === "back") return "Back";
  if (id === "pile") return "On the pile";
  const [y, m] = id.slice(2).split("-").map(Number);
  if (plain) return monthName(id, year) ?? id;
  return y === year ? `Backlog · ${MONTHS[m - 1]}` : `Backlog · ${MONTHS[m - 1]} ${y}`;
}

const FULL_MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** The month's full name for a section id ("m:2026-08" → "August"); with `year` given, a month
 *  of another year carries its year ("August 2025"), so two Augusts never read the same. */
export function monthName(id: string, year?: number): string | null {
  if (!id.startsWith("m:")) return null;
  const y = Number(id.slice(2, 6));
  const name = FULL_MONTHS[Number(id.slice(7)) - 1];
  if (!name) return null;
  return year !== undefined && y !== year ? `${name} ${y}` : name;
}

/** The local year of a session's start (`t0` in ms, offset in minutes). */
export function sessionYear(t0: number, tzOffsetMin: number): number {
  return new Date(t0 + tzOffsetMin * 60_000).getUTCFullYear();
}

function tier(r: RouteRow, sec: string): number {
  const s = r.signals;
  if (sec === "needs" || sec === "back" || sec === "pile") return 0;
  if (sec === "today" || sec === "week") return s.person === true ? 0 : s.person === false ? 1 : 2;
  if (s.person === true) return waitingOnYou(s) ? 0 : 1;
  return s.person === false ? 2 : 3;
}

const automated = (sec: string, t: number) => ((sec === "today" || sec === "week") && t === 1) || (sec.startsWith("m:") && t === 2);

function timeKey(r: RouteRow, sec: string, t: number): number {
  if (sec === "needs" || (sec.startsWith("m:") && t === 0)) return r.when;
  if (sec === "back") return r.pile?.[0] ?? 0;
  if (sec === "pile") return r.pile?.[1] ?? 0;
  return -r.when;
}

export interface Routed {
  order: RouteRow[];
  sections: { id: string; start: number; total: number }[];
  section: string[];
  batch: ({ index: number; size: number } | null)[];
}

export function route(rows: RouteRow[], order: FocusOrder, c: Clock): Routed {
  const n = rows.length;
  if (order !== "smart") {
    const idx = rows.map((_, i) => i);
    idx.sort((a, b) => (order === "newest" ? rows[b].ts - rows[a].ts : rows[a].ts - rows[b].ts) || (rows[a].id < rows[b].id ? -1 : rows[a].id > rows[b].id ? 1 : 0));
    const sec = idx.map((i) => plainSection(rows[i], c));
    return assemble(idx.map((i) => rows[i]), sec, new Array(n).fill(null));
  }
  const secs = rows.map((r) => smartSection(r, c));
  const tiers = rows.map((r, i) => tier(r, secs[i]));
  const groups = new Map<string, number[]>();
  rows.forEach((r, i) => {
    if (automated(secs[i], tiers[i]) && r.primary) {
      const k = `${secs[i]}\u0000${r.primary}`;
      groups.set(k, [...(groups.get(k) ?? []), i]);
    }
  });
  const bySec = new Map<string, { size: number; newest: number; key: string; members: number[] }[]>();
  for (const [k, members] of groups) {
    if (members.length < BATCH_MIN) continue;
    const [sec, key] = k.split("\u0000");
    const list = bySec.get(sec) ?? [];
    list.push({ size: members.length, newest: Math.max(...members.map((m) => rows[m].when)), key, members });
    bySec.set(sec, list);
  }
  const rank = new Array<number>(n).fill(Number.MAX_SAFE_INTEGER);
  const size = new Array<number>(n).fill(0);
  for (const list of bySec.values()) {
    list.sort((a, b) => b.size - a.size || b.newest - a.newest || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    list.forEach((b, k) => b.members.forEach((m) => ((rank[m] = k), (size[m] = b.size))));
  }
  const idx = rows.map((_, i) => i);
  idx.sort(
    (a, b) =>
      secRank(secs[a]) - secRank(secs[b]) ||
      tiers[a] - tiers[b] ||
      rank[a] - rank[b] ||
      timeKey(rows[a], secs[a], tiers[a]) - timeKey(rows[b], secs[b], tiers[b]) ||
      (rows[a].id < rows[b].id ? -1 : rows[a].id > rows[b].id ? 1 : 0),
  );
  const seen = new Map<string, number>();
  const batch = idx.map((i) => {
    if (!size[i]) return null;
    const k = `${secs[i]}:${rank[i]}`;
    const at = seen.get(k) ?? 0;
    seen.set(k, at + 1);
    return { index: at, size: size[i] };
  });
  return assemble(
    idx.map((i) => rows[i]),
    idx.map((i) => secs[i]),
    batch,
  );
}

function assemble(order: RouteRow[], section: string[], batch: Routed["batch"]): Routed {
  const sections: Routed["sections"] = [];
  section.forEach((s, p) => {
    const last = sections[sections.length - 1];
    if (last && last.id === s) last.total++;
    else sections.push({ id: s, start: p, total: 1 });
  });
  return { order, sections, section, batch };
}
