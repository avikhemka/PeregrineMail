// The last activity summary read (Your week, the end card, milestones' "lowest since"), and
// the measured open time ring for How we count. One read at a time; never on a key path.

import { useSyncExternalStore } from "react";
import { activityApi, localDay, type ActivitySummary } from "./api";
import { ledger } from "./ledger";

let last: ActivitySummary | null = null;
let inflight: Promise<ActivitySummary | null> | null = null;
const listeners = new Set<() => void>();
let version = 0;

/** Read the last 14 days (seeds the ledger's today the first time). */
export function refreshSummary(): Promise<ActivitySummary | null> {
  if (inflight) return inflight;
  ledger.flush();
  inflight = activityApi.summary(localDay(), 14).then(
    (s) => {
      const first = last === null;
      last = s;
      inflight = null;
      if (first) ledger.seed(s);
      version++;
      for (const l of listeners) l();
      return s;
    },
    () => {
      inflight = null;
      return null;
    },
  );
  return inflight;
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
