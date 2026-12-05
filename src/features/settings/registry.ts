// Settings registry (docs/settings-redesign.md §6). Sections are a fixed list (they own ⌘1–⌘9);
// groups are registered by the feature that owns them, so a new group never edits the panel, the
// nav or another feature's file. Each group also describes its rows statically: that index drives
// Settings search, the palette's "Settings: …" entries, deep links and the coverage test.
// Light on purpose (no React, no feature code): the shell and the palette import it.

import type { ReactNode } from "react";
import type { AccountLive } from "../../app/data";
import type { AiProvider } from "../../lib/api";
import type { SettingKey, SettingsValues } from "./schema";

export type SectionId = "accounts" | "compose" | "reading" | "notifications" | "time" | "shortcuts" | "ai" | "general" | "whatsnew";

/** Ids from before the redesign, still accepted from stray callers. */
export type LegacySectionId = "identities" | "sending" | "appearance" | "splits";

const ALIASES: Record<LegacySectionId, SectionId> = { identities: "accounts", sending: "compose", appearance: "general", splits: "notifications" };

export const SECTIONS: { id: SectionId; title: string; cluster: number }[] = [
  { id: "accounts", title: "Accounts", cluster: 0 },
  { id: "compose", title: "Compose", cluster: 0 },
  { id: "reading", title: "Reading", cluster: 0 },
  { id: "notifications", title: "Notifications", cluster: 0 },
  { id: "time", title: "Time", cluster: 0 },
  { id: "shortcuts", title: "Shortcuts", cluster: 1 },
  { id: "ai", title: "AI", cluster: 1 },
  { id: "general", title: "General", cluster: 2 },
  { id: "whatsnew", title: "What’s New", cluster: 2 },
];

export function sectionId(id: SectionId | LegacySectionId | string | null | undefined): SectionId {
  if (!id) return "accounts";
  if (SECTIONS.some((s) => s.id === id)) return id as SectionId;
  return ALIASES[id as LegacySectionId] ?? "accounts";
}

export function sectionTitle(id: SectionId): string {
  return SECTIONS.find((s) => s.id === id)?.title ?? id;
}

/** The section ⌘, reopens: the last one visited this session (Accounts the first time). */
let last: SectionId = "accounts";
export const lastSection = (): SectionId => last;
export const rememberSection = (id: SectionId): void => void (last = id);

export interface SettingsCtx {
  accounts: AccountLive[];
  values: SettingsValues;
  /** `chips`: the backend knows answer chips (status.chips is there). */
  ai: { configured: boolean; provider: AiProvider; chips?: boolean };
}

/** Static description of one row: the search, palette, deep-link and test index. */
export interface SettingRow {
  /** "compose.undoSend"; per-entity rows render as "ai.styleNotes:<id>". */
  id: string;
  label: string;
  /** One sentence, at most 110 characters. */
  tip?: string;
  keywords?: string[];
  /** The fold this row sits in; a jump opens it. */
  fold?: string;
  /** settings.json keys this row edits (coverage test, the fold's "changed" dot). */
  keys?: SettingKey[];
  /** Also offer "Settings: <label>" in the palette. */
  palette?: boolean;
  /** Shown only while this row is on screen ("Weekdays only" under Remind automatically): a
   *  jump that cannot find this row lands there instead. */
  parent?: string;
}

export interface SettingsGroup {
  id: string;
  section: SectionId;
  /** Gaps of 10. */
  order: number;
  /** Shown only when the section has two or more groups. */
  title?: string;
  when?: (ctx: SettingsCtx) => boolean;
  rows: SettingRow[];
  render: (ctx: SettingsCtx) => ReactNode;
  /** Draws its own containers (a list such as Shortcuts or What's New), not one rounded group. */
  bare?: boolean;
  /** A control for the section's header line (Reset all…, Show after updates). */
  action?: (ctx: SettingsCtx) => ReactNode;
  /** Where a jump to one of its rows lands while `when` hides the group. */
  fallback?: string;
}

const groups = new Map<string, SettingsGroup>();
const subs = new Set<() => void>();

export function registerSettingsGroup(g: SettingsGroup): void {
  if (groups.has(g.id) && !import.meta.hot) throw new Error(`Settings group "${g.id}" is registered twice`);
  groups.set(g.id, g);
  for (const f of subs) f();
}

/** Called when a group registers (the palette lists rows once the Settings chunk is in). */
export function onSettingsRegistry(f: () => void): () => void {
  subs.add(f);
  return () => void subs.delete(f);
}

