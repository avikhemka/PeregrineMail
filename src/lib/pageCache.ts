// Paged row cache for the virtual thread list.
//
// Rows are fetched in fixed pages (default 200) and at most `maxPages` are kept (PRD §7.3.3:
// the webview holds a few hundred rows, not the view); the pages furthest from the screen go
// first.
// `ensure(start, end)` loads whatever the viewport needs; `refresh()` re-queries
// every loaded page at once and swaps them in atomically, so a live update
// never shows a half-old/half-new list. `reset()` switches to another view and
// drops responses from the old one.
//
// A fetcher with `batch` (thread lists: `threads_pages`, B3) refreshes in one call that
// reads every page from one backend snapshot, passing the version the list holds: an
// "unchanged" reply keeps the rows as they are. While the backend reports `totalExact:
// false` (B1: a view's first pages served before its snapshot exists) the cache asks
// again shortly, which costs an "unchanged" reply once the exact count is known. An
// estimate never replaces an exact count the cache already has for the view (`total` keeps
// it; `totalExact` is false only while no exact count is known).

import { pagesForRange } from "./virtual";

export interface PageResult<R> {
  total: number;
  rows: R[];
  /** Caller-defined data version the query was issued at (the overlay's no-flicker `asOf`). */
  asOf?: number;
  /** Caller-defined change counter read when the query was issued (B2 staleness), kept with the page. */
  stamp?: number;
  /** Backend snapshot/data version the page was read from, when the backend reports one. */
  version?: number | string;
  /** False while `total` is an estimate (the backend has not counted the view yet). */
  totalExact?: boolean;
}

/** Several pages from one backend snapshot. `pages: null` = unchanged since `since`. */
export interface BatchResult<R> {
  total: number;
  totalExact?: boolean;
  version?: string;
  asOf?: number;
  stamp?: number;
  pages: R[][] | null;
}

export type BatchFetcher<R> = (offsets: number[], limit: number, since?: string) => Promise<BatchResult<R>>;

export type PageFetcher<R> = ((offset: number, limit: number) => Promise<PageResult<R>>) & {
  /** One call for several pages (refresh); see the header. */
  batch?: BatchFetcher<R>;
};

interface Page<R> {
  rows: R[];
  asOf: number;
  stamp?: number;
  /** Epoch the data was requested in; newer epochs win. */
  epoch: number;
  /** Backend version the rows were read at (batch fetchers). */
  version?: string;
}

/** Follow-ups while the backend's total is an estimate: first delay and the most tries. */
const INEXACT_RETRY_MS = 120;
const INEXACT_RETRIES = 8;
/** Most offsets one batch call may carry (threads_pages' MAX_OFFSETS in db/commands.rs). */
export const MAX_BATCH_PAGES = 16;

export interface PageCacheOptions<R = unknown> {
  pageSize?: number;
  /** Max pages kept in memory; the protected (on-screen) pages are never evicted. */
  maxPages?: number;
  /** Rows above and below the requested range that `ensure` also loads (and protects), so
   *  the next page is there before J/K or scrolling reaches it. */
  lookahead?: number;
  /** Q3: rows equal to a held row (same `idOf`, `same` true) keep the held object, and a page
   *  whose rows all match keeps its array, so memoised row views skip a no-op refresh. */
  idOf?: (row: R) => string;
  same?: (a: R, b: R) => boolean;
}

export class PageCache<R> {
  readonly pageSize: number;
  readonly maxPages: number;
  readonly lookahead: number;
  /** Row count of the view, or null before the first response. While the backend only has an
   *  estimate (B1 fast path) the last exact count for this view is kept instead, so the count
   *  never flips exact -> estimate -> exact on a refresh after an engine commit. */
  total: number | null = null;
  /** False while `total` is the backend's estimate (no exact count known for this view yet). */
  totalExact = true;
  /** The last exact `total` for the current fetcher. */
  private exactTotal: number | null = null;
  error: unknown = null;

