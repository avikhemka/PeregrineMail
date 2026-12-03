// Glue between the DOM and the keymap (src/lib/keys.ts).

import { useEffect, useRef } from "react";
import { isEditableTarget, keymap, type Handler } from "../lib/keys";

declare global {
  interface Window {
    /** Dev-only: keypress → next-frame latencies in ms (see docs/m1-design.md W4 notes). */
    __pgKeyTimings?: number[];
  }
}

const recordTimings = import.meta.env.DEV;

/**
 * Feed a keydown into the keymap. Message iframes never keep focus (MailFrame's
 * installFrameFocus hands it back), so every key reaches the window listener.
 */
export function dispatchKey(e: KeyboardEvent): void {
  if (e.defaultPrevented || e.isComposing) return;
  if (isEditableTarget(e.target) && e.key !== "Escape") return;
  const t0 = performance.now();
  if (keymap.handle(e)) {
    e.preventDefault();
    e.stopPropagation();
    if (recordTimings) {
      if (typeof window !== "undefined") window.__pgLastKeyAt = t0;
      // rAF runs before the next paint; the message posted from it runs right
      // after that paint, which is the "visible result" moment.
      requestAnimationFrame(() => {
        const ch = new MessageChannel();
        ch.port1.onmessage = () => {
          const arr = (window.__pgKeyTimings ??= []);
          arr.push(performance.now() - t0);
          if (arr.length > 500) arr.shift();
        };
        ch.port2.postMessage(0);
      });
    }
  }
}

/** Install the window-level key listener once. */
export function useGlobalKeys(): void {
  useEffect(() => {
    window.addEventListener("keydown", dispatchKey);
    return () => window.removeEventListener("keydown", dispatchKey);
  }, []);
}

/**
 * Attach a handler to a command while the component is mounted (and `enabled`).
 * The latest closure is always used, so callers needn't memoise.
 */
export function useCommand(id: string, handler: Handler, enabled = true, opts?: { fallback?: boolean }): void {
  const ref = useRef(handler);
  ref.current = handler;
  const fallback = !!opts?.fallback;
  useEffect(() => {
    if (!enabled) return;
    return keymap.on(id, () => ref.current(), { fallback });
  }, [id, enabled, fallback]);
}
