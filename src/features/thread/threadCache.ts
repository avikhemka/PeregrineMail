// READ-5 / Q4 / B5: LRU of thread details, so opening the selected / next / previous thread
// paints in the keypress frame.
//
// - `warmAround(ids)` prefetches the threads around the cursor, nearest first in the
//   direction of travel, at once (no timers). At most MAX_INFLIGHT prefetches run; a newer
//   call replaces the queue (latest wins), so fast J never piles up stale requests.
// - `mail:changed` marks the entries it touches stale instead of dropping them: the old
//   detail keeps painting instantly (stale-while-revalidate) and the warm set is fetched
//   again right away (re-warm after invalidation). A change that lands while a fetch is in
//   flight (it may have read the DB before the commit) chains one more fetch, and everyone
//   waiting on the entry gets the second result.
// - Bodies: `thread_get` renders only the bodies the view opens expanded (unread ones, the
//   last one) plus `expand` (what the user expanded, `wantBodies`); the rest come back with
//   `bodyDeferred`. Rust caches sanitised renders (src-tauri/src/db/bodies.rs).
// - When the newest message's body isn't downloaded yet, `bodies_request` goes out as soon
//   as the detail lands (also for prefetches). Asks are deduplicated for BODY_ASK_TTL_MS only
//   (bodies_request does not report whether the engine fetched it: offline, or an engine
//   restart, loses the ask), and opening a thread asks again (`requestBodies(.., {force})`).
// - The user's own S / U are not written into the cached detail: the open view takes the
//   thread-level flags from the projected row (overlay), so undo and rollback follow.

import { api, type ThreadDetail } from "../../lib/api";
import { LRU } from "../../lib/lru";

interface Entry {
  promise: Promise<ThreadDetail>;
  value?: ThreadDetail;
  messageIds?: Set<string>;
  /** Touched by mail:changed since `value` was read: shown, but fetched again on use. */
  stale?: boolean;
  /** A fetch is running for this entry (first load or revalidation). */
  loading?: boolean;
}

export const THREAD_CACHE_SIZE = 64;
const MAX_INFLIGHT = 3;

const cache = new LRU<string, Entry>(THREAD_CACHE_SIZE);

// READ-3 "Load images" (once): message ids whose remote images load for the rest of this
// session. Sent with every thread_get so refetches after mail:changed keep them.
const loadOnce = new Set<string>();
// B5: message ids per thread whose bodies the view wants besides the default expanded ones.
const expandWanted = new Map<string, Set<string>>();
// Bodies asked of the engine: message id -> when (mail:changed brings them).
const bodiesAsked = new Map<string, number>();
export const BODY_ASK_TTL_MS = 30_000;
const askedRecently = (id: string, now: number) => {
  const at = bodiesAsked.get(id);
  return at !== undefined && now - at < BODY_ASK_TTL_MS;
};

/** "Load images" for one message: re-renders its thread with remote images. */
export function loadImagesOnce(threadId: string, messageId: string): Promise<ThreadDetail> {
  loadOnce.add(messageId);
  cache.delete(threadId);
  return loadThread(threadId);
}

/** After "Always load from <sender>" changes the allowlist: drop every cached render. */
export function invalidateAllThreads(): void {
  cache.clear();
}

/** B5: the view shows these messages expanded; their bodies are fetched with the thread. */
export function wantBodies(threadId: string, ids: Iterable<string>): void {
  const s = new Set(ids);
  if (s.size) expandWanted.set(threadId, s);
  else expandWanted.delete(threadId);
  while (expandWanted.size > THREAD_CACHE_SIZE * 2) expandWanted.delete(expandWanted.keys().next().value as string);
}

/** Body ids the view wants that the cached detail doesn't carry (expanded after a lean load). */
export function missingBodies(d: ThreadDetail, ids: Iterable<string>): string[] {
  const want = new Set(ids);
  return d.messages.filter((m) => want.has(m.id) && m.bodyHtml === null && m.bodyDeferred).map((m) => m.id);
}

function fetchDetail(id: string): Promise<ThreadDetail> {
  const expand = expandWanted.get(id);
  return api.threadGet(id, {
    expandedOnly: true,
    ...(expand?.size ? { expand: [...expand] } : {}),
    ...(loadOnce.size ? { loadRemote: [...loadOnce] } : {}),
  });
}

/** Ask the engine for the newest message's body when it isn't downloaded (Q4). */
function askNewestBody(d: ThreadDetail): void {
  const last = d.messages[d.messages.length - 1];
  if (!last || last.bodyHtml !== null || last.bodyDeferred) return;
  requestBodies([last.id]);
}

