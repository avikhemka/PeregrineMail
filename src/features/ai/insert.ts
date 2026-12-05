// Streaming insertion for Draft with AI (AI-2) and Edit selection (AI-3).
//
// String-based so it runs (and is tested) without a DOM. The composer drops
// zero-width marker spans at the caret / around the selection, reads the
// body's innerHTML once, removes the markers again, and hands the HTML here.
// Every streamed chunk is then rendered as `before + generated + after`, so the
// signature block and the quoted text (both in `after`, or untouched in
// `before`) are never parsed or rewritten, only carried along verbatim.

import { tailStart } from "../composer/bodyFormat";
import { stripFormatMarkers } from "../composer/format";
import { toStored } from "../composer/hostedImages";

/** Serialised form of the marker element the composer inserts (`markerHtml("a")`). */
export const markerHtml = (name: "a" | "b" | "end") => `<span data-pg-ai-mark="${name}"></span>`;

// Where the user's own text ends (the signature / quoted history): one definition, shared with
// the editor and body_format.rs's rules.
export { tailStart };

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
    // Put the caret at the end of the last generated line.
    const i = gen.lastIndexOf("</div>");
    return split.before + (i >= 0 ? gen.slice(0, i) + end + gen.slice(i) : gen + end) + split.after;
  }
  return split.before + gen + end + split.after;
}

/** Remove any leftover live wrappers, AI regions and markers, and the formatting markers a size
 *  or colour step leaves for a moment (format.ts), which autosave and send must never store; and
 *  put proxied signature images back to their hosted URL (some callers read the DOM directly). */
export function cleanBody(html: string): string {
  const s = stripFormatMarkers(strip(toStored(dropChipGhost(html)), "a", "b", "end"));
  return dropEmptyInline(s.includes("pg-ai-") ? unwrapTags(s, (open) => /\bdata-pg-ai-region=|\bclass="pg-ai-live"/.test(open)) : s);
}

/** An answer chip's grey ghost line (the chip's gist, shown until the stream starts; chipDraft.ts):
 *  never saved or sent. It holds plain text only, so the first close tag ends it. */
export function dropChipGhost(html: string): string {
  return html.includes("data-pg-chip-ghost") ? html.replace(/<div\b[^>]*\bdata-pg-chip-ghost\b[^>]*>[^<]*<\/div>/g, "") : html;
}

const EMPTY_INLINE = /<(span|b|strong|i|em|u|s|font)\b(?![^>]*data-pg-ai-)[^>]*><\/\1>/gi;

/** The user's own text without inline elements that hold nothing (an AI round that rewrote all
 *  of a sized or bold run leaves `<span style="font-size: 16px"><b></b></span>` behind): they
 *  would only be sent. The signature and the quoted mail are never touched. */
export function dropEmptyInline(html: string): string {
  EMPTY_INLINE.lastIndex = 0;
  if (!EMPTY_INLINE.test(html)) return html;
  const at = tailStart(html);
  let own = html.slice(0, at);
  for (let prev = ""; prev !== own; ) {
    prev = own;
    own = own.replace(EMPTY_INLINE, "");
  }
  return own + html.slice(at);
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
  /** What the region holds now, without its wrappers. May be unbalanced (a selection across
   *  two lines, or across the edge of bold text): `a</div><div>b`. */
  inner: string;
  /** Body HTML after the last wrapper. */
  after: string;
  mode: RegionMode;
  /** The region exactly as it is in the body, from the first wrapper's open tag to the last
   *  wrapper's close tag (wrappers and the markup between them included). Rounds store this
   *  and put it back verbatim, so undo restores the structure byte for byte. Absent on plans
   *  made before the region exists (`selectionPlan` and friends). */
  middle?: string;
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
    middle,
  };
}

const tagName = (t: string) => (/^<\/?([a-zA-Z][\w-]*)/.exec(t)?.[1] ?? "").toLowerCase();

/** What an HTML fragment leaves open: the close tags it has without their open tags (in order)
 *  and the open tags it has without their close tags (outermost first). Both empty: balanced. */
export function imbalance(html: string): { closes: string[]; opens: string[] } {
  const closes: string[] = [];
  const opens: string[] = [];
  TAG.lastIndex = 0;
  for (let m = TAG.exec(html); m; m = TAG.exec(html)) {
    if (!m[2]) continue;
    const name = m[2].toLowerCase();
    if (VOID.has(name) || m[3]) continue;
    if (!m[1]) opens.push(m[0]);
    else if (opens.length) opens.pop();
    else closes.push(m[0]);
  }
  return { closes, opens };
}

const balanced = (i: { closes: string[]; opens: string[] }) => !i.closes.length && !i.opens.length;

/** `x</div><div>y`: dropping the boundary merges the two blocks and leaves the body balanced
 *  (each close pairs with the open that follows, innermost first). `x</b> y` is not. */
function mergeable(i: { closes: string[]; opens: string[] }): boolean {
  return i.closes.length === i.opens.length && i.closes.every((c, k) => tagName(c) === tagName(i.opens[i.opens.length - 1 - k]));
}

