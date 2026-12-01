// SET-4: remappable shortcuts. Pure logic over the keymap's command definitions:
// overrides (what is persisted in `keys.bindings`), conflict detection, and applying the
// result to the live keymap through `Keymap.bind()`.

import { normalizeSequence, type CommandInfo, type Keymap } from "../../lib/keys";

/** commandId → shortcuts. Only commands that differ from their defaults; [] = unbound. */
export type Overrides = Record<string, string[]>;

export interface Conflict {
  /** same: the exact shortcut; prefix: one is the start of the other ("g" vs "g i"). */
  kind: "same" | "prefix";
  id: string;
  title: string;
  seq: string;
}

/** Context a command runs in. Commands in different contexts may share keys. */
export function scopeOf(id: string): "global" | "composer" | "scheduled" | "snoozed" {
  if (id.startsWith("composer.") || id === "ai.compose") return "composer";
  if (id.startsWith("scheduled.")) return "scheduled";
  if (id === "snooze.cancel") return "snoozed";
  return "global";
}

/** Shortcuts the OS or the text system owns. */
const RESERVED: Record<string, string> = {
  "mod+q": "quits the app",
  "mod+w": "closes the window",
  "mod+h": "hides the app",
  "mod+m": "minimises the window",
  "mod+c": "copies",
  "mod+v": "pastes",
  "mod+x": "cuts",
};

export function effectiveKeys(def: CommandInfo, overrides: Overrides): string[] {
  return overrides[def.id] ?? def.keys;
}

/** Pairs that share a key by design (Enter: open, then reply all in a thread). */
function shareByDefault(a: CommandInfo, b: CommandInfo): boolean {
  return a.keys.some((k) => b.keys.includes(k));
}

function mayShare(a: CommandInfo, b: CommandInfo): boolean {
  if (shareByDefault(a, b)) return true;
  const sa = scopeOf(a.id);
  const sb = scopeOf(b.id);
  return sa !== sb && sa !== "global" && sb !== "global";
}

/** Commands that `seq` would collide with if bound to `id`. */
export function findConflicts(defs: CommandInfo[], overrides: Overrides, id: string, seqIn: string): Conflict[] {
  const seq = normalizeSequence(seqIn);
  const self = defs.find((d) => d.id === id);
  if (!self) return [];
  const out: Conflict[] = [];
  for (const d of defs) {
    if (d.id === id || mayShare(self, d)) continue;
    for (const k of effectiveKeys(d, overrides)) {
      if (k === seq) out.push({ kind: "same", id: d.id, title: d.title, seq: k });
      else if (k.startsWith(seq + " ") || seq.startsWith(k + " ")) out.push({ kind: "prefix", id: d.id, title: d.title, seq: k });
    }
  }
  return out;
}

/** Every pair of commands currently colliding (shown as warnings in the list, e.g. after a hand edit). */
export function allConflicts(defs: CommandInfo[], overrides: Overrides): Map<string, Conflict[]> {
  const out = new Map<string, Conflict[]>();
  for (const d of defs) {
    const cs = effectiveKeys(d, overrides).flatMap((k) => findConflicts(defs, overrides, d.id, k));
    if (cs.length) out.set(d.id, cs);
  }
  return out;
}

/** Why a shortcut can't be used for `id` at all, or null. */
export function bindingProblem(id: string, seqIn: string): string | null {
  const seq = normalizeSequence(seqIn);
  const chords = seq.split(" ").filter(Boolean);
  if (!chords.length || chords.some((c) => !c || c.endsWith("+"))) return "Press a key.";
  if (chords.length > 3) return "Use at most three steps.";
  if (RESERVED[seq]) return `${seq.replace("mod", "⌘").toUpperCase()} ${RESERVED[seq]} in macOS.`;
  if (scopeOf(id) === "composer" && !/^(mod|ctrl|alt)\+/.test(chords[0]))
    return "Composer shortcuts need ⌘, ⌃ or ⌥ — plain keys type text.";
  if (chords[0] === "escape") return "Esc always means back.";
  return null;
}

function sameList(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((k, i) => k === b[i]);
}

/** Set a command's shortcuts; keeps `overrides` minimal (entries equal to the default are dropped). */
export function withKeys(defs: CommandInfo[], overrides: Overrides, id: string, keys: string[]): Overrides {
  const def = defs.find((d) => d.id === id);
  const next = { ...overrides };
  const norm = [...new Set(keys.map(normalizeSequence))];
  if (def && sameList(norm, def.keys)) delete next[id];
  else next[id] = norm;
  return next;
}

/** Add `seq` to `id`, first removing it (and any prefix clash) from the commands it conflicts with. */
export function bindReplacing(defs: CommandInfo[], overrides: Overrides, id: string, seqIn: string, replaceOf?: string): Overrides {
  const seq = normalizeSequence(seqIn);
  let next = overrides;
  for (const c of findConflicts(defs, next, id, seq)) {
    const d = defs.find((x) => x.id === c.id)!;
    next = withKeys(defs, next, c.id, effectiveKeys(d, next).filter((k) => k !== c.seq));
  }
  const self = defs.find((d) => d.id === id)!;
  const keys = effectiveKeys(self, next);
  return withKeys(defs, next, id, replaceOf === undefined ? [...keys.filter((k) => k !== seq), seq] : insertAt(keys, replaceOf, seq));
}

function insertAt(list: string[], old: string, seq: string): string[] {
  const i = list.indexOf(old);
  const rest = list.filter((k) => k !== seq);
  if (i < 0) return [...rest, seq];
  return rest.map((k) => (k === old ? seq : k));
}

export function resetCommand(defs: CommandInfo[], overrides: Overrides, id: string): Overrides {
  void defs;
  const next = { ...overrides };
  delete next[id];
  return next;
}

/** Apply overrides to the live keymap: every command gets its override or its default. */
export function applyOverrides(map: Keymap, overrides: Overrides): void {
  for (const d of map.definitions()) map.bind(d.id, overrides[d.id] ?? d.keys);
}

/** Drop entries for commands this build doesn't define (e.g. from an older settings.json). */
export function knownOverrides(defs: CommandInfo[], overrides: Overrides): Overrides {
  const ids = new Set(defs.map((d) => d.id));
  return Object.fromEntries(Object.entries(overrides).filter(([id]) => ids.has(id)));
}
