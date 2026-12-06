// The "?" shortcut sheet: what it lists. Pure builders over the keymap's definitions and the
// user's overrides (SET-4), so the sheet shows the keys that actually work, plus keys that
// live outside the keymap (composer formatting, the ⌘J AI bar's own menu) and the search
// operators. ShortcutSheet.tsx renders it.

import { chordFromEvent, displayKeys, normalizeSequence, sendCommandTitle, type CommandInfo, type KeyLike } from "../../lib/keys";
import { effectiveKeys, knownOverrides, type Overrides } from "../settings/keymapEdit";
import { OPERATORS } from "../search/operators";

export interface SheetRow {
  /** Command id, or a stable key for rows outside the keymap. */
  id: string;
  title: string;
  /** Shortcut sequences in keymap syntax ("g i", "mod+enter"); shown with displayKeys. */
  keys: string[];
  group: string;
  /** False: the command does nothing in the current view (shown dimmed). */
  live: boolean;
  /** Small note after the title ("in the AI edit menu"). */
  note?: string;
}

export interface SheetGroup {
  name: string;
  rows: SheetRow[];
}

/** Group order on the sheet; groups not named here follow, then the composer section. */
export const GROUP_ORDER = ["Navigate", "Go to", "Triage", "Select", "Conversation", "Compose", "AI", "Search", "Splits", "General", "Settings"];

export const COMPOSER_GROUP = "In the composer";

/** Groups the sheet leaves out: one entry per snippet ("Insert snippet: …") is noise here; the composer section explains `;trigger`. */
const SKIP_GROUPS = new Set(["Snippets"]);

/** Every keymap command with its effective keys (override, else default). */
export function commandRows(defs: readonly CommandInfo[], overridesIn: Overrides, isLive: (id: string) => boolean, sendDone = true): SheetRow[] {
  const overrides = knownOverrides([...defs], overridesIn);
  return defs
    .filter((d) => !SKIP_GROUPS.has(d.group ?? ""))
    .map((d) => ({ id: d.id, title: sendCommandTitle(d.id, d.title, sendDone), keys: effectiveKeys(d, overrides), group: d.group ?? "Other", live: isLive(d.id) }));
}

/**
 * Keys that only work inside the composer and are not keymap commands (Editor.tsx,
 * AiComposer.tsx, RecipientField.tsx, snippets.ts). `keyOf` gives the effective keys of the
 * composer's keymap commands, so a rebound ⌘J or ⌘↵ shows here as rebound.
 */
