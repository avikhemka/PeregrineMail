// Whether the late-send prompt ("Scheduled send held", LatePrompt.tsx) is on screen. The shell
// reads it so nothing opens a composer underneath the prompt: with a composer focused under a
// dialog that offers "Send now ⌘↵", ⌘↵ would send the wrong message.

import { useSyncExternalStore } from "react";

let shown = false;
const subs = new Set<() => void>();

export const lateShown = {
  get: (): boolean => shown,
  set(v: boolean): void {
    if (v === shown) return;
    shown = v;
    for (const f of [...subs]) f();
  },
  subscribe(f: () => void): () => void {
    subs.add(f);
    return () => void subs.delete(f);
  },
};

export function useLateShown(): boolean {
  return useSyncExternalStore(lateShown.subscribe, lateShown.get, lateShown.get);
}
