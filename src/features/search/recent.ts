// Recent searches (SRC-5), cached in memory so the palette can show them on its first frame.
// The app DB (search_recent / search_recent_add) is the store.

import { api } from "../../lib/api";

const MAX = 20;
let cache: string[] = [];
let loaded: Promise<string[]> | null = null;
const listeners = new Set<(l: string[]) => void>();

function set(l: string[]) {
  cache = l;
  for (const fn of listeners) fn(l);
}

/** Last known list (may be empty before the first load). */
export function recentSearches(): string[] {
  return cache;
}

/** Load once (and again with `refresh`). */
export function loadRecentSearches(refresh = false): Promise<string[]> {
  if (!loaded || refresh) {
    loaded = api.searchRecent().then(
      (l) => (set(l), l),
      () => cache,
    );
  }
  return loaded;
}

/** Remember a query: shown at once, persisted in the background. */
export function addRecentSearch(query: string): void {
  const q = query.trim();
  if (!q) return;
  set([q, ...cache.filter((x) => x !== q)].slice(0, MAX));
  void api.searchRecentAdd(q).then(set, () => {});
}

export function clearRecentSearches(): void {
  set([]);
  void api.searchRecentClear().catch(() => {});
}

export function onRecentSearches(fn: (l: string[]) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