export function composerRows(keyOf: (id: string) => string[], aiOn = true, sendDone = true): SheetRow[] {
  const g = COMPOSER_GROUP;
  // The AI bar and its menu only exist once a provider key is set (AI-1); dim them otherwise.
  const row = (id: string, title: string, keys: string[], note?: string): SheetRow => ({ id: `composer:${id}`, title, keys, group: g, live: id === "ai" || id.startsWith("ai-") ? aiOn : true, note });
  return [
    row("send", sendCommandTitle("composer.send", "", sendDone), keyOf("composer.send"), "A reply; new mail just sends"),
    row("send-alt", sendCommandTitle("composer.sendAlt", "", sendDone), keyOf("composer.sendAlt"), "A reply; Settings → Compose swaps the two"),
    row("ai", "Open the AI bar (draft, edit the selection or the whole email)", keyOf("ai.compose")),
    row("ai-shorten", "Shorten", ["mod+1"], "AI bar, or text selected in the body"),
    row("ai-lengthen", "Lengthen", ["mod+2"], "AI bar, or text selected in the body"),
    row("ai-grammar", "Fix grammar", ["mod+3"], "AI bar, or text selected in the body"),
    row("ai-tone", "Change tone (then ⌘1–⌘6 to pick one, or type to describe one)", ["mod+4"], "AI bar"),
    row("ai-accept", "Write / rewrite / refine; on an empty field keep", ["enter"], "AI bar"),
    row("ai-keep", "Keep the AI text", ["mod+enter"], "AI bar, after a result"),
    row("ai-undo", "Undo one AI round / redo it", ["mod+z", "mod+shift+z"], "AI bar, empty field"),
    row("ai-retry", "Retry the round", ["mod+r"], "AI bar, after a result"),
    row("ai-discard", "Discard every AI change", ["mod+alt+z"], "AI bar, after a result"),
    row("ai-insert", "Whole email ↔ insert at cursor", ["mod+i"], "AI bar"),
    row("ai-stop", "Stop, keep and close the AI bar", ["escape"], "AI bar"),
    row("bold", "Bold", ["mod+b"], "in the body; elsewhere ⌘B toggles the sidebar"),
    row("italic", "Italic", ["mod+i"]),
    row("underline", "Underline", ["mod+u"]),
    row("link", "Insert link", ["mod+k"]),
    row("bullets", "Bulleted list", ["mod+shift+8"]),
    row("numbers", "Numbered list", ["mod+shift+7"]),
    row("quote", "Quote", ["mod+shift+9"]),
    row("bigger", "Larger text", ["mod+shift+>"], "the selection, or what you type next"),
    row("smaller", "Smaller text", ["mod+shift+<"], "the selection, or what you type next"),
    row("clear", "Clear formatting", ["mod+shift+x", "mod+backslash"], "bold, italic, size and colour off (⌘\\ in the body; elsewhere it toggles the sidebar, as ⌘B does)"),
    row("recipient", "Accept the suggested address", ["tab", "enter"], "To / Cc / Bcc"),
    row("recipient-remove", "Remove the last address", ["backspace"], "To / Cc / Bcc"),
    row("recipient-select", "Select an address (then ←/→ walk them)", ["left"], "at the start of To / Cc / Bcc"),
    row("recipient-to", "Move the selected address to To", ["mod+alt+t"], "or drag it"),
    row("recipient-cc", "Move the selected address to Cc", ["mod+alt+c"], "or drag it"),
    row("recipient-bcc", "Move the selected address to Bcc", ["mod+alt+b"], "or drag it"),
    row("recipient-menu", "Address menu: move, copy, edit, remove", ["enter", "space"], "selected address, or right-click"),
    row("recipient-undo", "Undo moving an address", ["mod+z"], "right after the move"),
    row("snippet", "Insert a snippet: type ;trigger then Space", ["space"], "after ;trigger"),
  ];
}

export const WHEN_GROUP = "In the time picker";

/** Keys inside the When picker (Remind me H, Send later ⌘⇧L; WhenPicker.tsx): the caret is always in
 *  the time field, so plain digits type ("2w"); presets are ⌘1–⌘5 or ↑/↓ + ↵. */
export function whenPickerRows(): SheetRow[] {
  const g = WHEN_GROUP;
  const note = "Remind me / Send later";
  return [
    { id: "when:type", title: "Type a time (“2w”, “3d 9am”, “next fri”); ↵ uses it", keys: ["enter"], group: g, live: true, note },
    { id: "when:preset", title: "Pick preset 1–5", keys: ["mod+1", "mod+2", "mod+3", "mod+4", "mod+5"], group: g, live: true, note },
    { id: "when:move", title: "Highlight a preset (↵ picks it while the field is empty)", keys: ["down", "up"], group: g, live: true, note },
    { id: "when:mode", title: "Remind me: switch if no reply / regardless", keys: ["tab"], group: g, live: true, note: "Remind me" },
    { id: "when:options", title: "Remind me: to the options (mode, Remove reminder)", keys: ["shift+tab"], group: g, live: true, note: "Remind me" },
  ];
}

/** Search operators (SRC-2), shown as a compact reference under Search. */
export function operatorRows(): SheetRow[] {
  return OPERATORS.map((o) => ({ id: `op:${o.insert}`, title: o.hint, keys: [], group: "Search operators", live: true, note: o.label }));
}

/** Text a row is found by: title, note, id, group and its keys as shown and as written. */
function haystack(r: SheetRow): string {
  const keys = r.keys.flatMap((k) => [k, displayKeys(k).join(""), displayKeys(k).join(" ")]);
  return [r.title, r.note ?? "", r.id, r.group, ...keys].join("\n").toLowerCase();
}

/** True when one of the row's shortcuts is, or contains as a step, exactly this chord. */
function hasChord(r: SheetRow, chord: string): boolean {
  return r.keys.some((k) => normalizeSequence(k).split(" ").includes(chord));
}

/**
 * Filter by title or key. A one-character query is a key: "e" finds what E does, not every
 * title with an "e" in it ("g" finds the g-sequences). Only when no shortcut uses that key does
 * it fall back to titles and notes. Longer queries match title, note, id, group or keys.
 */
