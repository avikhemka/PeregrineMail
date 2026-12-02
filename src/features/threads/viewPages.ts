// B2: per-view first-page cache. Tab, `g i` and Esc-from-search show real rows in the keypress
// frame: the list swaps the cached first page in (PageCache.replace) and refreshes behind it.
//
// Entries are raw backend rows (no overlay), stamped with the overlay version captured before
// they were read (`asOf`), so the list projects pending actions onto them exactly as it does
// onto a fresh page (src/features/triage/projected.ts).
//
// Staleness: every list-relevant `mail:changed` is logged with a sequence number and the
// threads it names; each read records the sequence number current when it was issued (`seq`).
// A cached page can be shown as is unless a change logged after its read names one of its rows
// (or names no threads at all). That rule is what keeps
// a confirmed action from reappearing: once the engine confirms it, the overlay may drop the
// patch, but the confirming event names the thread, so a page that still holds the old row is
// not shown; the list reads the view instead. A change that names only threads the page does
// not hold can only add rows (new mail): the page is shown and the refresh adds them.
//
// The cache is filled by the live list itself (its first page, kept current by refresh), and at
// idle by `prefetchViews` for the views a key is likely to open next (adjacent splits, g targets).
// After changes only the stale pages of the three likeliest targets are re-read, and only once
// input has been idle for a second, so fast triage costs no background reads.

import type { ThreadRow, View } from "../../lib/api";
import { LRU } from "../../lib/lru";
import { noteInput as noteInputAt, resetInput, sinceInput, whenIdle } from "../../lib/idle";
import { viewKey } from "../../lib/format";

export interface FirstPage {
  rows: readonly ThreadRow[];
  total: number;
  totalExact: boolean;
  version?: string;
  asOf: number;
  /** changeSeq() when the read was issued. */
  seq: number;
}

/** Views kept (the live one included). */
export const VIEW_CACHE_SIZE = 8;
/** Change log length; older changes make every page read before them unusable. */
const LOG_MAX = 512;

interface Change {
  seq: number;
  /** Thread ids named; null = unknown (all rows may have changed). */
  ids: ReadonlySet<string> | null;
  /** SPL-6 category change: only split views move. */
  splitsOnly: boolean;
  /** A body arrived (snippet only): the page may show an older snippet, never a wrong row. */
  soft: boolean;
}

const pages = new LRU<string, FirstPage>(VIEW_CACHE_SIZE);
let log: Change[] = [];
/** Highest `seq` dropped from the log (pages read before it can't be checked). */
let logFloor = -Infinity;
let seq = 0;

/** The change counter: read it before issuing a read, store it with the page. */
export function changeSeq(): number {
  return seq;
}
const listeners = new Set<() => void>();

/** A list-relevant change (reads issued before this call may not show it). */
export function noteViewChange(threadIds: readonly string[] | null, splitsOnly = false, soft = false): void {
  log.push({ seq: ++seq, ids: threadIds && threadIds.length ? new Set(threadIds) : null, splitsOnly, soft: soft && !!threadIds?.length });
  if (log.length > LOG_MAX) {
    const drop = log.length - LOG_MAX;
    logFloor = log[drop - 1].seq;
    log = log.slice(drop);
  }
  for (const fn of listeners) fn();
}

/** Called after changes are logged (the idle prefetcher re-checks its targets). */
export function onViewChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Store `key`'s first page unless a newer one is already held. */
export function putFirstPage(key: string, page: FirstPage): void {
  const cur = pages.peek(key);
  if (cur && cur.seq > page.seq) return;
  pages.set(key, page);
}

export function peekFirstPage(key: string): FirstPage | undefined {
  return pages.peek(key);
}

export function dropFirstPage(key: string): void {
  pages.delete(key);
}

/** For tests. */
export function clearViewPages(): void {
  pages.clear();
  pf.lastPassAt = -Infinity;
  resetInput();
  log = [];
  logFloor = -Infinity;
}

export type PageState = "fresh" | "usable" | "stale";

