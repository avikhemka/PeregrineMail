// Owns the PageCache for the current view and keeps it live.
//
// B2: a view switch swaps the view's cached first page in during the render that switches
// (viewPages.ts), so the first frame after Tab / g i / Esc already shows its rows; the page is
// then refreshed behind it. Without a usable cached page the list resets and reads the view.
// Q3: `mail:changed` is scoped by class (changeScope.ts); a hidden list only notes that it is
// behind and refreshes when it is shown again (a panel or the Snoozed view; never an open thread,
// whose E / J advance through the list).

import { useEffect, useMemo, useRef, useState } from "react";
import { api, type ThreadRow, type View } from "../../lib/api";
import { viewKey as keyOf } from "../../lib/format";
import { PageCache, type BatchFetcher, type PageFetcher } from "../../lib/pageCache";
import { useFrameCoalesced } from "../../app/data";
import { onLateBootPage, takeBootPage } from "../../lib/boot";
import { changeScope } from "./changeScope";
import { changeSeq, clearViewPages, firstPageFor, noteViewChange, prefetchViews, putFirstPage, stopPrefetch, type FirstPageFetch } from "./viewPages";

declare global {
  interface Window {
    /** Dev/bench: empty the per-view first-page cache (ui.view_switch_to_rows_cold). */
    __pgViewCacheClear?: () => void;
  }
}
if (import.meta.env.DEV && typeof window !== "undefined") window.__pgViewCacheClear = clearViewPages;

// PRD §7.3.3: the webview holds a few hundred rows at most. 100-row pages, at most 4 kept
// (400 rows); the list's window plus a 50-row lookahead spans at most 3 of them.
export const PAGE_SIZE = 100;
export const MAX_PAGES = 4;
export const LOOKAHEAD = 50;

/**
 * `asOf` is captured before the query (the overlay's no-flicker rule). Every read goes
 * through `threads_pages` (B3): a refresh is one call from one snapshot, and passes the
 * version the list holds so an unchanged view costs no rows.
 */
export function fetcherFor(view: View, asOf: () => number): PageFetcher<ThreadRow> {
  const batch: BatchFetcher<ThreadRow> = async (offsets, limit, since) => {
    const v = asOf();
    const stamp = changeSeq();
    const r = await api.threadsPages(view, offsets, limit, since);
    return {
      total: r.total,
      totalExact: r.totalExact,
      version: r.version,
      asOf: v,
      stamp,
      pages: r.pages ? r.pages.map((p) => p.rows) : null,
    };
  };
  const one = async (offset: number, limit: number) => {
    const r = await batch([offset], limit);
    return { total: r.total, rows: r.pages?.[0] ?? [], asOf: r.asOf, stamp: r.stamp, version: r.version, totalExact: r.totalExact };
  };
  return Object.assign(one, { batch });
}

/** Q3: a refreshed row equal to the held one keeps the held object (memoised rows skip it). */
export function sameRow(a: ThreadRow, b: ThreadRow): boolean {
  if (
    a.id !== b.id ||
    a.accountId !== b.accountId ||
    a.subject !== b.subject ||
    a.snippet !== b.snippet ||
    a.messageCount !== b.messageCount ||
    a.unread !== b.unread ||
    a.starred !== b.starred ||
    a.hasAttachments !== b.hasAttachments ||
    a.lastMessageAt !== b.lastMessageAt ||
    a.server !== b.server ||
    a.participants.length !== b.participants.length
  )
    return false;
  for (let i = 0; i < a.participants.length; i++) {
    const p = a.participants[i];
    const q = b.participants[i];
    if (p.email !== q.email || p.name !== q.name) return false;
  }
  const ca = a.categoryIds;
  const cb = b.categoryIds;
  if (ca === cb) return true;
  if (!ca || !cb || ca.length !== cb.length) return false;
  for (let i = 0; i < ca.length; i++) if (ca[i] !== cb[i]) return false;
  return true;
}

const firstPageFetch =
  (asOf: () => number): FirstPageFetch =>
  async (view, since) => {
    const v = asOf();
    const seq = changeSeq();
    const r = await api.threadsPages(view, [0], PAGE_SIZE, since);
    if (!r.pages) return { unchanged: true, asOf: v, seq };
    return { page: { rows: r.pages[0]?.rows ?? [], total: r.total, totalExact: r.totalExact, version: r.version, asOf: v, seq } };
  };

