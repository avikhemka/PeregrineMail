// The "?" shortcut sheet: what it lists. Pure builders over the keymap's definitions and the
// user's overrides (SET-4), so the sheet shows the keys that actually work, plus keys that
// live outside the keymap (composer formatting, the ⌘J AI bar's own menu) and the search
// operators. ShortcutSheet.tsx renders it.

import { displayKeys, type CommandInfo } from "../../lib/keys";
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
export function commandRows(defs: readonly CommandInfo[], overridesIn: Overrides, isLive: (id: string) => boolean): SheetRow[] {
  const overrides = knownOverrides([...defs], overridesIn);
  return defs
    .filter((d) => !SKIP_GROUPS.has(d.group ?? ""))
    .map((d) => ({ id: d.id, title: d.title, keys: effectiveKeys(d, overrides), group: d.group ?? "Other", live: isLive(d.id) }));
}

/**
 * Keys that only work inside the composer and are not keymap commands (Editor.tsx,
 * AiComposer.tsx, RecipientField.tsx, snippets.ts). `keyOf` gives the effective keys of the
 * composer's keymap commands, so a rebound ⌘J or ⌘↵ shows here as rebound.
 */
export function composerRows(keyOf: (id: string) => string[]): SheetRow[] {
  const g = COMPOSER_GROUP;
  const row = (id: string, title: string, keys: string[], note?: string): SheetRow => ({ id: `composer:${id}`, title, keys, group: g, live: true, note });
  return [
    row("send", "Send", keyOf("composer.send")),
    row("ai", "Open the AI bar (draft or edit)", keyOf("ai.compose")),
    row("ai-shorten", "Shorten", ["1"], "AI edit menu"),
    row("ai-lengthen", "Lengthen", ["2"], "AI edit menu"),
    row("ai-grammar", "Fix grammar", ["3"], "AI edit menu"),
    row("ai-tone", "Change tone (then 1–6 to pick one)", ["4"], "AI edit menu"),
    row("ai-accept", "Write / replace / keep", ["enter"], "AI bar"),
    row("ai-retry", "Retry the edit", ["r"], "AI review"),
    row("ai-undo", "Undo the AI text", ["z"], "after it is inserted"),
    row("ai-stop", "Stop or close the AI bar", ["escape"], "AI bar"),
    row("bold", "Bold", ["mod+b"]),
    row("italic", "Italic", ["mod+i"]),
    row("underline", "Underline", ["mod+u"]),
    row("link", "Insert link", ["mod+k"]),
    row("bullets", "Bulleted list", ["mod+shift+8"]),
    row("numbers", "Numbered list", ["mod+shift+7"]),
    row("quote", "Quote", ["mod+shift+9"]),
    row("recipient", "Accept the suggested address", ["tab", "enter"], "To / Cc / Bcc"),
    row("recipient-remove", "Remove the last address", ["backspace"], "To / Cc / Bcc"),
    row("snippet", "Insert a snippet: type ;trigger then Space", ["space"], "after ;trigger"),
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

/** Filter by title or key. A one-character query also matches a key exactly ("e", "#", "?"). */
export function filterRows(rows: readonly SheetRow[], query: string): SheetRow[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...rows];
  return rows.filter((r) => haystack(r).includes(q));
}

/** Group rows in sheet order; empty groups are dropped. */
export function groupRows(rows: readonly SheetRow[]): SheetGroup[] {
  const by = new Map<string, SheetRow[]>();
  for (const r of rows) by.set(r.group, [...(by.get(r.group) ?? []), r]);
  const rank = (g: string) => {
    if (g === COMPOSER_GROUP) return 1000;
    if (g === "Search operators") return 1001;
    const i = GROUP_ORDER.indexOf(g);
    return i < 0 ? 500 : i;
  };
  return [...by.keys()].sort((a, b) => rank(a) - rank(b)).map((name) => ({ name, rows: by.get(name)! }));
}

/** Everything the sheet shows, before filtering. */
export function sheetRows(defs: readonly CommandInfo[], overrides: Overrides, isLive: (id: string) => boolean): SheetRow[] {
  const cmds = commandRows(defs, overrides, isLive);
  const keyOf = (id: string) => cmds.find((r) => r.id === id)?.keys ?? [];
  return [...cmds, ...composerRows(keyOf), ...operatorRows()];
}

/** In the filter box: "?" on an empty filter closes the sheet (as it does outside the box). */
export function filterKeyCloses(key: string, filter: string): boolean {
  return key === "?" && filter === "";
}
