// Think later pile state the lists need synchronously (docs/focus-mode.md §5).
//
//  - entries: the pile as Rust last listed it, with this window's own changes on top (a park
//             or un-park shows at once; the bridge call follows). Rust leaves parked threads out
//             of every inbox view; until the list requeries, `hidesIn` does the same here.
//  - last:    the newest park / un-park, for Z.
//
// A list read that started before a local change is dropped (it would show the old pile).

import type { View } from "../../lib/api";
import { focusApi, type ThinkLaterEntry } from "./api";

type Listener = () => void;

export const THINK_LATER_VIEW: View = { kind: "role", role: "thinklater" };

export function isThinkLaterView(v: View): boolean {
  return v.kind === "role" && v.role === "thinklater";
}

/** Views a parked conversation is left out of (Rust does it for the per-account inbox too). */
export function isInboxView(v: View): boolean {
  return v.kind === "split" || (v.kind === "role" && v.role === "inbox");
}

export interface ThinkLaterChange {
  /** Entries before the change, by thread id (null: not on the pile). */
  before: Map<string, ThinkLaterEntry | null>;
  /** What the change did: "park" (or re-park / new time) or "unpark". */
  kind: "park" | "unpark";
  at: number;
  /** The change's bridge call (an undo waits for it). */
  pending?: Promise<unknown>;
}

export class ThinkLaterStore {
  private entries = new Map<string, ThinkLaterEntry>();
  private listeners = new Set<Listener>();
  /** Bumped by every local change: a list read that started before it is stale. */
  private gen = 0;
  private loaded = false;
  last: ThinkLaterChange | null = null;
  version = 0;

  /** Bound (useSyncExternalStore takes it as is). */
  subscribe = (fn: Listener): (() => void) => {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  };

  private emit() {
    this.version++;
    for (const l of this.listeners) l();
  }

  get(id: string): ThinkLaterEntry | undefined {
    return this.entries.get(id);
  }

  has(id: string): boolean {
    return this.entries.has(id);
  }

  isParked(id: string): boolean {
    const e = this.entries.get(id);
    return !!e && e.backAt === null;
  }

  /** Conversations on the pile (parked or back). */
  count(): number {
    return this.entries.size;
  }

  /** Unread conversations that are parked (the inbox's unread badge leaves them out). */
  parkedUnread(): number {
    let n = 0;
    for (const e of this.entries.values()) if (e.backAt === null && e.unread) n++;
    return n;
  }

  /** `parkedUnread()` for one account (the sidebar's per-account count). */
  parkedUnreadBy(accountId: string): number {
    let n = 0;
    for (const e of this.entries.values()) if (e.backAt === null && e.unread && e.accountId === accountId) n++;
    return n;
  }

  isLoaded(): boolean {
    return this.loaded;
  }

  /** True when the list of `view` must not show `id` (until Rust's own answer has it right). */
  hidesIn(view: View, id: string): boolean {
    if (isThinkLaterView(view)) return this.loaded && !this.entries.has(id);
    return isInboxView(view) && this.isParked(id);
  }

  /** Any row the list of `view` could hide (cheap pre-check for the projection). */
  hidesAnyIn(view: View): boolean {
    if (isThinkLaterView(view)) return this.loaded;
    if (!isInboxView(view)) return false;
    for (const e of this.entries.values()) if (e.backAt === null) return true;
    return false;
  }

  /** Replace the pile with Rust's list (unless a local change happened since `startedGen`). */
  apply(list: ThinkLaterEntry[], startedGen = this.gen): boolean {
    if (startedGen !== this.gen) return false;
    this.entries = new Map(list.map((e) => [e.threadId, e]));
    this.loaded = true;
    this.emit();
    return true;
  }

  /** Park these (now, optimistic). Returns what to restore on failure or Z. */
  park(rows: { id: string; accountId: string; unread?: boolean }[], resurfaceAt: number | null, now = Date.now()): ThinkLaterChange {
    this.gen++;
    const before = new Map<string, ThinkLaterEntry | null>();
    for (const r of rows) {
      const prev = this.entries.get(r.id) ?? null;
      before.set(r.id, prev);
      this.entries.set(r.id, {
        accountId: r.accountId,
        threadId: r.id,
        addedAt: prev && prev.backAt === null ? prev.addedAt : Math.floor(now / 1000),
        resurfaceAt,
        backAt: null,
        backReason: null,
        unread: r.unread ?? prev?.unread ?? false,
      });
    }
    const change: ThinkLaterChange = { before, kind: "park", at: now };
    this.last = change;
    this.emit();
    return change;
  }

  /** Take these off the pile (now, optimistic). */
  unpark(ids: string[], now = Date.now()): ThinkLaterChange {
    this.gen++;
    const before = new Map<string, ThinkLaterEntry | null>();
    for (const id of ids) {
      before.set(id, this.entries.get(id) ?? null);
      this.entries.delete(id);
    }
    const change: ThinkLaterChange = { before, kind: "unpark", at: now };
    this.last = change;
    this.emit();
    return change;
  }

  /** Put back what a change replaced (failure, or Z). */
  restore(change: ThinkLaterChange): void {
    this.gen++;
    for (const [id, e] of change.before) {
      if (e) this.entries.set(id, e);
      else this.entries.delete(id);
    }
    if (this.last === change) this.last = null;
    this.emit();
  }

  /** Tests. */
  reset(): void {
    this.entries.clear();
    this.loaded = false;
    this.last = null;
    this.gen++;
    this.emit();
  }

  // ── keeping up with Rust ──────────────────────────────────────────────

  private refreshing: Promise<void> | null = null;
  private again = false;

  /** Re-read the pile (coalesced: one read at a time, one more if asked meanwhile). */
  refresh(): Promise<void> {
    if (this.refreshing) {
      this.again = true;
      return this.refreshing;
    }
    const gen = this.gen;
    this.refreshing = focusApi
      .thinkLaterList()
      .then(
        (list) => {
          if (!this.apply(list, gen)) this.again = true;
        },
        () => {},
      )
      .finally(() => {
        this.refreshing = null;
        if (this.again) {
          this.again = false;
          void this.refresh();
        }
      });
    return this.refreshing;
  }

  private started: Promise<() => void> | null = null;

  /** Load once and follow `thinklater:changed` and mail changes (unread flags, archived elsewhere). */
  start(): void {
    if (this.started) return;
    void this.refresh();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const soon = () => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        void this.refresh();
      }, 400);
    };
    this.started = Promise.all([focusApi.onThinkLaterChanged(() => void this.refresh()), focusApi.onMailChanged(() => this.entries.size && soon())]).then(
      (offs) => () => offs.forEach((f) => f()),
      () => () => {},
    );
  }
}

export const thinkLaterStore = new ThinkLaterStore();

// Dev and e2e builds: the pile as the UI sees it (tests/e2e-shortcuts state probe).
if (import.meta.env.DEV && typeof window !== "undefined") {
  (window as unknown as { __pgThinkLater?: () => { id: string; parked: boolean; resurfaceAt: number | null }[] }).__pgThinkLater = () =>
    [...thinkLaterStore["entries"].values()].map((e) => ({ id: e.threadId, parked: e.backAt === null, resurfaceAt: e.resurfaceAt }));
}
