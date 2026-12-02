// ACT-4: ⌘A selects every conversation in the view, however large, and every list action
// (archive, trash, spam, unread, star, move / label, snooze, mute) applies to all of them.
//
// The list holds a few hundred rows (PRD §7.3.3), so "all" cannot be the loaded rows. ⌘A
// starts loading the view's rows as light refs (`thread_refs`: id, account, flags, labels; no
// subject or senders) and keeps them outside the PageCache, only until the selection is used
// or dropped. The list shows the loaded rows checked; an action waits for the refs (usually
// already there: they load while the user reaches for the key), then runs on all of them.
// X on a row while everything is selected leaves that row out.
//
// Mute (M) goes through the same path; the mute itself is features/thread/mute.ts (ACT-6).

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
  /** Overlay version captured before the refs were queried (the `asOf` to project them with). */
  asOf: number;
  /** True once `refs` has settled (an action pressed earlier has to wait, and says so). */
  settled: boolean;
}

/** Start selecting all `total` rows of the view `key`; `load` fetches its refs once. */
export function startSelectAll(key: string, total: number, load: () => Promise<ThreadRow[]>, asOf = 0): AllSelection {
  const refs = load();
  const all: AllSelection = { key, total, excluded: new Set(), refs, asOf, settled: false };
  const settle = () => {
    all.settled = true;
  };
  // `total` may be the list's estimate (B1, a view's first visit): the refs are the real count.
  refs.then((r) => {
    all.total = r.length;
    settle();
  }, settle); // a failure is reported when an action uses it
  return all;
}

/**
 * The rows an action on "all" applies to: every ref not unchecked, with the full loaded row
 * (subject, senders) where the list has one, so labels and snapshots read as usual.
 */
export function allTargets(
  all: Pick<AllSelection, "excluded">,
  refs: readonly ThreadRow[],
  loaded: (id: string) => ThreadRow | undefined,
  /**
   * The refs as the list would show them. They come straight from the mail DB, so rows a
   * pending action already took out of the view (archived a moment ago, snoozed and hidden)
   * are still in them: "all" must not reach those. Shell passes the overlay projection plus
   * the snooze filter, the same two steps ProjectedRows applies to a page.
   */
  visible: (refs: readonly ThreadRow[]) => readonly ThreadRow[] = (r) => r,
): ThreadRow[] {
  const out: ThreadRow[] = [];
  for (const r of visible(refs)) {
    if (all.excluded.has(r.id)) continue;
    out.push(loaded(r.id) ?? r);
  }
  return out;
}