/**
 * The region's first markup, around `inner` (the selection, the own text, the caret). A
 * balanced `inner` gets one wrapper. An unbalanced one (a selection across paragraphs, or across
 * the edge of bold or a link) can't sit in one element: each text run gets its own span with
 * the session id, and an edge that is a tag gets an empty one, so the region (first wrapper to
 * last) covers exactly `inner`, markup included. Returns the wrapped HTML and the mode rounds use.
 */
export function wrapInitial(inner: string, sid: string, mode: RegionMode, look: RegionLook): { html: string; mode: RegionMode } {
  if (balanced(imbalance(inner))) return { html: regionWrap(sid, mode, inner, look), mode };
  const open = regionOpenTag(sid, "inline", look);
  let out = "";
  let last = 0;
  let wrappedFirst = false;
  let endsInText = false;
  const text = (t: string) => {
    if (!t) return;
    // Whitespace between blocks (a serialiser's newline) is not text a span may hold.
    if (!t.trim() && /\n/.test(t)) {
      out += t;
      endsInText = false;
      return;
    }
    if (!out) wrappedFirst = true;
    out += `${open}${t}</span>`;
    endsInText = true;
  };
  TAG.lastIndex = 0;
  for (let m = TAG.exec(inner); m; m = TAG.exec(inner)) {
    text(inner.slice(last, m.index));
    out += m[0];
    endsInText = false;
    last = m.index + m[0].length;
  }
  text(inner.slice(last));
  if (!wrappedFirst) out = `${open}</span>` + out;
  if (!endsInText) out += `${open}</span>`;
  return { html: out, mode: "inline" };
}

/**
 * The body with the region's content replaced by `gen` (generated HTML) in one wrapper. When
 * the region spans an unbalanced structure, the markup it held is handled so the body stays
 * valid and `before` / `after` stay byte for byte what they were (undo depends on it): a block
 * boundary (`</div><div>`) is merged away, like typing over a selection; any other markup is kept
 * after the text, closed by an empty wrapper so the region still covers it.
 */
export function replaceRegion(p: RegionPlan, sid: string, gen: string, look: RegionLook): string {
  const imb = imbalance(p.inner);
  if (balanced(imb)) return p.before + regionWrap(sid, p.mode, gen, look) + p.after;
  const w = regionWrap(sid, "inline", gen, look);
  if (mergeable(imb)) return p.before + w + p.after;
  return p.before + w + imb.closes.join("") + imb.opens.join("") + regionWrap(sid, "inline", "", look) + p.after;
}

/** Is the region one element around balanced content (a round can write into it in place)? */
export function simpleRegion(p: RegionPlan): boolean {
  return balanced(imbalance(p.inner));
}

/** `middle` with every wrapper of the session re-tagged with `look` (other attributes the
 *  browser added, and the dim class, go). */
export function relook(middle: string, sid: string, look: RegionLook): string {
  const re = new RegExp(`<(span|div)\\b[^>]*\\b${REGION_ATTR}="${sid}"[^>]*>`, "g");
  return middle.replace(re, (_m, tag: string) => regionOpenTag(sid, tag.toLowerCase() === "span" ? "inline" : "block", look));
}

/** The body with the region set back to a stored `middle` (wrapped with `look`), or with the
 *  session's wrappers removed (`look` null). */
export function regionBody(p: RegionPlan, sid: string, middle: string, look: RegionLook | null): string {
  if (look) return p.before + relook(middle, sid, look) + p.after;
  const attr = `${REGION_ATTR}="${sid}"`;
  return unwrapTags(p.before + middle + p.after, (t) => t.includes(attr));
}

/** Two stored regions are the same (look and browser-added attributes aside). */
export function sameRegion(a: string, b: string, sid: string): boolean {
  return relook(a, sid, "result") === relook(b, sid, "result");
}

/** The body with the region holding `inner` (wrapped with `look`), or unwrapped (`look` null). */
export function withRegion(p: RegionPlan, sid: string, inner: string, look: RegionLook | null): string {
  return p.before + (look ? regionWrap(sid, p.mode, inner, look) : inner) + p.after;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/** Body HTML → the plain text the model sees: paragraphs and <br> become line breaks, an empty
 *  line (`<div><br></div>`, or an older draft's `<p><br></p>`) a blank line, the rest of the markup goes. The inverse of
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
 *  lists, tables, images, a quote block, and the text size, colour and font the composer's
 *  Aa menu and ⌘⇧> / ⌘⇧< write as styled spans or WebKit's <font>): the bar warns before sending. */
export function hasFormatting(html: string): boolean {
  return /<(a|b|strong|i|em|u|s|ul|ol|table|img|blockquote|h[1-6])\b/i.test(html) || /<(span|font)\b[^>]*\b(style|size|color|face)\s*=/i.test(html);
}

/** A rewrite's text as the model returned it → as it goes into the body. The backend defuses a
 *  literal closing delimiter in the text it sends (`</text` → `<\u200b/text`, prompts.rs
 *  `defuse_close`); a model echoing it back gets the original characters again. */
export function fromModel(text: string): string {
  return text.includes("\u200b") ? text.replace(/<\u200b\//g, "</") : text;
}

/** Same text, ignoring whitespace differences: "No changes" rather than a round. */
export function sameText(a: string, b: string): boolean {
  const n = (s: string) => s.replace(/\s+/g, " ").trim();
  return n(a) === n(b);
}

export function wordCount(text: string): number {
  return (text.trim().match(/\S+/g) ?? []).length;
}
