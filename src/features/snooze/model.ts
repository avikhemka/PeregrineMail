// Pure helpers for the snooze UI (tested in snooze.test.ts).

import { isImeKey } from "../../lib/keys";
import { formatWhen, type Preset, type WhenResult } from "../../lib/when";
import type { SnoozeItem } from "./api";

/** What Enter in the picker applies: the typed time if there is text (null if it doesn't parse), else the highlighted preset. */
export function pickerChoice(q: string, parsed: WhenResult | null, list: Preset[], active: number): WhenResult | null {
  if (q.trim()) return parsed;
  const p = list[active] ?? list[0];
  return p ? { at: p.at, label: p.label } : null;
}

/** What a keydown in the When picker does. The picker always has its caret in the time field,
 *  so every printable key types (a digit is the start of "2w", "3d 9am", "dec 24"): presets
 *  are ⌘1–⌘9 or ↑/↓ + ↵ (↵ applies the typed time when there is text). null: the field's own key. */
export type WhenKey = { kind: "preset"; index: number } | { kind: "move"; dir: 1 | -1 } | { kind: "enter" } | { kind: "close" } | null;

export function whenPickerKey(e: { key: string; code?: string; metaKey?: boolean; ctrlKey?: boolean; altKey?: boolean; shiftKey?: boolean; isComposing?: boolean; keyCode?: number }): WhenKey {
  // While an input method is composing (Japanese, Chinese, …) every key belongs to it: the arrows
  // choose a candidate, Enter commits it, Esc cancels it. WebKit reports the committing Enter as
  // keyCode 229 with isComposing already false (isImeKey).
  if (isImeKey(e)) return null;
  if (e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
    // By position as well as by character (⌘ + a digit on layouts where the row types symbols).
    const d = /^Digit([1-9])$/.exec(e.code ?? "")?.[1] ?? (/^[1-9]$/.test(e.key) ? e.key : null);
    if (d) return { kind: "preset", index: Number(d) - 1 };
  }
  if (e.key === "ArrowDown" || (e.ctrlKey && e.key === "n")) return { kind: "move", dir: 1 };
  if (e.key === "ArrowUp" || (e.ctrlKey && e.key === "p")) return { kind: "move", dir: -1 };
  if (e.key === "Enter") return { kind: "enter" };
  if (e.key === "Escape") return { kind: "close" };
  return null;
}

/** Unix seconds for a picked time (whole seconds; the parser already zeroes them). */
export const toUnix = (at: Date) => Math.floor(at.getTime() / 1000);

/** "Tomorrow 8:00 AM"; "Due now" once passed (the scheduler returns it on its next pass). */
export function dueLabel(untilSec: number, now: Date): string {
  if (untilSec * 1000 <= now.getTime()) return "Due now";
  return formatWhen(new Date(untilSec * 1000), now);
}

/** Section heading for a due time: Today / Tomorrow / This week / Later. */
export function dueBucket(untilSec: number, now: Date): "Today" | "Tomorrow" | "This week" | "Later" {
  const d = new Date(untilSec * 1000);
  const day = (x: Date) => Math.floor(new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime() / 86400000);
  const diff = day(d) - day(now);
  if (diff <= 0) return "Today";
  if (diff === 1) return "Tomorrow";
  if (diff < 7) return "This week";
  return "Later";
}

/** Soonest first; ties by thread id so the order is stable across refreshes. */
export function sortSnoozes(items: SnoozeItem[]): SnoozeItem[] {
  return [...items].sort((a, b) => a.until - b.until || a.threadId.localeCompare(b.threadId));
}

/** Toast text: "Snoozed until Tomorrow 8:00 AM" / "Snoozed 3 until Mon 8:00 AM". */
export function snoozedText(n: number, label: string): string {
  return n === 1 ? `Snoozed until ${label}` : `Snoozed ${n} until ${label}`;
}

/** Follow-up day choices offered in the composer (SNZ-5). */
export const FOLLOW_UP_DAYS = [1, 2, 3, 5, 7, 14] as const;

export function followUpText(days: number | null): string {
  if (!days) return "No reminder";
  return days === 1 ? "Remind me if no reply in 1 day" : `Remind me if no reply in ${days} days`;
}

/** Cycle to the next follow-up choice (keyboard: the shortcut steps through them; off after the last). */
export function nextFollowUp(days: number | null, dir: 1 | -1 = 1): number | null {
  const all: (number | null)[] = [null, ...FOLLOW_UP_DAYS];
  const i = all.indexOf(days);
  return all[(i + dir + all.length) % all.length];
}

/** The conversation to open after `openId` left the view (E / # in a conversation opened from
 *  Snoozed): the next snoozed one in `order` not removed with it, else the previous one, else
 *  none (back to the Snoozed list). An id no longer in `order` has no place: none. */
export function nextSnoozed(order: readonly string[], openId: string, removed: ReadonlySet<string>): string | null {
  const i = order.indexOf(openId);
  if (i < 0) return null;
  for (let j = i + 1; j < order.length; j++) if (!removed.has(order[j]) && order[j] !== openId) return order[j];
  for (let j = i - 1; j >= 0; j--) if (!removed.has(order[j]) && order[j] !== openId) return order[j];
  return null;
}
