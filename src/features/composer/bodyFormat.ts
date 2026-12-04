// The body's HTML in the editor, and the message font.
//
// Recipients' clients give an unstyled <p> about 1em of margin above and below (Gmail web,
// Apple Mail, Outlook), so a body made of bare <p> lines shows every Enter as a paragraph
// break and a blank line as a double gap, and with no font on the body each client picks its
// own (Arial 13px, Helvetica 12px, Times New Roman 12pt). So:
//   - The editor holds plain lines: top-level <div>s (`defaultParagraphSeparator` = div); a
//     blank line is <div><br></div>. Never <p>: paste, AI text, the quote toggle and drafts
//     opened again (`prepareForEdit`) all come in as <div> lines.
//   - When a send is handed to the engine, `src-tauri/src/compose/body_format.rs` wraps the
//     user's own text in <div data-pg-body style="font…"> (the font and size below, the ones
//     the editor shows), puts one empty line between it, the signature and the quote, and
//     gives lists and quotes inline margins. One place, so queued and scheduled sends saved
//     before this get it too, and nothing runs per keystroke.
//   - The signature goes out in a wrapper with the message font too (`data-pg-sigfont`), as
//     the editor shows it inheriting the body's font.
//   - A body that comes back with that wrapper (a sent message reopened as a draft, an older
//     draft) is unwrapped here, so the editor never holds it (select-all + delete can't
//     break it) and it is never applied twice.

export type BodyFontId = "arial" | "helvetica" | "system" | "verdana" | "georgia" | "mono";

/** Font choices (Settings → Sending → Message font). Every stack ends in a face that every
 *  recipient has. Mirrors `FONTS` in src-tauri/src/compose/body_format.rs. */
export const BODY_FONTS: { id: BodyFontId; label: string; stack: string }[] = [
  { id: "arial", label: "Arial", stack: "Arial, Helvetica, sans-serif" },
  { id: "helvetica", label: "Helvetica", stack: "Helvetica, Arial, sans-serif" },
  { id: "system", label: "System sans", stack: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif" },
  { id: "verdana", label: "Verdana", stack: "Verdana, Geneva, sans-serif" },
  { id: "georgia", label: "Georgia", stack: "Georgia, 'Times New Roman', serif" },
  { id: "mono", label: "Menlo", stack: "Menlo, Consolas, 'Courier New', monospace" },
];
export const BODY_SIZES = [12, 13, 14, 15, 16, 17, 18, 19, 20];
export const DEFAULT_BODY_FONT: BodyFont = { family: "arial", size: 14 };
/** Unitless, so a font-size span keeps its own proportion. Close to Gmail / Outlook lines. */
export const BODY_LINE_HEIGHT = "1.4";

export interface BodyFont {
  family: BodyFontId;
  size: number;
}

export function fontStack(id: string): string {
  return (BODY_FONTS.find((f) => f.id === id) ?? BODY_FONTS[0]).stack;
}

/** The wrapper's inline style: font, size and line height, never a colour (dark mode). */
export function bodyStyle(font: BodyFont): string {
  return `font-family:${fontStack(font.family)};font-size:${font.size}px;line-height:${BODY_LINE_HEIGHT}`;
}

// ── font size steps (⌘⇧> / ⌘⇧<) ───────────────────────────────────────

const SIZE_STEPS = [10, 12, 14, 16, 18, 20, 24, 28, 32, 36];

/** The next size up (dir 1) or down (-1) from `cur`; the body size is always one of the steps. */
export function stepSize(cur: number, dir: 1 | -1, base: number): number {
  const steps = [...new Set([...SIZE_STEPS, base])].sort((a, b) => a - b);
  if (dir > 0) return steps.find((s) => s > cur + 0.5) ?? steps[steps.length - 1];
  return [...steps].reverse().find((s) => s < cur - 0.5) ?? steps[0];
}

// ── a stored body → the editor ──────────────────────────────────────────
// String-based (like signature.ts) so it runs, and is tested, without a DOM; the same
// markers and rules as body_format.rs.

/** Where the signature / quoted mail starts (the end of the user's own text). */
const TAIL_MARKERS = [
  /<div\b[^>]*\bdata-peregrine-signature\b/i,
  /<[a-z]+\b[^>]*\bdata-peregrine-quote\b/i,
  /<[a-z]+\b[^>]*\bclass="[^"]*\bgmail_quote\b/i,
  /<[a-z]+\b[^>]*\bid="divRplyFwdMsg"/i,
  /<[a-z]+\b[^>]*\bclass="[^"]*\bmoz-cite-prefix\b/i,
  /<blockquote\b[^>]*\btype="?cite/i,
];
const STARTS_WITH_TAIL = new RegExp(`^\\s*(${TAIL_MARKERS.map((r) => r.source).join("|")})`, "i");
/** body_format.rs's wrappers: the user's text, and the signature in the message font. */
const BODY_OPEN = /<div\b[^>]*\bdata-pg-(?:body|sigfont)\b[^>]*>/i;
const GAP = /<div\b[^>]*\bdata-pg-gap\b[^>]*>\s*(<br\s*\/?>)?\s*<\/div>/gi;