type BootPage = NonNullable<ReturnType<typeof takeBootPage>>;

/** A boot page as a PageCache first page. It was read before the app mounted: asOf 0 (every
 *  pending overlay entry applies) and change stamp 0 (every change logged since may touch it). */
function bootResult(boot: BootPage) {
  return { ...boot, asOf: 0, stamp: 0 };
}

/** B4: seed a fresh cache with the boot page for `key`, and the per-view first-page cache too
 *  (the cache's subscriber is not attached yet). False when no boot page is waiting. */
function seedBoot(c: PageCache<ThreadRow>, f: PageFetcher<ThreadRow>, key: string): boolean {
  const boot = takeBootPage(key);
  if (!boot) return false;
  const first = bootResult(boot);
  c.replace(f, first);
  putFirstPage(key, { rows: first.rows, total: first.total, totalExact: first.totalExact, version: first.version, asOf: 0, seq: 0 });
  return true;
}

export interface ThreadPages {
  cache: PageCache<ThreadRow>;
  /** Bumps whenever cache contents change; use as a render dependency. */
  version: number;
  /** Esc from search: put the view's cached first page back at once. False: nothing usable. */
  restoreBase: () => boolean;
  /** Back to the view's own fetcher with nothing loaded (the live list keeps feeding the view
   *  cache only while it reads through that fetcher). */
  resetBase: () => void;
}

export interface ThreadPagesOptions {
  /** False while the list is not on screen (a thread, a panel): refreshes wait until shown. */
  visible?: boolean;
  /** Views to keep warm at idle (B2), e.g. prefetchTargets(view, splitIds). */
  prefetch?: View[];
}

