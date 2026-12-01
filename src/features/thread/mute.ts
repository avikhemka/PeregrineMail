// ACT-6 mute: which conversations are muted (from `muted_list`, refreshed by every
// `thread_mute` result), mute / unmute over any set of rows, and Z undo of the last mute.
// The shell pairs a mute with an archive (triage) so it leaves the inbox now; the engine side
// (src-tauri reading::notify) archives later replies and never notifies for them.

import type { ThreadRow } from "../../lib/api";
import { readingApi, type MutedThread } from "./readingApi";

type Target = Pick<ThreadRow, "id" | "accountId">;
const key = (accountId: string, threadId: string) => `${accountId}\u0000${threadId}`;

let muted = new Set<string>();
let version = 0;
const subs = new Set<() => void>();
let loaded: Promise<void> | null = null;

function setList(list: MutedThread[]) {
  muted = new Set(list.map((m) => key(m.accountId, m.threadId)));
  version++;
  subs.forEach((f) => f());
}

function apply(rows: Target[], on: boolean) {
  const next = new Set(muted);
  for (const r of rows) {
    if (on) next.add(key(r.accountId, r.id));
    else next.delete(key(r.accountId, r.id));
  }
  muted = next;
  version++;
  subs.forEach((f) => f());
}

export const muteStore = {
  isMuted: (accountId: string, threadId: string) => muted.has(key(accountId, threadId)),
  /** Changes on every update (for memo deps / useSyncExternalStore). */
  get version() {
    return version;
  },
  subscribe(f: () => void): () => void {
    subs.add(f);
    return () => subs.delete(f);
  },
  /** Load once (later calls reuse it); `force` reloads. */
  load(force = false): Promise<void> {
    if (!loaded || force) {
      loaded = readingApi.mutedList().then(setList, () => {
        loaded = null;
      });
    }
    return loaded;
  },
  /** Tests. */
  reset() {
    muted = new Set();
    version++;
    loaded = null;
    last = null;
    withArchive = new WeakMap();
  },
};

function byAccount(rows: Target[]): Map<string, string[]> {
  const m = new Map<string, string[]>();
  for (const r of rows) {
    const ids = m.get(r.accountId) ?? [];
    if (!ids.includes(r.id)) ids.push(r.id);
    m.set(r.accountId, ids);
  }
  return m;
}

/** Mute (or unmute) conversations, one `thread_mute` per account (a select-all can span both).
 *  Optimistic: the marker changes now. All or nothing: when an account's call fails, the
 *  accounts already done are reverted, the marker is put back and the error is rethrown. */
export async function setMuted(rows: Target[], on: boolean): Promise<void> {
  if (!rows.length) return;
  const before = rows.filter((r) => muteStore.isMuted(r.accountId, r.id) !== on);
  apply(rows, on);
  const done: [string, string[]][] = [];
  try {
    let list: MutedThread[] | null = null;
    for (const [aid, ids] of byAccount(rows)) {
      list = await readingApi.threadMute(aid, ids, on);
      done.push([aid, ids]);
    }
    if (list) setList(list);
  } catch (e) {
    apply(before, !on);
    if (done.length) {
      // Put the accounts that went through back (only the rows this call changed), then take
      // the stored list in case a revert failed too.
      const changed = new Set(before.map((r) => key(r.accountId, r.id)));
      await Promise.allSettled(
        done.map(([aid, ids]) => {
          const back = ids.filter((id) => changed.has(key(aid, id)));
          return back.length ? readingApi.threadMute(aid, back, !on) : Promise.resolve(null);
        }),
      );
      void muteStore.load(true);
    }
    throw e;
  }
}

/** Every target is muted already (M then unmutes instead). */
export const allMuted = (rows: Target[]) => rows.length > 0 && rows.every((r) => muteStore.isMuted(r.accountId, r.id));

// ── Z undo ──

export interface LastMute {
  rows: Target[];
  /** When the mute happened (ms). */
  at: number;
  /** `lastTriageAt` of the archive that went with the mute (0 when nothing was archived). */
  triageAt: number;
}
let last: LastMute | null = null;
/** The archive action that went with a mute → the rows it muted. Undoing that archive unmutes
 *  them, also when it is reached later, further down the undo history. */
let withArchive = new WeakMap<object, Target[]>();

/** Record a mute for Z. `archive` is the triage action that archived the rows (if any). */
export function rememberMute(rows: Target[], triageAt: number, archive?: object | null): void {
  const copy = rows.map((r) => ({ id: r.id, accountId: r.accountId }));
  last = { rows: copy, at: Date.now(), triageAt };
  if (archive) withArchive.set(archive, copy);
}

/** The rows muted together with `archive` (once: the record is dropped), or null. */
export function takeMuteOf(archive: object): Target[] | null {
  const rows = withArchive.get(archive) ?? null;
  if (rows) {
    withArchive.delete(archive);
    if (last?.rows === rows) last = null;
  }
  return rows;
}

/** The newest mute Z can undo (with the archive that went with it). */
export const lastMute = (): LastMute | null => last;

/** What Z does about the newest mute, given the shell's last triage time: nothing (a later
 *  action is newer), unmute only (nothing was archived with it), or unmute and undo the archive. */
export function muteUndoPlan(m: LastMute | null, lastTriageAt: number): "none" | "mute" | "mute+archive" {
  if (!m || m.at < lastTriageAt) return "none";
  return m.triageAt && m.triageAt === lastTriageAt ? "mute+archive" : "mute";
}

/** A mute that archived nothing leaves no trace in the triage history, so Z has to compare it
 *  with the other undoable things itself: true when it is newer than the last snooze and the
 *  last held send as well (Z then unmutes, instead of undoing one of those older actions). */
export function muteAloneIsNewest(m: LastMute | null, lastTriageAt: number, ...others: number[]): boolean {
  return !!m && muteUndoPlan(m, lastTriageAt) === "mute" && others.every((at) => m.at >= at);
}

/** Drop the undo record (the mute failed). */
export function forgetMute(archive?: object | null): void {
  last = null;
  if (archive) withArchive.delete(archive);
}

/** Unmute the last muted rows (once). */
export async function undoLastMute(): Promise<boolean> {
  const l = last;
  if (!l) return false;
  last = null;
  await setMuted(l.rows, false);
  return true;
}
