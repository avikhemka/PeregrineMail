// AI-8: automatic one-line summaries in the thread list. The backend queue writes them in the
// background (only when the user switched the feature on, AI-5); this store reads them from
// the local cache for the rows on screen, in one batched `ai_auto_summaries` call per frame
// of new rows, and refreshes them on `ai:auto`. Rows read synchronously (no render waits).

import { api, type AiAutoSummary } from "../../lib/api";

let enabled = false;
/** Provider and model the cached lines were read for (the backend keys them by both). */
let scope = "";
/** Entries kept for rows that scrolled away; beyond this the off-screen ones are dropped. */
const MAX_CACHED = 4000;
/** threadId → summary, or null when asked and there is none. */
let cache = new Map<string, AiAutoSummary | null>();
const pending = new Set<string>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let version = 0;
const subs = new Set<() => void>();
let listening = false;
/** Ids last asked for (the rows on screen), re-asked when results arrive for them. */
let visible = new Set<string>();

function notify() {
  version++;
  subs.forEach((f) => f());
}

async function flush() {
  flushTimer = null;
  if (!enabled || !pending.size) return;
  const ids = [...pending];
  pending.clear();
  try {
    const got = await api.aiAutoSummaries(ids);
    if (!enabled) return;
    let changed = false;
    for (const id of ids) {
      const next = got?.[id] ?? null;
      const prev = cache.get(id);
      if (prev === undefined ? next !== null : JSON.stringify(prev) !== JSON.stringify(next)) changed = true;
      cache.set(id, next);
    }
    if (changed) notify();
  } catch {
    // Not cached: asked again with the next window change.
    for (const id of ids) cache.delete(id);
  }
}

function schedule() {
  if (flushTimer === null) flushTimer = setTimeout(() => void flush(), 30);
}

export const autoSummaryStore = {
  subscribe(f: () => void): () => void {
    subs.add(f);
    return () => subs.delete(f);
  },
  get version() {
    return version;
  },
  get enabled() {
    return enabled;
  },
  /** Follows the `ai.auto.summaries` setting; turning it off hides every summary at once. */
  setEnabled(on: boolean) {
    if (on === enabled) return;
    enabled = on;
    cache = new Map();
    pending.clear();
    if (on) {
      for (const id of visible) pending.add(id);
      schedule();
    }
    notify();
  },
  /** The active provider and model changed: the lines of the old one are not shown as the new one's. */
  setScope(next: string) {
    if (next === scope) return;
    scope = next;
    if (!enabled) return;
    cache = new Map();
    pending.clear();
    for (const id of visible) pending.add(id);
    if (pending.size) schedule();
    notify();
  },
  /** The rows on screen: fetch what isn't known yet. */
  request(ids: string[]) {
    visible = new Set(ids);
    if (!enabled) return;
    if (cache.size > MAX_CACHED) {
      for (const id of cache.keys()) if (!visible.has(id)) cache.delete(id);
    }
    let added = false;
    for (const id of ids) {
      if (!cache.has(id) && !pending.has(id)) {
        pending.add(id);
        added = true;
      }
    }
    if (added) schedule();
  },
  /** The line to show for a row, only while the row has the message count it was written for. */
  get(threadId: string, messageCount: number): string | null {
    if (!enabled) return null;
    const s = cache.get(threadId);
    return s && s.messageCount === messageCount ? s.text : null;
  },
  /** "Action for you" of the row's line when it needs the owner (yes / waiting), else null;
   *  shown only with the line itself (same message-count rule). */
  getAction(threadId: string, messageCount: number): "yes" | "waiting" | null {
    if (!enabled) return null;
    const s = cache.get(threadId);
    const a = s && s.messageCount === messageCount ? s.action?.action : undefined;
    return a === "yes" || a === "waiting" ? a : null;
  },
  /** New results for these threads: re-read the visible ones (their old line stays until the
   *  new one is here, so a row never flashes back to its snippet), forget the rest. */
  invalidate(ids: string[]) {
    for (const id of ids) {
      if (visible.has(id)) pending.add(id);
      else cache.delete(id);
    }
    if (pending.size) schedule();
  },
  /** Subscribe to `ai:auto` once for the app's lifetime. */
  listen() {
    if (listening) return;
    listening = true;
    void api.onAiAuto((e) => {
      if (e.kind === "summary") autoSummaryStore.invalidate(e.threadIds);
    });
  },
  /** Tests. */
  reset() {
    enabled = false;
    scope = "";
    cache = new Map();
    pending.clear();
    visible = new Set();
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = null;
    notify();
  },
  /** Tests: run the pending batch now. */
  flushNow: () => flush(),
};
