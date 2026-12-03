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

const ACTIVATABLE = "button,a[href],[role=button],[role=link],[role=menuitem],[role=tab],summary";

/** The control the user moved focus to with Tab (null once focus moves any other way). */
let tabFocused: Element | null = null;
let tabAt = -Infinity;

/** Track focus that arrives by Tab / ⇧Tab, so Enter/Space can press what Tab reached. */
function onTabKey(e: KeyboardEvent): void {
  if (e.key === "Tab" && !e.metaKey && !e.ctrlKey && !e.altKey) tabAt = performance.now();
}
/** A pointer press moves focus by mouse, however soon after a Tab it comes. */
function onPointerDown(): void {
  tabAt = -Infinity;
}
function onFocusIn(e: FocusEvent): void {
  tabFocused = performance.now() - tabAt < 200 ? (e.target as Element | null) : null;
}

/**
 * Enter or Space on a control the user reached with Tab presses that control, as on any Mac.
 * Focus that got there any other way (a mouse click, focus handed back after a dialog) leaves
 * the keys to the shortcuts. A control can keep Space for its shortcut with
 * `data-keys-space` (an attachment: Space is Quick Look, Enter opens it).
 */
export function activatesFocusedControl(e: { key: string; target: EventTarget | null; metaKey?: boolean; ctrlKey?: boolean; altKey?: boolean }, reachedByTab: (el: Element) => boolean = (el) => el === tabFocused): boolean {
  if (e.key !== "Enter" && e.key !== " ") return false;
  if (e.metaKey || e.ctrlKey || e.altKey) return false;
  const el = e.target as Element | null;
  if (!el || typeof el.closest !== "function") return false;
  const control = el.closest(ACTIVATABLE);
  if (!control || !reachedByTab(el)) return false;
  return !(e.key === " " && control.hasAttribute("data-keys-space"));
}

/** Set when Space opened a conversation; its key repeat must not then Quick Look or page the
 *  conversation that just opened. Cleared by the next fresh (non-repeat) keydown. */
let swallowSpaceRepeat = false;

/**
 * Feed a keydown into the keymap. Message iframes never keep focus (MailFrame's
 * installFrameFocus hands it back), so every key reaches the window listener.
 */
export function dispatchKey(e: KeyboardEvent): void {
  if (e.defaultPrevented || e.isComposing) return;
  if (isEditableTarget(e.target) && e.key !== "Escape") return;
  if (activatesFocusedControl(e)) return;
  if (e.key === " " && e.repeat && swallowSpaceRepeat) {
    e.preventDefault();
    e.stopPropagation();
    return;
  }
  if (!e.repeat) swallowSpaceRepeat = false;
  const t0 = performance.now();
  if (keymap.handle(e)) {
    e.preventDefault();
    e.stopPropagation();
    if (e.key === " " && keymap.lastHandled === "thread.open") swallowSpaceRepeat = true;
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
    window.addEventListener("keydown", onTabKey, true);
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("focusin", onFocusIn, true);
    window.addEventListener("keydown", dispatchKey);
    return () => {
      window.removeEventListener("keydown", onTabKey, true);
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("focusin", onFocusIn, true);
      window.removeEventListener("keydown", dispatchKey);
    };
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