  private pages = new Map<number, Page<R>>();
  private inflight = new Map<number, Promise<void>>();
  private epoch = 0;
  /** Responses requested before this epoch belong to a previous view. */
  private floor = 0;
  private protectedPages = new Set<number>();
  private listeners = new Set<() => void>();
  private idOf?: (row: R) => string;
  private same?: (a: R, b: R) => boolean;

  constructor(
    private fetcher: PageFetcher<R>,
    opts: PageCacheOptions<R> = {},
  ) {
    this.pageSize = opts.pageSize ?? 200;
    this.maxPages = Math.max(1, opts.maxPages ?? 10);
    this.lookahead = Math.max(0, opts.lookahead ?? 0);
    this.idOf = opts.idOf;
    this.same = opts.same;
  }

  /** The fetcher the cache reads through now (a view's, or a search's). */
  get currentFetcher(): PageFetcher<R> {
    return this.fetcher;
  }

  /** Page 0 with the view's total (B2: what a per-view cache keeps), if loaded. */
  firstPage(): { rows: R[]; total: number; totalExact: boolean; version?: string; asOf: number; stamp?: number } | undefined {
    const p = this.pages.get(0);
    if (!p || this.total === null) return undefined;
    return { rows: p.rows, total: this.total, totalExact: this.totalExact, version: p.version, asOf: p.asOf, stamp: p.stamp };
  }

