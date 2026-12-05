// The running focus session and its page loads (docs/focus-mode.md §4). The shell reads it
// (`useFocus`) and reports decisions; pages come from Rust's `focus_queue`.

import { useSyncExternalStore } from "react";
import type { View } from "../../lib/api";
import { focusApi, type FocusOrder } from "./api";
import { FocusSession, type Decision } from "./session";

/** Conversations per page request. */
export const FOCUS_PAGE = 50;
/** Ask for the next page this many conversations before the loaded queue runs out. */
const PREFETCH_AT = 10;

type Listener = () => void;

class FocusStore {
  session: FocusSession | null = null;
  order: FocusOrder = "smart";
  private listeners = new Set<Listener>();
  version = 0;
  private loading: Promise<void> | null = null;
  /** Bumped per session (a late page of an ended session is dropped). */
  private epoch = 0;

  subscribe = (fn: Listener): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  getVersion = (): number => this.version;

  emit(): void {
    this.version++;
    for (const l of this.listeners) l();
  }

  get active(): boolean {
    return this.session !== null;
  }

  start(view: View, order: FocusOrder): FocusSession {
    this.epoch++;
    this.order = order;
    this.session = new FocusSession(view);
    this.loading = null;
    this.emit();
    void this.load();
    return this.session;
  }

  exit(): void {
    this.epoch++;
    this.session = null;
    this.loading = null;
    this.emit();
  }

  /** Same view, another order: start over, keeping what was decided out of the queue. */
  reorder(order: FocusOrder): void {
    const s = this.session;
    if (!s || order === this.order) return;
    const next = new FocusSession(s.view);
    for (const [id, d] of s.decided) next.decided.set(id, d);
    this.epoch++;
    this.order = order;
    this.session = next;
    this.loading = null;
    this.emit();
    void this.load([...s.decided.keys()]);
  }

  /** Load the next page (the first when nothing is loaded). */
  load(extraSkip: string[] = []): Promise<void> {
    const s = this.session;
    if (!s) return Promise.resolve();
    if (this.loading) return this.loading;
    const epoch = this.epoch;
    const skip = [...s.seenIds(), ...extraSkip];
    this.loading = focusApi.queue(s.view, skip, FOCUS_PAGE, this.order).then(
      (q) => {
        if (epoch !== this.epoch) return;
        this.loading = null;
        // A reorder starts with the decided ones skipped: they are not part of the new walk.
        s.append(
          q.items.filter((i) => !s.decided.has(i.row.id)),
          q.total,
        );
        this.emit();
      },
      (e) => {
        if (epoch !== this.epoch) return;
        this.loading = null;
        s.fail(e && typeof e === "object" && "message" in e ? String((e as { message: unknown }).message) : String(e));
        this.emit();
      },
    );
    return this.loading;
  }

  /** After any move: fetch when at (or near) the end of the loaded queue. */
  private keepAhead(): void {
    const s = this.session;
    if (!s || s.more <= 0) return;
    if (s.phase === "fetching" || s.ahead(PREFETCH_AT).length < PREFETCH_AT) void this.load();
  }

  decide(id: string, kind: Decision): boolean {
    const s = this.session;
    if (!s || !s.decide(id, kind)) return false;
    this.keepAhead();
    this.emit();
    return true;
  }

  skip(): boolean {
    const s = this.session;
    if (!s || !s.skip()) return false;
    this.keepAhead();
    this.emit();
    return true;
  }

  back(): boolean {
    const s = this.session;
    if (!s || !s.back()) return false;
    this.emit();
    return true;
  }

  undecide(ids: string[], opts?: { stay?: boolean }): boolean {
    const s = this.session;
    if (!s || !s.undecide(ids, opts)) return false;
    this.emit();
    return true;
  }

  revisitSkipped(): boolean {
    const s = this.session;
    if (!s || !s.revisitSkipped()) return false;
    this.emit();
    return true;
  }
}

export const focusStore = new FocusStore();

/** Re-render on every focus change; returns the session (null outside focus). */
export function useFocus(): FocusSession | null {
  useSyncExternalStore(focusStore.subscribe, focusStore.getVersion);
  return focusStore.session;
}

/** Views focus can walk: Inbox, a split, a mailbox, Think later. */
export function focusable(v: View): boolean {
  if (v.kind === "split" || v.kind === "mailbox") return true;
  return v.role === "inbox" || v.role === "thinklater";
}
