// "Change signature…" (⌥⌘S): replace the signature of this one email in the editor, in place.
//
// Only the inside of the <div data-peregrine-signature> wrapper ever changes, as one editing
// command (execCommand insertHTML / delete over the wrapper's contents), so ⌘Z puts the old
// signature back and the user's text, caret and the quoted mail are never touched. Measured
// in Chromium and WebKit: deleting or replacing the wrapper itself, or inserting a new block,
// makes the browser merge it with the neighbouring block (the quote's attribution line, a
// forward header, a paragraph below); changing only its contents does not.
//
// "No signature" therefore empties the wrapper (one undoable `delete`) and marks it EMPTY:
// hidden in the editor (composer.css) and left out of the stored body (`bodyHtml`). With no
// wrapper at all (an identity without a signature, a reopened draft), an empty one is placed
// where `applySignature` would put it (before the quote, else at the end) and filled the same
// way. When ⌘Z / redo leaves a wrapper empty, `afterHistory` hides it again and moves the caret
// back to the user's text. Without execCommand (jsdom) the DOM is edited directly.

import { resolveHosted, toDisplay } from "./hostedImages";

const WRAPPER = "div[data-peregrine-signature]";
const QUOTE = "[data-peregrine-quote], .gmail_quote, #divRplyFwdMsg, .moz-cite-prefix, blockquote";
/** On a wrapper left empty by "No signature" or by undo: hidden, never stored or sent. */
export const EMPTY = "data-peregrine-signature-empty";

const canExec = () => typeof document.execCommand === "function";

function select(range: Range) {
  const s = window.getSelection();
  s?.removeAllRanges();
  s?.addRange(range);
}

/** The selection in `editor`, if any (to hand back to `swapSignature`). */
export function editorSelection(editor: HTMLElement): Range | null {
  const sel = window.getSelection();
  return sel && sel.rangeCount && editor.contains(sel.getRangeAt(0).startContainer) ? sel.getRangeAt(0).cloneRange() : null;
}

/** No text and nothing visible (an emptied wrapper keeps a `<div><br></div>`). */
export function signatureIsEmpty(w: Element): boolean {
  return !(w.textContent ?? "").trim() && !w.querySelector("img, hr, table, svg");
}

/** A collapsed caret at the end of the user's text: the end of the block before the signature
 *  (before a trailing <br>), else before the signature / quote, else the end of the body. */
export function caretAtUserEnd(editor: HTMLElement): Range {
  const r = document.createRange();
  const anchor =
    editor.querySelector<HTMLElement>(WRAPPER) ?? [...editor.children].find((c) => c.matches(QUOTE) || c.querySelector(QUOTE)) ?? null;
  const prev = anchor ? anchor.previousElementSibling : editor.lastElementChild;
  if (prev && !prev.matches(WRAPPER) && !prev.matches(QUOTE)) {
    const last = prev.lastChild;
    if (last && last.nodeName === "BR") r.setStartBefore(last);
    else {
      r.selectNodeContents(prev);
      r.collapse(false);
    }
  } else if (anchor) r.setStartBefore(anchor);
  else {
    r.selectNodeContents(editor);
    r.collapse(false);
  }
  r.collapse(true);
  return r;
}

const hidden = (n: Node) => !!(n instanceof Element ? n : n.parentElement)?.closest(`[${EMPTY}]`);

/** Focus the editor with the caret at `keep` (if still in it), else at the end of the user's text. */
export function focusEditorAt(editor: HTMLElement, keep: Range | null): void {
  editor.focus({ preventScroll: true });
  if (keep && editor.contains(keep.startContainer) && !hidden(keep.startContainer)) select(keep);
  else if (!editorSelection(editor)) select(caretAtUserEnd(editor));
}

/** After an undo / redo (`input` with inputType history*): a signature left empty is hidden
 *  again and the caret, if it was put inside it, goes back to the user's text. Any wrapper
 *  with content shows. Cheap: one querySelector. */
