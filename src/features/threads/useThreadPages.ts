// Owns the PageCache for the current view and keeps it live.

import { useEffect, useRef, useState } from "react";
import { api, type ThreadRow, type View } from "../../lib/api";
import { PageCache, type BatchFetcher, type PageFetcher } from "../../lib/pageCache";
import { useFrameCoalesced } from "../../app/data";
import { onLateBootPage, takeBootPage } from "../../lib/boot";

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
    const r = await api.threadsPages(view, offsets, limit, since);
    return {
      total: r.total,
      totalExact: r.totalExact,
      version: r.version,
      asOf: v,
      pages: r.pages ? r.pages.map((p) => p.rows) : null,
    };
  };
  const one = async (offset: number, limit: number) => {
    const r = await batch([offset], limit);
    return { total: r.total, rows: r.pages?.[0] ?? [], asOf: r.asOf, version: r.version, totalExact: r.totalExact };
  };
  return Object.assign(one, { batch });
}

export interface ThreadPages {
  cache: PageCache<ThreadRow>;
  /** Bumps whenever cache contents change; use as a render dependency. */
  version: number;
}

export function useThreadPages(view: View, viewKey: string, asOf: () => number, syncing = false): ThreadPages {
  // useState, not useMemo: created exactly once (Fast Refresh re-runs memos,
  // which used to leave the list on a fresh, never-loaded cache).
  // View changes go through reset() below.
  // B4: the start view's page 0 from `bootstrap` is the first frame's rows (no skeleton).
  const seeded = useRef(false);
  const [cache] = useState(() => {
    const c = new PageCache<ThreadRow>(fetcherFor(view, asOf), { pageSize: PAGE_SIZE, maxPages: MAX_PAGES, lookahead: LOOKAHEAD });
    const boot = takeBootPage(viewKey);
    if (boot) {
      c.replace(fetcherFor(view, asOf), { ...boot, asOf: 0 });
      seeded.current = true;
    }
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
        if (cache.isLoaded(0)) return;
        const boot = takeBootPage(current.current.viewKey);
        if (!boot) return;
        cache.replace(fetcherFor(current.current.view, asOf), { ...boot, asOf: 0 });
        scheduleCatchUp();
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [cache],
  );

  useEffect(() => cache.subscribe(() => setVersion((v) => v + 1)), [cache]);

  const applied = useRef(viewKey);
  useEffect(() => {
    if (applied.current !== viewKey) {
      applied.current = viewKey;
      // The fallback path shows the inbox until the split list arrives, then switches to the
      // start split: a late boot reply's page 0 for it is still good.
      const boot = takeBootPage(viewKey);
      if (boot) {
        cache.replace(fetcherFor(view, asOf), { ...boot, asOf: 0 });
        scheduleCatchUp();
      } else cache.reset(fetcherFor(view, asOf));
    }
    void cache.ensure(0, 1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewKey]);

  // While any account syncs, deltas arrive every few ms: refresh at most ~5×/s.
  useEffect(() => {
    cache.minRefreshIntervalMs = syncing ? 200 : 0;
  }, [cache, syncing]);

  // Live updates: requery loaded pages once per frame, however many events.
  const refreshSoon = useFrameCoalesced(() => void cache.refresh());
  useEffect(() => {
    let un: (() => void) | undefined;
    let dead = false;
    void api.onMailChanged(() => refreshSoon()).then((u) => (dead ? u() : (un = u)));
    // SPL-6: classifications re-sort split views without a mail-DB change.
    let unAi: (() => void) | undefined;
    void api
      .onAiAuto((e) => {
        if (e.kind === "category") refreshSoon();
      })
      .then((u) => (dead ? u() : (unAi = u)));
    return () => {
      dead = true;
      un?.();
      unAi?.();
    };
  }, [refreshSoon]);

  return { cache, version };
}