export function groupsFor(section: SectionId, ctx: SettingsCtx): SettingsGroup[] {
  return [...groups.values()].filter((g) => g.section === section && (!g.when || g.when(ctx))).sort((a, b) => a.order - b.order);
}

export function allGroups(): SettingsGroup[] {
  return [...groups.values()].sort((a, b) => SECTIONS.findIndex((s) => s.id === a.section) - SECTIONS.findIndex((s) => s.id === b.section) || a.order - b.order);
}

export type IndexedRow = SettingRow & { section: SectionId; group: string };

export function allRows(): IndexedRow[] {
  return allGroups().flatMap((g) => g.rows.map((r) => ({ ...r, section: g.section, group: g.id })));
}

/** A row by id; "ai.styleNotes:acc1" finds "ai.styleNotes". */
export function rowDef(id: string): IndexedRow | undefined {
  const base = id.split(":")[0];
  for (const g of groups.values()) {
    const r = g.rows.find((x) => x.id === id) ?? g.rows.find((x) => x.id === base);
    if (r) return { ...r, section: g.section, group: g.id };
  }
  return undefined;
}

/** Where a jump lands when `id` is not on screen: its parent row, else its group's fallback. */
export function fallbackRow(id: string): string | undefined {
  const def = rowDef(id);
  if (!def) return undefined;
  if (def.parent) return def.parent;
  const fb = groups.get(def.group)?.fallback;
  return fb && fb !== id ? fb : undefined;
}

/** Rows inside one fold (for its "changed" dot). */
export function rowsInFold(fold: string): IndexedRow[] {
  return allRows().filter((r) => r.fold === fold);
}

/** Changed from its default (JSON compare, so lists and maps count too). */
export function differs(values: SettingsValues, defaults: SettingsValues, keys: SettingKey[]): boolean {
  return keys.some((k) => JSON.stringify(values[k]) !== JSON.stringify(defaults[k]));
}

// ── search ──────────────────────────────────────────────────────────────

export interface SearchHit {
  /** Row id to jump to (a shortcut row is "shortcuts.cmd:<command id>"). */
  id: string;
  section: SectionId;
  label: string;
  fold?: string;
}

/** Extra searchable entries (Settings › Shortcuts lists each command). */
export interface SearchExtra {
  id: string;
  section: SectionId;
  label: string;
  keywords?: string[];
  /** Ranks ahead of rows of the same strength (a section, "Time"). */
  first?: boolean;
}

const rank = (q: string, label: string, keywords: string[], tip: string): number => {
  const l = label.toLowerCase();
  if (l.startsWith(q) || l.split(/\s+/).some((w) => w.startsWith(q))) return l.startsWith(q) ? 0 : 1;
  if (l.includes(q)) return 2;
  if (keywords.some((k) => k.toLowerCase().includes(q))) return 3;
  if (tip.toLowerCase().includes(q)) return 4;
  return -1;
};

/** Label prefix > label word / substring > keywords > tip; rows before shortcut commands. At most `max`. */
export function searchSettings(query: string, rows: IndexedRow[] = allRows(), extra: SearchExtra[] = [], max = 12): SearchHit[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const hits: { h: SearchHit; r: number; i: number }[] = [];
  rows.forEach((row, i) => {
    const r = rank(q, row.label, row.keywords ?? [], row.tip ?? "");
    if (r >= 0) hits.push({ h: { id: row.id, section: row.section, label: row.label, fold: row.fold }, r, i });
  });
  extra.forEach((e, i) => {
    const r = rank(q, e.label, e.keywords ?? [], "");
    // Sections rank ahead of settings of the same strength, commands behind them.
    if (r >= 0 && r < 3) hits.push({ h: { id: e.id, section: e.section, label: e.label }, r: e.first ? r - 0.5 : r + 0.5, i: rows.length + i });
  });
  return hits
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .slice(0, max)
    .map((x) => x.h);
}

/** Search entries besides the rows: one per section ("Time" jumps to Time), then every command for
 *  Settings › Shortcuts, except the ones that only open Settings (a section result covers those). */
export function settingsSearchExtras(defs: { id: string; title: string }[]): SearchExtra[] {
  const sections = SECTIONS.map((s) => ({ id: `section:${s.id}`, section: s.id, label: s.title, first: true }));
  const cmds = defs.filter((d) => !d.id.startsWith("settings.") && d.id !== "ai.settings").map((d) => ({ id: `shortcuts.cmd:${d.id}`, section: "shortcuts" as SectionId, label: d.title, keywords: [d.id] }));
  return [...sections, ...cmds];
}

/** Tests only. */
export function __resetRegistry(): void {
  groups.clear();
  last = "accounts";
}