export function syncSignature(editor: HTMLElement, history: boolean): void {
  const w = editor.querySelector<HTMLElement>(WRAPPER);
  if (!w) return;
  if (!signatureIsEmpty(w)) {
    if (w.hasAttribute(EMPTY)) w.removeAttribute(EMPTY);
    return;
  }
  if (!history || w.hasAttribute(EMPTY)) return;
  w.setAttribute(EMPTY, "");
  const sel = window.getSelection();
  if (sel && sel.rangeCount && w.contains(sel.getRangeAt(0).startContainer)) select(caretAtUserEnd(editor));
}

/** The editor's HTML without a hidden (emptied) signature wrapper. */
export function withoutEmptySignature(editor: HTMLElement): string {
  const html = editor.innerHTML;
  const w = editor.querySelector<HTMLElement>(`${WRAPPER}[${EMPTY}]`);
  if (!w) return html;
  if (!signatureIsEmpty(w)) {
    w.removeAttribute(EMPTY);
    return editor.innerHTML;
  }
  const outer = w.outerHTML;
  const at = html.indexOf(outer);
  return at < 0 ? html : html.slice(0, at) + html.slice(at + outer.length);
}

/** Replace the signature in `editor` with `html` ("" = no signature) for `email`. Returns
 *  whether the editor changed. Leaves the selection at `keep` (the user's caret, taken
 *  before a picker took focus), or where it was, or at the end of the user's text. */
export function swapSignature(editor: HTMLElement, email: string, html: string, keep?: Range | null): boolean {
  const saved = keep === undefined ? editorSelection(editor) : keep;
  let wrapper = editor.querySelector<HTMLElement>(WRAPPER);
  // Every other wrapper (a pasted duplicate) goes, like applySignature does.
  editor.querySelectorAll<HTMLElement>(WRAPPER).forEach((w) => w !== wrapper && w.remove());
  const shown = toDisplay(html);
  const empty = !wrapper || signatureIsEmpty(wrapper);
  if (!html && empty) {
    if (wrapper && !wrapper.hasAttribute(EMPTY)) wrapper.setAttribute(EMPTY, "");
    return false;
  }
  if (wrapper && wrapper.innerHTML === shown) return false;
  editor.focus({ preventScroll: true });
  if (!wrapper) {
    wrapper = document.createElement("div");
    wrapper.setAttribute("data-peregrine-signature", email);
    wrapper.innerHTML = "<div><br></div>";
    const quote = [...editor.children].find((c) => c.matches(QUOTE) || c.querySelector(QUOTE));
    editor.insertBefore(wrapper, quote ?? null);
  }
  // A hidden wrapper can't hold a selection: show it for the edit.
  wrapper.removeAttribute(EMPTY);
  const r = document.createRange();
  r.selectNodeContents(wrapper);
  select(r);
  if (!html) {
    const done = canExec() && document.execCommand("delete") && editor.contains(wrapper);
    if (!done) wrapper.innerHTML = "<div><br></div>";
    wrapper.setAttribute(EMPTY, "");
  } else {
    const done = canExec() && document.execCommand("insertHTML", false, shown) && editor.contains(wrapper);
    if (!done) wrapper.innerHTML = shown;
    resolveHosted(wrapper);
  }
  if (saved && editor.contains(saved.startContainer) && !wrapper.contains(saved.startContainer)) select(saved);
  else select(caretAtUserEnd(editor));
  return true;
}

const print = (root: ParentNode & Node) => `${(root.textContent ?? "").replace(/\s+/g, " ").trim()}|${root.querySelectorAll("img").length}`;

/** Which saved signature is in the email now, from the body itself (so it is right after ⌘Z
 *  and in a reopened draft): null = none; undefined = not one of `library` (or not loaded).
 *  Compared by text and image count (the editor rewrites markup); among equal entries the
 *  ids in `prefer` (the last pick, the identity's default) win. */
export function signatureInEditor(editor: HTMLElement, library: readonly { id: string; html: string }[] | null, prefer: readonly (string | null | undefined)[]): string | null | undefined {
  const w = editor.querySelector<HTMLElement>(WRAPPER);
  if (!w || signatureIsEmpty(w)) return null;
  if (!library) return undefined;
  const want = print(w);
  const hits = library.filter((s) => {
    const t = document.createElement("template");
    t.innerHTML = toDisplay(s.html);
    return print(t.content) === want;
  });
  return (prefer.find((p) => p && hits.some((h) => h.id === p)) as string | undefined) ?? hits[0]?.id;
}
