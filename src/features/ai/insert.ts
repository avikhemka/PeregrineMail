// Streaming insertion for Draft with AI (AI-2) and Edit selection (AI-3).
//
// String-based so it runs (and is tested) without a DOM. The composer drops
// zero-width marker spans at the caret / around the selection, reads the
// body's innerHTML once, removes the markers again, and hands the HTML here.
// Every streamed chunk is then rendered as `before + generated + after`, so the
// signature block and the quoted text (both in `after`, or untouched in
// `before`) are never parsed or rewritten, only carried along verbatim.

import { toStored } from "../composer/hostedImages";

/** Serialised form of the marker element the composer inserts (`markerHtml("a")`). */
export const markerHtml = (name: "a" | "b" | "end") => `<span data-pg-ai-mark="${name}"></span>`;

// Same markers as signature.ts / model.ts: where the user's own text ends.
const TAIL_MARKERS = [
  /<div\b[^>]*\bdata-peregrine-signature\b/i,
  /<[a-z]+\b[^>]*\bdata-peregrine-quote\b/i,
  /<[a-z]+\b[^>]*\bclass="[^"]*\bgmail_quote\b/i,
  /<[a-z]+\b[^>]*\bid="divRplyFwdMsg"/i,
  /<[a-z]+\b[^>]*\bclass="[^"]*\bmoz-cite-prefix\b/i,
  /<blockquote\b[^>]*\btype="cite"/i,
];

/** Index where the signature / quoted history starts (end of the user's own text). */
export function tailStart(html: string): number {
  let best = html.length;
  for (const re of TAIL_MARKERS) {
    const m = html.match(re);
    if (m && m.index !== undefined && m.index < best) best = m.index;
  }
  return best;
}

export function hasText(html: string): boolean {
  if (/<img\b/i.test(html)) return true;
  return html.replace(/<[^>]+>/g, "").replace(/&nbsp;| /g, " ").trim().length > 0;
}

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Plain model text → inline HTML (inside the paragraph the caret is in). */
export function textToInline(text: string): string {
  return escapeHtml(text).replace(/\r\n?/g, "\n").replace(/\n/g, "<br>");
}

/**
 * Plain model text → lines (single newline = <br>). The composer's lines are
 * <div>s, never <p> (recipients' clients put margins on a bare <p>;
 * composer/bodyFormat.ts), and a blank line is an empty `<div><br></div>`, as
 * when typing ↵ twice, so a blank line between paragraphs becomes one too.
 */
export const PARA_GAP = "<div><br></div>";
export function textToParagraphs(text: string): string {
  const t = text.replace(/\r\n?/g, "\n").replace(/^\n+/, "");
  if (!t) return "";
  return t
    .split(/\n{2,}/)
    .map((p) => `<div>${escapeHtml(p).replace(/\n/g, "<br>") || "<br>"}</div>`)
    .join(PARA_GAP);
}

export type InsertMode = "replace" | "inline" | "block";

export interface Split {
  before: string;
  after: string;
  mode: InsertMode;
  /** Edit: the selected HTML being replaced. */
  selected?: string;
}

function strip(html: string, ...names: ("a" | "b" | "end")[]): string {
  let out = html;
  for (const n of names) out = out.split(markerHtml(n)).join("");
  return out;
}

/**
 * Draft (AI-2). `html` is the body with the caret marker "a" where the caret
 * was (or without it if the caret wasn't in the body).
 *  - no own text yet → "replace": the empty own region is dropped, the draft
 *    goes before the signature/quote.
 *  - caret in the own text → "inline" at the caret.
 *  - caret in the signature/quote, or nowhere → "block" just before the tail.
 */
export function planDraft(html: string): Split {
  const mark = markerHtml("a");
  const at = html.indexOf(mark);
  const clean = strip(html, "a");
  const tail = tailStart(clean);
  if (!hasText(clean.slice(0, tail))) return { before: "", after: clean.slice(tail), mode: "replace" };
  if (at >= 0 && at <= tail) return { before: clean.slice(0, at), after: clean.slice(at), mode: "inline" };
  return { before: clean.slice(0, tail), after: clean.slice(tail), mode: "block" };
}

/** Edit (AI-3). `html` has marker "a" at the selection start and "b" at its end. */
export function planEdit(html: string): Split | null {
  const a = html.indexOf(markerHtml("a"));
  const b = html.indexOf(markerHtml("b"));
  if (a < 0 || b < 0 || b < a) return null;
  return {
    before: html.slice(0, a),
    selected: html.slice(a + markerHtml("a").length, b),
    after: html.slice(b + markerHtml("b").length),
    mode: "inline",
  };
}

export function renderGenerated(mode: InsertMode, text: string): string {
  return mode === "inline" ? textToInline(text) : textToParagraphs(text);
}

/**
 * The body for `text` generated so far. `live` wraps the generated part so it
 * can be styled while streaming; the final body has no wrapper, only an "end"
 * marker the composer turns into the caret position and removes.
 */
export function composeBody(split: Split, text: string, opts: { live?: boolean; endMarker?: boolean } = {}): string {
  const gen = renderGenerated(split.mode, text);
  const end = opts.endMarker ? markerHtml("end") : "";
  if (opts.live) {
    const tag = split.mode === "inline" ? "span" : "div";
    return `${split.before}<${tag} class="pg-ai-live">${gen}${end}</${tag}>${split.after}`;
  }
  if (split.mode !== "inline" && end) {
    // Put the caret at the end of the last generated line.
    const i = gen.lastIndexOf("</div>");
    return split.before + (i >= 0 ? gen.slice(0, i) + end + gen.slice(i) : gen + end) + split.after;
  }
  return split.before + gen + end + split.after;
}

/** Remove any leftover live wrappers / markers (what autosave must never store), and put
 *  proxied signature images back to their hosted URL (some callers read the DOM directly). */
export function cleanBody(html: string): string {
  return unwrapLive(strip(toStored(html), "a", "b", "end"));
}

/** Drop the live wrappers, keeping their content. Balanced: the generated lines inside a
 *  `<div class="pg-ai-live">` are <div>s themselves. */
function unwrapLive(html: string): string {
  const open = /<(span|div) class="pg-ai-live">/;
  let out = html;
  for (let m = out.match(open); m && m.index !== undefined; m = out.match(open)) {
    const tag = m[1];
    const re = new RegExp(`<(/?)${tag}\\b[^>]*>`, "gi");
    re.lastIndex = m.index;
    let depth = 0;
    let end = -1;
    let close = -1;
    for (let t = re.exec(out); t; t = re.exec(out)) {
      depth += t[1] ? -1 : 1;
      if (depth === 0) {
        close = t.index;
        end = t.index + t[0].length;
        break;
      }
    }
    // Unbalanced (a cut-off body): drop the opening tag, so it is never stored.
    if (end < 0) out = out.slice(0, m.index) + out.slice(m.index + m[0].length);
    else out = out.slice(0, m.index) + out.slice(m.index + m[0].length, close) + out.slice(end);
  }
  return out;
}

export function wordCount(text: string): number {
  return (text.trim().match(/\S+/g) ?? []).length;
}
