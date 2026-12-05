// The running focus session and its page loads (docs/delight-and-focus.md §3.2). The shell
// reads it (`useFocus`) and reports decisions; pages come from Rust's `focus_queue`, asked with
// the session the UI made (id, t0, zone) so a restart resumes on the same routing.

import { useSyncExternalStore } from "react";
import type { View } from "../../lib/api";
import { prefetchThread } from "../thread/threadCache";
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
  /** The page in flight per order (a reorder never orphans or doubles a load). */
  private loading = new Map<FocusOrder, Promise<void>>();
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
    this.loading.clear();
    this.tell({ kind: "start" });
    this.emit();
    void this.load();
    return this.session;
  }

  exit(): void {
    const s = this.session;
    this.epoch++;
    this.session = null;
    this.loading.clear();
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
    this.emit();
    if (needs) void this.load();
    // Back on an order already loaded after deciding elsewhere: refresh its section counts
    // with a one-row page (off the click path; the walk is already on screen).
    else if (s.sectionsStale()) void this.load(undefined, 1);
    else this.keepAhead();
  }

  /** Load the page the walk needs (the first, or the one starting at the section it waits in).
   *  `from`: a section to load ahead (prefetch). */
  load(from?: string, limit = FOCUS_PAGE, include?: string[], forOrder?: FocusOrder): Promise<void> {
    const s = this.session;
    if (!s) return Promise.resolve();
    const order = forOrder ?? s.order;
    const inFlight = this.loading.get(order);
    if (inFlight) return include ? inFlight.then(() => this.load(from, limit, include, forOrder)) : inFlight;
    const epoch = this.epoch;
    const current = order === s.order;
    const at = from ?? (current ? s.waitingAt?.section : undefined);
    const decided = [...s.decided.keys()];
    const seen = (s.walks.get(order)?.items ?? []).map((i) => i.row.id);
    const first = !s.walks.get(order)?.sections.length;
    const p = focusApi.queue(s.view, s.arg, order, seen, decided, limit, at, include).then(
      (q) => {
        if (epoch !== this.epoch) return;
        this.loading.delete(order);
        s.append(q, order, decided);
        // A page of another order (a warm-up) changes nothing on screen: no re-render; its
        // first conversation is fetched into the cache, so switching to it paints at once.
        if (order !== s.order) {
          for (const id of s.otherHeads()) prefetchThread(id);
          return;
        }
        this.emit();
        this.keepAhead();
        if (first && current) this.warmOrders();
      },
      (e) => {
        if (epoch !== this.epoch) return;
        this.loading.delete(order);
        // A prefetch that failed while the walk has rows to show is dropped (the next move
        // asks again); only a walk waiting on this page ends on the error.
        if (order === s.order && (s.phase === "loading" || s.phase === "fetching")) {
          s.fail(e && typeof e === "object" && "message" in e ? String((e as { message: unknown }).message) : String(e));
          this.emit();
        }
      },
    );
    this.loading.set(order, p);
    return p;
  }

  /** Once the walk's first page is on screen: the other orders' first pages (in the core a sort
   *  of the frozen capture and 50 rows each, ~2.5 ms off the main thread; here one append with no
   *  re-render), so a click on Newest or Oldest needs no request. */
  private warmOrders(): void {
    const epoch = this.epoch;
    setTimeout(() => {
      const s = this.session;
      if (!s || epoch !== this.epoch) return;
      for (const o of ["smart", "newest", "oldest"] as FocusOrder[]) {
        if (o !== s.order && !s.walks.get(o)?.sections.length) void this.load(undefined, FOCUS_PAGE, undefined, o);
      }
    }, 0);
  }

  /** After any move: fetch what the walk waits for, the next page before it runs out, and the
   *  next section's head when this section is nearly done. */
  private keepAhead(): void {
    const s = this.session;
    if (!s || this.loading.has(s.order)) return;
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
    // Not loaded in this order: one row-sized request brings it in at its own position.
    if (s.returning) void this.load(undefined, 1, [s.returning]);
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
