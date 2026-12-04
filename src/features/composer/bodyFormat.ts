// The composer's side of the outgoing body format (backend twin: src-tauri/src/compose/format.rs).
//
// Lines are <div>s and a blank line is <div><br></div>, as Gmail writes them. A bare <p> gets
// the recipient's default paragraph margins (about 1em above and below), so "hello", ↵ ↵,
// "content" arrived as a three-line gap. The editor makes <div> lines (defaultParagraphSeparator),
// turns the <p> lines of older drafts into <div>s when a body is loaded, and shows the user's
// text in the font and size recipients get: the backend wraps it at send in
// <div data-pg-body style="font-family:…;font-size:…px;line-height:1.5">.
//
// Text sizes (⌘⇧< / ⌘⇧>) are <font size="1|2|4|5|6">, what Gmail's own size menu writes:
// absolute sizes (10, 13, 18, 24, 32 px) every mail client renders the same, made with the
// browser's own undoable `fontSize` command. "Normal" is no <font> at all.

import { getSetting } from "../settings/store";

export type BodyFont = "sans" | "serif" | "mono";

/** Font stacks present on every recipient's machine (mirrors `format::font_stack`). */
export const FONT_STACKS: Record<BodyFont, string> = {
  sans: "Arial,Helvetica,sans-serif",
  serif: "Georgia,'Times New Roman',serif",
  mono: "Menlo,Consolas,'Courier New',monospace",
};
export const BODY_SIZES = [13, 14, 15, 16] as const;
export const DEFAULT_BODY_SIZE = 14;

/** The body's font and size from Settings (`compose.font`, `compose.fontSize`). */
export function bodyFont(): { family: string; size: number } {
  const f = getSetting("compose.font");
  const s = getSetting("compose.fontSize");
  return {
    family: FONT_STACKS[f in FONT_STACKS ? f : "sans"],
    size: (BODY_SIZES as readonly number[]).includes(s) ? s : DEFAULT_BODY_SIZE,
  };
}

/** Legacy <font size> steps, smallest first; 0 = normal (no <font>). */
export const SIZE_LADDER = [1, 2, 0, 4, 5, 6] as const;
export type SizeStep = (typeof SIZE_LADDER)[number];
/** px of each legacy size; 0 (normal) is the body size from Settings. */
const PX: Record<number, number> = { 1: 10, 2: 13, 3: 16, 4: 18, 5: 24, 6: 32, 7: 48 };

/** The step after `cur` going up (+1) or down (-1), or null at either end. `body` is the body's
 *  px size (13–16): a rung that renders at the body size is skipped, so every press shows. */
export function nextSize(cur: number, dir: 1 | -1, body: number = DEFAULT_BODY_SIZE): SizeStep | null {
  const px = (s: number) => (s === 0 ? body : (PX[s] ?? body));
  const at = px(cur);
  const rungs = SIZE_LADDER.filter((s) => s === 0 || PX[s] !== body);
  const c = dir > 0 ? rungs.find((s) => px(s) > at) : [...rungs].reverse().find((s) => px(s) < at);
  return c ?? null;
}

/** The browser has no command for "no size": the editor applies size 3 as a marker and this
 *  unwraps it (pasted <font> never gets here: sanitizePaste drops it). */
export const NORMAL_MARK = "3";

/** Where the user's own text ends in the editor: the signature, or the quoted mail. */
export const TAIL_SELECTOR =
  "[data-peregrine-signature], [data-peregrine-quote], .gmail_quote, #divRplyFwdMsg, .moz-cite-prefix, blockquote[type=cite]";

/** The editor's top-level blocks that are the user's own text. */
export function ownBlocks(root: HTMLElement): Element[] {
  const out: Element[] = [];
  for (const c of root.children) {
    if (c.matches(TAIL_SELECTOR) || c.querySelector(TAIL_SELECTOR)) break;
    out.push(c);
  }
  return out;
}

/** <p> lines in the user's own text → <div> lines (an empty one keeps a <br>). Returns
 *  whether anything changed. For a body just loaded (no undo history to keep). */
export function normalizeOwn(root: HTMLElement): boolean {
  let changed = false;
  for (const block of ownBlocks(root)) {
    const ps = block.tagName === "P" ? [block, ...block.querySelectorAll("p")] : [...block.querySelectorAll("p")];
    // Innermost first, so a replaced outer <p> carries the already-converted children.
    for (const p of ps.reverse()) {
      const d = document.createElement("div");
      for (const a of p.attributes) if (a.name === "dir") d.setAttribute(a.name, a.value);
      d.append(...p.childNodes);
      if (!d.childNodes.length) d.append(document.createElement("br"));
      p.replaceWith(d);
      changed = true;
    }
  }
  return changed;
}

/** The size step at the caret: the nearest <font size> around it in the editor. */
export function sizeAt(root: HTMLElement): number {
  const s = window.getSelection();
  const n = s && s.rangeCount ? s.getRangeAt(0).startContainer : null;
  const el = n ? (n instanceof Element ? n : n.parentElement) : null;
  const f = el && root.contains(el) ? el.closest("font[size]") : null;
  if (!f || !root.contains(f)) return 0;
  const v = Number.parseInt(f.getAttribute("size") ?? "", 10);
  return Number.isFinite(v) ? v : 0;
}

/** Unwrap the "normal size" markers (`<font size="3">`) in the user's own text, keeping the
 *  selection where it was. The signature and the quoted mail are never touched: an older mail's
 *  own <font size="3"> in the quote stays as it was sent. */
export function unwrapNormalMarks(root: HTMLElement): boolean {
  const marks = ownBlocks(root).flatMap((b) => [
    ...(b.matches(`font[size="${NORMAL_MARK}"]`) ? [b as HTMLElement] : []),
    ...b.querySelectorAll<HTMLElement>(`font[size="${NORMAL_MARK}"]`),
  ]);
  if (!marks.length) return false;
  const s = window.getSelection();
  const r = s && s.rangeCount ? s.getRangeAt(0) : null;
  let [sc, so, ec, eo] = r ? [r.startContainer, r.startOffset, r.endContainer, r.endOffset] : [null, 0, null, 0];
  for (const f of marks) {
    const parent = f.parentNode;
    if (!parent) continue;
    const idx = [...parent.childNodes].indexOf(f);
    if (sc === f) [sc, so] = [parent, idx + so];
    if (ec === f) [ec, eo] = [parent, idx + eo];
    f.removeAttribute("size");
    // A <font> that also carried a face / colour stays, without the size.
    if (!f.attributes.length) f.replaceWith(...f.childNodes);
  }
  if (s && sc && ec && root.contains(sc) && root.contains(ec)) s.setBaseAndExtent(sc, so, ec, eo);
  return true;
}
