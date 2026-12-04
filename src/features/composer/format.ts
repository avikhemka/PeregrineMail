// Text formatting in the composer body beyond execCommand's own: font size steps (⌘⇧> / ⌘⇧<),
// a short colour palette, clear formatting (⌘⇧X).
//
// Sizes and colours go through execCommand (so ⌘Z undoes them as one step) with
// `styleWithCSS` on, which makes both engines write a <span style>, never <font>. execCommand
// only knows seven keyword sizes, so a step applies size 7 as a marker and the marker spans
// (`xxx-large` in Chromium, `-webkit-xxx-large` in WebKit) get the real px value right away;
// with a collapsed caret the browser keeps size 7 as the typing style and the span appears
// with the next character, so `fixMarks` also runs on every input (Editor.changed: the pending
// size, or the body size when that was cancelled by clear formatting or a caret move). The same
// trick gives "Default" colour: a marker colour that is then removed.
//
// The AI quick bar on a selection (.claude/worktrees/aibar) can offer the same actions by
// calling `EditorHandle.format(action)` (Editor.tsx); nothing here depends on the toolbar.

import { stepSize, tailStart } from "./bodyFormat";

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

/** The signature and the quoted mail: carried byte for byte, never restyled from here. */
export const PROTECTED = "[data-peregrine-signature], [data-peregrine-quote], .gmail_quote";

const SIZE_MARKS = '[style*="xxx-large"], font[size="7"]';
const COLOR_MARKS = `[style*="${MARK_COLOR}"], font[color="${MARK_COLOR_HEX}"]`;

/** What already looks like a marker in the signature and the quoted mail: the sender's own
 *  `<font size="7">`, `xxx-large` or that exact colour. A step's own markers are the ones that
 *  appear after it; these are never rewritten (taken before the step's execCommand). */
export function protectedMarks(root: HTMLElement): Set<Element> {
  const out = new Set<Element>();
  for (const el of root.querySelectorAll(`${SIZE_MARKS}, ${COLOR_MARKS}`)) if (el.closest(PROTECTED)) out.add(el);
  return out;
}

/**
 * Give marker spans their real value: size markers → `px` (none when it is the body size),
 * the default-colour marker → no colour. Returns whether a size marker was found.
 * `ownOnly`: leave the signature and the quote alone (the pass that runs on every input, where
 * a `<font size="7">` in quoted mail is the sender's and not a marker), except the size marker
 * holding `at` (the caret, where a size step's typed text just landed inside the quote or the
 * signature). `skip`: elements that were there before the step (`protectedMarks`), never rewritten.
 */
export function fixMarks(root: HTMLElement, px: number | null, base: number, ownOnly = false, opts: { skip?: ReadonlySet<Element>; at?: Node | null } = {}): boolean {
  let sized = false;
  const { skip, at } = opts;
  for (const el of root.querySelectorAll<HTMLElement>(SIZE_MARKS)) {
    if (px == null || skip?.has(el)) continue;
    if (ownOnly && el.closest(PROTECTED) && !(at && el.contains(at))) continue;
    sized = true;
    if (el.tagName === "FONT") el.removeAttribute("size");
    if (isSizeMark(el.style.fontSize) || el.tagName === "FONT") {
      if (px === base) el.style.removeProperty("font-size");
      else el.style.fontSize = `${px}px`;
    }
    cleanSpan(el);
  }
  for (const el of root.querySelectorAll<HTMLElement>(COLOR_MARKS)) {
    if (skip?.has(el) || (ownOnly && el.closest(PROTECTED))) continue;
    if (el.tagName === "FONT") el.removeAttribute("color");
    el.style.removeProperty("color");
    cleanSpan(el);
  }
  return sized;
}

/**
 * A selection that starts in the user's own text and runs into the signature or the quoted
 * mail (⌘A) ends before them, so size, colour and clear formatting never restyle what is
 * carried byte for byte. A selection made inside the signature on purpose is left as it is.
 */
