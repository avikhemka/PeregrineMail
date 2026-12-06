// Browser mock of the activity commands (installed from src/lib/mock.ts): the same upserts and
// derived figures as `appdb::activity`, in memory. Knob: ?activity=week seeds the last 7 days
// (screenshots: Your week, the end card's sparkline and projection).

import type { ActivityBump, ActivitySummary, CountRow, DayRow } from "./api";
import { localDay } from "./api";

interface Deps {
  register: (cmd: string, h: (args: Record<string, unknown>) => unknown) => void;
  /** The unified inbox now: (size, last received more than 7 days ago). */
  inbox: () => { inbox: number; backlog: number };
  params: URLSearchParams;
}

const DECISIONS = new Set(["done", "trash", "spam", "moved", "muted", "snoozed", "thinking"]);
const median = (v: number[]) => {
  if (!v.length) return 0;
  const s = [...v].sort((a, b) => a - b);
  const n = s.length;
  return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
};
const dayOffset = (day: string, k: number) => {
  const d = new Date(`${day}T12:00:00`);
  d.setDate(d.getDate() + k);
  return localDay(d);
};

/** What Insights' mock reads from the same ledger (src/features/insights/mockInsights.ts). */
export interface DelightMockHandle {
  range: (from: string, to: string) => { counts: CountRow[]; days: DayRow[]; start: { day: string; inbox: number } | null; rollup: { kind: string; surface: string; via: string; n: number; firstDay: string }[] };
  bump: (b: ActivityBump, sample: { inbox: number; backlog: number } | null) => void;
  setStart: (s: { day: string; inbox: number } | null) => void;
  clear: () => void;
}

export function installDelightMock(d: Deps): DelightMockHandle {
  const counts = new Map<string, CountRow>();
  const rollup = new Map<string, { kind: string; surface: string; via: string; n: number; firstDay: string }>();
  const days = new Map<string, DayRow>();
  let start: { day: string; inbox: number } | null = null;
  let sampledAt = 0;
  const dayRow = (day: string): DayRow => {
    let r = days.get(day);
    if (!r) {
      r = { day, focusSessions: 0, focusMs: 0, caughtUp: false, zeros: 0, inboxOpen: null, inboxLow: null, inboxClose: null, backlogClose: null };
      days.set(day, r);
    }
    return r;
  };
  const bump = (b: ActivityBump, sample: { inbox: number; backlog: number } | null) => {
    for (const c of b.counts) {
      const k = `${b.day}|${c.kind}|${c.surface}|${c.via}`;
      const cur = counts.get(k) ?? { day: b.day, kind: c.kind, surface: c.surface, via: c.via, n: 0 };
      const old = cur.n;
      cur.n = Math.max(0, cur.n + c.n);
      counts.set(k, cur);
      // The lifetime rollup takes the delta the day's row took (docs/insights.md §5.2).
      const rk = `${c.kind}|${c.surface}|${c.via}`;
      const r = rollup.get(rk) ?? { kind: c.kind, surface: c.surface, via: c.via, n: 0, firstDay: b.day };
      r.n = Math.max(0, r.n + (cur.n - old));
      if (b.day < r.firstDay) r.firstDay = b.day;
      rollup.set(rk, r);
    }
    const x = b.daily;
    if (x.focusSessions || x.focusMs || x.caughtUp || x.zeros || sample) {
      const r = dayRow(b.day);
      r.focusSessions += x.focusSessions ?? 0;
      r.focusMs += x.focusMs ?? 0;
      r.caughtUp ||= !!x.caughtUp;
      r.zeros += x.zeros ?? 0;
      if (sample) {
        r.inboxOpen ??= sample.inbox;
        r.inboxLow = Math.min(r.inboxLow ?? sample.inbox, sample.inbox);
        r.inboxClose = sample.inbox;
        r.backlogClose = sample.backlog;
        start ??= { day: b.day, inbox: sample.inbox };
      }
    }
  };

  if (d.params.get("activity") === "week") {
    const today = localDay();
    const now = d.inbox();
    const per = [42, 0, 61, 38, 75, 54];
    per.forEach((n, i) => {
      const day = dayOffset(today, i - 6);
      const inbox = now.inbox + (6 - i) * 40;
      bump({ day, counts: n ? [{ kind: "done", surface: "focus", via: "key", n }, { kind: "replied", surface: "focus", via: "key", n: Math.floor(n / 6) }] : [], daily: { focusSessions: n ? 1 : 0, focusMs: n * 9000, caughtUp: i !== 1 && i !== 3 } }, { inbox, backlog: Math.floor(inbox * 0.7) });
    });
    start = { day: dayOffset(today, -6), inbox: now.inbox + 240 };
  }

  d.register("activity_bump", async (args) => {
    const b = args.bump as ActivityBump;
    const t = Date.now();
    const sample = t - sampledAt >= 60_000 ? d.inbox() : null;
    if (sample) sampledAt = t;
    bump(b, sample);
    return null;
  });

  d.register("activity_summary", async (args) => {
    const today = String(args.today);
    const n = Math.max(1, Number(args.days ?? 7));
    const from = dayOffset(today, -(n - 1));
    const rows = [...counts.values()].filter((r) => r.day >= from && r.day <= today && r.n > 0).sort((a, b) => (a.day < b.day ? -1 : 1));
    const ds = [...days.values()].filter((r) => r.day >= from && r.day <= today).sort((a, b) => (a.day < b.day ? -1 : 1));
    const weekFrom = dayOffset(today, -6);
    const low = ds.find((r) => r.day === today)?.inboxLow ?? null;
    const lowestSince = low === null ? null : ([...days.values()].filter((r) => r.day < today && r.inboxLow !== null && r.inboxLow <= low).sort((a, b) => (a.day < b.day ? 1 : -1))[0]?.day ?? null);
    const perDay = new Map<string, number>();
    for (const r of rows) if (r.day >= weekFrom && DECISIONS.has(r.kind)) perDay.set(r.day, (perDay.get(r.day) ?? 0) + r.n);
    const active = [...perDay.entries()].filter(([, v]) => v > 0).map(([k]) => k);
    const out: ActivitySummary = {
      today,
      counts: rows.map((r) => ({ ...r })),
      days: ds.map((r) => ({ ...r })),
      caughtUpDays7: ds.filter((r) => r.day >= weekFrom && r.caughtUp).length,
      lowestSince,
      start,
      pace7: {
        decisionsPerDay: median(active.map((k) => perDay.get(k)!)),
        focusMinPerDay: median(active.map((k) => (days.get(k)?.focusMs ?? 0) / 60_000)),
        activeDays: active.length,
      },
    };
    return out;
  });

  const clear = () => {
    counts.clear();
    days.clear();
    rollup.clear();
    start = null;
  };
  d.register("activity_clear", async () => {
    clear();
    return null;
  });
  return {
    range: (from, to) => ({
      counts: [...counts.values()].filter((r) => r.day >= from && r.day <= to && r.n > 0).sort((a, b) => (a.day < b.day ? -1 : 1)).map((r) => ({ ...r })),
      days: [...days.values()].filter((r) => r.day >= from && r.day <= to).sort((a, b) => (a.day < b.day ? -1 : 1)).map((r) => ({ ...r })),
      start,
      rollup: [...rollup.values()].filter((r) => r.n > 0).map((r) => ({ ...r })),
    }),
    bump,
    setStart: (s) => {
      start = s;
    },
    clear,
  };
}