export function tailStart(html: string): number {
  let best = html.length;
  for (const re of TAIL_MARKERS) {
    const m = html.match(re);
    if (m && m.index !== undefined && m.index < best) best = m.index;
  }
  return best;
}

/** End index (exclusive) of the <div> opened at `start`, or -1 if unbalanced. */
function divEnd(html: string, start: number): number {
  const re = /<(\/?)div\b[^>]*>/gi;
  re.lastIndex = start;
  let depth = 0;
  for (let m = re.exec(html); m; m = re.exec(html)) {
    depth += m[1] ? -1 : 1;
    if (depth === 0) return m.index + m[0].length;
  }
  return -1;
}

/** The user's own lines as the editor keeps them: <p> → <div> (keeping `dir`), an empty
 *  line one line high. */
export function ownLines(own: string): string {
  return own
    .replace(/<p(\s[^>]*)?>/gi, (_, attrs: string | undefined) => {
      const dir = attrs?.match(/\sdir="(ltr|rtl|auto)"/i);
      return dir ? `<div${dir[0]}>` : "<div>";
    })
    .replace(/<\/p\s*>/gi, "</div>")
    .replace(/<div>(\s|&nbsp;)*<\/div>/gi, "<div><br></div>");
}

/**
 * A stored body (a reopened draft, a sent message edited again, the backend's reply /
 * forward template) → the editor's form: body_format.rs's wrapper and gaps removed, <p>
 * lines in the user's own text turned into <div> lines, and an empty first line when the
 * body starts with the signature or the quote (so there is somewhere to type). Cheap when
 * there is nothing to do; the signature and the quote are never changed.
 */
export function prepareForEdit(html: string): string {
  if (!/<p[\s>]|data-pg-(body|gap|sigfont)/i.test(html) && !STARTS_WITH_TAIL.test(html)) return html;
  let s = html.replace(GAP, "");
  for (let m = s.match(BODY_OPEN); m && m.index !== undefined; m = s.match(BODY_OPEN)) {
    const end = divEnd(s, m.index);
    if (end < 0) {
      s = s.slice(0, m.index) + s.slice(m.index + m[0].length); // unbalanced: drop the tag
      continue;
    }
    s = s.slice(0, m.index) + s.slice(m.index + m[0].length, end - "</div>".length) + s.slice(end);
  }
  const at = tailStart(s);
  s = ownLines(s.slice(0, at)) + s.slice(at);
  if (!s.trim() || STARTS_WITH_TAIL.test(s)) s = `<div><br></div>${s.trimStart()}`;
  return s;
}

// ── paste ────────────────────────────────────────────────────────────────

