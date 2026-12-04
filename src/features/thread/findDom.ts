// ⌘F in a conversation: indexing the DOM, highlighting matches and scrolling to one.
//
// Message bodies are script-less sandboxed frames (MailFrame.tsx): nothing can run inside them,
// and in WebKit no listener the parent adds to them runs either. The parent can still read and
// change their DOM (allow-same-origin), so it walks their text nodes from out here and paints
// the matches with the CSS Custom Highlight API in the frame's own registry
// (`frame.contentWindow.CSS.highlights`, a `Highlight` from the frame's realm, styled by
// `::highlight(pg-find)` in the frame's base CSS). Highlights are ranges, not nodes: the message
// DOM is never touched, so nothing can leak into a reply's quote, a draft or the stored HTML,
// and closing the bar just empties the registries.

import { buildIndex, findAll, matchSpan, type Part, type TextIndex } from "./findText";

export const HL_ALL = "pg-find";
export const HL_CURRENT = "pg-find-current";

const SKIP = new Set(["STYLE", "SCRIPT", "HEAD", "TITLE", "TEMPLATE", "NOSCRIPT", "SVG", "svg", "IFRAME", "OBJECT"]);
const INLINE = new Set([
  "A", "ABBR", "B", "BDI", "BDO", "BIG", "CITE", "CODE", "DATA", "DEL", "DFN", "EM", "FONT", "I", "INS", "KBD", "LABEL", "MARK",
  "NOBR", "Q", "S", "SAMP", "SMALL", "SPAN", "STRIKE", "STRONG", "SUB", "SUP", "TIME", "TT", "U", "VAR", "WBR", "O:P",
]);
const HIDDEN_STYLE = /display\s*:\s*none|visibility\s*:\s*hidden|mso-hide\s*:\s*all|max-height\s*:\s*0(px)?\s*(;|!|$)|opacity\s*:\s*0(\.0*)?\s*(;|!|$)/i;

/** Hidden by the mail itself (a preheader, an Outlook-only block): never counted. */
function hiddenByMail(el: Element): boolean {
  if (el.hasAttribute("hidden")) return true;
  const st = el.getAttribute("style");
  return !!st && HIDDEN_STYLE.test(st);
}

/** Every visible text node under `root`, with block ids and whether it is in quoted text. */
export function textParts(root: Element): Part<Text>[] {
  const parts: Part<Text>[] = [];
  let block = 0;
  const walk = (el: Element, quoted: boolean) => {
    for (let n = el.firstChild; n; n = n.nextSibling) {
      if (n.nodeType === 3) {
        const t = n as Text;
        if (t.data) parts.push({ node: t, text: t.data, block, quoted });
      } else if (n.nodeType === 1) {
        const c = n as Element;
        const tag = c.tagName;
        if (SKIP.has(tag)) continue;
        if (tag === "BR") {
          block++;
          continue;
        }
        if (hiddenByMail(c)) continue;
        const inline = INLINE.has(tag);
        if (!inline) block++;
        walk(c, quoted || c.classList.contains("pg-quoted"));
        if (!inline) block++;
      }
    }
  };
  walk(root, root.classList?.contains("pg-quoted") ?? false);
  return parts;
}

// ── sources: one per message, in conversation order ──────────────────────

export interface Source {
  mid: string;
  /** live: the DOM on screen (a loaded frame, or the translated text); virtual: the stored
   *  body (or snippet) of a collapsed message, or of one whose frame hasn't loaded yet. */
  kind: "live" | "virtual";
  index: TextIndex<Text | null>;
  /** live only: the document the ranges are in, and the window whose registry paints them. */
  doc?: Document;
  win?: Window;
  frame?: HTMLIFrameElement;
  li?: Element | null;
}

export interface Match {
  mid: string;
  /** Ordinal within its message: survives a collapsed message being expanded (virtual → live). */
  ord: number;
  src: Source;
  s: number;
  e: number;
  quoted: boolean;
}

