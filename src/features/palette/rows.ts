// Row lists for the palette: empty query (recently used, recent searches, commands) and a
// ranked query (with the "Search mail for …" row). Pure, unit-tested.

import { rank, type Ranked, type UsageMap } from "./fuzzy";
import { looksLikeQuery, searchItem, type PaletteItem } from "./items";

const MAX_ROWS = 60;

export type Row = { header: string } | { r: Ranked<PaletteItem> };

/** Empty query: recently used, recent searches, then every command in registry order. */
export function emptyQueryRows(all: readonly PaletteItem[], usage: UsageMap, recent: readonly PaletteItem[]): Row[] {
  const rows: Row[] = [];
  const shown = new Set<string>();
  const used = all
    .filter((i) => usage[i.key] && i.kind !== "contact")
    .sort((a, b) => usage[b.key].at - usage[a.key].at)
    .slice(0, 5);
  if (used.length) {
    rows.push({ header: "Recently used" });
    for (const i of used) {
      rows.push({ r: { item: i, score: 0, hits: [] } });
      shown.add(i.key);
    }
  }
  const rs = recent.filter((i) => !shown.has(i.key)).slice(0, 4);
  if (rs.length) {
    rows.push({ header: "Recent searches" });
    for (const i of rs) rows.push({ r: { item: i, score: 0, hits: [] } });
  }
  const cmds = all.filter((i) => i.kind === "command" && !shown.has(i.key));
  if (cmds.length) {
    rows.push({ header: "Commands" });
    for (const i of cmds) rows.push({ r: { item: i, score: 0, hits: [] } });
  }
  return rows;
}

/** Ranked rows for a query, with the "Search mail for …" row placed last (first for queries). */
export function queryRows(all: readonly PaletteItem[], q: string, usage: UsageMap, now: number): Row[] {
  const ranked = rank(all, q, usage, now).slice(0, MAX_ROWS);
  const search: Ranked<PaletteItem> = { item: searchItem(q), score: 0, hits: [] };
  const first = looksLikeQuery(q) || !ranked.length || ranked[0].score < 0.45;
  return (first ? [search, ...ranked] : [...ranked, search]).map((r) => ({ r }));
}

