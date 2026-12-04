// Search-as-you-type controller (SRC-1, SRC-3). Plain TS (no React) so it is unit-tested.
//
// The thread list keeps reading the one PageCache it always reads; search only swaps that
// cache's fetcher:
//   - Q2: no fixed debounce. A keystroke with nothing in flight is sent at once as
//     `search_threads(q, 0, SEARCH_PAGE)`; keystrokes while a query is in flight are coalesced
//     and only the latest text is sent when it lands (trailing, latest wins), so a fast typist
//     never queues a query per letter;
//   - latest wins: a response for anything but the newest query is dropped (and the backend
//     interrupts the stale query, answering `superseded`); the one exception is the query in
//     flight while the user keeps typing the same word: its answer is shown until the newest
//     text's lands. Clearing the box puts the base view back at once;
//   - the newest response is installed with `cache.replace(fetcher, firstPage)`: one atomic
//     swap, so the list never shows an empty frame between keystrokes; later pages and the
//     live refresh on `mail:changed` go through the same query's fetcher;
//   - an empty query (or closing search) puts the base view's fetcher back;
//   - while a new query is in flight, the list's old fetcher (refresh on mail:changed, paging)
//     waits for it instead of sending the old text, which would make the backend supersede the
//     new query; a `superseded` answer for the newest query is retried, never left loading.
//
// Server search (SRC-4) never blocks any of that; it only adds rows after the local ones:
//   - it starts by itself when a query's local results are few (< SERVER_AUTO_BELOW) and the
//     user has stopped typing for SERVER_AUTO_DELAY_MS, or at once on ⌘↵ / "Search the
//     server" (`searchServer`), whatever the local count;
//   - typing anything else cancels it (and the backend cancels the engine's search);
//   - each `search:remote` event for the query on screen refreshes the list, whose fetcher
//     then returns the server-only threads after the local hits (`server: true`).
//
// B9: during sync the backend may answer a keystroke from the previous search base while it
// builds the current one; `search:base` (`onBase`) then refreshes the list once.

import type { RemoteStatus, ThreadPage, ThreadRow } from "../../lib/api";
import type { PageFetcher, PageResult } from "../../lib/pageCache";

/** One list page (src/features/threads/useThreadPages.ts PAGE_SIZE). */
export const SEARCH_PAGE = 100;
/** Ask the server by itself only when the local index found fewer threads than this. */
export const SERVER_AUTO_BELOW = 20;
/** ...and the user has paused typing this long (a server round trip per keystroke is waste). */
export const SERVER_AUTO_DELAY_MS = 700;
/** ...and the text is at least this long: a one- or two-letter query matches most of a mailbox on
 *  the server, and each server search downloads bodies (⌘↵ still asks for any text). */
export const SERVER_AUTO_MIN_CHARS = 3;

export interface SearchCache {
  replace(fetcher: PageFetcher<ThreadRow>, first: PageResult<ThreadRow>): void;
  reset(fetcher?: PageFetcher<ThreadRow>): void;
  ensure(start: number, end: number): Promise<void>;
  refresh(): Promise<void>;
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
  now?: () => number;
  /** SRC-4 server search; without these the session is local-only. */
  remoteStart?: (query: string) => Promise<RemoteStatus | null>;
  /** Cancels the server search for `query` (and only that one: a late cancel must not stop a
   *  newer search). */
  remoteCancel?: (query: string) => Promise<void>;
  serverDelayMs?: number;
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
  /** Server search for the query on screen (null: none asked). */
  remote: RemoteStatus | null = null;
  /** Of `total`, how many are server results (the last rows). */
  serverTotal = 0;

