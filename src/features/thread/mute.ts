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

/** Mute (or unmute) conversations. Optimistic: the marker changes now and is put back when
 *  the bridge call fails (the error is rethrown). */
export async function setMuted(rows: Target[], on: boolean): Promise<void> {
  if (!rows.length) return;
  const before = rows.filter((r) => muteStore.isMuted(r.accountId, r.id) !== on);
  apply(rows, on);
  try {
    let list: MutedThread[] | null = null;
    for (const [aid, ids] of byAccount(rows)) list = await readingApi.threadMute(aid, ids, on);
    if (list) setList(list);
  } catch (e) {
    apply(before, !on);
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

export function rememberMute(rows: Target[], triageAt: number): void {
  last = { rows: rows.map((r) => ({ id: r.id, accountId: r.accountId })), at: Date.now(), triageAt };
}

/** The newest mute Z can undo (with the archive that went with it). */
export const lastMute = (): LastMute | null => last;

/** What Z does about the newest mute, given the shell's last triage time: nothing (a later
 *  action is newer), unmute only (nothing was archived with it), or unmute and undo the archive. */
export function muteUndoPlan(m: LastMute | null, lastTriageAt: number): "none" | "mute" | "mute+archive" {
  if (!m || m.at < lastTriageAt) return "none";
  return m.triageAt && m.triageAt === lastTriageAt ? "mute+archive" : "mute";
}

/** Drop the undo record (the mute failed). */
export function forgetMute(): void {
  last = null;
}

/** Unmute the last muted rows (once). */
export async function undoLastMute(): Promise<boolean> {
  const l = last;
  if (!l) return false;
  last = null;
  await setMuted(l.rows, false);
  return true;
}
