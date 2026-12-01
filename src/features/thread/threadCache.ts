// READ-5: small LRU of thread details so opening the selected / next /
// previous thread is instant. Entries are dropped when `mail:changed` names
// the thread or one of its messages.

import { api, type ThreadDetail } from "../../lib/api";
import { LRU } from "../../lib/lru";

interface Entry {
  promise: Promise<ThreadDetail>;
  value?: ThreadDetail;
  messageIds?: Set<string>;
}

const cache = new LRU<string, Entry>(24);

// READ-3 "Load images" (once): message ids whose remote images load for the rest of this
// session. Sent with every thread_get so refetches after mail:changed keep them.
const loadOnce = new Set<string>();

/** "Load images" for one message: re-renders its thread with remote images. */
export function loadImagesOnce(threadId: string, messageId: string): Promise<ThreadDetail> {
  loadOnce.add(messageId);
  cache.delete(threadId);
  return loadThread(threadId);
}

/** After "Always load from <sender>" changes the allowlist: drop every cached render. */
export function invalidateAllThreads(): void {
  for (const key of [...cache.keys()]) cache.delete(key);
}

export function loadThread(id: string): Promise<ThreadDetail> {
  const hit = cache.get(id);
  if (hit) return hit.promise;
  const entry: Entry = {
    promise: (loadOnce.size ? api.threadGet(id, { loadRemote: [...loadOnce] }) : api.threadGet(id)).then(
      (d) => {
        entry.value = d;
        entry.messageIds = new Set(d.messages.map((m) => m.id));
        return d;
      },
      (err) => {
        if (cache.peek(id) === entry) cache.delete(id);
        throw err;
      },
    ),
  };
  cache.set(id, entry);
  return entry.promise;
}

/** Synchronous hit, if the thread is already loaded. */
export function peekThread(id: string): ThreadDetail | undefined {
  return cache.peek(id)?.value;
}

export function prefetchThread(id: string | undefined): void {
  if (id && !cache.has(id)) loadThread(id).catch(() => {});
}

/** Drop entries touched by a change event; returns true if anything was dropped. */
export function invalidateThreads(threadIds: string[], messageIds: string[]): boolean {
  let dropped = false;
  for (const id of threadIds) dropped = cache.delete(id) || dropped;
  if (messageIds.length) {
    for (const key of cache.keys()) {
      const e = cache.peek(key);
      if (e?.messageIds && messageIds.some((m) => e.messageIds!.has(m))) {
        cache.delete(key);
        dropped = true;
      }
    }
  }
  return dropped;
}

type ChangeListener = (threadIds: string[], messageIds: string[]) => void;
const changeListeners = new Set<ChangeListener>();
let installed: Promise<() => void> | null = null;

/**
 * One app-wide mail:changed subscription: invalidate first, then tell open
 * thread views (so they refetch into a clean cache).
 */
export function onThreadChanges(fn: ChangeListener): () => void {
  if (!installed) {
    installed = api.onMailChanged((e) => {
      invalidateThreads(e.threadIds, e.messageIds);
      for (const l of changeListeners) l(e.threadIds, e.messageIds);
    });
  }
  changeListeners.add(fn);
  return () => changeListeners.delete(fn);
}
