// B4: launch in one call. Imported first by main.tsx, so `bootstrap` (src-tauri/src/bootstrap.rs)
// leaves while the rest of the boot chunk is still evaluating. main.tsx mounts React once the
// reply is in (or after BOOT_WAIT_MS), with everything the first frame needs already seeded:
// accounts and mailboxes (AppDataProvider), settings (theme, shortcuts), splits (so the first
// fetch is the right view) and page 0 of the start view (useThreadPages). The first frame
// shows real rows: no splash, no skeleton.
//
// Every consumer falls back to its own fetch when the reply is missing or late. A late reply
// still hands its page 0 over (onLateBootPage) to a list that has not loaded that view yet.

import { api, type BootData, type ThreadPages } from "./api";
import { viewKey } from "./format";

/** Launch milestones for the bench line (src/lib/launchMark.ts). */
export function mark(name: string): void {
  try {
    performance.mark(name);
  } catch {
    /* no User Timing: nothing to record */
  }
}

/** Longest the first mount waits for the reply before rendering the normal way. The reply
 *  does not wait on split membership (src-tauri/src/bootstrap.rs), so it is normally in
 *  before the boot chunk has even evaluated. */
export const BOOT_WAIT_MS = 1000;
/** How long page 0 stays on offer: after that it is too old to show without a refresh. */
export const PAGE_TTL_MS = 3000;

let data: BootData | null = null;
let page: { key: string; page: ThreadPages; until: number } | null = null;

let promise: Promise<BootData | null> | null = null;
/** Set when the first mount stopped waiting: a later reply then only offers its page 0. */
let late = false;
const lateListeners = new Set<() => void>();

const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

function offer(d: BootData | null): void {
  page = d?.page && d.page.pages?.length ? { key: viewKey(d.startView), page: d.page, until: now() + PAGE_TTL_MS } : null;
}

/** Called when a reply arrives after the mount stopped waiting and has a page 0 on offer. */
export function onLateBootPage(fn: () => void): () => void {
  lateListeners.add(fn);
  return () => lateListeners.delete(fn);
}

/** Run one seed step; when it throws, run `fallback` (that consumer's own fetch) instead, so
 *  a bad snapshot never keeps the app from mounting. */
export function seedSafely(what: string, fn: () => void, fallback?: () => void): void {
  try {
    fn();
  } catch (e) {
    console.warn(`boot: seeding ${what} failed, loading it the normal way`, e);
    try {
      fallback?.();
    } catch {
      /* the consumer fetches on its own */
    }
  }
}

/** Send `bootstrap` (once). src/lib/bootStart.ts calls it as the boot chunk's first statement. */
export function startBoot(): Promise<BootData | null> {
  if (!promise) mark("boot:sent");
  promise ??= api.bootstrap().then(
    (d) => {
      mark("boot:reply");
      offer(d);
      if (late) {
        // The app mounted without it: its consumers are fetching. Page 0 is still offered to
        // a list that has not loaded the start view yet.
        if (page) for (const fn of lateListeners) fn();
        return null;
      }
      data = d;
      return d;
    },
    () => null,
  );
  return promise;
}

/** The reply, or null (failed, an older backend). Resolves at most BOOT_WAIT_MS after load. */
export function bootReady(): Promise<BootData | null> {
  return Promise.race([
    startBoot(),
    new Promise<BootData | null>((r) =>
      setTimeout(() => {
        if (!data) late = true;
        r(data);
      }, BOOT_WAIT_MS),
    ),
  ]);
}

/** The reply once it has arrived (null before, or when it failed). */
export function bootData(): BootData | null {
  return data;
}

/** Page 0 for the list's first view, handed over once: only when `key` is the boot's start
 *  view (anything else fetches as usual). */
export function takeBootPage(key: string): { total: number; totalExact: boolean; version: string; rows: BootRows } | null {
  if (!page || page.key !== key) return null;
  if (now() > page.until) {
    page = null;
    return null;
  }
  const p = page.page;
  // Dropped after this task, not at once: StrictMode runs a useState initializer twice in the
  // same render, and both calls must see the page.
  const taken = page;
  queueMicrotask(() => {
    if (page === taken) page = null;
  });
  return { total: p.total, totalExact: p.totalExact, version: p.version, rows: p.pages?.[0]?.rows ?? [] };
}

type BootRows = NonNullable<ThreadPages["pages"]>[number]["rows"];

/** Tests: forget the reply. */
export function resetBootForTests(d: BootData | null = null): void {
  late = false;
  data = d;
  offer(d);
  lateListeners.clear();
}

/** Tests: a reply that arrived after the mount stopped waiting. */
export function lateReplyForTests(d: BootData): void {
  late = true;
  offer(d);
  if (page) for (const fn of lateListeners) fn();
}
