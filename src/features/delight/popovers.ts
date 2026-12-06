// The delight layer's two small dialogs (Your week, How we count): one open at a time; the
// shell renders them and treats them as modal (list keys are inert, Esc closes).

import { useSyncExternalStore } from "react";

export type DelightPopover = "week" | "how" | null;

let open: DelightPopover = null;
const listeners = new Set<() => void>();

export function openPopover(p: DelightPopover): void {
  if (open === p) return;
  open = p;
  for (const l of listeners) l();
}

export const closePopover = (): void => openPopover(null);

export function usePopover(): DelightPopover {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => open,
    () => open,
  );
}