/**
 * How `page` (of view `key`) compares with the changes logged since it was read:
 * "fresh": nothing list-relevant happened; "usable": changes only named threads it doesn't hold
 * (it may lack new rows, never shows a removed one); "stale": it must not be shown.
 */
export function pageState(key: string, page: FirstPage): PageState {
  if (logFloor > page.seq) return "stale";
  const split = key.startsWith("split:");
  let state: PageState = "fresh";
  let held: Set<string> | null = null;
  for (let i = log.length - 1; i >= 0; i--) {
    const c = log[i];
    if (c.seq <= page.seq) break;
    if (c.splitsOnly && !split) continue;
    if (c.soft) {
      state = "usable";
      continue;
    }
    if (!c.ids) return "stale";
    held ??= new Set(page.rows.map((r) => r.id));
    for (const id of c.ids) if (held.has(id)) return "stale";
    state = "usable";
  }
  return state;
}

/** The first page to show for `key` at once, or undefined (read the view). */
export function firstPageFor(key: string): FirstPage | undefined {
  const p = pages.get(key);
  if (!p) return undefined;
  return pageState(key, p) === "stale" ? undefined : p;
}

/** Thread → split view key, from the cached split pages (P2: which split a thread counts in). */
export function splitOfThread(id: string): string | undefined {
  for (const k of pages.keys()) {
    if (!k.startsWith("split:")) continue;
    const p = pages.peek(k);
    if (p && p.rows.some((r) => r.id === id)) return k.slice("split:".length);
  }
  return undefined;
}

// ── idle prefetch ──────────────────────────────────────────────────────────

export type FirstPageFetch = (view: View, since: string | undefined) => Promise<{ page: FirstPage } | { unchanged: true; asOf: number; seq: number }>;

interface PrefetchState {
  targets: View[];
  current: string;
  fetch: FirstPageFetch | null;
  timer: ReturnType<typeof setTimeout> | null;
  running: boolean;
  lastPassAt: number;
  /** Passes run at most this often (2 s while an account syncs). */
  minGapMs: number;
  /** "full": every target (a new view or target list); "change": only re-reads after changes. */
  mode: "full" | "change";
  /** Bumped by prefetchViews: a running pass with an older one stops. */
  gen: number;
  /** schedule() was called during a pass: run again after it (delay). */
  again: number | null;
}

const pf: PrefetchState = { targets: [], current: "", fetch: null, timer: null, running: false, lastPassAt: -Infinity, minGapMs: 0, mode: "full", gen: 0, again: null };

/** After a change, re-reads wait for this long without a key or click (fast triage costs no reads). */
export const INPUT_IDLE_MS = 1000;
/** After a change, only the most likely next views are re-read; the rest are read when opened. */
export const CHANGE_TARGETS = 3;

/** For tests: pretend a key was pressed now (the shared input clock in lib/idle). */
export const noteInput = noteInputAt;
const sinceLastInput = () => sinceInput();

/** One read per idle slot, through the shared gate (input quiet for INPUT_QUIET_MS). */
const idle = (fn: () => void) => void whenIdle(fn, { timeout: 500 });

/**
 * Keep the first pages of `targets` warm (excluding `current`, which the live list keeps):
 * one read per idle slot. After changes, only stale pages of the first CHANGE_TARGETS targets
 * are re-read, once input has been idle for INPUT_IDLE_MS. `syncing` spaces the passes out
 * (a sync commits every few ms).
 */
export function prefetchViews(o: { targets: View[]; current: string; fetch: FirstPageFetch; syncing: boolean; delayMs?: number }): void {
  pf.gen++;
  pf.targets = o.targets.slice(0, VIEW_CACHE_SIZE - 1);
  pf.current = o.current;
  pf.fetch = o.fetch;
  pf.minGapMs = o.syncing ? 2000 : 250;
  pf.mode = "full";
  if (pf.timer) clearTimeout(pf.timer);
  pf.timer = null;
  schedule(o.delayMs ?? 150);
}

