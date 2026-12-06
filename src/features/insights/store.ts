// Insights' open state (docs/insights.md §1): the only part in the boot bundle. The view itself
// is a lazy chunk (InsightsView.tsx), loaded the first time the page opens. The view under it
// stays mounted, so Esc / G Y brings back the same view, selection and scroll with no request.

import { useSyncExternalStore } from "react";

let open = false;
const listeners = new Set<() => void>();

function set(v: boolean): void {
  if (open === v) return;
  open = v;
  for (const l of listeners) l();
}

export const insightsStore = {
  get open(): boolean {
    return open;
  },
  show: () => set(true),
  hide: () => set(false),
  toggle: () => set(!open),
  subscribe(fn: () => void): () => void {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
};

export function useInsightsOpen(): boolean {
  return useSyncExternalStore(insightsStore.subscribe, () => open, () => open);
}

/** Loads the view's chunk (the shell renders it lazily). */
export const loadInsightsView = () => import("./InsightsView");
