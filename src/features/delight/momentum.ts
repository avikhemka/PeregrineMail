// Momentum (docs/delight-and-focus.md §8, §10): the message slot, pace, inbox milestones and the
// level / motion gate. Pure state, no React, so the rules are unit-tested; components subscribe.

import { getSetting } from "../settings/store";
import { plural } from "../../lib/format";
import { copy } from "./copy";

export type Level = "full" | "quiet" | "off";

export function level(): Level {
  try {
    return getSetting("delight.level") ?? "full";
  } catch {
    return "full";
  }
}

let watching = false;

/** Motion is off under reduced motion or a level other than full (`:root[data-delight-motion]`);
 *  follows the system setting while the app runs. */
export function applyMotion(): void {
  if (typeof document === "undefined") return;
  const mq = typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : null;
  if (mq && !watching && typeof mq.addEventListener === "function") {
    watching = true;
    mq.addEventListener("change", applyMotion);
  }
  const reduce = !!mq?.matches;
  document.documentElement.dataset.delightMotion = reduce || level() !== "full" ? "off" : "on";
}

// ── message slot ──

export interface SlotMessage {
  id: number;
  text: string;
  /** Muted second part ("Next: New today · 9"). */
  next?: string;
  pri: number;
  /** Conversations whose undo retracts it. */
  ids: string[];
}

/** Shown this long, then it fades out. */
export const SLOT_SHOW_MS = 2400;
/** Non-section messages: at most one per this long (the rest are dropped, never queued). */
export const SLOT_GAP_MS = 20_000;

type Listener = () => void;

export class MessageSlot {
  current: SlotMessage | null = null;
  private seq = 0;
  private lastOtherAt = -Infinity;
  private fired = new Set<string>();
  private firedDay = "";
  private timer: ReturnType<typeof setTimeout> | null = null;
  private listeners = new Set<Listener>();
  version = 0;
  now: () => number = () => Date.now();
  day: () => string = () => new Date().toDateString();
  /** The slot only shows at level full. */
  enabled: () => boolean = () => level() === "full";

  subscribe = (fn: Listener): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  getVersion = (): number => this.version;
  private emit(): void {
    this.version++;
    for (const l of this.listeners) l();
  }

  /** Offer a fact that just became true. `section`: a section-finished line (always shows);
   *  `once`: a threshold key that fires once per day. Returns whether it shows. */
  offer(m: { text: string; next?: string; pri: number; ids?: string[]; section?: boolean; once?: string }): boolean {
    if (!this.enabled()) return false;
    const day = this.day();
    if (day !== this.firedDay) {
      this.firedDay = day;
      this.fired.clear();
    }
    if (m.once && this.fired.has(m.once)) return false;
    const now = this.now();
    if (!m.section) {
      if (now - this.lastOtherAt < SLOT_GAP_MS) return false;
      // A section line on screen outranks a lower-priority fact.
      if (this.current && this.current.pri <= m.pri) return false;
    }
    if (m.once) this.fired.add(m.once);
    if (!m.section) this.lastOtherAt = now;
    this.current = { id: ++this.seq, text: m.text, next: m.next, pri: m.pri, ids: m.ids ?? [] };
    if (this.timer) clearTimeout(this.timer);
    const id = this.current.id;
    this.timer = setTimeout(() => {
      if (this.current?.id === id) {
        this.current = null;
        this.emit();
      }
    }, SLOT_SHOW_MS);
    this.emit();
    return true;
  }

  /** Z reversed what triggered it: it goes. */
  retract(ids: string[]): void {
    if (this.current && this.current.ids.some((i) => ids.includes(i))) {
      this.current = null;
      this.emit();
    }
  }

  clear(): void {
    if (this.current) {
      this.current = null;
      this.emit();
    }
  }
}

export const messageSlot = new MessageSlot();

