// Which Settings folds are open, per fold id. Remembered in localStorage (a convenience: an empty
// or blocked store just starts every fold closed). A jump to a folded row opens its fold here.

import { useSyncExternalStore } from "react";

const KEY = "pg.settings.folds";
let open: Record<string, boolean> = read();
const subs = new Set<() => void>();

function read(): Record<string, boolean> {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

export function isFoldOpen(id: string): boolean {
  return open[id] === true;
}

export function setFoldOpen(id: string, on: boolean): void {
  if (isFoldOpen(id) === on) return;
  open = { ...open, [id]: on };
  if (!on) delete open[id];
  try {
    localStorage.setItem(KEY, JSON.stringify(open));
  } catch {
    // Private window or blocked storage: the fold still opens, it just isn't remembered.
  }
  for (const f of subs) f();
}

const subscribe = (f: () => void) => {
  subs.add(f);
  return () => void subs.delete(f);
};

export function useFoldOpen(id: string): [boolean, (on: boolean) => void] {
  const on = useSyncExternalStore(subscribe, () => isFoldOpen(id), () => isFoldOpen(id));
  return [on, (v: boolean) => setFoldOpen(id, v)];
}

/** Tests only. */
export function __resetFolds(): void {
  open = {};
}