export function stopPrefetch(): void {
  if (pf.timer) clearTimeout(pf.timer);
  pf.timer = null;
  pf.again = null;
  pf.targets = [];
  pf.fetch = null;
}

onViewChange(() => {
  if (pf.fetch && pf.targets.length) schedule(INPUT_IDLE_MS);
});

function schedule(delayMs: number) {
  if (pf.running) {
    pf.again = Math.min(pf.again ?? delayMs, delayMs);
    return;
  }
  if (pf.timer) return;
  const wait = Math.max(delayMs, pf.lastPassAt + pf.minGapMs - Date.now());
  pf.timer = setTimeout(() => {
    pf.timer = null;
    idle(() => void pass());
  }, wait);
}

async function pass() {
  if (pf.running || !pf.fetch) return;
  const full = pf.mode === "full";
  if (!full) {
    const quiet = sinceLastInput();
    if (quiet < INPUT_IDLE_MS) {
      schedule(INPUT_IDLE_MS - quiet);
      return;
    }
  }
  pf.mode = "change";
  pf.running = true;
  pf.lastPassAt = Date.now();
  const gen = pf.gen;
  try {
    const targets = full ? pf.targets : pf.targets.slice(0, CHANGE_TARGETS);
    for (const v of targets) {
      const key = viewKey(v);
      if (key === pf.current || !pf.fetch) continue;
      const have = pages.peek(key);
      // A page that only lacks new rows ("usable") is still shown at once and refreshed when
      // opened; it is re-read here only on a full pass outside a sync.
      const st = have ? pageState(key, have) : "stale";
      if (st === "fresh" || (st === "usable" && (!full || pf.minGapMs > 1000))) continue;
      // A change re-read stops for input (the key's own reads come first).
      if (!full && sinceLastInput() < INPUT_IDLE_MS) {
        pf.again = INPUT_IDLE_MS;
        return;
      }
      try {
        const r = await pf.fetch(v, have?.version);
        if ("page" in r) putFirstPage(key, r.page);
        else {
          // Unchanged since the held version: the rows are current as of this read.
          const cur = pages.peek(key);
          if (cur && cur.version === have?.version && cur.seq < r.seq) putFirstPage(key, { ...cur, asOf: Math.max(cur.asOf, r.asOf), seq: r.seq });
        }
      } catch {
        /* a view that can't be read now is read when opened */
      }
      // Yield between views so a keypress never waits behind the whole pass (a full pass
      // also waits for input to be quiet: lib/idle).
      await new Promise<void>((res) => idle(res));
      // New targets (a view switch) while this pass ran: drop the old list, start over.
      if (pf.gen !== gen) {
        pf.mode = "full";
        pf.again = 0;
        return;
      }
    }
  } finally {
    pf.running = false;
    const again = pf.again;
    pf.again = null;
    if (again !== null && (pf.fetch as FirstPageFetch | null) !== null && pf.targets.length) schedule(again);
  }
}

/** Views worth warming from `view`: the splits next to it (then the rest), the inbox and the
 *  common g targets. */
export function prefetchTargets(view: View, splitIds: readonly string[] | null): View[] {
  const out: View[] = [];
  const add = (v: View) => {
    if (!out.some((x) => viewKey(x) === viewKey(v))) out.push(v);
  };
  if (splitIds && splitIds.length) {
    const i = view.kind === "split" ? splitIds.indexOf(view.id) : -1;
    const n = splitIds.length;
    if (i >= 0) {
      add({ kind: "split", id: splitIds[(i + 1) % n] });
      add({ kind: "split", id: splitIds[(i - 1 + n) % n] });
    }
    add({ kind: "split", id: splitIds[0] });
  } else add({ kind: "role", role: "inbox" });
  for (const role of ["starred", "sent", "drafts"] as const) add({ kind: "role", role });
  if (splitIds) for (const id of splitIds) add({ kind: "split", id });
  add({ kind: "role", role: "all" });
  return out.filter((v) => viewKey(v) !== viewKey(view)).slice(0, VIEW_CACHE_SIZE - 1);
}
