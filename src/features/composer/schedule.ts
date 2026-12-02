// SND-3: a scheduled send opened for editing keeps its time (unit-tested in schedule.test.ts).

import { formatWhen } from "../../lib/when";
import type { DraftState } from "./api-compose";

export interface Scheduled {
  /** Unix seconds. */
  at: number;
  label: string;
}

/** The schedule a reopened draft brings back (`send_undo` of a scheduled send), if any. */
export function initialSchedule(reopen: Pick<DraftState, "scheduledFor"> | undefined, now: Date = new Date()): Scheduled | null {
  const at = reopen?.scheduledFor;
  return at ? { at, label: formatWhen(new Date(at * 1000), now) } : null;
}

/**
 * When a send goes out: a time just picked in Send later wins; else the kept schedule, unless
 * it has already passed (then it sends now, with the usual undo window); else now (undefined).
 */
export function sendTime(later: Scheduled | undefined, kept: Scheduled | null, nowSec: number): Scheduled | undefined {
  if (later) return later;
  if (kept && kept.at > nowSec) return kept;
  return undefined;
}

/**
 * How a composer that is closed without sending reports itself. A send opened from Scheduled
 * (or the late prompt) left the outbox when it was opened: closing it while its time is still
 * on the chip means it will NOT go out, and the user is told so ("unscheduled") instead of
 * closing quietly (P4: no "Draft saved" toast).
 */
export function closeKind(kept: Scheduled | null): "kept" | "unscheduled" {
  return kept ? "unscheduled" : "kept";
}
