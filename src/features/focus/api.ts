// Focus mode and Think later bridge (docs/focus-mode.md §8). Times are unix seconds.

import { api, inTauri, type ThreadRow, type View } from "../../lib/api";

/** Why a conversation is where it is in the focus queue (Rust `focus::Signals`), captured once
 *  when the session started. `null`: not known (sender details unavailable): never shown. */
export interface FocusSignals {
  person: boolean | null;
  direct: boolean | null;
  waiting: boolean;
  /** How long it had waited when the session started (seconds). */
  waitingSecs: number;
  ask: boolean;
  known: boolean;
  /** For the reader only; never an ordering signal. */
  unread: boolean;
}

/** A run of automated mail from one sender, walked in a row. */
export interface FocusBatch {
  key: string;
  label: string;
  index: number;
  size: number;
}

export interface FocusItem {
  row: ThreadRow;
  /** Position in this order. */
  pos: number;
  /** Section id ("needs", "today", "week", "m:2026-08", "back", "pile"). */
  section: string;
  signals: FocusSignals;
  batch?: FocusBatch;
}

export interface FocusSection {
  id: string;
  label: string;
  /** Conversations in it when the session started. */
  total: number;
  /** Still in the view and not decided (as of the request). */
  left: number;
  /** First position in this order. */
  start: number;
}

export interface FocusQueue {
  /** Conversations of the view left (not decided). */
  total: number;
  version: number;
  /** Some conversations have no sender details (sorted by date). */
  partial: boolean;
  sections: FocusSection[];
  items: FocusItem[];
  /** Every position in [span[0], span[1]) is returned, skipped, decided or gone. */
  span: [number, number];
}

/** A focus session as the UI made it: its id, start (ms) and the zone east of UTC (minutes). */
export interface FocusSessionArg {
  id: string;
  t0: number;
  tzOffsetMin: number;
}

export interface FocusCounts {
  needs: number;
  today: number;
  /** The first 300 ids of each (the chip takes the user's own decisions off at once). */
  needsIds: string[];
  todayIds: string[];
}

export type FocusOrder = "smart" | "newest" | "oldest";

/** One conversation of the Think later pile (Rust `ThinkLaterView`). */
export interface ThinkLaterEntry {
  accountId: string;
  threadId: string;
  addedAt: number;
  resurfaceAt: number | null;
  /** When it came back to the inbox; null while parked. */
  backAt: number | null;
  /** "time" | "reply" */
  backReason: string | null;
  unread: boolean;
}

type Unlisten = () => void;

async function backend() {
  if (inTauri) {
    const [core, ev] = await Promise.all([import("@tauri-apps/api/core"), import("@tauri-apps/api/event")]);
    return {
      invoke: <T,>(cmd: string, args?: Record<string, unknown>) => core.invoke<T>(cmd, args),
      listen: async <T,>(event: string, cb: (p: T) => void): Promise<Unlisten> => ev.listen<T>(event, (e) => cb(e.payload)),
    };
  }
  return (await import("../../lib/mock")).mockBackend;
}

const call = async <T,>(cmd: string, args?: Record<string, unknown>) => (await backend()).invoke<T>(cmd, args);

export const focusApi = {
  /** One page of a focus session's walk of `view` (local). `from`: start at that section. */
  /** `include`: ids also returned at their own position, outside the page's span. */
  queue: (view: View, session: FocusSessionArg, order: FocusOrder, skip: string[], decided: string[], limit: number, from?: string, include?: string[]) =>
    call<FocusQueue>("focus_queue", { view, session, order, skip, decided, limit, from: from ?? null, include: include?.length ? include : null }),
  /** The walk ended: the core drops its capture (fire-and-forget). */
  end: (session: string) => call<null>("focus_end", { session }),
  /** The inbox chip's counts (idle time only). */
  counts: (view: View, tzOffsetMin: number) => call<FocusCounts>("focus_counts", { view, tzOffsetMin }),
  /** Park (or re-park) conversations, with an optional time to bring them back. */
  thinkLaterSet: (items: { accountId: string; threadId: string }[], resurfaceAt: number | null) =>
    call<ThinkLaterEntry[]>("think_later_set", { items, resurfaceAt }),
  thinkLaterRemove: (threadIds: string[]) => call<null>("think_later_remove", { threadIds }),
  thinkLaterList: () => call<ThinkLaterEntry[]>("think_later_list"),
  /** Z: these entries back exactly as they were (an id without one: off the pile). */
  thinkLaterRestore: (threadIds: string[], entries: ThinkLaterEntry[]) => call<null>("think_later_restore", { threadIds, entries }),
  onThinkLaterChanged: async (cb: () => void) => (await backend()).listen<unknown>("thinklater:changed", () => cb()),
  onMailChanged: (cb: () => void) => api.onMailChanged(() => cb()),
};
