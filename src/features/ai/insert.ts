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
 * Plain model text → paragraphs (single newline = <br>). The composer's
 * paragraphs have no margins (a blank line is an empty `<p><br></p>`, as when
 * typing ↵ twice), so a blank line between paragraphs becomes one too.
 */
export const PARA_GAP = "<p><br></p>";
export function textToParagraphs(text: string): string {
  const t = text.replace(/\r\n?/g, "\n").replace(/^\n+/, "");
  if (!t) return "";
  return t
    .split(/\n{2,}/)
    .map((p) => `<p>${escapeHtml(p).replace(/\n/g, "<br>") || "<br>"}</p>`)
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
 * marker the composer turns into the caret position and removes. `region` (AI bar v3) wraps it
 * in the session's region wrapper instead (`live` adds the streaming look to it).
 */
export function composeBody(split: Split, text: string, opts: { live?: boolean; endMarker?: boolean; region?: string } = {}): string {
  const gen = renderGenerated(split.mode, text);
  const end = opts.endMarker ? markerHtml("end") : "";
  if (opts.region !== undefined) return split.before + regionWrap(opts.region, split.mode === "inline" ? "inline" : "block", gen, opts.live ? "live" : "result") + split.after;
  if (opts.live) {
    const tag = split.mode === "inline" ? "span" : "div";
    return `${split.before}<${tag} class="pg-ai-live">${gen}${end}</${tag}>${split.after}`;
  }
  if (split.mode !== "inline" && end) {
    // Put the caret at the end of the last generated paragraph.
    const i = gen.lastIndexOf("</p>");
    return split.before + (i >= 0 ? gen.slice(0, i) + end + gen.slice(i) : gen + end) + split.after;
  }
  return split.before + gen + end + split.after;
}

/** Remove any leftover live wrappers, AI regions and markers (what autosave must never store),
 *  and put proxied signature images back to their hosted URL (some callers read the DOM directly). */
export function cleanBody(html: string): string {
  const s = strip(toStored(html), "a", "b", "end");
  return s.includes("pg-ai-") ? unwrapTags(s, (open) => /\bdata-pg-ai-region=|\bclass="pg-ai-live"/.test(open)) : s;
}

// ── AI bar v3: the session's region in the body ─────────────────────────────────────────
//
// What an AI bar session owns is wrapped in `<span|div data-pg-ai-region="{sid}">`. Each round
// rewrites the wrapper's content only, so edits elsewhere in the body (and the signature and
// quoted history) are never touched. WebKit clones the span when a paragraph is split inside
// it, so the region is everything from the first wrapper of the session to the last.

export const REGION_ATTR = "data-pg-ai-region";
export type RegionMode = "inline" | "block";
export type RegionLook = "pending" | "live" | "result";

export function regionOpenTag(sid: string, mode: RegionMode, look: RegionLook): string {
  const cls = look === "result" ? "pg-ai-region" : `pg-ai-region pg-ai-region--${look}`;
  return `<${mode === "inline" ? "span" : "div"} ${REGION_ATTR}="${sid}" class="${cls}">`;
}

export function regionWrap(sid: string, mode: RegionMode, inner: string, look: RegionLook = "result"): string {
  return `${regionOpenTag(sid, mode, look)}${inner}</${mode === "inline" ? "span" : "div"}>`;
}

const TAG = /<!--[\s\S]*?-->|<(\/?)([a-zA-Z][\w-]*)\b[^>]*?(\/?)>/g;
const VOID = new Set(["br", "img", "hr", "input", "meta", "link", "wbr", "col", "area", "base", "source", "track", "embed", "param"]);

/** Remove every element whose open tag matches `drop` (its content stays), with its closing tag.
 *  String-only: the HTML is the browser's own serialisation, so tags are balanced. */
export function unwrapTags(html: string, drop: (openTag: string) => boolean): string {
  const stack: boolean[] = [];
  let out = "";
  let last = 0;
  TAG.lastIndex = 0;
  for (let m = TAG.exec(html); m; m = TAG.exec(html)) {
    if (!m[2]) continue; // comment
    const name = m[2].toLowerCase();
    if (VOID.has(name) || m[3]) continue;
    let gone = false;
    if (!m[1]) {
      gone = drop(m[0]);
      stack.push(gone);
    } else gone = stack.pop() ?? false;
    if (gone) {
      out += html.slice(last, m.index);
      last = m.index + m[0].length;
    }
  }
  return out + html.slice(last);
}

export interface RegionPlan {
  /** Body HTML before the first wrapper of the session. */
  before: string;
  /** What the region holds now, without its wrappers. */
  inner: string;
  /** Body HTML after the last wrapper. */
  after: string;
  mode: RegionMode;
}

/** Split the body around session `sid`'s region (null when the region is gone). */
export function planRegion(html: string, sid: string): RegionPlan | null {
  const attr = `${REGION_ATTR}="${sid}"`;
  const stack: { name: string; mine: boolean; at: number }[] = [];
  let first: { start: number; end: number; name: string } | null = null;
  let lastEnd = -1;
  TAG.lastIndex = 0;
  for (let m = TAG.exec(html); m; m = TAG.exec(html)) {
    if (!m[2]) continue;
    const name = m[2].toLowerCase();
    if (VOID.has(name) || m[3]) continue;
    if (!m[1]) {
      const mine = m[0].includes(attr);
      if (mine && !first) first = { start: m.index, end: m.index + m[0].length, name };
      stack.push({ name, mine, at: m.index });
    } else {
      const open = stack.pop();
      if (open?.mine) lastEnd = m.index + m[0].length;
    }
  }
  if (!first || lastEnd < first.end) return null;
  const middle = html.slice(first.start, lastEnd);
  return {
    before: html.slice(0, first.start),
    inner: unwrapTags(middle, (t) => t.includes(attr)),
    after: html.slice(lastEnd),
    mode: first.name === "span" ? "inline" : "block",
  };
}

/** The body with the region holding `inner` (wrapped with `look`), or unwrapped (`look` null). */
export function withRegion(p: RegionPlan, sid: string, inner: string, look: RegionLook | null): string {
  return p.before + (look ? regionWrap(sid, p.mode, inner, look) : inner) + p.after;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/** Body HTML → the plain text the model sees: paragraphs and <br> become line breaks, an empty
 *  paragraph (`<p><br></p>`) a blank line, the rest of the markup goes. The inverse of
 *  `textToParagraphs` for the composer's own markup. */
export function htmlToText(html: string): string {
  return html
    .replace(/<br\b[^>]*>\s*(<\/(p|div|li|h[1-6]|blockquote)>)/gi, "$1")
    .replace(/<br\b[^>]*>/gi, "\n")
    .replace(/<\/(p|div|li|h[1-6]|blockquote|tr|pre)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
      if (e[0] === "#") {
        const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isFinite(n) ? String.fromCodePoint(n) : m;
      }
      return ENTITIES[e.toLowerCase()] ?? m;
    })
    .replace(/\u00a0/g, " ")
    .replace(/\n+$/, "");
}

/** Markup in an edited region that the plain-text round trip simplifies (links, emphasis,
 *  lists, tables, images): the bar warns before sending. */
export function hasFormatting(html: string): boolean {
  return /<(a|b|strong|i|em|u|ul|ol|table|img)\b/i.test(html);
}

/** Same text, ignoring whitespace differences: "No changes" rather than a round. */
export function sameText(a: string, b: string): boolean {
  const n = (s: string) => s.replace(/\s+/g, " ").trim();
  return n(a) === n(b);
}

export function wordCount(text: string): number {
  return (text.trim().match(/\S+/g) ?? []).length;
}
