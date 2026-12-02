// Live split list (names + unread counts) for the tabs. Refetched once per
// animation frame after mail:changed, and on demand after an edit.
// `splits` is null until the first answer; [] when splits are unavailable
// (older backend), in which case the inbox shows unsplit.

import { useCallback, useEffect, useState } from "react";
import { api, type View } from "../../lib/api";
import { splitsApi, type SplitSummary } from "./api";
import { nextFrame } from "../../lib/frame";

type Listener = (s: SplitSummary[]) => void;
let cached: SplitSummary[] | null = null;
const listeners = new Set<Listener>();
let inflight: Promise<void> | null = null;
let again = false;

/** Refetch the list; concurrent calls collapse into one trailing refetch. */
export function refreshSplits(): Promise<void> {
  if (inflight) {
    again = true;
    return inflight;
  }
  inflight = (async () => {
    try {
      cached = await splitsApi.list();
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

export function peekSplits(): SplitSummary[] | null {
  return cached;
}

export function useSplits(): { splits: SplitSummary[] | null; reload: () => Promise<void> } {
  const [splits, setSplits] = useState<SplitSummary[] | null>(cached);
  useEffect(() => {
    listeners.add(setSplits);
    if (!cached) void refreshSplits();
    // P6: nextFrame keeps split counts current while the window is hidden. The first pending
    // frame wins (no re-arm per event): hidden, nextFrame is a 250 ms timer, and re-arming it on
    // every delta of a sync burst would starve the refresh until the stream paused.
    let cancel: (() => void) | null = null;
    const soon = () => {
      if (cancel) return;
      cancel = nextFrame(() => {
        cancel = null;
        void refreshSplits();
      });
    };
    const un = api.onMailChanged(soon);
    // SPL-6: new AI categories move threads between splits.
    const unAi = api.onAiAuto((e) => {
      if (e.kind === "category") soon();
    });
    return () => {
      listeners.delete(setSplits);
      cancel?.();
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
