// Pure helpers for the snooze UI (tested in snooze.test.ts).

import { isImeKey } from "../../lib/keys";
import { formatWhen, isWhenOk, type Preset, type WhenResult } from "../../lib/when";

/** What Enter in the picker applies: the typed time if there is text (null if it doesn't parse), else the highlighted preset. */
export function pickerChoice(q: string, parsed: WhenResult | null, list: Preset[], active: number): { at: Date; label: string } | null {
  if (q.trim()) return isWhenOk(parsed) ? { at: parsed.at, label: parsed.label } : null;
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

/** Remind me's keys in the When picker (docs/remind-me.md §3): Tab, or a key of
 *  `composer.remind` (⌘⇧H, ⌥⌘R; `toggleChords`), switches "if no reply" ↔ "regardless"; ⇧Tab goes
 *  to the options row. Nothing while an input method is composing (Tab may pick a candidate). */
export function remindPickerKey(
  e: { key: string; metaKey?: boolean; ctrlKey?: boolean; altKey?: boolean; shiftKey?: boolean; isComposing?: boolean; keyCode?: number },
  chord: string | null,
  toggleChords: readonly string[],
): "toggle" | "options" | null {
  if (isImeKey(e)) return null;
  if (e.key === "Tab" && !e.metaKey && !e.ctrlKey && !e.altKey) return e.shiftKey ? "options" : "toggle";
  if (chord && toggleChords.includes(chord)) return "toggle";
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

/** Picker title (docs/remind-me.md §3): "Remind me" / "Remind me about 3 conversations";
 *  "Change reminder" when editing one. */
export function remindTitle(n: number, editing = false): string {
  if (editing) return "Change reminder";
  return n === 1 ? "Remind me" : `Remind me about ${n.toLocaleString("en-US")} conversations`;
}

/** Toast after H: "Reminder Tue 8 Dec, 09:00 · if no reply" / "3 reminders Tue 8 Dec, 09:00 ·
 *  regardless"; taken off the Think later pile: "… · off your Think later pile". */
export function reminderSetText(n: number, when: string, ifNoReply: boolean, offPile = false): string {
  const head = n === 1 ? "Reminder" : `${n.toLocaleString("en-US")} reminders`;
  return `${head} ${when} · ${offPile ? "off your Think later pile" : ifNoReply ? "if no reply" : "regardless"}`;
}

/** Toast after Remove / Z: "Reminder removed" / "3 reminders removed" (· back in your Inbox). */
export function reminderRemovedText(n: number, backInInbox = false): string {
  const head = n === 1 ? "Reminder removed" : `${n.toLocaleString("en-US")} reminders removed`;
  return backInInbox ? `${head} · back in your Inbox` : head;
}

/** What happens at the due time (Reminders row tooltip). */
export function reminderDueTip(when: string, ifNoReply: boolean): string {
  return `Back in your Inbox ${when}, ${ifNoReply ? "unless someone writes first" : "even if someone writes first"}`;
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
