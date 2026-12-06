// Generates tests/e2e-shortcuts/inventory.json: every shortcut in the app, read from the code
// (command ids, titles, default keys and palette groups from the CommandDef arrays; every
// useCommand / keymap.on handler site with its enable condition), joined with the expected
// contexts and effects in annotations.mjs.
//
//   node tests/e2e-shortcuts/inventory.mjs           write inventory.json
//   node tests/e2e-shortcuts/inventory.mjs --check   fail if inventory.json is out of date
//
// Also checks the macOS menu bar (src-tauri/src/native/menu.json) against the keymap: every
// command item names a defined command and lists exactly its default keys; a real key
// equivalent (`accel`) is one of those keys, holds ⌘/⌃/⌥, and is never a chord the webview
// needs (field editing ⌘C/⌘V/⌘X/⌘A/⌘Z/⇧⌘Z, ⌘F, ⌘\, ⌘K, ⌘J, ⌘,: the same list as menu.rs
// WEBVIEW_CHORDS); single keys are never accelerators; actions and Edit items carry none.
//
// Fails when a command in the code has no annotation, an annotation names a command or
// context that does not exist, or a local key's source text is gone.
//
// Sites are recorded by file only, never by line: --check is a CI gate, and a line number
// would make any edit above a handler (an import, a comment) fail it, and make every parallel
// branch conflict on this generated file. Grep the file for the command id to find the site.

