// Focus mode and Think later bridge (docs/focus-mode.md §8). Times are unix seconds.

import { api, inTauri, type ThreadRow, type View } from "../../lib/api";

/** Why a conversation is where it is in the focus queue (Rust `focus::Signals`). */
export interface FocusSignals {
  person: boolean;
  direct: boolean;
  waiting: boolean;
  ask: boolean;
  known: boolean;
  unread: boolean;
  score: number;
}

export interface FocusItem {
  row: ThreadRow;
  signals: FocusSignals;
}

export interface FocusQueue {
  /** Conversations of the view not skipped (what is left). */
  total: number;
  items: FocusItem[];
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
  /** One page of the focus queue of `view` (local). */
  queue: (view: View, skip: string[], limit: number, order: FocusOrder) => call<FocusQueue>("focus_queue", { view, skip, limit, order }),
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
