// CMP-6: a light rich-text body on contenteditable + execCommand.
//
// Why not TipTap/ProseMirror: the composer must be on screen within 50 ms of
// the keypress (CMP-1), and the feature set is small (bold/italic/underline,
// lists, links, quote, inline images). WKWebView (Tauri on macOS) implements
// every execCommand used here; the editor costs no bundle weight and no
// schema round-trip, and the HTML it produces is what the backend sends.
// The signature (data-peregrine-signature) and quoted text are ordinary
// blocks in the same document, so they survive editing untouched.

import { forwardRef, useImperativeHandle, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import {
  IconBold,
  IconClearFormat,
  IconItalic,
  IconLink,
  IconListBullet,
  IconListNumber,
  IconQuote,
  IconTextLarger,
  IconTextSmaller,
  IconUnderline,
} from "../../app/icons";
import { splitPaste } from "./attachments";
import { NORMAL_MARK, bodyFont, nextSize, normalizeOwn, sizeAt, unwrapNormalMarks } from "./bodyFormat";
import { resolveHosted, toDisplay, toStored } from "./hostedImages";
import { syncSignature, withoutEmptySignature } from "./signatureSwap";

export interface EditorHandle {
  focus(atStart?: boolean): void;
  getHtml(): string;
  setHtml(html: string): void;
  insertHtml(html: string): void;
  el(): HTMLDivElement | null;
}

interface Props {
  initialHtml: string;
  onInput: () => void;
  onFiles: (files: File[]) => void;
  placeholder?: string;
}

const ALLOWED = new Set([
  "A", "B", "STRONG", "I", "EM", "U", "S", "P", "DIV", "BR", "SPAN", "UL", "OL", "LI", "BLOCKQUOTE",
  "H1", "H2", "H3", "PRE", "CODE", "IMG", "TABLE", "TBODY", "THEAD", "TR", "TD", "TH", "HR",
]);

/** Inline styles a paste keeps: emphasis only. Sizes, fonts and colours go, so pasted text
 *  takes the body's font (bodyFormat.ts); Google Docs marks bold and italic this way. */
const KEEP_STYLE = ["font-weight", "font-style", "text-decoration", "text-decoration-line"];

/** A web page, ChatGPT, Notion or Word separates paragraphs by <p> margins, which the <div>
 *  lines a paste becomes do not have: put a blank line (<div><br></div>) between two sibling
 *  paragraphs so the gap survives. Not when the source already writes blank lines as empty
 *  paragraphs (Outlook, older Peregrine drafts), nor after a paragraph with no bottom margin
 *  (Google Docs, Outlook web, Word's MsoNormal: their gaps are already in the markup). */
function keepParagraphGaps(doc: Document): void {
  const ps = [...doc.body.querySelectorAll("p")];
  const blank = (p: Element) => !(p.textContent ?? "").replace(/[\s\u00a0\u200b]/g, "") && !p.querySelector("img");
  if (ps.length < 2 || ps.some(blank)) return;
  const tight = (p: HTMLElement) => p.classList.contains("MsoNormal") || (p.style.marginBottom !== "" && Number.parseFloat(p.style.marginBottom) === 0);
  for (const p of ps) {
    if (p.nextElementSibling?.tagName !== "P" || tight(p)) continue;
    // Only text-free whitespace between the two (a <br> or text there is a gap already).
    let n = p.nextSibling;
    while (n && n.nodeType === Node.TEXT_NODE && !(n.textContent ?? "").trim()) n = n.nextSibling;
    if (n !== p.nextElementSibling) continue;
    const gap = doc.createElement("div");
    gap.append(doc.createElement("br"));
    p.after(gap);
  }
}

/** Pasted HTML: keep structure and links, drop scripts, styles, classes and handlers.
 *  <p> becomes a <div> line (a bare <p> gets paragraph margins at the recipient); paragraph
 *  gaps become a blank line (keepParagraphGaps). */
export function sanitizePaste(html: string): string {
  const doc = new DOMParser().parseFromString(html, "text/html");
  keepParagraphGaps(doc);
  const walk = (node: Element) => {
    for (let child of [...node.children]) {
      if (child.tagName === "P") {
        const d = doc.createElement("div");
        d.append(...child.childNodes);
        if (!d.childNodes.length) d.append(doc.createElement("br"));
        for (const a of child.attributes) if (a.name === "style") d.setAttribute("style", a.value);
        child.replaceWith(d);
        child = d;
      }
      if (!ALLOWED.has(child.tagName)) {
        if (["SCRIPT", "STYLE", "META", "LINK", "TITLE", "IFRAME", "OBJECT", "EMBED"].includes(child.tagName)) child.remove();
        else {
          walk(child);
          child.replaceWith(...child.childNodes);
        }
        continue;
      }
      const style = (child as HTMLElement).style;
      const kept = style
        ? KEEP_STYLE.map((p) => [p, style.getPropertyValue(p)] as const).filter(([, v]) => v && v !== "initial" && v !== "inherit")
        : [];
      for (const attr of [...child.attributes]) {
        const keep =
          (child.tagName === "A" && attr.name === "href" && /^(https?:|mailto:)/i.test(attr.value)) ||
          (child.tagName === "IMG" && (attr.name === "alt" || (attr.name === "src" && /^(data:image\/|https?:)/i.test(attr.value))));
        if (!keep) child.removeAttribute(attr.name);
      }
      if (kept.length) (child as HTMLElement).setAttribute("style", kept.map(([p, v]) => `${p}:${v}`).join(";"));
      walk(child);
    }
  };
  walk(doc.body);
  return doc.body.innerHTML;
}

function readAsDataUrl(f: File): Promise<string> {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result));
    r.onerror = () => rej(r.error);
    r.readAsDataURL(f);
  });
}

