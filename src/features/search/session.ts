// Search-as-you-type controller (SRC-1, SRC-3). Plain TS (no React) so it is unit-tested.
//
// The thread list keeps reading the one PageCache it always reads; search only swaps that
// cache's fetcher:
//   - each input change is debounced (25 ms) and sent as `search_threads(q, 0, 200)`;
//   - latest wins: a response for anything but the newest query is dropped (and the backend
//     interrupts the stale query, answering `superseded`);
//   - the newest response is installed with `cache.replace(fetcher, firstPage)`: one atomic
//     swap, so the list never shows an empty frame between keystrokes; later pages and the
//     live refresh on `mail:changed` go through the same query's fetcher;
//   - an empty query (or closing search) puts the base view's fetcher back.

import type { ThreadPage, ThreadRow } from "../../lib/api";
import type { PageFetcher, PageResult } from "../../lib/pageCache";

export const SEARCH_DEBOUNCE_MS = 25;
export const SEARCH_PAGE = 200;

export interface SearchCache {
  replace(fetcher: PageFetcher<ThreadRow>, first: PageResult<ThreadRow>): void;
  reset(fetcher?: PageFetcher<ThreadRow>): void;
  ensure(start: number, end: number): Promise<void>;
}

export interface SessionDeps {
  search: (query: string, offset: number, limit: number) => Promise<ThreadPage>;
  cache: SearchCache;
  /** The fetcher of the view search was opened from. */
  baseFetcher: () => PageFetcher<ThreadRow>;
  /** Overlay version, captured before each query (no-flicker rule). */
  asOf: () => number;
  /** New results are on screen for `query` (the shell resets the cursor). */
  onResults?: (query: string) => void;
  onChange?: () => void;
  debounceMs?: number;
  now?: () => number;
}

export type SearchStatus = "idle" | "loading" | "ready" | "error";

function isSuperseded(e: unknown): boolean {
  return !!e && typeof e === "object" && (e as { code?: unknown }).code === "superseded";
}

export class SearchSession {
  /** What the input shows. */
  text = "";
  /** Query whose results the list shows; null = the base view. */
  applied: string | null = null;
  status: SearchStatus = "idle";
  error: string | null = null;
  total: number | null = null;
  /** Keystroke → results installed, ms, for the last query (and a rolling history). */
  lastMs: number | null = null;
  readonly timings: number[] = [];

  /** performance.now() of the last keystroke. */
  typedAt = 0;
  private seq = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;

  constructor(private deps: SessionDeps) {}

  private now() {
    return (this.deps.now ?? (() => performance.now()))();
  }

  private changed() {
    this.deps.onChange?.();
  }

  /** The input changed (a keystroke). */
  input(text: string): void {
    if (this.closed) return;
    this.text = text;
    this.typedAt = this.now();
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.run(text);
    }, this.deps.debounceMs ?? SEARCH_DEBOUNCE_MS);
    this.changed();
  }

  /** Run the pending query now (Enter). */
  flush(): Promise<void> {
    if (!this.timer) return Promise.resolve();
    clearTimeout(this.timer);
    this.timer = null;
    return this.run(this.text);
  }

  /** True when the input has a query that is not yet on screen. */
  get pending(): boolean {
    return this.timer !== null || this.status === "loading";
  }

  private fetcher(q: string): PageFetcher<ThreadRow> {
    return async (offset, limit) => {
      const v = this.deps.asOf();
      const p = await this.deps.search(q, offset, limit);
      return { total: p.total, rows: p.rows, asOf: v };
    };
  }

  private async run(q: string): Promise<void> {
    const seq = ++this.seq;
    const t0 = this.typedAt;
    if (!q.trim()) {
      this.showBase();
      this.changed();
      return;
    }
    this.status = "loading";
    this.changed();
    const v = this.deps.asOf();
    let page: ThreadPage;
    try {
      page = await this.deps.search(q, 0, SEARCH_PAGE);
    } catch (e) {
      if (seq !== this.seq || this.closed) return;
      if (isSuperseded(e)) return; // a newer query is on its way
      this.status = "error";
      this.error = e && typeof e === "object" && "message" in e ? String((e as { message: unknown }).message) : String(e);
      this.changed();
      return;
    }
    if (seq !== this.seq || this.closed) return; // latest wins
    this.deps.cache.replace(this.fetcher(q), { total: page.total, rows: page.rows, asOf: v });
    this.applied = q;
    this.status = "ready";
    this.error = null;
    this.total = page.total;
    this.lastMs = this.now() - t0;
    this.timings.push(this.lastMs);
    if (this.timings.length > 200) this.timings.shift();
    this.deps.onResults?.(q);
    this.changed();
  }

  private showBase() {
    if (this.applied !== null) {
      this.deps.cache.reset(this.deps.baseFetcher());
      void this.deps.cache.ensure(0, 1);
    }
    this.applied = null;
    this.status = "idle";
    this.error = null;
    this.total = null;
  }

  /** Leave search: drop in-flight work and put the base view back. */
  close(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.seq++;
    this.showBase();
    this.closed = true;
    this.changed();
  }
}
