// Text formatting in the composer body beyond execCommand's own: font size steps (⌘⇧> / ⌘⇧<),
// a short colour palette, clear formatting (⌘⇧X).
//
// Sizes and colours go through execCommand (so ⌘Z undoes them as one step) with
// `styleWithCSS` on, which makes both engines write a <span style>, never <font>. execCommand
// only knows seven keyword sizes, so a step applies size 7 as a marker and the marker spans
// (`xxx-large` in Chromium, `-webkit-xxx-large` in WebKit) get the real px value right away;
// with a collapsed caret the browser keeps size 7 as the typing style and the span appears
// with the next character, so `fixMarks` also runs on every input until it is used. The same
// trick gives "Default" colour: a marker colour that is then removed.
//
// The AI quick bar on a selection (.claude/worktrees/aibar) can offer the same actions by
// calling `EditorHandle.format(action)` (Editor.tsx); nothing here depends on the toolbar.

import { stepSize } from "./bodyFormat";

export type FormatAction =
  | "bold"
  | "italic"
  | "underline"
  | "bullets"
  | "numbers"
  | "quote"
  | "link"
  | "bigger"
  | "smaller"
  | "clear"
  | { color: string | null };

/** Text colours (Aa menu). Mid-tone so they read on a light and a dark ground; null = default. */
export const TEXT_COLORS: { name: string; value: string | null }[] = [
  { name: "Default", value: null },
  { name: "Gray", value: "#5f6368" },
  { name: "Red", value: "#d93025" },
  { name: "Orange", value: "#e37400" },
  { name: "Green", value: "#188038" },
  { name: "Blue", value: "#1a73e8" },
  { name: "Purple", value: "#9334e6" },
];

const MARK_COLOR = "rgb(1, 2, 3)";
const MARK_COLOR_HEX = "#010203";

const exec = (cmd: string, value?: string) => document.execCommand(cmd, false, value);

function withCss(fn: () => void) {
  exec("styleWithCSS", "true");
  try {
    fn();
  } finally {
    exec("styleWithCSS", "false");
  }
}

const isSizeMark = (v: string) => v === "xxx-large" || v === "-webkit-xxx-large";

/** Drop an emptied style attribute. The element itself stays: unwrapping it would move the
 *  selection the user is still stepping (an attribute-less <span> is harmless in mail). */
function cleanSpan(el: HTMLElement) {
  if (el.hasAttribute("style") && !el.style.length) el.removeAttribute("style");
}

/**
 * Give marker spans their real value: size markers → `px` (none when it is the body size),
 * the default-colour marker → no colour. Returns whether a size marker was found.
 */
export function fixMarks(root: HTMLElement, px: number | null, base: number): boolean {
  let sized = false;
  for (const el of root.querySelectorAll<HTMLElement>('[style*="xxx-large"], font[size="7"]')) {
    if (px == null) continue;
    sized = true;
    if (el.tagName === "FONT") el.removeAttribute("size");
    if (isSizeMark(el.style.fontSize) || el.tagName === "FONT") {
      if (px === base) el.style.removeProperty("font-size");
      else el.style.fontSize = `${px}px`;
    }
    cleanSpan(el);
  }
  for (const el of root.querySelectorAll<HTMLElement>(`[style*="${MARK_COLOR}"], font[color="${MARK_COLOR_HEX}"]`)) {
    if (el.tagName === "FONT") el.removeAttribute("color");
    el.style.removeProperty("color");
    cleanSpan(el);
  }
  return sized;
}

/** px size at the selection start (the caret's text). */
export function sizeAtSelection(root: HTMLElement): number {
  const s = window.getSelection();
  let n: Node = s && s.rangeCount ? s.getRangeAt(0).startContainer : root;
  // A selection that starts at the very end of a text node: the first selected text instead.
  if (s && s.rangeCount && !s.isCollapsed) {
    const r = s.getRangeAt(0);
    const w = document.createTreeWalker(r.commonAncestorContainer, NodeFilter.SHOW_TEXT);
    for (let t = w.nextNode(); t; t = w.nextNode()) {
      if (!r.intersectsNode(t) || !(t.textContent ?? "").trim()) continue;
      if (t === r.startContainer && r.startOffset >= (t.textContent ?? "").length) continue;
      n = t;
      break;
    }
  }
  const el = (n.nodeType === Node.ELEMENT_NODE ? (n as Element) : n.parentElement) ?? root;
  return parseFloat(getComputedStyle(root.contains(el) ? el : root).fontSize) || 14;
}

export interface SizeState {
  /** The size chosen with a collapsed caret, not typed yet (the browser's typing style). */
  pending: number | null;
  at: { node: Node; offset: number } | null;
}

/** One step bigger / smaller for the selection, or for what is typed next at the caret. */
export function stepFontSize(root: HTMLElement, dir: 1 | -1, base: number, st: SizeState): void {
  const s = window.getSelection();
  if (!s || !s.rangeCount) return;
  const collapsed = s.isCollapsed;
  const same = collapsed && st.pending != null && st.at?.node === s.anchorNode && st.at.offset === s.anchorOffset;
  const cur = same ? (st.pending as number) : sizeAtSelection(root);
  const next = stepSize(cur, dir, base);
  if (next === cur && !same) return;
  withCss(() => exec("fontSize", "7"));
  const applied = fixMarks(root, next, base);
  if (collapsed && !applied) {
    st.pending = next;
    st.at = s.anchorNode ? { node: s.anchorNode, offset: s.anchorOffset } : null;
  } else {
    st.pending = null;
    st.at = null;
  }
}

export function setColor(root: HTMLElement, color: string | null): void {
  withCss(() => exec("foreColor", color ?? MARK_COLOR_HEX));
  if (!color) fixMarks(root, null, 0);
}

/** Bold, italic, underline, sizes and colours off (links and lists stay). */
export function clearFormatting(root: HTMLElement): void {
  exec("removeFormat");
  for (const el of root.querySelectorAll<HTMLElement>("span[style]")) {
    if (el.closest("[data-peregrine-signature], [data-peregrine-quote]")) continue;
    cleanSpan(el);
  }
}