export function filterRows(rows: readonly SheetRow[], query: string): SheetRow[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...rows];
  if ([...q].length === 1) {
    const byKey = rows.filter((r) => hasChord(r, q));
    if (byKey.length) return byKey;
    return rows.filter((r) => `${r.title}\n${r.note ?? ""}`.toLowerCase().includes(q));
  }
  return rows.filter((r) => haystack(r).includes(q));
}

/** Group rows in sheet order; empty groups are dropped. */
export function groupRows(rows: readonly SheetRow[]): SheetGroup[] {
  const by = new Map<string, SheetRow[]>();
  for (const r of rows) by.set(r.group, [...(by.get(r.group) ?? []), r]);
  const rank = (g: string) => {
    if (g === COMPOSER_GROUP) return 1000;
    if (g === WHEN_GROUP) return 1000.5;
    if (g === "Search operators") return 1001;
    const i = GROUP_ORDER.indexOf(g);
    return i < 0 ? 500 : i;
  };
  return [...by.keys()].sort((a, b) => rank(a) - rank(b)).map((name) => ({ name, rows: by.get(name)! }));
}

/** Everything the sheet shows, before filtering. `aiOn`: an AI provider is set up (AI-1). */
export function sheetRows(defs: readonly CommandInfo[], overrides: Overrides, isLive: (id: string) => boolean, aiOn = true, sendDone = true): SheetRow[] {
  const cmds = commandRows(defs, overrides, isLive, sendDone);
  const keyOf = (id: string) => cmds.find((r) => r.id === id)?.keys ?? [];
  return [...cmds, ...composerRows(keyOf, aiOn, sendDone), ...whenPickerRows(), ...operatorRows()];
}

export const SHEET_COMMAND = "help.shortcuts";

/** The sheet's own effective keys (Settings may rebind or unbind "Keyboard shortcuts"). */
export function sheetKeys(defs: readonly CommandInfo[], overridesIn: Overrides): string[] {
  return commandKeys(defs, overridesIn, SHEET_COMMAND);
}

/** A command's effective keys (the user's remaps included). */
export function commandKeys(defs: readonly CommandInfo[], overridesIn: Overrides, id: string): string[] {
  const def = defs.find((d) => d.id === id);
  if (!def) return [];
  return effectiveKeys(def, knownOverrides([...defs], overridesIn)).map(normalizeSequence);
}

/** What a keydown does while the sheet is open. The sheet owns the keyboard: nothing reaches the keymap. */
export type SheetKeyAction =
  | { kind: "close" }
  /** The key of Settings (⌘,): the sheet's footer advertises it, so it opens Settings → Shortcuts. */
  | { kind: "settings" }
  | { kind: "scroll"; by: "line" | "page"; dir: 1 | -1 }
  | { kind: "type"; text: string }
  | { kind: "erase" }
  /** Leave the key to the browser (caret moves, ⌘C / ⌘V / ⌘A in the box), but not to the keymap. */
  | { kind: "native" };

/**
 * `inFilter`: focus is in the filter box. `closeKeys`: the sheet's effective keys; single
 * chords close it. A plain character only closes from an empty box (so the box can still be
 * filtered by "?" after typing something); a chord with ⌘/⌃/⌥ always closes.
 */
export function sheetKeyAction(
  e: KeyLike,
  o: { inFilter: boolean; filter: string; closeKeys: readonly string[]; settingsKeys?: readonly string[] },
): SheetKeyAction {
  if (e.key === "Escape") return { kind: "close" };
  const chord = chordFromEvent(e);
  if (!chord) return { kind: "native" };
  const modified = !!(e.metaKey || e.ctrlKey || e.altKey);
  if (o.closeKeys.includes(chord)) {
    if (modified || !o.inFilter || o.filter === "") return { kind: "close" };
  }
  if (o.settingsKeys?.includes(chord) && (modified || !o.inFilter)) return { kind: "settings" };
  if (e.key === "ArrowDown" || e.key === "ArrowUp") return { kind: "scroll", by: "line", dir: e.key === "ArrowDown" ? 1 : -1 };
  if (e.key === "PageDown" || e.key === "PageUp") return { kind: "scroll", by: "page", dir: e.key === "PageDown" ? 1 : -1 };
  if (!o.inFilter && !e.metaKey && !e.ctrlKey && !e.altKey) {
    if (e.key.length === 1) return { kind: "type", text: e.key };
    if (e.key === "Backspace") return { kind: "erase" };
  }
  return { kind: "native" };
}