export function clampToOwn(root: HTMLElement): void {
  const s = window.getSelection();
  if (!s || !s.rangeCount || s.isCollapsed) return;
  const r = s.getRangeAt(0);
  if (!root.contains(r.commonAncestorContainer)) return;
  for (const p of root.querySelectorAll(PROTECTED)) {
    if (p.contains(r.startContainer)) return; // starts inside it: on purpose
    const at = r.comparePoint(p, 0); // where p starts, relative to the selection
    if (at > 0) return; // after the selection (and so is every later one)
    if (at < 0) continue; // before the selection starts
    const c = r.cloneRange();
    c.setEndBefore(p);
    s.removeAllRanges();
    s.addRange(c);
    return;
  }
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
  /** The signature's and quote's marker-looking elements before the pending step (`protectedMarks`). */
  skip?: Set<Element>;
}

/** One step bigger / smaller for the selection, or for what is typed next at the caret. */
export function stepFontSize(root: HTMLElement, dir: 1 | -1, base: number, st: SizeState): void {
  const s = window.getSelection();
  if (!s || !s.rangeCount) return;
  clampToOwn(root);
  const collapsed = s.isCollapsed;
  const same = collapsed && st.pending != null && st.at?.node === s.anchorNode && st.at.offset === s.anchorOffset;
  const cur = same ? (st.pending as number) : sizeAtSelection(root);
  const next = stepSize(cur, dir, base);
  if (next === cur && !same) return;
  const skip = protectedMarks(root);
  withCss(() => exec("fontSize", "7"));
  const applied = fixMarks(root, next, base, false, { skip });
  if (collapsed && !applied) {
    st.pending = next;
    st.at = s.anchorNode ? { node: s.anchorNode, offset: s.anchorOffset } : null;
    st.skip = skip;
  } else {
    st.pending = null;
    st.at = null;
    st.skip = undefined;
  }
}

/** Text colour for the selection, or for what is typed next at the caret. "Default" (null) at a
 *  collapsed caret leaves the marker colour as the typing style; Editor.changed() runs
 *  fixMarks on every input, so the marker never reaches the mail. */
export function setColor(root: HTMLElement, color: string | null): void {
  clampToOwn(root);
  const skip = protectedMarks(root);
  withCss(() => exec("foreColor", color ?? MARK_COLOR_HEX));
  if (!color) fixMarks(root, null, 0, false, { skip });
}

/** Bold, italic, underline, sizes and colours off (links and lists stay). */
export function clearFormatting(root: HTMLElement): void {
  clampToOwn(root);
  exec("removeFormat");
  for (const el of root.querySelectorAll<HTMLElement>("span[style]")) {
    if (el.closest("[data-peregrine-signature], [data-peregrine-quote]")) continue;
    cleanSpan(el);
  }
}

const MARK_DECL = /^(font-size:\s*(-webkit-)?xxx-large|color:\s*(rgb\(1,\s*2,\s*3\)|#010203))$/i;

/**
 * The body's HTML without a formatting marker left in the user's own text (a size or colour step
 * read mid-way, before `fixMarks` gave the span its value): the marker declarations go, an
 * emptied style attribute goes. String-based, for cleanBody (what autosave and send store); the
 * signature and the quoted mail are never touched (an older mail's own xxx-large stays).
 */
export function stripFormatMarkers(html: string): string {
  if (!/xxx-large|rgb\(1,\s*2,\s*3\)|#010203/i.test(html)) return html;
  const at = tailStart(html);
  const own = html.slice(0, at).replace(/\sstyle="([^"]*)"/gi, (m, st: string) => {
    const decls = st.split(";").map((d) => d.trim()).filter(Boolean);
    const kept = decls.filter((d) => !MARK_DECL.test(d));
    if (kept.length === decls.length) return m;
    return kept.length ? ` style="${kept.join("; ")};"` : "";
  }).replace(/<font\b[^>]*>/gi, (t) => t.replace(/\ssize="7"/i, "").replace(/\scolor="#010203"/i, ""));
  return own + html.slice(at);
}
