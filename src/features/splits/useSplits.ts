// Live split list (names + unread counts) for the tabs. Refetched once per
// animation frame after a mail:changed that can move threads (Q3: not for bodies, tasks or
// folder status), at most every SYNC_GAP_MS while an account syncs, and on demand after an edit.
// `splits` is null until the first answer; [] when splits are unavailable
// (older backend), in which case the inbox shows unsplit.

import { useCallback, useEffect, useState } from "react";
import { api, type View } from "../../lib/api";
import { changeScope } from "../threads/changeScope";
import { COUNT_RETRY_MS, CountGate, countsClock } from "../threads/optimisticCounts";
import { splitsApi, type SplitSummary } from "./api";
import { nextFrame } from "../../lib/frame";

/** While an account syncs, deltas arrive every few ms: recompute splits at most ~5×/s (as the list). */
export const SYNC_GAP_MS = 200;

type Listener = (s: SplitSummary[]) => void;
let cached: SplitSummary[] | null = null;
/** Overlay version captured before `cached` was read (P2 optimistic counts). */
let cachedAsOf = 0;
/** P2: holds a count read that may double-count an unconfirmed action. */
const gate = new CountGate();
const listeners = new Set<Listener>();
let inflight: Promise<void> | null = null;
let again = false;
let minGapMs = 0;
let lastAt = -Infinity;
let soonTimer: ReturnType<typeof setTimeout> | null = null;
let soonFrame: (() => void) | null = null;

/** After a change: refetch on the next frame, throttled to SYNC_GAP_MS while syncing. */
function refreshSplitsSoon() {
  if (soonTimer || soonFrame) return;
  const wait = Math.max(0, lastAt + minGapMs - Date.now());
  soonTimer = setTimeout(() => {
    soonTimer = null;
    // P6: nextFrame, not requestAnimationFrame, so counts stay current while the window is hidden.
    soonFrame = nextFrame(() => {
      soonFrame = null;
      lastAt = Date.now();
      void refreshSplits();
    });
  }, wait);
}

/** Overlay version the current split list was read at. */
export function splitsAsOf(): number {
  return cachedAsOf;
}

/** Refetch the list; concurrent calls collapse into one trailing refetch. */
export function refreshSplits(): Promise<void> {
  if (inflight) {
    again = true;
    return inflight;
  }
  inflight = (async () => {
    try {
      const asOf = countsClock();
      const list = await splitsApi.list();
      // P2: a read that may already include an unconfirmed action is not shown (no double count).
      if (cached && !gate.accept(asOf)) {
        setTimeout(() => refreshSplitsSoon(), COUNT_RETRY_MS);
        return;
      }
      cached = list;
      cachedAsOf = asOf;
    } catch {
      cached ??= [];
    }
    for (const l of listeners) l(cached);
  })().finally(() => {
    inflight = null;
    if (again) {
      again = false;
      void refreshSplits();
    }
  });
  return inflight;
}

/** B4: the list `bootstrap` carried, so the first render already shows the right view. */
export function seedSplits(list: SplitSummary[]): void {
  cached ??= list;
}

export function peekSplits(): SplitSummary[] | null {
  return cached;
}

/** `syncing` (the shell passes it): throttle refetches while an account syncs. */
export function useSplits(opts: { syncing?: boolean } = {}): { splits: SplitSummary[] | null; reload: () => Promise<void> } {
  const [splits, setSplits] = useState<SplitSummary[] | null>(cached);
  const syncing = opts.syncing;
  useEffect(() => {
    if (syncing !== undefined) minGapMs = syncing ? SYNC_GAP_MS : 0;
  }, [syncing]);
  useEffect(() => {
    listeners.add(setSplits);
    if (!cached) void refreshSplits();
    const un = api.onMailChanged((e) => {
      if (changeScope(e).splits) refreshSplitsSoon();
    });
    // SPL-6: new AI categories move threads between splits.
    const unAi = api.onAiAuto((e) => {
      if (e.kind === "category") refreshSplitsSoon();
    });
    return () => {
      listeners.delete(setSplits);
      void un.then((f) => f());
      void unAi.then((f) => f());
    };
  }, []);
  const reload = useCallback(() => refreshSplits(), []);
  return { splits, reload };
}

/** Splits are on when there is at least one besides Other. */
export const splitsEnabled = (s: SplitSummary[] | null): s is SplitSummary[] => !!s && s.some((x) => x.id !== "other");

/** Tab / Shift+Tab: the next split id, wrapping. */
export function stepSplit(list: SplitSummary[], current: string | null, dir: 1 | -1): string | null {
  if (!list.length) return null;
  const i = list.findIndex((s) => s.id === current);
  if (i < 0) return list[0].id;
  return list[(i + dir + list.length) % list.length].id;
}

/** The view actually shown: with splits on, the inbox is its first split (SPL-1); a split that
 *  no longer exists falls back to the first one, and to the plain inbox when splits are off. */
export function effectiveView(chosen: View, splits: SplitSummary[] | null): View {
  const on = splitsEnabled(splits);
  if (chosen.kind === "role" && chosen.role === "inbox" && on) return { kind: "split", id: splits[0].id };
  if (chosen.kind === "split") {
    if (!splits) return chosen;
    if (!on) return { kind: "role", role: "inbox" };
    if (!splits.some((s) => s.id === chosen.id)) return { kind: "split", id: splits[0].id };
  }
  return chosen;
}
