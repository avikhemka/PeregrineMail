// Insights bridge (docs/insights.md §5-6). Reads only, plus small notes back (records, a
// chapter, a dismissed tip). Nothing here is called at launch or from a key handler outside the
// Insights view.

import { inTauri } from "../../lib/api";
import type { CountRow, DayRow } from "../delight/api";

export interface RollupRow {
  kind: string;
  surface: string;
  via: string;
  n: number;
  firstDay: string;
}

export interface ActivityRange {
  from: string;
  to: string;
  counts: CountRow[];
  days: DayRow[];
  start: { day: string; inbox: number } | null;
  rollup: RollupRow[];
}

export interface MailDay {
  day: string;
  recv: number;
  recvPerson: number;
  recvAttach: number;
  sent: number;
  replies: number;
  /** 16 bucket counts (see REPLY_EDGES). */
  replyHist: number[];
  /** 24 counts. */
  sentHours: number[];
}

export interface InsightRecord {
  value: number;
  day: string;
  extra?: string;
}

export type Records = Record<string, InsightRecord>;

/** Numbers and ids only (the AI write-up's payload). */
export interface ChapterJson {
  [k: string]: number | string | boolean | null | (number | string)[] | ChapterJson;
}

export interface Chapter {
  id: number;
  at: number;
  decisions: number;
  json: ChapterJson;
  aiText: string | null;
  aiModel: string | null;
}

export interface InsightsData {
  today: string;
  activity: ActivityRange;
  mail: MailDay[];
  records: Records;
  chapters: Chapter[];
  tipsDismissed: string[];
  offRanges: [string, string][];
  recapWeek: string | null;
  mailDone: boolean;
  mailBackTo: string | null;
  mailReady: boolean;
  computedAt: number;
}

export interface Sender {
  email: string;
  name: string;
  count: number;
  share: number;
  person: boolean;
}

export interface Replied {
  email: string;
  name: string;
  replies: number;
  medianSecs: number | null;
}

export interface People {
  received: number;
  capped: boolean;
  senders: Sender[];
  halfSenders: number;
  halfShare: number;
  replied: Replied[];
  splits: { id: string; name: string; share: number }[];
}

export interface Tz {
  name: string;
  /** (utc seconds from, minutes east of UTC), ascending. */
  offsets: [number, number][];
}

export type Note =
  | { kind: "records"; records: Records; today: string }
  | { kind: "chapter"; decisions: number; json: ChapterJson; at?: number }
  | { kind: "tip"; id: string }
  | { kind: "recapWeek"; week: string }
  | { kind: "level"; level: string; today: string };

export interface WriteupPreview {
  provider: "openrouter" | "anthropic";
  model: string;
  estCostUsd: number | null;
  /** Exactly what Send sends (the chapter's numbers, display-ready). */
  payload: ChapterJson;
}

async function backend() {
  if (inTauri) {
    const core = await import("@tauri-apps/api/core");
    return { invoke: <T,>(cmd: string, args?: Record<string, unknown>) => core.invoke<T>(cmd, args) };
  }
  return (await import("../../lib/mock")).mockBackend;
}

const call = async <T,>(cmd: string, args?: Record<string, unknown>) => (await backend()).invoke<T>(cmd, args);

export const insightsApi = {
  snapshot: () => call<{ json: string; inputs: string } | null>("insights_snapshot"),
  refresh: (args: { today: string; tz: Tz; inputs: string; focusActive: boolean; knownInputs: string | null }) =>
    call<{ data: InsightsData | null; inputs: string }>("insights_refresh", { args }),
  close: () => call<null>("insights_close"),
  /** `names` false (`insights.people` off): the counts only, no address or name. */
  people: (today: string, names: boolean) => call<People | null>("insights_people", { args: { today, names } }),
  note: (note: Note) => call<{ records: Records | null; chapterId: number | null }>("insights_note", { note }),
  reset: (disable: boolean) => call<null>("insights_reset", { disable }),
  ai: (action: "preview" | "send" | "remove", chapterId: number) =>
    call<{ preview: WriteupPreview | null; text: string | null; model: string | null }>("insights_ai", { args: { action, chapterId } }),
};

/** The local zone as offsets over [from, to] (unix seconds): one sample a day, each change
 *  found to the minute. Passed to Rust, which never reads the machine's zone. */
export function tzArg(fromSec: number, toSec: number, offsetAt: (sec: number) => number = (s) => -new Date(s * 1000).getTimezoneOffset()): Tz {
  let name = "local";
  try {
    name = Intl.DateTimeFormat().resolvedOptions().timeZone || "local";
  } catch {
    /* keep */
  }
  const out: [number, number][] = [[-1e12, offsetAt(fromSec)]];
  let prev = fromSec;
  let prevOff = offsetAt(fromSec);
  for (let t = fromSec + 86_400; t <= toSec + 86_400; t += 86_400) {
    const o = offsetAt(t);
    if (o !== prevOff) {
      let lo = prev;
      let hi = t;
      while (hi - lo > 60) {
        const mid = Math.floor((lo + hi) / 2);
        if (offsetAt(mid) === prevOff) lo = mid;
        else hi = mid;
      }
      out.push([hi, o]);
      prevOff = o;
    }
    prev = t;
  }
  return { name: name.slice(0, 64), offsets: out };
}
