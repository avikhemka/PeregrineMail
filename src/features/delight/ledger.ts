// The activity ledger (docs/delight-and-focus.md §6): counts what the user got through, in
// memory (O(1) on the key path, no bridge call), flushed to the app DB every 5 s, on blur, on
// Focus exit and on quit. Fire-and-forget. Z takes the credit back. Level Off records nothing.
//
// Each conversation counts once per (day, kind): a redo never counts twice. A bulk action
// counts every conversation it handled but earns time once (one keyed or clicked record, the
// rest as `bulk`). Replies count at the actual send (after the undo window).

import { getSetting } from "../settings/store";
import { activityApi, localDay, type ActivitySummary, type CountDelta, type DailyDelta } from "./api";
import { DECISION_KINDS, handled, saved, type CountLike, type Saved } from "./timeModel";

export type Kind = "done" | "trash" | "spam" | "moved" | "muted" | "snoozed" | "thinking" | "replied" | "skipped";
/** Counted by Peregrine itself at a confirmed send or on a timer (docs/insights.md §5.1). */
export type AutoKind = "words_sent" | "words_replied" | "chip_sent" | "chip_words" | "fix_fact" | "fix_unsupported" | "fix_style" | "fix_promise" | "summary_shown" | "summary_msgs";
export type Surface = "focus" | "list" | "thread" | "compose";
export type Via = "key" | "click" | "bulk" | "auto";

/** A key or a click: whichever came last (within a moment) made the action. */
let lastKeyAt = -Infinity;
let lastPointerAt = -Infinity;
let hooked = false;
function hook(): void {
  if (hooked || typeof window === "undefined" || typeof window.addEventListener !== "function") return;
  hooked = true;
  window.addEventListener("keydown", () => void (lastKeyAt = performance.now()), { capture: true, passive: true });
  window.addEventListener("pointerdown", () => void (lastPointerAt = performance.now()), { capture: true, passive: true });
}

/** How the action being taken now was made. */
export function currentVia(): "key" | "click" {
  hook();
  return lastPointerAt > lastKeyAt && performance.now() - lastPointerAt < 2000 ? "click" : "key";
}

/** For tests. */
export function noteVia(v: "key" | "click"): void {
  if (v === "key") lastKeyAt = performance.now();
  else lastPointerAt = performance.now();
}

const FLUSH_MS = 5000;

interface Entry {
  ids: string[];
  deltas: CountDelta[];
  day: string;
  reversed: boolean;
}

type Listener = () => void;

export class Ledger {
  /** Today's counts, keyed "kind|surface|via" (seeded from the app DB, then local). */
  private counts = new Map<string, number>();
  day: string;
  private pending = new Map<string, number>();
  private daily: Required<DailyDelta> = { focusSessions: 0, focusMs: 0, caughtUp: false, zeros: 0 };
  private dirty = false;
  private seen = new Set<string>();
  private entries: Entry[] = [];
  private listeners = new Set<Listener>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  version = 0;
  /** Writes go here (tests swap it). */
  sink: (b: { day: string; counts: CountDelta[]; daily: DailyDelta }) => void | Promise<unknown> = (b) => activityApi.bump(b).catch(() => undefined);
  /** Flushes sent (a summary read checks none landed while it ran). */
  flushes = 0;
  private lastFlush: Promise<unknown> = Promise.resolve();
  /** Told what a seed added per "kind|surface|via" (the focus session's base follows it). */
  onSeed: ((added: Map<string, number>) => void) | null = null;
  /** The clock (tests). */
  now: () => Date = () => new Date();
  /** Whether recording is on (level Off records nothing). */
  enabled: () => boolean = () => {
    try {
      return getSetting("delight.level") !== "off";
    } catch {
      return true;
    }
  };

  constructor() {
    this.day = localDay(this.now());
  }

  subscribe = (fn: Listener): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  getVersion = (): number => this.version;
  private emit(): void {
    this.version++;
    for (const l of this.listeners) l();
  }

  private rollover(): string {
    const d = localDay(this.now());
    if (d !== this.day) {
      this.flush();
      this.day = d;
      this.counts.clear();
      this.seen.clear();
    }
    return d;
  }

  private add(c: CountDelta): void {
    const k = `${c.kind}|${c.surface}|${c.via}`;
    this.counts.set(k, Math.max(0, (this.counts.get(k) ?? 0) + c.n));
    this.pending.set(k, (this.pending.get(k) ?? 0) + c.n);
    this.dirty = true;
  }

