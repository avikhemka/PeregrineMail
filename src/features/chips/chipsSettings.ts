// Answer chips settings, the pure part (docs/answer-chips.md §3.8, §10, §16.3): the switches'
// defaults, the `ai_settings_set` input, and the "Learned on this Mac" numbers. The rows live in
// Settings › AI (src/features/ai/settings/chips.tsx).

import type { AiChipsSettings, AiReplyMemoryStatus } from "../../lib/api";
import { usd } from "../ai/spend";

export const CHIPS_DEFAULTS: AiChipsSettings = { enabled: true, prepare: true, auto: false, autoPerDay: 10, learn: true };

/** The `ai_settings_set` input for one switch. */
export function chipsInput(patch: Partial<AiChipsSettings>): { chips: Partial<AiChipsSettings> } {
  return { chips: patch };
}

const pct = (n: number | null) => (n === null ? "—" : `${Math.round(n * 100)}%`);
const num = (n: number) => n.toLocaleString("en-US");

/** The muted value on the "Learned on this Mac" fold: "Off", "Building…", "4,210 replies". */
export function memorySummary(m: AiReplyMemoryStatus | null): string | undefined {
  if (!m) return undefined;
  if (m.state === "off") return "Off";
  if (m.state === "building") return "Building…";
  return `${num(m.pairs)} replies`;
}

export interface MemoryStat {
  id: string;
  label: string;
  value: string;
  tip: string;
}

/** The "Learned on this Mac" numbers, one row each (none while learning is off). */
export function memoryStats(m: AiReplyMemoryStatus): MemoryStat[] {
  if (m.state === "off") return [];
  return [
    { id: "ai.chipsIndexed", label: m.state === "building" ? "Indexing" : "Indexed", value: `${num(m.pairs)} replies · ${num(m.contacts)} contacts`, tip: `Your sent replies and the people in them; ${num(m.events)} picks logged.` },
    { id: "ai.chipsPickRate", label: "Top suggestion picked", value: pct(m.top1PickRate), tip: `How often you pick the first chip; ${pct(m.sentUnedited)} are sent without edits.` },
    { id: "ai.chipsCost", label: "Cost per sent reply", value: m.costPerSentUsd === null ? "—" : usd(m.costPerSentUsd), tip: "Every chip request divided by the replies you sent from them." },
    { id: "ai.chipsPrepared", label: "Prepared replies", value: `${num(m.preparedUsed)} used · ${num(m.preparedUnused)} unused`, tip: "Replies written ahead; unused ones still cost and are shown in Usage." },
  ];
}
