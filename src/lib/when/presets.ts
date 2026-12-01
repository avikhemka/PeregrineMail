// One-key presets for the snooze / send-later picker (SNZ-1, SND-2).
// Every preset is strictly in the future. A preset that would show the same
// instant as an earlier one is dropped (for example "Later today" after 15:00
// becomes tomorrow morning, which "Tomorrow" already shows).

import { formatWhen, laterToday, localAt, daysToNextWeekStart, nextWeekday } from "./calc";
import { resolveOptions, type WhenOptions } from "./options";

export type PresetId = "later-today" | "this-evening" | "tomorrow" | "weekend" | "next-week";

export interface Preset {
  id: PresetId;
  /** Human time, same format as parseWhen: "Today 1:00 PM", "Tomorrow 8:00 AM", "Mon 8:00 AM". */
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
  const y = now.getFullYear();
  const m = now.getMonth();
  const d = now.getDate();

  const compute = (id: PresetId): Date | null => {
    switch (id) {
      case "later-today": {
        const lt = laterToday(now, o);
        return lt.rolled ? null : lt.at;
      }
      case "this-evening":
        return localAt(y, m, d, o.evening);
      case "tomorrow":
        return localAt(y, m, d + 1, o.morning);
      case "weekend":
        return nextWeekday(now, o.weekendDay, o.weekendTime, false);
      case "next-week":
        return localAt(y, m, d + daysToNextWeekStart(now, o.weekStart), o.morning);
    }
  };

  const out: Preset[] = [];
  const seen = new Set<number>();
  for (const id of ids) {
    if (!(PRESET_IDS as readonly string[]).includes(id)) continue;
    const at = compute(id);
    if (!at || at.getTime() <= now.getTime() || seen.has(at.getTime())) continue;
    seen.add(at.getTime());
    out.push({ id, name: NAMES[id], label: formatWhen(at, now), at });
  }
  return out;
}
