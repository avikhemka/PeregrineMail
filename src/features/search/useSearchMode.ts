// React glue for SearchSession: search mode on/off over the shell's one thread list.

import { useCallback, useEffect, useRef, useState } from "react";
import { api, type ThreadRow, type View } from "../../lib/api";
import type { PageCache } from "../../lib/pageCache";
import { fetcherFor } from "../threads/useThreadPages";
import { SearchSession } from "./session";

declare global {
  interface Window {
    /** Dev/measurement: keystroke → search results painted, ms. */
    __pgSearchTimings?: number[];
  }
}

/** What overlay actions and projections use as "the view" for search results: like Gmail,
 *  results span all mail, so Mark done keeps a row and Trash / Spam remove it. */
export const SEARCH_VIEW: View = { kind: "role", role: "all" };

export interface SearchMode {
  active: boolean;
  session: SearchSession | null;
  /** Bumps when the input should take focus (and select its text). */
  focusTick: number;
  open: (text?: string) => void;
  close: () => void;
  /** Re-render tick (session state changed). */
  tick: number;
}

/** Q2: build the backend's search base this long after launch, at idle, so the first "/"
 *  keystroke finds it ready (search.first_build is 80–140 ms on 12k threads). */
export const SEARCH_WARM_DELAY_MS = 1500;

/** Run `fn` once the main thread is idle, at most `timeout` ms later. Returns a cancel. */
function whenIdle(fn: () => void, timeout = 1000): () => void {
  const w = window as Window & {
    requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number;
    cancelIdleCallback?: (h: number) => void;
  };
  if (w.requestIdleCallback) {
    const h = w.requestIdleCallback(fn, { timeout });
    return () => w.cancelIdleCallback?.(h);
  }
  const t = setTimeout(fn, 0);
  return () => clearTimeout(t);
}

export function useSearchMode(o: {
  cache: PageCache<ThreadRow>;
  view: View;
  asOf: () => number;
  onResults: () => void;
  /** B2: put the base view's cached first page back at once (false: nothing usable). */
  restoreBase?: () => boolean;
  /** Reset to the base view's own fetcher (so the live list keeps feeding the view cache). */
  resetBase?: () => void;
}): SearchMode {
  const live = useRef(o);
  live.current = o;
  const [session, setSession] = useState<SearchSession | null>(null);
  const [focusTick, setFocusTick] = useState(0);
  const [tick, setTick] = useState(0);
  const sessionOpen = useRef(false);
  sessionOpen.current = session !== null;

  // Q2: warm the search base at idle shortly after launch instead of on "/".
  useEffect(() => {
    let cancelIdle: (() => void) | null = null;
    const t = setTimeout(() => {
      cancelIdle = whenIdle(() => {
        if (!sessionOpen.current) void api.searchThreads("", 0, 1).catch(() => {});
      });
    }, SEARCH_WARM_DELAY_MS);
    return () => {
      clearTimeout(t);
      cancelIdle?.();
    };
  }, []);

  const open = useCallback(
    (text?: string) => {
      let s = session;
      if (!s) {
        s = new SearchSession({
          search: (q, off, lim) => api.searchThreads(q, off, lim),
          remoteStart: (q) => api.searchRemoteStart(q),
          remoteCancel: (q) => api.searchRemoteCancel(q),
          // Leaving search (or clearing the query) shows the base view's cached first page
          // when there is one, instead of an empty list while it is read again (B2).
          cache: {
            replace: (f, first) => live.current.cache.replace(f, first),
            reset: (f) => {
              const o = live.current;
              if (o.restoreBase?.()) return;
              if (o.resetBase) o.resetBase();
              else o.cache.reset(f);
            },
            ensure: (a, b) => live.current.cache.ensure(a, b),
            refresh: () => live.current.cache.refresh(),
          },
          baseFetcher: () => fetcherFor(live.current.view, live.current.asOf),
          asOf: () => live.current.asOf(),
          onChange: () => setTick((t) => t + 1),
          onResults: () => {
            live.current.onResults();
            const t0 = s!.typedAt;
            // post-paint: rAF runs before the paint, the message right after it
            requestAnimationFrame(() => {
              const ch = new MessageChannel();
              ch.port1.onmessage = () => {
                const arr = (window.__pgSearchTimings ??= []);
                arr.push(performance.now() - t0);
                if (arr.length > 500) arr.shift();
              };
              ch.port2.postMessage(0);
            });
          },
        });
        setSession(s);
        // Re-warm (cheap when the idle warm-up's base is still current; rebuilds it after sync
        // moved the data version) so the first keystroke is as fast as the rest.
        void api.searchThreads("", 0, 1).catch(() => {});
      }
      if (text !== undefined && text !== s.text) {
        s.input(text);
        void s.flush();
      }
      setFocusTick((t) => t + 1);
    },
    [session],
  );

  const close = useCallback(() => {
    session?.close();
    setSession(null);
  }, [session]);

  // SRC-4: server search progress for the open session.
  useEffect(() => {
    if (!session) return;
    let un: (() => void) | null = null;
    let dead = false;
    void api
      .onSearchRemote((st) => session.onRemote(st))
      .then((u) => {
        if (dead) u();
        else un = u;
      })
      .catch(() => {});
    return () => {
      dead = true;
      un?.();
    };
  }, [session]);

  // B9: the backend answered from the previous search base while it rebuilt; it is built now.
  useEffect(() => {
    if (!session) return;
    let un: (() => void) | null = null;
    let dead = false;
    void api
      .onSearchBase(() => session.onBase())
      .then((u) => {
        if (dead) u();
        else un = u;
      })
      .catch(() => {});
    return () => {
      dead = true;
      un?.();
    };
  }, [session]);

  // Unmount: leave nothing running.
  const sref = useRef(session);
  sref.current = session;
  useEffect(() => () => sref.current?.close(), []);

  return { active: session !== null, session, focusTick, open, close, tick };
}