/** Ask the engine for these bodies (the view's expanded messages), deduplicated for
 *  BODY_ASK_TTL_MS; `force` (a thread being opened) asks again regardless. */
export function requestBodies(ids: string[], opts: { force?: boolean } = {}): void {
  const now = Date.now();
  const fresh = opts.force ? [...new Set(ids)] : ids.filter((id) => !askedRecently(id, now));
  if (!fresh.length) return;
  fresh.forEach((id) => bodiesAsked.set(id, now));
  while (bodiesAsked.size > 4096) bodiesAsked.delete(bodiesAsked.keys().next().value as string);
  void api.bodiesRequest(fresh).catch(() => fresh.forEach((id) => bodiesAsked.delete(id)));
}

// ── extras read with the detail ──
// Other features' local data a conversation shows on open (the AI cache's stored summary and
// translations: src/features/ai/openExtras.ts) is read together with the detail, so it is
// there on the view's first frame instead of being inserted a frame or two later. Awaited
// for at most EXTRAS_WAIT_MS; a hook that has nothing to read returns undefined (no wait).
export const EXTRAS_WAIT_MS = 25;
type ExtrasHook = (d: ThreadDetail) => Promise<unknown> | undefined;
let extrasHook: ExtrasHook | null = null;
/** Install the extras hook (one; a later call replaces it). */
export function setThreadExtras(fn: ExtrasHook | null): void {
  extrasHook = fn;
}
function withExtras(d: ThreadDetail): ThreadDetail | Promise<ThreadDetail> {
  let p: Promise<unknown> | undefined;
  try {
    p = extrasHook?.(d);
  } catch {
    p = undefined;
  }
  if (!p) return d;
  return Promise.race([p.catch(() => {}), new Promise((r) => setTimeout(r, EXTRAS_WAIT_MS))]).then(() => d);
}

function start(id: string, prev?: Entry): Entry {
  const entry: Entry = { promise: undefined as unknown as Promise<ThreadDetail>, value: prev?.value, messageIds: prev?.messageIds, loading: true };
  entry.promise = fetchDetail(id).then(withExtras).then(
    (d) => {
      entry.value = d;
      entry.messageIds = new Set(d.messages.map((m) => m.id));
      entry.loading = false;
      // mail:changed during the fetch: this read may predate that commit. Fetch once more
      // and hand everyone waiting on this entry the newer detail.
      if (entry.stale && cache.peek(id) === entry) return start(id, entry).promise;
      askNewestBody(d);
      return d;
    },
    (err) => {
      entry.loading = false;
      if (cache.peek(id) === entry) {
        // Keep showing the last good detail; the next use tries again.
        if (entry.value) entry.stale = true;
        else cache.delete(id);
      }
      throw err;
    },
  );
  cache.set(id, entry);
  return entry;
}

/** The thread, from the cache when fresh; a stale entry is fetched again (its old value
 *  stays readable through `peekThread` meanwhile). `force`: fetch even when fresh (more
 *  bodies wanted). */
export function loadThread(id: string, opts: { force?: boolean } = {}): Promise<ThreadDetail> {
  const hit = cache.get(id);
  if (hit && (hit.loading || (!hit.stale && !opts.force))) return hit.promise;
  return start(id, hit).promise;
}

/** Synchronous hit (possibly stale: it repaints when the revalidation lands). */
export function peekThread(id: string): ThreadDetail | undefined {
  return cache.peek(id)?.value;
}

/** The cached detail is current (not waiting on a revalidation after mail:changed). */
export function isFresh(id: string): boolean {
  const e = cache.peek(id);
  return !!e?.value && !e.stale && !e.loading;
}

// ── prefetch (Q4) ─────────────────────────────────────────────────────

let queue: string[] = [];
let inflight = 0;
/** The last warm set: fetched again after an invalidation touches it. */
let warmSet: string[] = [];

function pump(): void {
  while (inflight < MAX_INFLIGHT && queue.length) {
    const id = queue.shift()!;
    const e = cache.peek(id);
    if (e && (e.loading || !e.stale)) continue;
    inflight++;
    start(id, e).promise.then(
      () => {
        inflight--;
        pump();
      },
      () => {
        inflight--;
        pump();
      },
    );
  }
}

/** Warm `ids` (nearest first). Replaces the queue of the previous call; runs at once. */
export function warmAround(ids: readonly (string | undefined)[]): void {
  const want = [...new Set(ids.filter((x): x is string => !!x))];
  warmSet = want;
  queue = want.filter((id) => {
    const e = cache.peek(id);
    return !e || (e.stale && !e.loading);
  });
  // Keep the warm set at the recent end of the LRU.
  for (const id of want) cache.get(id);
  pump();
}