  /** performance.now() of the last keystroke. */
  typedAt = 0;
  /** The SearchMode focusTick the input last took focus for. The bar is remounted when a result
   *  closes; only a new tick (`/` again, the palette) may focus it, never the remount. */
  focusedTick = -1;
  private seq = 0;
  /** The newest query being fetched (old fetchers wait for it). */
  private inflight: { q: string; done: Promise<void> } | null = null;
  /** Text typed while a query was in flight: sent when it lands (latest wins). */
  private queued: string | null = null;
  private closed = false;
  /** Query text (trimmed) the server was asked for. */
  private remoteQuery: string | null = null;
  private serverTimer: ReturnType<typeof setTimeout> | null = null;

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
    this.clearServerTimer();
    if (this.remoteQuery !== null && this.remoteQuery !== text.trim()) this.dropRemote();
    if (this.inflight && !text.trim()) {
      // Cleared: the base view comes back now; the running query's answer is stale (run bumps
      // seq), so it can't flash results for an empty box or reset the cursor.
      this.queued = null;
      void this.run(text);
      return;
    }
    if (this.inflight) {
      // Trailing: the newest text goes out as soon as the running query lands. Its answer is
      // still shown meanwhile when the new text only extends it ("inv" → "invo": a progressive
      // narrowing); otherwise (Backspace, a different word) it is stale and dropped.
      this.queued = text;
      if (!text.startsWith(this.inflight.q)) this.seq++;
      this.changed();
      return;
    }
    void this.run(text);
  }

  /** Run the queued query now (Enter, ⌘↵) instead of waiting for the one in flight. */
  flush(): Promise<void> {
    if (this.queued === null) return Promise.resolve();
    const q = this.queued;
    this.queued = null;
    return this.run(q);
  }

  /** True when the input has a query that is not yet on screen. */
  get pending(): boolean {
    return this.queued !== null || this.status === "loading";
  }

  private fetcher(q: string): PageFetcher<ThreadRow> {
    return async (offset, limit) => {
      // A newer query is on its way: don't race it with the old text. Once it lands the cache
      // has a new fetcher and drops this (older-epoch) answer anyway.
      while (this.inflight && this.inflight.q !== q) await this.inflight.done;
      const v = this.deps.asOf();
      // Replaced meanwhile: the cache drops this answer, so don't send the old text at all.
      if (this.applied !== q) return { total: 0, rows: [], asOf: v };
      const p = await this.deps.search(q, offset, limit);
      if (this.applied === q) this.noteTotals(p);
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
    let release!: () => void;
    const flight = { q, done: new Promise<void>((r) => (release = r)) };
    this.inflight = flight;
    try {
      await this.runQuery(q, seq, t0);
    } finally {
      if (this.inflight === flight) {
        this.inflight = null;
        // Keystrokes that arrived meanwhile: send only the newest text.
        const next = this.queued;
        this.queued = null;
        if (next !== null && !this.closed) void this.run(next);
      }
      release();
    }
  }

  private async runQuery(q: string, seq: number, t0: number): Promise<void> {
    let v = this.deps.asOf();
    let page: ThreadPage | null = null;
    for (let attempt = 0; page === null; attempt++) {
      try {
        page = await this.deps.search(q, 0, SEARCH_PAGE);
      } catch (e) {
        if (seq !== this.seq || this.closed) return; // a newer query (or close) owns the state
        // Superseded although this is the newest query (e.g. another caller sent other text):
        // nobody else will answer, so ask again.
        if (isSuperseded(e) && attempt < 3) {
          v = this.deps.asOf();
          continue;
        }
        this.status = "error";
        this.error = isSuperseded(e)
          ? "Search was interrupted. Type to try again."
          : e && typeof e === "object" && "message" in e
            ? String((e as { message: unknown }).message)
            : String(e);
        this.changed();
        return;
      }
    }
    if (seq !== this.seq || this.closed) return; // latest wins
    this.deps.cache.replace(this.fetcher(q), { total: page.total, rows: page.rows, asOf: v });
    this.applied = q;
    this.status = "ready";
    this.error = null;
    this.noteTotals(page);
    this.lastMs = this.now() - t0;
    this.timings.push(this.lastMs);
    if (this.timings.length > 200) this.timings.shift();
    this.deps.onResults?.(q);
    this.changed();
    // Few local results: look on the server too, once the user stops typing.
    if (
      this.deps.remoteStart &&
      this.remoteQuery !== q.trim() &&
      q.trim().length >= SERVER_AUTO_MIN_CHARS &&
      page.total - (page.serverTotal ?? 0) < SERVER_AUTO_BELOW
    ) {
      this.clearServerTimer();
      this.serverTimer = setTimeout(() => {
        this.serverTimer = null;
        if (this.applied === q && this.text === q) void this.startRemote(q.trim());
      }, this.deps.serverDelayMs ?? SERVER_AUTO_DELAY_MS);
    }
  }

  private noteTotals(p: ThreadPage) {
    this.serverTotal = p.serverTotal ?? 0;
    this.total = p.total - this.serverTotal;
  }

  /** ⌘↵ / "Search the server": ask the server for what is typed now. */
  async searchServer(): Promise<void> {
    if (this.closed || !this.deps.remoteStart) return;
    await this.flush();
    const q = this.text.trim();
    if (!q) return;
    this.clearServerTimer();
    // Asked already but an account failed or wasn't connected: ask again (the backend retries).
    if (this.remoteQuery === q && this.serverRetry) this.remoteQuery = null;
    await this.startRemote(q);
  }

  private async startRemote(q: string): Promise<void> {
    if (this.closed || !this.deps.remoteStart || this.remoteQuery === q) return;
    this.remoteQuery = q;
    this.remote = null;
    this.changed();
    let st: RemoteStatus | null = null;
    try {
      st = await this.deps.remoteStart(q);
    } catch {
      st = null;
    }
    if (this.closed || this.remoteQuery !== q) return;
    if (st) this.onRemote(st);
    else {
      this.remoteQuery = null;
      this.changed();
    }
  }

  /** A `search:remote` event (or the start answer). */
  onRemote(st: RemoteStatus): void {
    if (this.closed || st.query !== this.remoteQuery) return;
    if (this.remote && this.remote.searchId === st.searchId && st.rev <= this.remote.rev) return;
    const matched = (r: RemoteStatus | null) => r?.accounts.reduce((n, a) => n + a.matched, 0) ?? 0;
    const rows = matched(st) > 0 || (this.remote?.searchId === st.searchId && matched(this.remote) > 0);
    this.remote = st;
    // The list's fetcher re-reads the query; the backend appends the server rows.
    if (rows && this.applied !== null && this.applied.trim() === st.query) void this.deps.cache.refresh();
    this.changed();
  }

  /** B9 `search:base`: the list may show results from the previous search base; re-read the
   *  query on screen (the backend now has the current base). */
  onBase(): void {
    if (this.closed || this.applied === null) return;
    void this.deps.cache.refresh();
  }

  /** A server search was asked for the text on screen. */
  get serverAsked(): boolean {
    return this.remoteQuery !== null;
  }

  /** The server search finished and some account failed or was not connected (⌘↵ retries). */
  get serverRetry(): boolean {
    return this.remote !== null && this.remote.done && this.remote.accounts.some((a) => a.state === "failed" || a.state === "not-running");
  }

  /** The server search is running (some account still searching or downloading). */
  get serverBusy(): boolean {
    return this.remoteQuery !== null && (this.remote === null || !this.remote.done);
  }

  private clearServerTimer() {
    if (this.serverTimer) clearTimeout(this.serverTimer);
    this.serverTimer = null;
  }

  private dropRemote() {
    const q = this.remoteQuery;
    this.remoteQuery = null;
    this.remote = null;
    this.serverTotal = 0;
    if (q !== null) void this.deps.remoteCancel?.(q).catch(() => {});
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
    this.serverTotal = 0;
  }

  /** Leave search: drop in-flight work and put the base view back. */
  close(): void {
    this.queued = null;
    this.clearServerTimer();
    if (this.remoteQuery !== null) this.dropRemote();
    this.seq++;
    this.showBase();
    this.closed = true;
    this.changed();
  }
}
