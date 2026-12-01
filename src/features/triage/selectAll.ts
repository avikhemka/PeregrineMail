// ACT-4: ⌘A selects every conversation in the view, however large, and every list action
// (archive, trash, spam, unread, star, move / label, snooze, mute) applies to all of them.
//
// The list holds a few hundred rows (PRD §7.3.3), so "all" cannot be the loaded rows. ⌘A
// starts loading the view's rows as light refs (`thread_refs`: id, account, flags, labels; no
// subject or senders) and keeps them outside the PageCache, only until the selection is used
// or dropped. The list shows the loaded rows checked; an action waits for the refs (usually
// already there: they load while the user reaches for the key), then runs on all of them.
// X on a row while everything is selected leaves that row out.

import type { ThreadRow } from "../../lib/api";

export interface AllSelection {
  /** View (and search query) the selection was made in; it is void anywhere else. */
  key: string;
  /** Row count of the view when ⌘A was pressed. */
  total: number;
  /** Rows the user unchecked afterwards (X). */
  excluded: Set<string>;
  /** Every row of the view, light. */
  refs: Promise<ThreadRow[]>;
}

/** Start selecting all `total` rows of the view `key`; `load` fetches its refs once. */
export function startSelectAll(key: string, total: number, load: () => Promise<ThreadRow[]>): AllSelection {
  const refs = load();
  refs.catch(() => {}); // reported when an action uses it
  return { key, total, excluded: new Set(), refs };
}

/**
 * The rows an action on "all" applies to: every ref not unchecked, with the full loaded row
 * (subject, senders) where the list has one, so labels and snapshots read as usual.
 */
export function allTargets(all: AllSelection, refs: readonly ThreadRow[], loaded: (id: string) => ThreadRow | undefined): ThreadRow[] {
  const out: ThreadRow[] = [];
  for (const r of refs) {
    if (all.excluded.has(r.id)) continue;
    out.push(loaded(r.id) ?? r);
  }
  return out;
}

/** Thread ids per account, in order (thread_mute and other per-account commands). */
export function idsByAccount(rows: readonly ThreadRow[]): Map<string, string[]> {
  const m = new Map<string, string[]>();
  for (const r of rows) {
    const l = m.get(r.accountId);
    if (l) l.push(r.id);
    else m.set(r.accountId, [r.id]);
  }
  return m;
}

export interface MuteApi {
  threadMute(accountId: string, threadIds: string[], muted: boolean): Promise<unknown>;
}

/**
 * ACT-6 from the list (ACT-4): mute `rows` (one call per account). Muting is a local app-DB
 * write, so it is done before the rows leave the list; if any account's call fails, the
 * accounts already muted are unmuted again and the error is rethrown (nothing changed).
 */
export async function muteRows(api: MuteApi, rows: readonly ThreadRow[]): Promise<void> {
  const done: [string, string[]][] = [];
  try {
    for (const [aid, ids] of idsByAccount(rows)) {
      await api.threadMute(aid, ids, true);
      done.push([aid, ids]);
    }
  } catch (e) {
    await Promise.allSettled(done.map(([aid, ids]) => api.threadMute(aid, ids, false)));
    throw e;
  }
}

/** Undo of muteRows: unmute every account's rows. */
export async function unmuteRows(api: MuteApi, rows: readonly ThreadRow[]): Promise<void> {
  await Promise.all([...idsByAccount(rows)].map(([aid, ids]) => api.threadMute(aid, ids, false)));
}