const PASTE_KEEP = new Set([
  "A", "B", "STRONG", "I", "EM", "U", "S", "P", "DIV", "BR", "SPAN", "UL", "OL", "LI", "BLOCKQUOTE",
  "H1", "H2", "H3", "H4", "H5", "H6", "PRE", "CODE", "IMG", "TABLE", "TBODY", "THEAD", "TR", "TD", "TH", "HR", "SUB", "SUP",
]);
const PASTE_DROP = new Set(["SCRIPT", "STYLE", "META", "LINK", "TITLE", "IFRAME", "OBJECT", "EMBED", "TEMPLATE", "SVG", "MATH", "FORM", "INPUT", "BUTTON", "SELECT", "TEXTAREA"]);

/** <p> → <div> line (an empty one keeps a <br> so it stays one line high). */
function paragraphToDiv(p: Element): Element {
  const d = p.ownerDocument.createElement("div");
  const dir = p.getAttribute("dir");
  if (dir) d.setAttribute("dir", dir);
  d.append(...p.childNodes);
  if (!d.textContent?.replace(/[\s\u00a0\u200b]/g, "") && !d.querySelector("img, br, hr, table")) d.replaceChildren(p.ownerDocument.createElement("br"));
  p.replaceWith(d);
  return d;
}

const BLOCKS = new Set(["P", "DIV", "UL", "OL", "BLOCKQUOTE", "TABLE", "PRE", "H1", "H2", "H3", "H4", "H5", "H6"]);
/** A CSS length that is zero (`0`, `0pt`, Word's `.0001pt`); `auto` or a bad value is not. */
const isZero = (v: string) => Math.abs(parseFloat(v)) < 0.01;

/** Word / Outlook style sheets: whether `p.MsoNormal` has no space after it (Outlook: margin 0;
 *  Word: 8pt after). */
function msoNormalZero(css: string): boolean {
  const rule = /p\.MsoNormal[^{]*\{([^}]*)\}/i.exec(css)?.[1];
  if (!rule) return false;
  const bottom = /margin-bottom\s*:\s*([^;]+)/i.exec(rule)?.[1];
  if (bottom) return isZero(bottom);
  const all = /margin\s*:\s*([^;]+)/i.exec(rule)?.[1]?.trim().split(/\s+/);
  return !!all && isZero(all[all.length >= 3 ? 2 : 0]);
}

/**
 * Whether a pasted paragraph showed space after it where it came from: a browser-default <p>
 * (web pages, ChatGPT) or one with a margin (Word's 8pt after, Docs' paragraph spacing) does;
 * Docs' and Outlook's margin-0 paragraphs, which carry their own empty lines, do not. Only
 * between two lines with text: an empty paragraph next to it already is the gap. Nor anywhere in
 * a paste written one paragraph per line with empty paragraphs as its blank lines (Outlook,
 * Peregrine drafts before 0.2.9: `lineStyle`, the same rule as the reader's `pg-line`).
 */
function paragraphGap(p: HTMLElement, msoZero: boolean, lineStyle: boolean): boolean {
  if (lineStyle || p.parentElement?.closest("li, td, th")) return false;
  let next = p.nextSibling;
  while (next && next.nodeType === Node.TEXT_NODE && !next.textContent?.trim()) next = next.nextSibling;
  if (!(next instanceof HTMLElement) || !BLOCKS.has(next.tagName)) return false;
  const blank = (el: Element) => !el.textContent?.replace(/[\s\u00a0\u200b]/g, "") && !el.querySelector("img, hr, table");
  if (blank(p) || blank(next)) return false;
  const top = p.style.marginTop;
  const bottom = p.style.marginBottom;
  if (!top && !bottom) return !(p.classList.contains("MsoNormal") && msoZero);
  return !isZero(bottom || "1em") || !isZero(top || "1em");
}

/** Bold / italic / underline a pasted element shows through its inline style (Google Docs,
 *  Word and web pages style spans instead of using <b> / <i> / <u>). */
function styleMarks(el: HTMLElement): { b: boolean | null; i: boolean; u: boolean } {
  const w = el.style.fontWeight;
  const b = !w ? null : w === "bold" || w === "bolder" || Number(w) >= 600 ? true : w === "normal" || Number(w) <= 500 ? false : null;
  const deco = `${el.style.textDecoration} ${el.style.textDecorationLine}`;
  return { b, i: el.style.fontStyle === "italic" || el.style.fontStyle === "oblique", u: /underline/.test(deco) };
}

