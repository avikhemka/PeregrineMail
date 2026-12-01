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
  refs.then(settle, settle); // a failure is reported when an action uses it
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

/**
 * A list mute is two steps (mute, then archive through the overlay). Undoing the archive, by Z
 * or by the toast, must also unmute, or the conversation comes back to the inbox still muted
 * and its later replies silently skip it. Shell notes the mute here and asks on every undo.
 */
export class MuteUndo<A extends object = object> {
  private last: { action: A; rows: readonly ThreadRow[] } | null = null;

  /** `rows` were muted and `action` (their archive) ran. */
  note(action: A, rows: readonly ThreadRow[]): void {
    this.last = { action, rows };
  }

  /** `undone` was just undone: the rows to unmute when it was the mute's archive, else null. */
  take(undone: A): readonly ThreadRow[] | null {
    if (!this.last || this.last.action !== undone) return null;
    const rows = this.last.rows;
    this.last = null;
    return rows;
  }
}
