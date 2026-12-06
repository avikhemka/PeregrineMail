// Glue between the DOM and the keymap (src/lib/keys.ts).

import { useEffect, useRef } from "react";
import { chordFromEvent, isEditableTarget, isImeKey, keymap, type Handler } from "../lib/keys";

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

/** Keys whose auto-repeat may follow focus wherever it goes: they only move (a list, a menu,
 *  focus itself). See `guardHeldKey`. */
const MOVE_KEYS = new Set(["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "PageDown", "PageUp", "Home", "End", "Tab", "j", "k", "J", "K"]);

/** Keys that only modify the next one: pressing them alone never ends `quietEnter`'s moment. */
const MODIFIER_KEYS = new Set(["Shift", "Meta", "Control", "Alt", "CapsLock", "Fn"]);

/** The element the current physical key press went to (its first, non-repeat keydown). */
let pressTarget: EventTarget | null = null;
/** The topmost dialog open when the current press went down (null: none). */
let pressDialog: Element | null = null;

/** The topmost open dialog (the last in document order: portals and nested dialogs come later). */
function topDialog(): Element | null {
  if (typeof document === "undefined") return null;
  const all = document.querySelectorAll("[role=dialog],[role=alertdialog]");
  return all.length ? all[all.length - 1] : null;
}

/** Until when a fresh ↵ in an empty field is ignored (see `quietEnter`). */
let enterQuietUntil = -Infinity;

/**
 * Called when ↵ in the palette runs a command: for `ms` a fresh ↵ in an empty text field (the
 * Move or Snooze picker that command opened, its query still blank) or on the page is dropped,
 * so a double-tapped ↵ never confirms a picker's first row before it can be read (audit #16).
 * A query typed first, a row chosen with ↑/↓ first (any other key pressed in between), or ↵ in a
 * field with text, acts as usual: only ↵ ↵ back to back is the double tap.
 */
export function quietEnter(ms = 600): void {
  enterQuietUntil = performance.now() + ms;
}

/** A ↵ target that holds nothing typed yet: an empty text field, or the page itself (focus fell
 *  back there before the picker mounted). A field with a query in it is a deliberate ↵. */
function holdsNothingTyped(t: EventTarget | null): boolean {
  const el = t as HTMLInputElement | null;
  if (!el || typeof el.tagName !== "string") return true;
  if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") return el.value === "";
  // A control the owner moved to (a button, a link, a select) is a deliberate ↵.
  if (typeof (el as Element).closest === "function" && (el as Element).closest("button,a[href],select,[role=button],[role=menuitem],[role=option],[role=switch],[role=checkbox]")) return false;
  return !isEditableTarget(el);
}

/**
 * Window capture listener, ahead of every other key handler. A held key's auto-repeat stays
 * with the element its press went to: once that press closed a picker, the palette or the
 * composer (focus fell back to the page or into the next dialog), the repeat is dropped before
 * any handler or native button activation sees it, so one press of ↵ or ⌘↵ never runs a second
 * command in the scope that opened under it (a Reply all, the next scheduled send, a picker's
 * first row). Keys that only move (arrows, Tab, J/K) keep repeating.
 * A held modifier chord bound to a command (⌘↵, ⌘⇧⌫, ⌘⇧L…) acts once even where its press stays,
 * because scoped handlers such as the composer run the keymap's commands themselves: a held ⌘↵
 * must not answer the composer's own "press ⌘↵ again to send from …" (CMP-10).
 */
export function guardHeldKey(e: Pick<KeyboardEvent, "repeat" | "target" | "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "preventDefault" | "stopImmediatePropagation">): void {
  if (!e.repeat) {
    // Another key between the palette's ↵ and this one (↓ to a row, a letter): a deliberate ↵.
    if (e.key !== "Enter" && !MODIFIER_KEYS.has(e.key)) enterQuietUntil = -Infinity;
    if (e.key === "Enter" && !e.metaKey && !e.ctrlKey && !e.altKey && performance.now() < enterQuietUntil && holdsNothingTyped(e.target)) {
      enterQuietUntil = -Infinity;
      pressTarget = null;
      e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }
    pressTarget = e.target;
    pressDialog = topDialog();
    return;
  }
  const modChord = (e.metaKey || e.ctrlKey || e.altKey) && keymap.actsOnce(chordFromEvent(e) ?? "");
  if (!modChord && (e.target === pressTarget || MOVE_KEYS.has(e.key) || staysInDialog(e.target))) return;
  e.preventDefault();
  e.stopImmediatePropagation();
}

/** A repeat whose press moved focus within the dialog that was on top at the press (the shortcut
 *  sheet's letters and ⌫ move focus into its filter and keep editing it) is still that press:
 *  the dialog is open, still on top, and holds the new target. */
function staysInDialog(target: EventTarget | null): boolean {
  const d = pressDialog;
  return !!d && d.isConnected && topDialog() === d && typeof Node !== "undefined" && target instanceof Node && d.contains(target);
}

/** True when the keymap (or a field or dialog) consumed the current key press; its repeats are
 *  then swallowed unless a `repeat` command takes them, instead of falling to the browser (a
 *  held Space that opened a conversation must not page it). */
let pressConsumed = false;
/** True when the current press ran a once-per-press command (thread.open, Quick Look, #…):
 *  its repeats run nothing, not even a `repeat` command bound to the same key in the scope the
 *  press opened (a held Space that opened a conversation must not page it with thread.pageDown). */
let pressRanOnce = false;

/**
 * Feed a keydown into the keymap. Message iframes never keep focus (MailFrame's
 * installFrameFocus hands it back), so every key reaches the window listener.
 * A held key's auto-repeat only runs commands marked `repeat` (J/K and friends, see
 * Keymap.handle): everything else acts once per physical press.
 */
export function dispatchKey(e: KeyboardEvent): void {
  if (!e.repeat) pressConsumed = pressRanOnce = false;
  if (isImeKey(e)) return;
  if (e.defaultPrevented) {
    if (!e.repeat) pressConsumed = true;
    return;
  }
  if (isEditableTarget(e.target) && e.key !== "Escape") return;
  if (activatesFocusedControl(e)) return;
  if (e.repeat && pressRanOnce) {
    e.preventDefault();
    e.stopPropagation();
    return;
  }
  const t0 = performance.now();
  if (!keymap.handle(e)) {
    if (e.repeat && pressConsumed) {
      e.preventDefault();
      e.stopPropagation();
    }
    return;
  }
  e.preventDefault();
  e.stopPropagation();
  if (!e.repeat) {
    pressConsumed = true;
    pressRanOnce = !keymap.repeats(keymap.lastHandled);
  }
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

/** Install the window-level key listener once. */
export function useGlobalKeys(): void {
  useEffect(() => {
    window.addEventListener("keydown", guardHeldKey, true);
    window.addEventListener("keydown", onTabKey, true);
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("focusin", onFocusIn, true);
    window.addEventListener("keydown", dispatchKey);
    return () => {
      window.removeEventListener("keydown", guardHeldKey, true);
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