  private schedule(): void {
    if (this.timer || typeof setTimeout !== "function") return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, FLUSH_MS);
  }

  /** Record a decision (or reply / skip) on these conversations. Returns the counted ids. */
  record(kind: Kind, surface: Surface, via: Via, ids: string[], total = ids.length): string[] {
    if (!this.enabled() || !ids.length) return [];
    const day = this.rollover();
    const fresh = ids.filter((id) => !this.seen.has(`${kind}|${id}`));
    if (!fresh.length) return [];
    for (const id of fresh) this.seen.add(`${kind}|${id}`);
    // A select-all names only its loaded rows: the rest count too.
    const count = fresh.length + Math.max(0, total - ids.length);
    const deltas: CountDelta[] = [];
    if (count > 1 || via === "bulk") {
      // Handled: all of them; time: once (the one record made by key or click).
      const one = via === "bulk" ? currentVia() : via;
      deltas.push({ kind, surface, via: one, n: 1 });
      if (count > 1) deltas.push({ kind, surface, via: "bulk", n: count - 1 });
    } else deltas.push({ kind, surface, via, n: 1 });
    for (const d of deltas) this.add(d);
    this.entries.push({ ids: fresh, deltas, day, reversed: false });
    if (this.entries.length > 500) this.entries.shift();
    this.schedule();
    this.emit();
    return fresh;
  }

  /** Z: take back the newest credit of each of these kinds recorded for any of these
   *  conversations (all kinds when none are given: the newest entry only). */
  reverse(ids: string[], kinds?: Kind[]): boolean {
    const want = new Set(ids);
    let any = false;
    for (const kind of kinds ?? [null]) {
      for (let i = this.entries.length - 1; i >= 0; i--) {
        const e = this.entries[i];
        if (e.reversed || !e.ids.some((id) => want.has(id))) continue;
        if (kind && !e.deltas.some((d) => d.kind === kind)) continue;
        e.reversed = true;
        any = true;
        for (const id of e.ids) for (const d of e.deltas) this.seen.delete(`${d.kind}|${id}`);
        if (e.day === this.day) for (const d of e.deltas) this.add({ ...d, n: -d.n });
        else this.sink({ day: e.day, counts: e.deltas.map((d) => ({ ...d, n: -d.n })), daily: {} });
        break;
      }
    }
    if (any) {
      this.schedule();
      this.emit();
    }
    return any;
  }

  /** Insights' counts (docs/insights.md §5.1): `via = auto`, never a decision, never time, no
   *  per-conversation dedupe (the callers count once: a confirmed send, a 1.5 s timer). Level
   *  Off records nothing. */
  recordAuto(kind: AutoKind, surface: Surface, n: number): void {
    if (!this.enabled() || !(n > 0)) return;
    this.rollover();
    this.add({ kind, surface, via: "auto", n: Math.floor(n) });
    this.schedule();
    this.emit();
  }

  /** Daily figures (focus sessions and time, caught up, views taken to zero). */
  addDaily(d: DailyDelta): void {
    if (!this.enabled()) return;
    this.rollover();
    this.daily.focusSessions += d.focusSessions ?? 0;
    this.daily.focusMs += d.focusMs ?? 0;
    this.daily.caughtUp ||= !!d.caughtUp;
    this.daily.zeros += d.zeros ?? 0;
    this.dirty = true;
    this.schedule();
  }

  /** Write what is pending (fire-and-forget; the promise settles when the write did, for a
   *  summary read that must see it). Also asks Rust for an inbox sample. */
  flush(): Promise<unknown> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.dirty || !this.enabled()) {
      this.dirty = false;
      return this.lastFlush;
    }
    const counts: CountDelta[] = [];
    for (const [k, n] of this.pending) {
      if (!n) continue;
      const [kind, surface, via] = k.split("|");
      counts.push({ kind, surface, via, n });
    }
    const daily = { ...this.daily };
    this.pending.clear();
    this.daily = { focusSessions: 0, focusMs: 0, caughtUp: false, zeros: 0 };
    this.dirty = false;
    this.flushes++;
    this.lastFlush = Promise.resolve(this.sink({ day: this.day, counts, daily })).catch(() => undefined);
    return this.lastFlush;
  }

  /** Seed today's counts from the app DB (launch; what was flushed before this run). */
  seed(s: ActivitySummary): void {
    if (s.today !== this.day) return;
    // What was stored, plus what this run recorded and has not flushed yet.
    const added = new Map<string, number>();
    for (const r of s.counts) {
      if (r.day !== this.day) continue;
      const k = `${r.kind}|${r.surface}|${r.via}`;
      const next = Math.max(0, r.n + (this.pending.get(k) ?? 0));
      added.set(k, next - (this.counts.get(k) ?? 0));
      this.counts.set(k, next);
    }
    this.onSeed?.(added);
    this.emit();
  }

  /** Today's counts as rows. */
  todayRows(): CountLike[] {
    const out: CountLike[] = [];
    for (const [k, n] of this.counts) {
      const [kind, surface, via] = k.split("|");
      out.push({ kind, surface, via, n });
    }
    return out;
  }

  /** Whether this conversation has a decision credited today (not taken back). */
  isDecided(id: string): boolean {
    for (const k of DECISION_KINDS) if (this.seen.has(`${k}|${id}`)) return true;
    return false;
  }

  /** Conversations handled today. */
  handledToday(): number {
    return handled(this.todayRows());
  }

  savedToday(): Saved | null {
    const b = (() => {
      try {
        return getSetting("delight.baseline");
      } catch {
        return "mouse" as const;
      }
    })();
    return saved(this.todayRows(), b);
  }

  /** Install the flush triggers (window blur, quit). */
  install(): void {
    if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
    hook();
    window.addEventListener("blur", () => this.flush());
    window.addEventListener("beforeunload", () => this.flush());
    window.addEventListener("pagehide", () => this.flush());
  }

  /** "Clear activity history": nothing local either. */
  clear(): void {
    this.counts.clear();
    this.pending.clear();
    this.seen.clear();
    this.entries = [];
    this.daily = { focusSessions: 0, focusMs: 0, caughtUp: false, zeros: 0 };
    this.dirty = false;
    this.emit();
  }
}

export const ledger = new Ledger();