  /** Reuse held row objects (and whole page arrays) the new rows equal; see `same`. */
  private reuse(p: number, rows: R[]): R[] {
    const idOf = this.idOf;
    const same = this.same;
    if (!idOf || !same || this.pages.size === 0) return rows;
    const old = this.pages.get(p)?.rows;
    let held: Map<string, R> | null = null;
    let changed = !old || old.length !== rows.length;
    const out = new Array<R>(rows.length);
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const id = idOf(r);
      let prev: R | undefined = old && old[i] && idOf(old[i]) === id ? old[i] : undefined;
      if (!prev) {
        if (!held) {
          held = new Map();
          for (const pg of this.pages.values()) for (const h of pg.rows) held.set(idOf(h), h);
        }
        prev = held.get(id);
      }
      if (prev && same(prev, r)) out[i] = prev;
      else out[i] = r;
      if (!old || old[i] !== out[i]) changed = true;
    }
    return changed ? out : old!;
  }

  /** Rows currently held (all loaded pages). */
  heldRows(): number {
    let n = 0;
    for (const p of this.pages.values()) n += p.rows.length;
    return n;
  }

  /**
   * Fetch rows [offset, offset + limit) straight from the current fetcher, without caching
   * them (ACT-4 select all in a search, where there is no id-only query). Chunks of
   * `chunk` rows; stops at the view's end.
   */
  async fetchRows(offset: number, limit: number, chunk = 1000): Promise<R[]> {
    const out: R[] = [];
    let at = offset;
    const end = offset + limit;
    while (at < end) {
      const res = await this.fetcher(at, Math.min(chunk, end - at));
      out.push(...res.rows);
      if (res.rows.length === 0) break;
      at += res.rows.length;
      if (at >= res.total) break;
    }
    return out;
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private notify() {
    for (const fn of this.listeners) fn();
  }

  get(index: number): R | undefined {
    const page = this.pages.get(Math.floor(index / this.pageSize));
    return page?.rows[index % this.pageSize];
  }

  /** Raw page `p` (rows + the version it was queried at), if loaded. */
  page(p: number): { rows: readonly R[]; asOf: number } | undefined {
    return this.pages.get(p);
  }

  isLoaded(index: number): boolean {
    return this.pages.has(Math.floor(index / this.pageSize));
  }

  loadedPages(): number[] {
    return [...this.pages.keys()].sort((a, b) => a - b);
  }

  /** Index of the first loaded row matching `pred`, or -1. */
  findIndex(pred: (row: R) => boolean): number {
    for (const p of this.loadedPages()) {
      const rows = this.pages.get(p)!.rows;
      for (let i = 0; i < rows.length; i++) if (pred(rows[i])) return p * this.pageSize + i;
    }
    return -1;
  }

  /** Make sure rows [start, end) are loaded (or loading). Marks them as on-screen. */
  ensure(start: number, end: number): Promise<void> {
    let want = pagesForRange(Math.max(0, start - this.lookahead), end + this.lookahead, this.pageSize);
    if (this.total !== null) {
      const lastPage = Math.max(0, Math.ceil(this.total / this.pageSize) - 1);
      want = want.filter((p) => p <= lastPage);
    }
    // Never pin more than `maxPages` (PRD §7.3.3): a runaway range keeps its first pages.
    if (want.length > this.maxPages) want = want.slice(0, this.maxPages);
    this.protectedPages = new Set(want);
    const waits: Promise<void>[] = [];
    for (const p of want) {
      const page = this.pages.get(p);
      if (page) {
        // touch for LRU
        this.pages.delete(p);
        this.pages.set(p, page);
      } else {
        waits.push(this.inflight.get(p) ?? this.load(p));
      }
    }
    return Promise.all(waits).then(() => undefined);
  }

  private load(p: number): Promise<void> {
    const epoch = this.epoch;
    const pr: Promise<void> = this.fetcher(p * this.pageSize, this.pageSize).then(
      (res) => {
        if (epoch < this.floor) return;
        const cur = this.pages.get(p);
        if (cur && cur.epoch > epoch) return;
        const rows = this.reuse(p, res.rows);
        this.pages.delete(p);
        this.pages.set(p, { rows, epoch, asOf: res.asOf ?? 0, stamp: res.stamp, version: typeof res.version === "string" ? res.version : undefined });
        this.setTotal(res.total, res.totalExact);
        this.error = null;
        this.noteExact(res.totalExact);
        this.evict();
        this.notify();
      },
      (err) => {
        if (epoch < this.floor) return;
        this.error = err;
        this.notify();
      },
    );
    const tracked = pr.finally(() => {
      if (this.inflight.get(p) === tracked) this.inflight.delete(p);
    });
    this.inflight.set(p, tracked);
    return tracked;
  }

  /** Minimum gap between refreshes (set ~200 ms while an account is syncing). */
  minRefreshIntervalMs = 0;
  private refreshing: Promise<void> | null = null;
  private refreshDirty = false;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private lastRefreshAt = -Infinity;

  /**
   * Re-query every loaded (and on-screen) page and apply all results in one
   * step. Call on `mail:changed`. Single-flight: calls made while one runs (or
   * while throttled) collapse into one trailing refresh.
   */
  refresh(): Promise<void> {
    if (this.refreshing || this.refreshTimer) {
      this.refreshDirty = true;
      return this.refreshing ?? Promise.resolve();
    }
    const wait = this.lastRefreshAt + this.minRefreshIntervalMs - Date.now();
    if (wait > 0) {
      this.refreshTimer = setTimeout(() => {
        this.refreshTimer = null;
        this.refreshDirty = false;
        void this.refresh();
      }, wait);
      return Promise.resolve();
    }
    this.lastRefreshAt = Date.now();
    const run: Promise<void> = this.doRefresh().finally(() => {
      if (this.refreshing === run) this.refreshing = null;
      if (this.refreshDirty) {
        this.refreshDirty = false;
        void this.refresh();
      }
    });
    this.refreshing = run;
    return run;
  }

  private async doRefresh(): Promise<void> {
    const epoch = ++this.epoch;
    const set = new Set([...this.pages.keys(), ...this.protectedPages]);
    if (set.size === 0) set.add(0);
    const pages = [...set].sort((a, b) => a - b);
    if (this.fetcher.batch) return this.doBatchRefresh(this.fetcher.batch, epoch, pages);
    let results: PageResult<R>[];
    try {
      const fetchAll = () => Promise.all(pages.map((p) => this.fetcher(p * this.pageSize, this.pageSize)));
      results = await fetchAll();
      // Pages read from different backend versions can split a moving thread
      // across a page boundary; re-read (bounded) until they agree.
      for (let tries = 0; tries < 2 && !sameVersion(results); tries++) results = await fetchAll();
    } catch (err) {
      if (epoch < this.floor) return;
      this.error = err;
      this.notify();
      return;
    }
    if (epoch < this.floor) return;
    const total = results.length ? results[results.length - 1].total : 0;
    pages.forEach((p, i) => {
      const cur = this.pages.get(p);
      if (cur && cur.epoch > epoch) return;
      const rows = this.reuse(p, results[i].rows);
      this.pages.delete(p);
      if (rows.length > 0 || p === 0) this.pages.set(p, { rows, epoch, asOf: results[i].asOf ?? 0, stamp: results[i].stamp });
    });
    this.setTotal(total, results.length ? results[results.length - 1].totalExact : true);
    this.error = null;
    const lastPage = Math.max(0, Math.ceil(total / this.pageSize) - 1);
    for (const p of [...this.pages.keys()]) if (p > lastPage) this.pages.delete(p);
    this.evict();
    this.notify();
  }

  /** B3: every page in one call from one snapshot; "unchanged" keeps the rows. */
  private async doBatchRefresh(batch: BatchFetcher<R>, epoch: number, pages: number[]): Promise<void> {
    // threads_pages takes at most MAX_BATCH_PAGES offsets: keep the pages nearest the screen
    // and drop the rest (they would be re-read on demand anyway).
    if (pages.length > MAX_BATCH_PAGES) {
      const prot = [...this.protectedPages];
      const dist = (p: number) => (prot.length ? Math.min(...prot.map((q) => Math.abs(p - q))) : p);
      const keep = new Set([...pages].sort((a, b) => dist(a) - dist(b) || a - b).slice(0, MAX_BATCH_PAGES));
      for (const p of pages) if (!keep.has(p)) this.pages.delete(p);
      pages = pages.filter((p) => keep.has(p));
    }
    // `since` only when every page held was read at the same version and all are loaded.
    const held = pages.map((p) => this.pages.get(p));
    const v0 = held[0]?.version;
    const since = v0 !== undefined && held.every((h) => h !== undefined && h.version === v0) ? v0 : undefined;
    let res: BatchResult<R>;
    try {
      res = await batch(
        pages.map((p) => p * this.pageSize),
        this.pageSize,
        since,
      );
    } catch (err) {
      if (epoch < this.floor) return;
      this.error = err;
      this.notify();
      return;
    }
    if (epoch < this.floor) return;
    const before = this.total;
    if (res.pages !== null) {
      pages.forEach((p, i) => {
        const cur = this.pages.get(p);
        if (cur && cur.epoch > epoch) return;
        const rows = this.reuse(p, res.pages![i] ?? []);
        this.pages.delete(p);
        if (rows.length > 0 || p === 0) this.pages.set(p, { rows, epoch, asOf: res.asOf ?? 0, stamp: res.stamp, version: res.version });
      });
    }
    // "Unchanged": the held rows equal the DB as of the request, so they are current as of
    // its asOf too. Re-stamp them, or an overlay entry acked meanwhile never settles.
    let restamped = false;
    if (res.pages === null && res.asOf !== undefined) {
      for (const p of pages) {
        const cur = this.pages.get(p);
        if (!cur || cur.epoch > epoch || cur.asOf >= res.asOf) continue;
        cur.asOf = res.asOf;
        if (res.stamp !== undefined) cur.stamp = res.stamp;
        restamped = true;
      }
    }
    this.setTotal(res.total, res.totalExact);
    const changed = res.pages !== null || restamped || this.total !== before;
    this.error = null;
    this.noteExact(res.totalExact);
    const lastPage = Math.max(0, Math.ceil((this.total ?? 0) / this.pageSize) - 1);
    for (const p of [...this.pages.keys()]) if (p > lastPage) this.pages.delete(p);
    this.evict();
    if (changed) this.notify();
  }

  /** Apply a reply's total: an estimate never replaces a known exact count. */
  private setTotal(total: number, exact: boolean | undefined) {
    if (exact === false) {
      this.totalExact = this.exactTotal !== null;
      this.total = this.exactTotal ?? total;
      return;
    }
    this.exactTotal = total;
    this.totalExact = true;
    this.total = total;
  }

  private inexactTimer: ReturnType<typeof setTimeout> | null = null;
  private inexactTries = 0;

  /** B1: while the total is an estimate, refresh again shortly (bounded, backing off). */
  private noteExact(exact: boolean | undefined) {
    if (exact !== false) {
      this.inexactTries = 0;
      return;
    }
    if (this.inexactTimer || this.inexactTries >= INEXACT_RETRIES) return;
    const delay = INEXACT_RETRY_MS * 2 ** Math.min(this.inexactTries, 4);
    this.inexactTries++;
    this.inexactTimer = setTimeout(() => {
      this.inexactTimer = null;
      void this.refresh();
    }, delay);
  }

  private clearInexact() {
    if (this.inexactTimer) clearTimeout(this.inexactTimer);
    this.inexactTimer = null;
    this.inexactTries = 0;
  }

  /** Switch to a new fetcher (a different view). Drops everything. */
  reset(fetcher?: PageFetcher<R>): void {
    if (fetcher) this.fetcher = fetcher;
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.clearInexact();
    this.refreshTimer = null;
    this.refreshDirty = false;
    this.epoch++;
    this.floor = this.epoch;
    this.pages.clear();
    this.inflight.clear();
    this.protectedPages.clear();
    this.total = null;
    this.exactTotal = null;
    this.totalExact = true;
    this.error = null;
    this.notify();
  }

  /**
   * Switch to `fetcher` and show `first` as page 0 in the same step: no empty frame between
   * the old and the new rows (search as you type). Older in-flight responses are dropped.
   */
  replace(fetcher: PageFetcher<R>, first: PageResult<R>): void {
    this.fetcher = fetcher;
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.clearInexact();
    this.refreshTimer = null;
    this.refreshDirty = false;
    this.epoch++;
    this.floor = this.epoch;
    this.pages.clear();
    this.inflight.clear();
    this.protectedPages.clear();
    // Page 0 holds exactly one page (a caller may hand over a longer first answer).
    this.pages.set(0, {
      rows: first.rows.slice(0, this.pageSize),
      epoch: this.epoch,
      asOf: first.asOf ?? 0,
      stamp: first.stamp,
      version: typeof first.version === "string" ? first.version : undefined,
    });
    this.exactTotal = null;
    this.setTotal(first.total, first.totalExact);
    this.error = null;
    this.noteExact(first.totalExact);
    this.notify();
  }

  /** Drop pages over `maxPages`, furthest from the on-screen (protected) pages first. */
  private evict() {
    if (this.pages.size <= this.maxPages) return;
    const prot = [...this.protectedPages];
    const dist = (p: number) => (prot.length ? Math.min(...prot.map((q) => Math.abs(p - q))) : p);
    const victims = [...this.pages.keys()].filter((p) => !this.protectedPages.has(p)).sort((a, b) => dist(b) - dist(a));
    for (const p of victims) {
      if (this.pages.size <= this.maxPages) break;
      this.pages.delete(p);
    }
  }
}

function sameVersion<R>(results: PageResult<R>[]): boolean {
  const v = results.map((r) => r.version).filter((x): x is number => x !== undefined);
  return v.every((x) => x === v[0]);
}