const frameIndexes = new WeakMap<Element, TextIndex<Text>>();
const storedIndexes = new Map<string, TextIndex<Text | null>>();

function frameIndex(root: Element): TextIndex<Text> {
  let idx = frameIndexes.get(root);
  if (!idx) {
    idx = buildIndex(textParts(root));
    frameIndexes.set(root, idx);
  }
  return idx;
}

/** The stored HTML of a message not on screen, parsed inert (no images load, nothing runs). */
function storedIndex(html: string | null, snippet: string): TextIndex<Text | null> {
  const key = html ?? `\u0000${snippet}`;
  let idx = storedIndexes.get(key);
  if (!idx) {
    if (html === null || typeof DOMParser === "undefined") idx = buildIndex<Text | null>([{ node: null, text: snippet, block: 0 }]);
    else {
      const doc = new DOMParser().parseFromString(`<div id="pg-root">${html}</div>`, "text/html");
      idx = buildIndex<Text | null>(textParts(doc.getElementById("pg-root") ?? doc.body));
    }
    if (storedIndexes.size > 200) storedIndexes.delete(storedIndexes.keys().next().value as string);
    storedIndexes.set(key, idx);
  }
  return idx;
}

export interface FindMessage {
  id: string;
  bodyHtml: string | null;
  snippet: string;
}

