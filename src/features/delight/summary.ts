// The last activity summary read (Your week, the end card, milestones' "lowest since"), and
// the measured open time ring for How we count. One read at a time; never on a key path.

import { useSyncExternalStore } from "react";
import { activityApi, localDay, type ActivitySummary } from "./api";
import { ledger } from "./ledger";
import type { CountLike } from "./timeModel";

let last: ActivitySummary | null = null;
let inflight: Promise<ActivitySummary | null> | null = null;
const listeners = new Set<() => void>();
let version = 0;

/** Read the last 14 days (seeds the ledger's today the first time). The ledger's pending
 *  counts are written first and awaited, so the first read (the seed) misses none of them; a
 *  flush that lands while it reads sends it round once more. */
export function refreshSummary(): Promise<ActivitySummary | null> {
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      for (let tries = 0; ; tries++) {
        await ledger.flush();
        const seq = ledger.flushes;
        const s = await activityApi.summary(localDay(), 14);
        const first = last === null;
        if (first && ledger.flushes !== seq && tries < 2) continue;
        last = s;
        if (first) ledger.seed(s);
        version++;
        for (const l of listeners) l();
        return s;
      }
    } catch {
      return null;
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

/** The last 7 days' counts: what is stored, with today's taken from the ledger (it holds what
 *  has not been flushed yet). Empty before the first summary read. */
export function weekCounts(s: ActivitySummary | null): CountLike[] {
  if (!s) return [];
  const t = new Date(`${s.today}T12:00:00`);
  t.setDate(t.getDate() - 6);
  const from = `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}-${String(t.getDate()).padStart(2, "0")}`;
  return [...s.counts.filter((c) => c.day >= from && c.day !== s.today), ...ledger.todayRows()];
}

export function summaryNow(): ActivitySummary | null {
  return last;
}

export function useSummary(): ActivitySummary | null {
  useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => version,
    () => version,
  );
  return last;
}

/** For tests and "Clear activity history". */
export function resetSummary(): void {
  last = null;
  version++;
  for (const l of listeners) l();
}

// ── measured opens (display only; the model uses fixed constants) ──

const opens: number[] = [];

/** A decision's key → the next conversation painted (ms). */
export function noteOpen(ms: number): void {
  opens.push(ms);
  if (opens.length > 50) opens.shift();
}

export function medianOpenMs(): number | null {
  if (opens.length < 3) return null;
  const v = [...opens].sort((a, b) => a - b);
  return v[Math.floor(v.length / 2)];
}
