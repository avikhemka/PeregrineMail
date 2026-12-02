// ACT-4: ⌘A selects every conversation in the view, however large, and every list action
// (archive, trash, spam, unread, star, move / label, snooze, mute) applies to all of them.
//
// The list holds a few hundred rows (PRD §7.3.3), so "all" cannot be the loaded rows. ⌘A
// asks Rust to remember every row of the view (`bulk_select`, src-tauri/src/db/bulk.rs): only
// a handle and per-account counts come back, never the ids (a 31k-thread inbox used to be
// 10-28 MB of JSON). An action then runs at once on the loaded rows and, by predicate, on the
// rows of the view loaded later (BulkScope); Rust expands its task templates over the whole
// selection. X on a row while everything is selected leaves that row out.
//
// A search has no order snapshot in Rust: there "all" still loads light rows (`refs`), as
// before. Snooze and mute, which are not engine tasks, read the selection's rows (`bulk_rows`).

import type { BulkSummary, ThreadRow } from "../../lib/api";
import type { BulkScope, BulkSelection } from "../../lib/overlay";

export interface AllSelection {
  /** View (and search query) the selection was made in; it is void anywhere else. */
  key: string;
  /** viewKey() of the view (the overlay matches bulk patches on it). */
  viewKey: string;
  /** Row count of the view when ⌘A was pressed (the Rust count once it is in). */
  total: number;
  /** Rows the user unchecked afterwards (X). */
  excluded: Set<string>;
  /** lastMessageAt of the top of the list at ⌘A (Infinity when page 0 was not loaded); once
   *  Rust answered, the newest thread of the selection (rows newer than that are not in it). */
  cutoff: number;
  /** An action, picker or snooze took the selection (its Rust handle must stay). */
  used?: boolean;
  /** The Rust-side selection (null: a search, see `refs`). */
  summary: Promise<BulkSummary> | null;
  /** `summary` once it settled. */
  resolved: BulkSummary | null;
  /** Search only: every row of the results, light. */
  refs: Promise<ThreadRow[]>;
  /** Overlay version captured before the refs were queried (the `asOf` to project them with). */
  asOf: number;
  /** True once `summary` / `refs` has settled. */
  settled: boolean;
}

/** Start selecting all `total` rows of the view `key`; `load` fetches its refs once (search). */
export function startSelectAll(key: string, total: number, load: () => Promise<ThreadRow[]>, asOf = 0): AllSelection {
  const refs = load();
  const all: AllSelection = { key, viewKey: "", total, excluded: new Set(), cutoff: Infinity, summary: null, resolved: null, refs, asOf, settled: false };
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

/** Start a Rust-side select all of `viewKey` (bulk_select is `select`). */
export function startBulkSelectAll(key: string, viewKey: string, total: number, cutoff: number, select: () => Promise<BulkSummary>, asOf = 0): AllSelection {
  const summary = select();
  const all: AllSelection = {
    key,
    viewKey,
    total,
    excluded: new Set(),
    cutoff,
    summary,
    resolved: null,
    refs: Promise.reject(new Error("bulk selection")),
    asOf,
    settled: false,
  };
  all.refs.catch(() => {});
  summary.then(
    (s) => {
      all.resolved = s;
      all.total = s.total;
      all.cutoff = s.newest;
      all.settled = true;
    },
    () => {
      all.settled = true;
    },
  );
  return all;
}

/** The overlay scope of a resolved bulk selection (`accountId`: one account only, for a move). */
export function bulkScope(all: AllSelection, s: BulkSummary, accountId?: string): BulkScope {
  return {
    handle: s.handle,
    viewKey: all.viewKey,
    skip: all.excluded,
    // Rust's newest thread of the selection: rows of any page (page 0 evicted or not) that are
    // in it get the patch; mail that came in after ⌘A does not.
    cutoff: s.newest ?? all.cutoff,
    accounts: accountId ? s.accounts.filter((a) => a.accountId === accountId) : s.accounts,
    whole: !accountId,
  };
}

/** `loaded`: the rows the list holds that are in the selection. */
export function bulkSelection(all: AllSelection, s: BulkSummary, loaded: readonly ThreadRow[], accountId?: string): BulkSelection {
  const scope = bulkScope(all, s, accountId);
  const accounts = new Set(scope.accounts.map((a) => a.accountId));
  return { bulk: scope, loaded: loaded.filter((r) => !all.excluded.has(r.id) && accounts.has(r.accountId) && r.lastMessageAt <= scope.cutoff) };
}

/**
 * Search select all: the rows an action applies to: every ref not unchecked, with the full
 * loaded row (subject, senders) where the list has one, so labels and snapshots read as usual.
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