const exec = (cmd: string, value?: string) => document.execCommand(cmd, false, value);

/**
 * WebKit (the app's engine) copies the editor's own CSS into HTML it inserts (insertHTML: links,
 * paste, snippets, AI text) whenever that CSS uses custom properties: a link comes out as
 * `<a style="font-size: var(--text-lg); font-family: var(--font-ui)">`, and the mail would
 * carry it. A `var(--…)` value never means anything outside the app, so drop every inline
 * declaration that uses one, and the style-only spans WebKit wraps around inserted text.
 */
export function stripCssVars(root: HTMLElement | null): void {
  if (!root) return;
  for (const n of root.querySelectorAll<HTMLElement>('[style*="var(--"]')) {
    for (const prop of [...n.style]) if (n.style.getPropertyValue(prop).includes("var(--")) n.style.removeProperty(prop);
    if (!n.style.length) n.removeAttribute("style");
    if (n.tagName === "SPAN" && !n.attributes.length) n.replaceWith(...n.childNodes);
  }
}

export const Editor = forwardRef<EditorHandle, Props>(function Editor({ initialHtml, onInput, onFiles, placeholder }, ref) {
  const el = useRef<HTMLDivElement>(null);
  const [link, setLink] = useState<{ range: Range; url: string } | null>(null);
  const [empty, setEmpty] = useState(true);
  const [marks, setMarks] = useState({ b: false, i: false, u: false });
  /** The size the last ⌘⇧> / ⌘⇧< set at a bare caret (see `size`); cleared by typing. */
  const pendingSize = useRef<{ node: Node; offset: number; step: number } | null>(null);

  useLayoutEffect(() => {
    // ↵ makes <div> lines, never <p> (bodyFormat.ts).
    document.execCommand("defaultParagraphSeparator", false, "div");
    if (el.current) {
      el.current.innerHTML = toDisplay(initialHtml, true);
      normalizeOwn(el.current);
    }
    resolveHosted(el.current);
    checkEmpty();
    // initial content only; later changes go through the handle
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const checkEmpty = () => {
    const d = el.current;
    if (!d) return;
    const first = d.firstElementChild;
    const own = first && !first.hasAttribute("data-peregrine-signature") && !first.hasAttribute("data-peregrine-quote") ? first.textContent : "";
    setEmpty(!own?.trim() && !d.querySelector("img") && (d.firstChild?.nodeType !== Node.TEXT_NODE || !d.firstChild.textContent?.trim()));
  };

  const caretToStart = () => {
    const d = el.current;
    if (!d) return;
    const r = document.createRange();
    const first = d.firstElementChild ?? d;
    r.setStart(first, 0);
    r.collapse(true);
    const s = window.getSelection();
    s?.removeAllRanges();
    s?.addRange(r);
  };

  useImperativeHandle(ref, () => ({
    focus(atStart) {
      el.current?.focus();
      if (atStart) caretToStart();
    },
    // Signature images with a hosted URL are shown through the image proxy (hostedImages.ts);
    // what leaves the editor always carries the hosted URL again.
    // A signature emptied by "No signature" (hidden, signatureSwap.ts) is left out.
    getHtml: () => toStored(el.current ? withoutEmptySignature(el.current) : ""),
    setHtml(html) {
      if (el.current) {
        el.current.innerHTML = toDisplay(html, true);
        normalizeOwn(el.current);
      }
      resolveHosted(el.current);
      checkEmpty();
    },
    insertHtml(html) {
      el.current?.focus();
      exec("insertHTML", html);
      checkEmpty();
    },
    el: () => el.current,
  }));

  const changed = () => {
    stripCssVars(el.current);
    if (el.current) unwrapNormalMarks(el.current);
    checkEmpty();
    onInput();
  };
  const refreshMarks = () =>
    setMarks({ b: document.queryCommandState("bold"), i: document.queryCommandState("italic"), u: document.queryCommandState("underline") });

  const cmd = (name: string, value?: string) => {
    el.current?.focus();
    exec(name, value);
    refreshMarks();
    changed();
  };
  const quote = () => {
    const inQuote = !!window.getSelection()?.anchorNode?.parentElement?.closest("blockquote");
    cmd("formatBlock", inQuote ? "div" : "blockquote");
  };
  /** ⌘⇧> / ⌘⇧<: one step larger / smaller (<font size>, bodyFormat.ts). Normal is no size. */
  const size = (dir: 1 | -1) => {
    const root = el.current;
    if (!root) return;
    root.focus();
    const sel = window.getSelection();
    const at = sel && sel.rangeCount ? sel.getRangeAt(0) : null;
    // A bare caret has no <font> in the DOM until the next keystroke: repeated presses step
    // from the size the last press set (pendingSize), not from the DOM.
    const p = pendingSize.current;
    const cur = at?.collapsed && p && p.node === at.startContainer && p.offset === at.startOffset ? p.step : sizeAt(root);
    const next = nextSize(cur, dir, bodyFont().size);
    if (next === null) return;
    document.execCommand("styleWithCSS", false, "false");
    exec("fontSize", next === 0 ? NORMAL_MARK : String(next));
    changed();
    const after = sel && sel.rangeCount ? sel.getRangeAt(0) : null;
    pendingSize.current = after?.collapsed ? { node: after.startContainer, offset: after.startOffset, step: next } : null;
  };
  /** ⌘\: clear formatting (bold, italic, underline, sizes, pasted styles); lists, quote blocks
   *  and links stay. */
  const clearFormat = () => cmd("removeFormat");
  const openLink = () => {
    const s = window.getSelection();
    if (!s || s.rangeCount === 0 || !el.current?.contains(s.anchorNode)) return;
    const range = s.getRangeAt(0).cloneRange();
    const existing = (s.anchorNode?.parentElement?.closest("a") as HTMLAnchorElement | null)?.getAttribute("href") ?? "";
    setLink({ range, url: existing });
  };
  const applyLink = (url: string) => {
    const l = link;
    setLink(null);
    if (!l) return;
    el.current?.focus();
    const s = window.getSelection();
    s?.removeAllRanges();
    s?.addRange(l.range);
    const href = /^[a-z][a-z0-9+.-]*:/i.test(url) ? url : url.includes("@") && !url.includes("/") ? `mailto:${url}` : `https://${url}`;
    if (!url.trim()) exec("unlink");
    else if (l.range.collapsed) exec("insertHTML", `<a href="${href.replace(/"/g, "&quot;")}">${url.replace(/[<&]/g, (c) => (c === "<" ? "&lt;" : "&amp;"))}</a>`);
    else exec("createLink", href);
    changed();
  };

  // TODO(ai-bar): the floating AI quick bar on a body selection (.claude/worktrees/aibar) can take
  // these same entries (title, keys, icon, on) if formatting buttons are wanted on selection.
  const tools: { title: string; keys: string; icon: ReactNode; on: () => void; active?: boolean; sep?: boolean }[] = [
    { title: "Bold", keys: "⌘B", icon: <IconBold size={14} />, on: () => cmd("bold"), active: marks.b },
    { title: "Italic", keys: "⌘I", icon: <IconItalic size={14} />, on: () => cmd("italic"), active: marks.i },
    { title: "Underline", keys: "⌘U", icon: <IconUnderline size={14} />, on: () => cmd("underline"), active: marks.u },
    { title: "Bulleted list", keys: "⌘⇧8", icon: <IconListBullet size={14} />, on: () => cmd("insertUnorderedList") },
    { title: "Numbered list", keys: "⌘⇧7", icon: <IconListNumber size={14} />, on: () => cmd("insertOrderedList") },
    { title: "Quote", keys: "⌘⇧9", icon: <IconQuote size={14} />, on: quote },
    { title: "Link", keys: "⌘K", icon: <IconLink size={14} />, on: openLink },
    { title: "Smaller text", keys: "⌘⇧<", icon: <IconTextSmaller size={14} />, on: () => size(-1), sep: true },
    { title: "Larger text", keys: "⌘⇧>", icon: <IconTextLarger size={14} />, on: () => size(1) },
    { title: "Clear formatting", keys: "⌘\\", icon: <IconClearFormat size={14} />, on: clearFormat },
  ];
  // The body shows the font and size recipients get (the backend wraps the text in them at send).
  const font = bodyFont();

  return (
    <div className="ed">
      <div className="ed-tools" role="toolbar" aria-label="Formatting">
        {tools.map((t) => (
          <button
            key={t.title}
            className={`ed-tool${t.active ? " is-on" : ""}${t.sep ? " ed-tool--sep" : ""}`}
            title={`${t.title} (${t.keys})`}
            aria-label={t.title}
            aria-pressed={t.active}
            tabIndex={-1}
            onMouseDown={(e) => {
              e.preventDefault(); // keep the selection in the body
              t.on();
            }}
          >
            {t.icon}
          </button>
        ))}
      </div>
      <div className="ed-wrap">
        {empty && placeholder && (
          <div className="ed-placeholder" aria-hidden="true" style={{ fontFamily: font.family, fontSize: `${font.size}px` }}>
            {placeholder}
          </div>
        )}
        <div
          ref={el}
          className="ed-body selectable"
          style={{ fontFamily: font.family, fontSize: `${font.size}px` }}
          contentEditable
          suppressContentEditableWarning
          role="textbox"
          aria-multiline="true"
          aria-label="Message"
          spellCheck
          onInput={(e) => {
            // ⌘Z / redo may leave the signature empty (signatureSwap.ts): hide it again.
            if (el.current) syncSignature(el.current, (e.nativeEvent as InputEvent).inputType?.startsWith("history") ?? false);
            pendingSize.current = null;
            changed();
          }}
          onKeyUp={refreshMarks}
          onMouseUp={refreshMarks}
          onKeyDown={(e) => {
            if (!e.metaKey || e.altKey || e.ctrlKey) return;
            const k = e.key.toLowerCase();
            const shift = e.shiftKey;
            let done = true;
            if (!shift && k === "b") cmd("bold");
            else if (!shift && k === "i") cmd("italic");
            else if (!shift && k === "u") cmd("underline");
            else if (!shift && k === "k") openLink();
            else if (shift && (e.code === "Digit8" || k === "*")) cmd("insertUnorderedList");
            else if (shift && (e.code === "Digit7" || k === "&")) cmd("insertOrderedList");
            else if (shift && (e.code === "Digit9" || k === "(")) quote();
            // ⌘⇧> / ⌘⇧< by key position too (the shifted character differs per layout).
            else if (shift && (e.code === "Period" || k === ">")) size(1);
            else if (shift && (e.code === "Comma" || k === "<")) size(-1);
            else if (!shift && (e.code === "Backslash" || k === "\\")) clearFormat();
            else done = false;
            if (done) {
              e.preventDefault();
              e.stopPropagation();
            }
          }}
          onPaste={(e) => {
            const files = [...e.clipboardData.files];
            if (files.length) {
              e.preventDefault();
              // CMP-6: small images inline, every other file (and big images) as attachments.
              const { inline: images, attach: others } = splitPaste(files);
              // Inline images go in the body (the backend turns data: into cid: parts).
              void Promise.all(images.map(readAsDataUrl)).then((urls) => {
                for (const u of urls) cmd("insertHTML", `<img src="${u}" alt="" style="max-width:100%">`);
              });
              if (others.length) onFiles(others);
              return;
            }
            const html = e.clipboardData.getData("text/html");
            if (html) {
              e.preventDefault();
              cmd("insertHTML", sanitizePaste(html));
            }
          }}
        />
        {link && (
          <form
            className="ed-link"
            onSubmit={(e) => {
              e.preventDefault();
              applyLink(link.url);
            }}
          >
            <IconLink size={13} />
            <input
              autoFocus
              value={link.url}
              placeholder="Paste or type a link, then ↵"
              onChange={(e) => setLink({ ...link, url: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  setLink(null);
                  el.current?.focus();
                }
              }}
              aria-label="Link address"
            />
            <span className="ed-link-hint">
              <kbd>↵</kbd> apply · <kbd>Esc</kbd> cancel
            </span>
          </form>
        )}
      </div>
    </div>
  );
});
