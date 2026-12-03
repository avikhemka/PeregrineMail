// "Change signature…" (⌥⌘S): replace the signature of this one email in the editor, in place.
//
// Only the inside of the <div data-peregrine-signature> wrapper changes, as one editing
// command (execCommand insertHTML / delete over the wrapper's contents), so ⌘Z puts the old
// signature back and the user's text, caret and the quoted mail are never touched. Measured
// in Chromium and WebKit: replacing the wrapper itself, or inserting a new block, makes the
// browser merge it into the neighbouring quote; replacing its contents does not.
// "No signature" removes the whole wrapper (also one undoable command). With no wrapper (an
// identity without a signature, or after "No signature"), an empty one is placed where
// `applySignature` would put it (before the quote, else at the end) and filled the same way.
// Without execCommand (jsdom) the DOM is edited directly.

import { resolveHosted, toDisplay } from "./hostedImages";

const WRAPPER = "div[data-peregrine-signature]";
const QUOTE = "[data-peregrine-quote], .gmail_quote, #divRplyFwdMsg, .moz-cite-prefix, blockquote";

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

/** Replace the signature in `editor` with `html` ("" = no signature) for `email`. Returns
 *  whether the editor changed. Leaves the selection at `keep` (the user's caret, taken
 *  before a picker took focus), or where it was. */
export function swapSignature(editor: HTMLElement, email: string, html: string, keep?: Range | null): boolean {
  const saved = keep === undefined ? editorSelection(editor) : keep;
  let wrapper = editor.querySelector<HTMLElement>(WRAPPER);
  // Every other wrapper (a pasted duplicate) goes, like applySignature does.
  editor.querySelectorAll<HTMLElement>(WRAPPER).forEach((w) => w !== wrapper && w.remove());
  const shown = toDisplay(html);
  if (!wrapper && !html) return false;
  if (wrapper && wrapper.innerHTML === shown) return false;
  editor.focus({ preventScroll: true });
  let done = false;
  if (!html && wrapper) {
    const r = document.createRange();
    r.selectNode(wrapper);
    select(r);
    done = canExec() && document.execCommand("delete") && !editor.contains(wrapper);
    if (!done) wrapper.remove();
  } else {
    if (!wrapper) {
      wrapper = document.createElement("div");
      wrapper.setAttribute("data-peregrine-signature", email);
      wrapper.innerHTML = "<p><br></p>";
      const quote = [...editor.children].find((c) => c.matches(QUOTE) || c.querySelector(QUOTE));
      editor.insertBefore(wrapper, quote ?? null);
    }
    const r = document.createRange();
    r.selectNodeContents(wrapper);
    select(r);
    done = canExec() && document.execCommand("insertHTML", false, shown) && editor.contains(wrapper);
    if (!done) wrapper.innerHTML = shown;
    resolveHosted(wrapper);
  }
  if (saved) select(saved);
  else window.getSelection()?.removeAllRanges();
  return true;
}
