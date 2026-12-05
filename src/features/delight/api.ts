// Activity bridge (docs/delight-and-focus.md §6): counts only, local, fire-and-forget writes.

import { inTauri } from "../../lib/api";

export interface CountDelta {
  kind: string;
  surface: string;
  via: string;
  n: number;
}

export interface DailyDelta {
  focusSessions?: number;
  focusMs?: number;
  caughtUp?: boolean;
  zeros?: number;
}

export interface ActivityBump {
  day: string;
  counts: CountDelta[];
  daily: DailyDelta;
}

export interface CountRow extends CountDelta {
  day: string;
}

export interface DayRow {
  day: string;
  focusSessions: number;
  focusMs: number;
  caughtUp: boolean;
  zeros: number;
  inboxOpen: number | null;
  inboxLow: number | null;
  inboxClose: number | null;
  backlogClose: number | null;
}

export interface ActivitySummary {
  today: string;
  counts: CountRow[];
  days: DayRow[];
  caughtUpDays7: number;
  lowestSince: string | null;
  start: { day: string; inbox: number } | null;
  pace7: { decisionsPerDay: number; focusMinPerDay: number; activeDays: number };
}

async function backend() {
  if (inTauri) {
    const core = await import("@tauri-apps/api/core");
    return { invoke: <T,>(cmd: string, args?: Record<string, unknown>) => core.invoke<T>(cmd, args) };
  }
  return (await import("../../lib/mock")).mockBackend;
}

const call = async <T,>(cmd: string, args?: Record<string, unknown>) => (await backend()).invoke<T>(cmd, args);

export const activityApi = {
  bump: (bump: ActivityBump) => call<null>("activity_bump", { bump }),
  summary: (today: string, days: number) => call<ActivitySummary>("activity_summary", { today, days }),
  clear: () => call<null>("activity_clear"),
};

/** Local 'YYYY-MM-DD'. */
export function localDay(d = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
