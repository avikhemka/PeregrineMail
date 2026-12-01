// Owns the PageCache for the current view and keeps it live.

import { useEffect, useRef, useState } from "react";
import { api, type ThreadRow, type View } from "../../lib/api";
import { PageCache, type PageFetcher } from "../../lib/pageCache";
import { useFrameCoalesced } from "../../app/data";

export const PAGE_SIZE = 200;

/** `asOf` is captured before the query (the overlay's no-flicker rule). */
export function fetcherFor(view: View, asOf: () => number): PageFetcher<ThreadRow> {
  return async (offset, limit) => {
    const v = asOf();
    const page = await api.threadsPage(view, offset, limit);
    return { total: page.total, rows: page.rows, asOf: v };
  };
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
  const [cache] = useState(() => new PageCache<ThreadRow>(fetcherFor(view, asOf), { pageSize: PAGE_SIZE, maxPages: 12 }));
  const [version, setVersion] = useState(0);

  useEffect(() => cache.subscribe(() => setVersion((v) => v + 1)), [cache]);

  const applied = useRef(viewKey);
  useEffect(() => {
    if (applied.current !== viewKey) {
      applied.current = viewKey;
      cache.reset(fetcherFor(view, asOf));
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
    return () => {
      dead = true;
      un?.();
    };
  }, [refreshSoon]);

  return { cache, version };
}