const esc = (s: string) => (typeof CSS !== "undefined" && CSS.escape ? CSS.escape(s) : s.replace(/["\\]/g, "\\$&"));

/** One source per message, in order: what is on screen where it is loaded, else the stored body. */
export function collectSources(container: Element, messages: readonly FindMessage[]): Source[] {
  const out: Source[] = [];
  for (const m of messages) {
    const li = container.querySelector(`li[data-mid="${esc(m.id)}"]`);
    if (li?.classList.contains("msg--open")) {
      const tr = li.querySelector<HTMLElement>(".msg-body .ai-tr-body");
      if (tr) {
        // A translation on screen: search what is visible (small, plain paragraphs: not cached,
        // it may still be streaming).
        out.push({ mid: m.id, kind: "live", index: buildIndex(textParts(tr)), doc: tr.ownerDocument, win: tr.ownerDocument.defaultView ?? undefined, li });
        continue;
      }
      const frame = li.querySelector<HTMLIFrameElement>(".msg-body iframe");
      let root: Element | null = null;
      try {
        root = frame?.contentDocument?.getElementById("pg-root") ?? null;
      } catch {
        root = null;
      }
      if (frame && root) {
        out.push({ mid: m.id, kind: "live", index: frameIndex(root), doc: root.ownerDocument, win: frame.contentWindow ?? undefined, frame, li });
        continue;
      }
    }
    out.push({ mid: m.id, kind: "virtual", index: storedIndex(m.bodyHtml, m.snippet), li });
  }
  return out;
}

export function search(sources: readonly Source[], needle: string): Match[] {
  const out: Match[] = [];
  if (!needle) return out;
  for (const src of sources) {
    let ord = 0;
    for (const s of findAll(src.index.text, needle)) {
      const e = s + needle.length;
      const span = matchSpan(src.index, s, e);
      out.push({ mid: src.mid, ord: ord++, src, s, e, quoted: !!span?.quoted });
    }
  }
  return out;
}

/** A DOM range for a live match (null for a virtual one). */
export function rangeOf(m: Match): Range | null {
  if (m.src.kind !== "live" || !m.src.doc) return null;
  const span = matchSpan(m.src.index, m.s, m.e);
  if (!span || !span.startNode || !span.endNode) return null;
  try {
    const r = m.src.doc.createRange();
    r.setStart(span.startNode, span.start);
    r.setEnd(span.endNode, Math.min(span.end, span.endNode.data.length));
    return r;
  } catch {
    return null;
  }
}

/** True when a quoted-text match sits in a quote that is still folded away. */
export function quoteFolded(m: Match): boolean {
  if (!m.quoted) return false;
  const t = m.src.li?.querySelector(".quoted-toggle");
  return !!t && t.getAttribute("aria-expanded") !== "true";
}

/** On screen now: live and not inside folded quoted text. */
export const visibleNow = (m: Match) => m.src.kind === "live" && !quoteFolded(m);

// ── highlights ─────────────────────────────────────────────────────────

type HLWindow = Window & { CSS?: { highlights?: HighlightRegistry }; Highlight?: typeof Highlight };
/** Registries painted last time, cleared before the next paint and on close. */
const painted = new Set<HighlightRegistry>();

export function highlightSupported(): boolean {
  return typeof window !== "undefined" && !!(window as HLWindow).CSS?.highlights && typeof (window as HLWindow).Highlight === "function";
}

/** Most ranges painted at once (around the current match): a one-letter query in a long thread
 *  must not build tens of thousands of ranges per keystroke. The count stays exact. */
export const MAX_PAINTED = 1500;

export function paintHighlights(matches: readonly Match[], cur: number): void {
  clearHighlights();
  if (!matches.length) return;
  const lo = Math.max(0, Math.min(cur - MAX_PAINTED / 2, matches.length - MAX_PAINTED));
  const hi = Math.min(matches.length, lo + MAX_PAINTED);
  const byWin = new Map<HLWindow, { all: Range[]; cur: Range[] }>();
  for (let i = lo; i < hi; i++) {
    const m = matches[i];
    const w = m.src.win as HLWindow | undefined;
    if (!w) continue;
    const r = rangeOf(m);
    if (!r) continue;
    let g = byWin.get(w);
    if (!g) byWin.set(w, (g = { all: [], cur: [] }));
    (i === cur ? g.cur : g.all).push(r);
  }
  for (const [w, g] of byWin) {
    let reg: HighlightRegistry | undefined;
    let H: typeof Highlight | undefined;
    try {
      reg = w.CSS?.highlights;
      H = w.Highlight;
    } catch {
      continue;
    }
    if (!reg || typeof H !== "function") continue;
    reg.set(HL_ALL, new H(...g.all));
    const c = new H(...g.cur);
    c.priority = 1;
    reg.set(HL_CURRENT, c);
    painted.add(reg);
  }
}

export function clearHighlights(): void {
  for (const reg of painted) {
    try {
      reg.delete(HL_ALL);
      reg.delete(HL_CURRENT);
    } catch {
      /* frame gone */
    }
  }
  painted.clear();
}

/** How many ranges are painted now, per highlight name (tests and the e2e probe). */
export function paintedCounts(): { all: number; current: number } {
  let all = 0;
  let current = 0;
  for (const reg of painted) {
    all += reg.get(HL_ALL)?.size ?? 0;
    current += reg.get(HL_CURRENT)?.size ?? 0;
  }
  return { all, current };
}

// ── scrolling ──────────────────────────────────────────────────────────

/** Scroll the conversation so the match is in view below the find bar (no-op when it already
 *  is). Frame-local rects are offset by the frame's own position. Returns false when the match
 *  has no box yet (folded quote, frame not laid out). */
export function scrollToMatch(scroller: HTMLElement, m: Match, topInset: number): boolean {
  const r = rangeOf(m);
  if (!r) return false;
  const rects = r.getClientRects();
  if (!rects.length) return false;
  const box = r.getBoundingClientRect();
  let top = box.top;
  let bottom = box.bottom;
  if (m.src.frame) {
    const fr = m.src.frame.getBoundingClientRect();
    top += fr.top;
    bottom += fr.top;
  }
  const sr = scroller.getBoundingClientRect();
  const viewTop = sr.top + topInset + 8;
  const viewBottom = sr.bottom - 24;
  if (top >= viewTop && bottom <= viewBottom) return true;
  // A third of the way down the space under the bar, as a browser's find does.
  scroller.scrollTop += top - (sr.top + topInset + (sr.height - topInset) / 3);
  return true;
}