export function useThreadPages(view: View, viewKey: string, asOf: () => number, syncing = false, opts: ThreadPagesOptions = {}): ThreadPages {
  const visible = opts.visible ?? true;
  const base = useRef<PageFetcher<ThreadRow> | null>(null);
  const keyRef = useRef(viewKey);
  // useState, not useMemo: created exactly once (Fast Refresh re-runs memos,
  // which used to leave the list on a fresh, never-loaded cache).
  // B4: the start view's page 0 from `bootstrap` is the first frame's rows (no skeleton).
  const seeded = useRef(false);
  const [cache] = useState(() => {
    const f = fetcherFor(view, asOf);
    base.current = f;
    const c = new PageCache<ThreadRow>(f, { pageSize: PAGE_SIZE, maxPages: MAX_PAGES, lookahead: LOOKAHEAD, idOf: (r) => r.id, same: sameRow });
    if (seedBoot(c, f, viewKey)) seeded.current = true;
    return c;
  });
  const [version, setVersion] = useState(0);
  // Catch up on anything that changed between the boot read and the live listener below.
  const catchUp = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduleCatchUp = () => {
    if (catchUp.current) clearTimeout(catchUp.current);
    catchUp.current = setTimeout(() => void cache.refresh(), 300);
  };
  useEffect(() => {
    if (seeded.current) scheduleCatchUp();
    return () => {
      if (catchUp.current) clearTimeout(catchUp.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cache]);

  // A boot reply that came after the mount stopped waiting: its page 0 replaces the list's
  // own first fetch when that has not landed yet.
  const current = useRef({ view, viewKey });
  current.current = { view, viewKey };
  useEffect(
    () =>
      onLateBootPage(() => {
        // Not over a search (the view's own fetcher only), nor over rows already in.
        if (cache.isLoaded(0) || cache.currentFetcher !== base.current) return;
        const boot = takeBootPage(current.current.viewKey);
        if (!boot) return;
        const f = fetcherFor(current.current.view, asOf);
        base.current = f;
        cache.replace(f, bootResult(boot));
        scheduleCatchUp();
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [cache],
  );

  useEffect(
    () =>
      cache.subscribe(() => {
        setVersion((v) => v + 1);
        // B2: the live list keeps its view's cached first page current (not while it shows a search).
        if (cache.currentFetcher === base.current) {
          const fp = cache.firstPage();
          if (fp) putFirstPage(keyRef.current, { ...fp, seq: fp.stamp ?? -1 });
        }
      }),
    [cache],
  );

  // View switch, during render: the commit that shows the new view already holds its rows
  // (or nothing, never the previous view's rows under the new title).
  const applied = useRef<string | null>(null);
  if (applied.current !== viewKey) {
    const first = applied.current === null;
    applied.current = viewKey;
    keyRef.current = viewKey;
    if (!first) {
      const f = fetcherFor(view, asOf);
      base.current = f;
      // B4: the fallback path shows the inbox until the split list arrives, then switches to the
      // start split: a late boot reply's page 0 for it is still good (it wins over the view cache).
      const boot = takeBootPage(viewKey);
      if (boot) {
        cache.replace(f, bootResult(boot));
        scheduleCatchUp();
      } else {
        const hit = firstPageFor(viewKey);
        if (hit) {
          cache.replace(f, { rows: hit.rows as ThreadRow[], total: hit.total, totalExact: hit.totalExact, version: hit.version, asOf: hit.asOf, stamp: hit.seq });
          void cache.refresh();
        } else cache.reset(f);
      }
    }
  }
  useEffect(() => {
    void cache.ensure(0, 1);
  }, [cache, viewKey]);

  // While any account syncs, deltas arrive every few ms: refresh at most ~5×/s.
  useEffect(() => {
    cache.minRefreshIntervalMs = syncing ? 200 : 0;
  }, [cache, syncing]);

  // Live updates: requery loaded pages once per frame, however many events; a hidden list only
  // remembers that it is behind.
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const behind = useRef(false);
  const refreshSoon = useFrameCoalesced(() => {
    if (!visibleRef.current) {
      behind.current = true;
      return;
    }
    behind.current = false;
    void cache.refresh();
  });
  useEffect(() => {
    if (visible && behind.current) refreshSoon();
  }, [visible, refreshSoon]);

  useEffect(() => {
    let un: (() => void) | undefined;
    let dead = false;
    void api
      .onMailChanged((e) => {
        const scope = changeScope(e);
        if (!scope.list) return;
        const ids = e.threadIds ?? [];
        if (scope.list === "touched" && ids.length) {
          // A body arrived: only a list showing one of its threads can change (the snippet).
          noteViewChange(ids, false, true);
          const set = new Set(ids);
          if (cache.findIndex((r) => set.has(r.id)) < 0) return;
        } else noteViewChange(ids.length ? ids : null);
        refreshSoon();
      })
      .then((u) => (dead ? u() : (un = u)));
    // SPL-6: classifications re-sort split views without a mail-DB change.
    let unAi: (() => void) | undefined;
    void api
      .onAiAuto((e) => {
        if (e.kind !== "category") return;
        noteViewChange(null, true);
        if (keyRef.current.startsWith("split:")) refreshSoon();
      })
      .then((u) => (dead ? u() : (unAi = u)));
    return () => {
      dead = true;
      un?.();
      unAi?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshSoon]);

  // B2: keep the likely next views warm at idle.
  const targets = opts.prefetch;
  const targetsKey = useMemo(() => (targets ?? []).map(keyOf).join("|"), [targets]);
  // The first pass (launch) waits until the 300 ms catch-up refresh has landed, so the view
  // reads don't queue in front of it; later passes start sooner. Both wait for quiet input.
  const firstPass = useRef(true);
  useEffect(() => {
    if (!targets?.length) return;
    const delayMs = firstPass.current ? 450 : 200;
    firstPass.current = false;
    prefetchViews({ targets, current: viewKey, fetch: firstPageFetch(asOf), syncing, delayMs });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetsKey, viewKey, syncing]);
  useEffect(() => () => stopPrefetch(), []);

  const restoreBase = () => {
    const f = base.current;
    const hit = f ? firstPageFor(keyRef.current) : undefined;
    if (!f || !hit) return false;
    cache.replace(f, { rows: hit.rows as ThreadRow[], total: hit.total, totalExact: hit.totalExact, version: hit.version, asOf: hit.asOf, stamp: hit.seq });
    void cache.refresh();
    return true;
  };

  const resetBase = () => {
    const f = (base.current ??= fetcherFor(view, asOf));
    cache.reset(f);
  };

  return { cache, version, restoreBase, resetBase };
}
