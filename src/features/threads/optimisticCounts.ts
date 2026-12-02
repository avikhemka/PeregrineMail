// P2: sidebar and split counts that move with the keypress. Badges come from the backend
// (mailboxes_list: ThreadCounts; splits_list) and change only after the engine commits; until
// then the pending overlay patches are folded into them here.
//
// Each count list is stamped with the overlay version captured before it was read (`asOf`). A
// patch counts only while the engine has not committed it as of that version (`ackVersion` null
// or later), the same rule the list uses for rows. The overlay may drop a confirmed patch before
// the next count read lands; such a patch is carried here until a read at or after its
// `ackVersion` arrives, so a badge never steps back for a frame.
//
// Row patches are idempotent, count deltas are not: a read can run after the engine committed a
// task but before the UI saw the confirming event (the core coalesces events for up to 30 ms),
// and then it already shows the change while the patch still looks pending. So a read that
// lands while any count patch is unconfirmed as of its `asOf` is not used (CountGate): the badge
// keeps the last trusted read plus the patches, and the read is retried once the patch is
// confirmed (the confirming event re-reads counts; a short retry covers task-only acks). A run of
// held reads ends after COUNT_HOLD_MAX_MS so other mail still reaches the badge.

import type { Mailbox, ThreadRow, View } from "../../lib/api";
import type { CountPatch, Overlay } from "../../lib/overlay";
import type { SplitSummary } from "../splits/api";
import { splitOfThread } from "./viewPages";

let clock: () => number = () => 0;
let pendingAt: (asOf: number) => readonly unknown[] = () => [];

/** The overlay version, read before a count is fetched, and the count patches pending as of a
 *  version (set once by the shell). */
export function setCountsClock(fn: () => number, pending?: (asOf: number) => readonly unknown[]): void {
  clock = fn;
  if (pending) pendingAt = pending;
}

/** Longest run of held count reads before one is used anyway. */
export const COUNT_HOLD_MAX_MS = 1000;
/** A held read is retried this soon (the confirming event usually re-reads first). */
export const COUNT_RETRY_MS = 120;

/** Decides whether a count read that just landed may be shown (see the file comment). */
export class CountGate {
  private heldSince: number | null = null;

  accept(asOf: number, now = Date.now()): boolean {
    if (pendingAt(asOf).length === 0) {
      this.heldSince = null;
      return true;
    }
    if (this.heldSince === null) this.heldSince = now;
    else if (now - this.heldSince >= COUNT_HOLD_MAX_MS) {
      this.heldSince = null;
      return true;
    }
    return false;
  }
}

export function countsClock(): number {
  return clock();
}

export interface Stamped<T> {
  value: T;
  asOf: number;
}

/** Patches for counts read at `asOf`, carrying confirmed ones the overlay already dropped. */
export class PatchCarry {
  private held = new Map<string, CountPatch>();

  take(overlay: Pick<Overlay, "countPatches">, asOf: number): CountPatch[] {
    const now = overlay.countPatches(asOf);
    const ids = new Set(now.map((p) => p.threadId));
    for (const [id, p] of this.held) {
      // Dropped by the overlay: keep it only if it completed and the counts don't show it yet
      // (a failed or cancelled patch was rolled back: drop it).
      if (ids.has(id)) continue;
      const ack = p.ackVersion;
      if (!p.settled || ack === null || ack <= asOf) this.held.delete(id);
    }
    for (const p of now) this.held.set(p.threadId, p);
    return [...this.held.values()];
  }
}

const unreadOf = (r: ThreadRow | null) => (r && r.unread ? 1 : 0);

/** Mailbox ids `before` was counted in. */
function homes(p: CountPatch, mailboxes: readonly Mailbox[]): string[] {
  if (p.before.categoryIds) return p.before.categoryIds;
  const o = p.origin;
  if (o.kind === "mailbox") return [o.id];
  if ((o.kind === "role" && o.role === "inbox") || o.kind === "split")
    return mailboxes.filter((m) => m.accountId === p.accountId && m.role === "inbox").map((m) => m.id);
  return [];
}

/** Mailboxes with pending patches folded into `unread` and `total`. Same array when nothing moves. */
export function adjustMailboxes(mailboxes: Mailbox[], patches: readonly CountPatch[]): Mailbox[] {
  if (!patches.length) return mailboxes;
  const byId = new Map(mailboxes.map((m) => [m.id, m] as const));
  const delta = new Map<string, { unread: number; total: number }>();
  for (const p of patches) {
    for (const id of homes(p, mailboxes)) {
      const m = byId.get(id);
      if (!m || m.accountId !== p.accountId) continue;
      const after = p.after({ kind: "mailbox", id });
      const d = delta.get(id) ?? { unread: 0, total: 0 };
      d.unread += unreadOf(after) - unreadOf(p.before);
      d.total += (after ? 1 : 0) - 1;
      delta.set(id, d);
    }
  }
  let changed = false;
  const out = mailboxes.map((m) => {
    const d = delta.get(m.id);
    if (!d || (d.unread === 0 && d.total === 0)) return m;
    changed = true;
    return { ...m, unread: Math.max(0, m.unread + d.unread), total: Math.max(0, m.total + d.total) };
  });
  return changed ? out : mailboxes;
}

/** Splits with pending patches folded in (a thread counts in the split it was acted on in, or
 *  the split whose cached first page holds it). */
export function adjustSplits(splits: SplitSummary[], patches: readonly CountPatch[]): SplitSummary[] {
  if (!patches.length || !splits.length) return splits;
  const delta = new Map<string, { unread: number; total: number }>();
  for (const p of patches) {
    const id = p.origin.kind === "split" ? p.origin.id : splitOfThread(p.threadId);
    if (!id || !splits.some((s) => s.id === id)) continue;
    const view: View = { kind: "split", id };
    const after = p.after(view);
    const d = delta.get(id) ?? { unread: 0, total: 0 };
    d.unread += unreadOf(after) - unreadOf(p.before);
    d.total += (after ? 1 : 0) - 1;
    delta.set(id, d);
  }
  let changed = false;
  const out = splits.map((s) => {
    const d = delta.get(s.id);
    if (!d || (d.unread === 0 && d.total === 0)) return s;
    changed = true;
    return { ...s, unread: Math.max(0, s.unread + d.unread), total: Math.max(0, s.total + d.total) };
  });
  return changed ? out : splits;
}
