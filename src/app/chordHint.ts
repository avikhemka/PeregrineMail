// The chord hint after G (Shell): generated from the keymap, never a hard-coded list.

import { displayKeys, keymap } from "../lib/keys";

/** The second keys a pending G can take, from the keymap (remaps included). With the sidebar on
 *  screen it shows each of its own keys while G is held, so this lists only the jumps that have
 *  no sidebar row (Focus); in focus mode, where the sidebar is hidden, it lists them all. */
export function chordOptions(sidebar: boolean): { key: string; title: string }[] {
  const out: { key: string; title: string }[] = [];
  for (const c of keymap.commands()) {
    if (sidebar && SIDEBAR_CMDS.has(c.id)) continue;
    const seq = c.keys.find((k) => {
      const p = k.split(" ");
      return p.length === 2 && p[0] === "g";
    });
    if (!seq) continue;
    const title = c.title.replace(/^Go to /, "").replace(/\s*\(.*\)$/, "");
    out.push({ key: displayKeys(seq.split(" ")[1]).join(""), title });
  }
  return out;
}

/** Commands with a sidebar row (it shows their keys itself while G is held). */
export const SIDEBAR_CMDS = new Set(["go.inbox", "go.thinkLater", "go.snoozed", "go.starred", "go.drafts", "go.scheduled", "go.sent", "go.all", "go.trash", "go.spam"]);