import { readFileSync, writeFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { COMMANDS, CONTEXTS, GROUPS, LOCAL_KEYS, REBINDING } from "./annotations.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "../..");
const OUT = join(here, "inventory.json");

const files = [];
(function walk(d) {
  for (const e of readdirSync(d)) {
    const p = join(d, e);
    if (statSync(p).isDirectory()) walk(p);
    else if (/\.tsx?$/.test(e) && !/\.test\.tsx?$/.test(e)) files.push(p);
  }
})(join(repo, "src"));
const rel = (p) => relative(repo, p);

/** The text of a call's arguments, from just after "(" to its matching ")". */
function callArgs(src, open) {
  let depth = 0;
  let quote = null;
  for (let i = open; i < src.length; i++) {
    const ch = src[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if ("([{".includes(ch)) depth++;
    else if (")]}".includes(ch) && --depth === 0) return src.slice(open + 1, i);
  }
  return "";
}
/** Split on top-level commas. */
function splitTop(s) {
  const out = [];
  let depth = 0;
  let quote = null;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if ("([{".includes(ch)) depth++;
    else if (")]}".includes(ch)) depth--;
    else if (ch === "," && depth === 0) {
      out.push(s.slice(start, i).trim());
      start = i + 1;
    }
  }
  if (s.slice(start).trim()) out.push(s.slice(start).trim());
  return out;
}
const squash = (s) => s.replace(/\s+/g, " ").trim();

// ── 1. command definitions: `{ id: "x", title: "…", keys: [...], group: "…", repeat: true }` in CommandDef arrays ──
// (a key may itself be "]" or "[": the keys list is read string by string)
const defs = new Map();
const DEF = /\{\s*id:\s*"([\w.]+)",\s*title:\s*"((?:[^"\\]|\\.)*)"(?:,\s*keys:\s*\[((?:"(?:[^"\\]|\\.)*"|[^\]"])*)\])?(?:,\s*group:\s*"([^"]*)")?(?:,\s*repeat:\s*(true))?\s*\}/g;
for (const f of files) {
  const src = readFileSync(f, "utf8");
  if (!/CommandDef\[\]/.test(src)) continue;
  for (const m of src.matchAll(DEF)) {
    const keys = m[3] ? [...m[3].matchAll(/"([^"]*)"/g)].map((x) => x[1]) : [];
    defs.set(m[1], { id: m[1], title: m[2], keys, group: m[4] ?? null, ...(m[5] ? { repeat: true } : {}), definedIn: rel(f) });
  }
}
// Dynamic definitions (keymap.define with a computed id), e.g. snippets.
const dynamic = [];
for (const f of files) {
  const src = readFileSync(f, "utf8");
  for (const m of src.matchAll(/keymap\.define\(\{\s*id(?:,|:\s*([^,]+),)/g)) {
    if (m[1] && /^"/.test(m[1].trim())) continue;
    const prefix = /`snippet\./.test(src) ? "snippet.*" : null;
    if (prefix) dynamic.push({ id: prefix, definedIn: rel(f) });
  }
}

// ── 2. handler sites: useCommand(id, handler, enabled?, opts?) and keymap.on(id, …) ──
const handlers = new Map();
for (const f of files) {
  const src = readFileSync(f, "utf8");
  for (const m of src.matchAll(/\b(useCommand|keymap\.on)\(/g)) {
    if (rel(f) === "src/app/keyboard.ts" || rel(f) === "src/lib/keys.ts") continue;
    const args = splitTop(callArgs(src, m.index + m[0].length - 1));
    const idm = /^"([\w.]+)"$/.exec(args[0] ?? "");
    const id = idm ? idm[1] : /`snippet\./.test(src) ? "snippet.*" : null; // computed ids: the file's dynamic family
    if (!id) continue;
    const site = { at: rel(f) };
    if (m[1] === "useCommand") {
      site.enabled = args[2] ? squash(args[2]) : "always";
      if (args[3] && /fallback:\s*true/.test(args[3])) site.fallback = true;
    } else site.enabled = "always (keymap.on)";
    if (!handlers.has(id)) handlers.set(id, []);
    handlers.get(id).push(site);
  }
}

// ── 3. join with annotations ──
const problems = [];
const ctxOk = (list, where) => list.forEach((x) => CONTEXTS[x] || problems.push(`${where}: unknown context "${x}"`));
const commands = [];
for (const d of [...defs.values(), ...dynamic.map((x) => ({ ...x, title: "Insert snippet: <name> (user snippets)", keys: [], group: "Snippets", dynamic: true }))]) {
  const a = COMMANDS[d.id];
  if (!a) {
    problems.push(`${d.id} (${d.definedIn}) has no entry in annotations.mjs COMMANDS`);
    continue;
  }
  if (!GROUPS.includes(a.testGroup)) problems.push(`${d.id}: unknown test group ${a.testGroup}`);
  ctxOk([...a.works, ...a.inert], d.id);
  const h = handlers.get(d.id) ?? [];
  if (!h.length) problems.push(`${d.id} is defined but no handler is ever attached (dead shortcut)`);
  commands.push({ id: d.id, title: d.title, keys: d.keys, ...(d.repeat ? { heldKeyRepeats: true } : {}), paletteGroup: d.group, testGroup: a.testGroup, definedIn: d.definedIn, ...(d.dynamic ? { dynamic: true } : {}), handlers: h, works: a.works, inert: a.inert, effect: a.effect, ...(a.notes ? { notes: a.notes } : {}) });
}
for (const id of Object.keys(COMMANDS)) if (!defs.has(id) && !dynamic.some((x) => x.id === id)) problems.push(`annotations.mjs names ${id}, which the code no longer defines`);
for (const id of handlers.keys()) if (!defs.has(id) && !dynamic.some((x) => x.id === id)) problems.push(`a handler is attached to ${id}, which is never defined`);

const localKeys = LOCAL_KEYS.map((l) => {
  const p = join(repo, l.source);
  if (!existsSync(p)) problems.push(`${l.id}: ${l.source} is gone`);
  else {
    const src = readFileSync(p, "utf8");
    if (!src.includes(l.match)) problems.push(`${l.id}: "${l.match}" no longer in ${l.source} (the key handling moved or changed)`);
  }
  if (!GROUPS.includes(l.testGroup)) problems.push(`${l.id}: unknown test group ${l.testGroup}`);
  ctxOk([...l.works, ...l.inert], l.id);
  const { match, ...rest } = l;
  return rest;
});

// ── 3b. the macOS menu bar vs the keymap ──
const MENU_JSON = join(repo, "src-tauri/src/native/menu.json");
const MENU_RS = join(repo, "src-tauri/src/native/menu.rs");
const WEBVIEW_CHORDS = ["mod+c", "mod+v", "mod+x", "mod+a", "mod+z", "mod+shift+z", "mod+f", "mod+b", "mod+backslash", "mod+k", "mod+j", "mod+,"];
const menu = [];
{
  const rsList = /WEBVIEW_CHORDS: &\[&str\] = &\[([^\]]*)\]/.exec(readFileSync(MENU_RS, "utf8"));
  const rsChords = rsList ? [...rsList[1].matchAll(/"([^"]*)"/g)].map((m) => m[1]) : [];
  if (JSON.stringify([...rsChords].sort()) !== JSON.stringify([...WEBVIEW_CHORDS].sort())) problems.push(`menu.rs WEBVIEW_CHORDS ${JSON.stringify(rsChords)} differs from inventory.mjs ${JSON.stringify(WEBVIEW_CHORDS)}`);
  const spec = JSON.parse(readFileSync(MENU_JSON, "utf8"));
  const hasMod = (c) => c.split("+").slice(0, -1).some((m) => m === "mod" || m === "ctrl" || m === "alt");
  for (const m of spec.menus) {
    for (const it of m.items) {
      const where = `menu.json ${m.title} › ${it.title ?? it.native ?? "—"}`;
      if (it.accel !== undefined) {
        if (it.accel.includes(" ") || !hasMod(it.accel)) problems.push(`${where}: accel ${it.accel} is not a ⌘/⌃/⌥ chord (single keys would take typing)`);
        if (WEBVIEW_CHORDS.includes(it.accel)) problems.push(`${where}: accel ${it.accel} is a key the webview needs`);
        if (!it.command) problems.push(`${where}: only command items may have an accel (actions show keys in the title)`);
      }
      if (!it.command) continue;
      const d = defs.get(it.command);
      if (!d) {
        problems.push(`${where}: command ${it.command} is not defined in the keymap`);
        continue;
      }
      const want = d.keys.map((k) => k.trim());
      if (JSON.stringify(it.keys ?? []) !== JSON.stringify(want)) problems.push(`${where}: keys ${JSON.stringify(it.keys)} must equal ${it.command}'s keymap defaults ${JSON.stringify(want)}`);
      if (it.accel !== undefined && !want.includes(it.accel)) problems.push(`${where}: accel ${it.accel} is not a keymap default of ${it.command}`);
      menu.push({ menu: m.title, title: it.title, command: it.command, keys: it.keys, ...(it.accel ? { accel: it.accel } : {}) });
    }
  }
}

if (problems.length) {
  console.error(`inventory: ${problems.length} problem(s):\n  ${problems.join("\n  ")}`);
  process.exit(1);
}

// ── 4. summary: commands × contexts per group ──
const summary = {};
for (const g of GROUPS) summary[g] = { commands: 0, localKeys: 0, works: 0, inert: 0, cells: 0 };
for (const e of commands) Object.assign(summary[e.testGroup], { commands: summary[e.testGroup].commands + 1 });
for (const e of localKeys) summary[e.testGroup].localKeys++;
for (const e of [...commands, ...localKeys, ...REBINDING]) {
  summary[e.testGroup].works += e.works.length;
  summary[e.testGroup].inert += e.inert.length;
  summary[e.testGroup].cells += e.works.length + e.inert.length;
}
const total = Object.values(summary).reduce((a, s) => ({ commands: a.commands + s.commands, localKeys: a.localKeys + s.localKeys, cells: a.cells + s.cells }), { commands: 0, localKeys: 0, cells: 0 });

const inventory = {
  about: "Generated by tests/e2e-shortcuts/inventory.mjs from the keymap definitions and handler sites in src/, joined with tests/e2e-shortcuts/annotations.mjs. Do not edit by hand. A test cell is `<id>@<context>`: `works` contexts must show `effect`; `inert` contexts must show no change.",
  contexts: CONTEXTS,
  groups: GROUPS,
  summary: { ...summary, total },
  commands,
  localKeys,
  rebinding: REBINDING,
  /** macOS menu-bar items that run keymap commands (checked against the keymap above). */
  menu,
};
const json = JSON.stringify(inventory, null, 2) + "\n";

if (process.argv.includes("--check")) {
  const cur = existsSync(OUT) ? readFileSync(OUT, "utf8") : "";
  if (cur !== json) {
    console.error("inventory: inventory.json is out of date; run node tests/e2e-shortcuts/inventory.mjs");
    process.exit(1);
  }
  console.error("inventory: up to date");
} else {
  writeFileSync(OUT, json);
  console.error(`inventory: ${commands.length} commands, ${localKeys.length} local key groups, ${total.cells} command×context cells → ${rel(OUT)}`);
  for (const [g, s] of Object.entries(summary)) console.error(`  ${g.padEnd(20)} ${String(s.commands).padStart(3)} commands  ${String(s.localKeys).padStart(3)} local  ${String(s.cells).padStart(4)} cells (${s.works} works, ${s.inert} inert)`);
}
