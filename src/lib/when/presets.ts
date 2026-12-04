// One-key presets for the snooze / send-later picker (SNZ-1, SND-2).
// Every preset is strictly in the future. A preset that would show the same
// instant as an earlier one is dropped (for example "Later today" after 19:00
// becomes tomorrow morning, which "Tomorrow" already shows). Days are counted in
// the home zone, like parseWhen.

import { atDay, daysToNextWeekStart, dayIn, formatWhen, laterAt } from "./calc";
import { resolveOptions, type WhenOptions } from "./options";
import { fromDayNum } from "./zone";

export type PresetId = "later-today" | "this-evening" | "tomorrow" | "weekend" | "next-week";

export interface Preset {
  id: string;
  /** Human time, same format as parseWhen's label: "Today 6:00 PM", "Tomorrow 9:00 AM". */
  label: string;
  at: Date;
  /** Row title for the picker: "Later today", "This evening", "Tomorrow", "This weekend", "Next week". */
  name: string;
}

export interface PresetOptions extends WhenOptions {
  /** Which presets to build, in display order. Default: all five in the order of PresetId. */
  include?: PresetId[];
}

const NAMES: Record<PresetId, string> = {
  "later-today": "Later today",
  "this-evening": "This evening",
  tomorrow: "Tomorrow",
  weekend: "This weekend",
  "next-week": "Next week",
};

export const PRESET_IDS: readonly PresetId[] = ["later-today", "this-evening", "tomorrow", "weekend", "next-week"];

export function presets(now: Date, opts?: PresetOptions): Preset[] {
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) return [];
  const o = resolveOptions(opts);
  const ids = opts?.include ?? PRESET_IDS;
  const H = o.homeZone;
  const nowMs = now.getTime();
  const today = dayIn(H, nowMs);
  const dow = fromDayNum(today).dow;

  const compute = (id: PresetId): number | null => {
    switch (id) {
      case "later-today": {
        const lt = laterAt(now, o);
        return lt.rolled ? null : lt.at.getTime();
      }
      case "this-evening":
        return atDay(H, today, o.evening).ms;
      case "tomorrow":
        return atDay(H, today + 1, o.morning).ms;
      case "weekend": {
        let delta = (o.weekendDay - dow + 7) % 7;
        if (atDay(H, today + delta, o.weekendTime).ms <= nowMs) delta += 7;
        return atDay(H, today + delta, o.weekendTime).ms;
      }
      case "next-week":
        return atDay(H, today + daysToNextWeekStart(dow, o.weekStart), o.morning).ms;
    }
  };

  const out: Preset[] = [];
  const seen = new Set<number>();
  for (const id of ids) {
    if (!(PRESET_IDS as readonly string[]).includes(id)) continue;
    const ms = compute(id);
    if (ms === null || ms <= nowMs || seen.has(ms)) continue;
    seen.add(ms);
    const at = new Date(ms);
    out.push({ id, name: NAMES[id], label: formatWhen(at, now), at });
  }
  return out;
}