/** Whether a paste spaces its text with empty paragraphs rather than margins: at least one
 *  empty <p> per three with text, or one right after the opening line ("Hi Ana," then a blank).
 *  The same rule as `mark_lines` in src-tauri/src/db/sanitize.rs. */
function lineStyleParagraphs(doc: Document): boolean {
  const ps = [...doc.body.querySelectorAll("p")];
  const spacer = ps.map((p) => !p.textContent?.replace(/[\s\u00a0\u200b]/g, "") && !p.querySelector("img"));
  const spacers = spacer.filter(Boolean).length;
  const text = ps.length - spacers;
  return spacers > 0 && (spacers * 3 >= text || (spacer.length > 1 && !spacer[0] && spacer[1]));
}

/**
 * Pasted HTML → the editor's lines. Kept: structure (lines, lists, quotes, tables), links,
 * images, and bold / italic / underline (from tags or from inline styles). Dropped: fonts,
 * sizes, colours, classes, margins, scripts and handlers, so pasted text looks like the rest
 * of the message. Paragraphs (Word, Google Docs, web pages) become <div> lines, with an empty
 * line between two that had space between them where they came from (`paragraphGap`), headings
 * bold lines; Google Docs' outer `<b style="font-weight:normal">` is unwrapped, not made bold.
 */
export function sanitizePaste(html: string): string {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const lineStyle = lineStyleParagraphs(doc);
  const msoZero = msoNormalZero([...doc.querySelectorAll("style")].map((s) => s.textContent ?? "").join("\n"));
  const walk = (node: Element) => {
    for (const child of [...node.childNodes]) {
      if (child.nodeType === Node.COMMENT_NODE) {
        child.remove();
        continue;
      }
      if (!(child instanceof HTMLElement)) {
        if (child instanceof Element) child.remove(); // foreign (SVG, MathML) content
        continue;
      }
      const tag = child.tagName;
      if (PASTE_DROP.has(tag)) {
        child.remove();
        continue;
      }
      walk(child);
      const marks = styleMarks(child);
      let el: Element = child;
      if (!PASTE_KEEP.has(tag) || tag === "SPAN") {
        // Unknown wrappers (FONT, SECTION, o:p…) and spans go; their bold / italic /
        // underline style stays as tags around the content.
        const frag = doc.createDocumentFragment();
        frag.append(...child.childNodes);
        let inner: Node = frag;
        for (const [on, t] of [[marks.b === true, "b"], [marks.i, "i"], [marks.u, "u"]] as const) {
          if (!on) continue;
          const w = doc.createElement(t);
          w.append(inner);
          inner = w;
        }
        child.replaceWith(inner);
        continue;
      }
      if ((tag === "B" || tag === "STRONG") && marks.b === false) {
        child.replaceWith(...child.childNodes);
        continue;
      }
      if (/^H[1-6]$/.test(tag)) {
        const d = doc.createElement("div");
        const b = doc.createElement("b");
        b.append(...child.childNodes);
        d.append(b);
        child.replaceWith(d);
        el = d;
      } else if (tag === "P") {
        const gap = paragraphGap(child, msoZero, lineStyle);
        el = paragraphToDiv(child);
        if (gap) {
          const line = doc.createElement("div");
          line.append(doc.createElement("br"));
          el.after(line);
        }
      }
      for (const attr of [...el.attributes]) {
        const keep =
          (el.tagName === "A" && attr.name === "href" && /^(https?:|mailto:)/i.test(attr.value)) ||
          (el.tagName === "IMG" && (attr.name === "alt" || (attr.name === "src" && /^(data:image\/|https?:)/i.test(attr.value)))) ||
          ((el.tagName === "TD" || el.tagName === "TH") && (attr.name === "colspan" || attr.name === "rowspan")) ||
          (el.tagName === "DIV" && attr.name === "dir");
        if (!keep) el.removeAttribute(attr.name);
      }
    }
  };
  walk(doc.body);
  return doc.body.innerHTML.trim();
}
