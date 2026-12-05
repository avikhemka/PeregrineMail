// The running focus session and its page loads (docs/delight-and-focus.md §3.2). The shell
// reads it (`useFocus`) and reports decisions; pages come from Rust's `focus_queue`, asked with
// the session the UI made (id, t0, zone) so a restart resumes on the same routing.

import { useSyncExternalStore } from "react";
import type { View } from "../../lib/api";
import { focusApi, type FocusOrder, type FocusSessionArg } from "./api";
import { FocusSession, type Decision } from "./session";

/** Conversations per page request. */
export const FOCUS_PAGE = 50;
/** Ask for the next page this many conversations before the loaded walk runs out. */
const PREFETCH_AT = 10;
/** Warm the next section's first conversations when this many (or fewer) are left in this one. */
const WARM_NEXT_AT = 3;

type Listener = () => void;
/** Observers of decisions (the delight layer): kind "skip" for J, "undo" for Z. */
export type FocusEvent =
  | { kind: "decide"; id: string; decision: Decision; section: string | null }
  | { kind: "skip"; id: string }
  | { kind: "undo"; ids: string[] }
  | { kind: "start" }
  | { kind: "exit"; session: FocusSession };

/** A random u64 as a decimal string (the session id Rust keys its capture by). */
function sessionId(): string {
  const a = new Uint32Array(2);
  crypto.getRandomValues(a);
  return ((BigInt(a[0]) << 32n) | BigInt(a[1])).toString();
}

class FocusStore {
  session: FocusSession | null = null;
  private listeners = new Set<Listener>();
  private observers = new Set<(e: FocusEvent) => void>();
  version = 0;
  private loading: Promise<void> | null = null;
  /** Bumped per session (a late page of an ended session is dropped). */
  private epoch = 0;

  get order(): FocusOrder {
    return this.session?.order ?? "smart";
  }

  subscribe = (fn: Listener): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  observe(fn: (e: FocusEvent) => void): () => void {
    this.observers.add(fn);
    return () => this.observers.delete(fn);
  }

  private tell(e: FocusEvent): void {
    for (const o of this.observers) o(e);
  }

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
    const arg: FocusSessionArg = { id: sessionId(), t0: Date.now(), tzOffsetMin: -new Date().getTimezoneOffset() };
    this.session = new FocusSession(view, arg, order);
    this.loading = null;
    this.tell({ kind: "start" });
    this.emit();
    void this.load();
    return this.session;
  }

  exit(): void {
    const s = this.session;
    this.epoch++;
    this.session = null;
    this.loading = null;
    if (s) {
      void focusApi.end(s.arg.id).catch(() => undefined);
      this.tell({ kind: "exit", session: s });
    }
    this.emit();
  }

  /** Same session, another order: the walk's decisions and skips are kept; an order already
   *  loaded resumes on its saved conversation with no request. */
  reorder(order: FocusOrder): void {
    const s = this.session;
    if (!s || order === s.order) return;
    const needs = s.reorder(order);
    this.loading = null;
    this.emit();
    if (needs) void this.load();
  }

  /** Load the page the walk needs (the first, or the one starting at the section it waits in).
   *  `from`: a section to load ahead (prefetch). */
  load(from?: string): Promise<void> {
    const s = this.session;
    if (!s) return Promise.resolve();
    if (this.loading) return this.loading;
    const epoch = this.epoch;
    const order = s.order;
    const w = s.walk;
    const at = from ?? s.waitingAt?.section ?? (w.sections.length ? undefined : undefined);
    const decided = [...s.decided.keys()];
    this.loading = focusApi.queue(s.view, s.arg, order, s.seenIds(), decided, FOCUS_PAGE, at).then(
      (q) => {
        if (epoch !== this.epoch) return;
        this.loading = null;
        s.append(q, order, decided);
        this.emit();
        this.keepAhead();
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

  /** After any move: fetch what the walk waits for, the next page before it runs out, and the
   *  next section's head when this section is nearly done. */
  private keepAhead(): void {
    const s = this.session;
    if (!s || this.loading) return;
    if (s.phase === "fetching") {
      void this.load();
      return;
    }
    if (s.phase !== "walking") return;
    const la = s.lookahead(PREFETCH_AT);
    if (la.count < PREFETCH_AT && la.gap) {
      void this.load(la.gap);
      return;
    }
    const sec = s.currentSection();
    const nextUnloaded = s.nextSectionLoaded();
    if (sec && nextUnloaded && s.sectionLeft(sec.id) <= WARM_NEXT_AT) void this.load(nextUnloaded);
  }

  decide(id: string, kind: Decision): boolean {
    const s = this.session;
    if (!s) return false;
    const section = s.sectionOf(id);
    if (!s.decide(id, kind)) return false;
    this.tell({ kind: "decide", id, decision: kind, section });
    this.keepAhead();
    this.emit();
    return true;
  }

  skip(): boolean {
    const s = this.session;
    if (!s) return false;
    const id = s.currentId;
    if (!s.skip()) return false;
    if (id) this.tell({ kind: "skip", id });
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

  nextSection(): boolean {
    const s = this.session;
    if (!s || !s.nextSection()) return false;
    this.keepAhead();
    this.emit();
    return true;
  }

  prevSection(): boolean {
    const s = this.session;
    if (!s || !s.prevSection()) return false;
    this.keepAhead();
    this.emit();
    return true;
  }

  jumpTo(section: string): boolean {
    const s = this.session;
    if (!s || !s.jumpTo(section)) return false;
    this.keepAhead();
    this.emit();
    return true;
  }

  continueAfterCheckpoint(): boolean {
    const s = this.session;
    if (!s || !s.continueAfterCheckpoint()) return false;
    this.keepAhead();
    this.emit();
    return true;
  }

  undecide(ids: string[], opts?: { stay?: boolean }): boolean {
    const s = this.session;
    if (!s || !s.undecide(ids, opts)) return false;
    if (!opts?.stay) this.tell({ kind: "undo", ids });
    this.emit();
    return true;
  }

  revisitSkipped(): boolean {
    const s = this.session;
    if (!s || !s.revisitSkipped()) return false;
    this.keepAhead();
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