// ── projection (§9.2.5) ──
/** "At this week's pace: about 25 min a day for 2 weeks": from 3 active days in the last 7,
 *  never past 12 weeks. The end card and Insights' card 3 share it. */
export function projectionLine(pace: { activeDays: number; decisionsPerDay: number; focusMinPerDay: number } | null | undefined, backlog: number | null): string | null {
  if (!pace || pace.activeDays < 3 || !backlog || backlog <= 0 || pace.decisionsPerDay <= 0) return null;
  const daysNeeded = Math.ceil(backlog / pace.decisionsPerDay);
  const weeks = Math.ceil(daysNeeded / 7);
  if (weeks > 12) return null;
  return copy.projection(Math.max(1, Math.round(pace.focusMinPerDay)), daysNeeded < 7 ? plural(daysNeeded, "day") : plural(weeks, "week"));
}

// ── pace (§8.5) ──

/** Median gap between the last 20 decisions, gaps over 2 min removed (ms); null when too few. */
export function paceGap(times: readonly number[]): number | null {
  const t = times.slice(-21);
  const gaps: number[] = [];
  for (let i = 1; i < t.length; i++) {
    const g = t[i] - t[i - 1];
    if (g > 0 && g <= 120_000) gaps.push(g);
  }
  if (!gaps.length) return null;
  gaps.sort((a, b) => a - b);
  const n = gaps.length;
  return n % 2 ? gaps[(n - 1) / 2] : (gaps[n / 2 - 1] + gaps[n / 2]) / 2;
}

/** The pace line, or null (under 10 decisions or 2 active minutes, or idle for 2 minutes). */
export function paceLine(o: { decisions: number; activeMs: number; times: readonly number[]; sectionLeft: number; now: number }): { kind: "clear"; mins: number } | { kind: "hour"; perHour: number } | null {
  if (o.decisions < 10 || o.activeMs < 120_000) return null;
  const last = o.times[o.times.length - 1];
  if (last === undefined || o.now - last > 120_000) return null;
  const gap = paceGap(o.times);
  if (!gap) return null;
  const mins = (o.sectionLeft * gap) / 60_000;
  if (o.sectionLeft > 0 && mins < 90) return { kind: "clear", mins };
  return { kind: "hour", perHour: Math.floor(3_600_000 / gap) };
}

// ── inbox milestones (§10) ──

/** The lowest milestone crossed going down from `prev` to `cur` (null: none). Multiples of
 *  100; at 2,000 or more, multiples of 500. */
export function milestoneCrossed(prev: number, cur: number): number | null {
  if (cur >= prev) return null;
  let hit: number | null = null;
  for (let t = Math.floor(prev / 100) * 100; t > cur; t -= 100) {
    if (t > prev || t <= 0) continue;
    if (t >= 2000 && t % 500 !== 0) continue;
    hit = t;
  }
  return hit;
}

export const MILESTONE_GAP_MS = 10 * 60_000;
/** Milestones only when the day opened at this many or more. */
export const MILESTONE_FLOOR = 200;

export class Milestones {
  private fired = new Set<number>();
  private day = "";
  private lastAt = -Infinity;
  /** The day's first inbox count. */
  open: number | null = null;
  private last: number | null = null;

  /** A new inbox total after a user action. Returns the threshold to announce, or null. */
  observe(total: number, o: { day: string; now: number; userAction: boolean; composing: boolean }): number | null {
    if (o.day !== this.day) {
      this.day = o.day;
      this.fired.clear();
      this.open = total;
      this.last = total;
      return null;
    }
    const prev = this.last ?? total;
    this.last = total;
    if (!o.userAction || (this.open ?? 0) < MILESTONE_FLOOR) return null;
    const t = milestoneCrossed(prev, total);
    if (t === null || this.fired.has(t)) return null;
    this.fired.add(t);
    if (o.composing || o.now - this.lastAt < MILESTONE_GAP_MS) return null;
    this.lastAt = o.now;
    return t;
  }
}

export const milestones = new Milestones();