/** One more thread (hover intent): queued behind the warm set, under the same in-flight cap;
 *  the next `warmAround` replaces it (latest wins). */
export function warmExtra(id: string | undefined): void {
  if (!id) return;
  const e = cache.peek(id);
  if (e && (e.loading || !e.stale)) return;
  if (!queue.includes(id)) queue.push(id);
  pump();
}

/** Fetch now, outside the cap: for explicit intent (opening, replying). */
export function prefetchThread(id: string | undefined): void {
  if (!id) return;
  const e = cache.peek(id);
  if (!e || (e.stale && !e.loading)) start(id, e).promise.catch(() => {});
}

// ── invalidation ──────────────────────────────────────────────────────

/** Mark entries touched by a change event stale; returns true if any was. */
export function invalidateThreads(threadIds: string[], messageIds: string[]): boolean {
  let touched = false;
  const mark = (e: Entry | undefined) => {
    if (!e) return;
    e.stale = true;
    touched = true;
  };
  for (const id of threadIds) mark(cache.peek(id));
  if (messageIds.length) {
    for (const key of cache.keys()) {
      const e = cache.peek(key);
      if (e?.messageIds && messageIds.some((m) => e.messageIds!.has(m))) mark(e);
    }
  }
  return touched;
}

type ChangeListener = (threadIds: string[], messageIds: string[]) => void;
const changeListeners = new Set<ChangeListener>();
let installed: Promise<() => void> | null = null;

/**
 * One app-wide mail:changed subscription: mark stale first, re-warm the warm set, then tell
 * open thread views (so they revalidate).
 */
export function onThreadChanges(fn: ChangeListener): () => void {
  if (!installed) {
    installed = api.onMailChanged((e) => {
      if (invalidateThreads(e.threadIds, e.messageIds)) warmAround(warmSet);
      for (const l of changeListeners) l(e.threadIds, e.messageIds);
    });
  }
  changeListeners.add(fn);
  return () => changeListeners.delete(fn);
}

/**
 * READ-3: the image policy changed (Settings, "Always / Never for <sender>", identities or
 * internal domains, the trust set built after launch). Every cached render may be the other
 * policy's.
 *
 * - `narrowed` (the default; anything that can stop images loading: a sender blocked or no
 *   longer allowed, Block all, a trust rule off, a domain removed): entries whose render
 *   loaded remote images are dropped, so nothing rendered under the looser policy is painted
 *   (ThreadView's first frame, `Prerender`) and its images fetched before the refetch lands.
 *   Renders without loaded images are safe to paint and are only marked stale.
 * - Loosening only (`narrowed: false`, such as the trust set growing): everything is marked
 *   stale and keeps painting until refetched, no flash.
 *
 * Then the warm set is fetched again and open views revalidate.
 */
export function refreshImagePolicy(opts: { narrowed?: boolean } = {}): void {
  const narrowed = opts.narrowed ?? true;
  const ids = [...cache.keys()];
  for (const id of ids) {
    const e = cache.peek(id);
    if (!e) continue;
    if (narrowed && e.value?.messages.some((m) => m.remoteLoaded)) {
      cache.delete(id);
      continue;
    }
    e.stale = true;
  }
  warmAround(warmSet);
  for (const l of changeListeners) l(ids, []);
}

let trustInstalled = false;
/**
 * Re-render on `reading:image-trust` (installed once, at app start, by Shell: the event comes
 * once after the launch build, usually before any conversation is open). After the listener is
 * in place, `ready()` closes the race with a build that finished before it: renders prefetched
 * before then were made with an empty trust set.
 */
export function installImageTrustRefresh(
  listen: (cb: (e: { narrowed?: boolean } | null | undefined) => void) => Promise<unknown>,
  ready?: () => Promise<boolean>,
): void {
  if (trustInstalled) return;
  trustInstalled = true;
  listen((e) => refreshImagePolicy({ narrowed: !!e?.narrowed })).then(
    () => {
      if (!ready) return;
      ready().then(
        (built) => {
          if (built && cache.size) refreshImagePolicy({ narrowed: false });
        },
        () => {},
      );
    },
    () => {
      trustInstalled = false;
    },
  );
}

/** Tests only. */
export function _resetThreadCache(): void {
  cache.clear();
  expandWanted.clear();
  bodiesAsked.clear();
  loadOnce.clear();
  queue = [];
  inflight = 0;
  warmSet = [];
  trustInstalled = false;
}
