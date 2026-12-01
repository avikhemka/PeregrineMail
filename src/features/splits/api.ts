// Split inbox bridge (M4, src-tauri/src/splits; docs/m1-design.md "Splits").
// Types are the canonical ones in src/lib/api.ts; the command wrappers live here
// until api.ts carries them.

import { api, inTauri, type SplitPreview, type SplitRule, type SplitSummary } from "../../lib/api";

export type { SplitPreview, SplitRule, SplitSummary };

async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (inTauri) return (await import("@tauri-apps/api/core")).invoke<T>(cmd, args);
  return (await import("../../lib/mock")).mockBackend.invoke<T>(cmd, args);
}

type Fn = (...a: never[]) => Promise<unknown>;
const A = api as unknown as Record<string, Fn | undefined>;
const pick = <F extends Fn>(name: string, fallback: F): F => (A[name] as F | undefined) ?? fallback;

export const splitsApi = {
  list: pick("splitsList", () => invoke<SplitSummary[]>("splits_list")),
  create: pick("splitCreate", (name: string, rules: SplitRule) => invoke<SplitSummary>("split_create", { name, rules })),
  update: pick("splitUpdate", (id: string, name: string, rules: SplitRule) => invoke<SplitSummary>("split_update", { id, name, rules })),
  remove: pick("splitDelete", (id: string) => invoke<void>("split_delete", { id })),
  reorder: pick("splitReorder", (ids: string[]) => invoke<void>("split_reorder", { ids })),
  preview: pick("splitPreview", (rules: SplitRule) => invoke<SplitPreview>("split_preview", { rules })),
};

export const OTHER_ID = "other";
