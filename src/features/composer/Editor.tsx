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
import { isImeKey } from "../../lib/keys";
import { IconBold, IconItalic, IconLink, IconListBullet, IconListNumber, IconQuote, IconUnderline } from "../../app/icons";
import { splitPaste } from "./attachments";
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

/** Pasted HTML: keep structure and links, drop scripts, styles, classes and handlers. */
export function sanitizePaste(html: string): string {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const walk = (node: Element) => {
    for (const child of [...node.children]) {
      if (!ALLOWED.has(child.tagName)) {
        if (["SCRIPT", "STYLE", "META", "LINK", "TITLE", "IFRAME", "OBJECT", "EMBED"].includes(child.tagName)) child.remove();
        else {
          walk(child);
          child.replaceWith(...child.childNodes);
        }
        continue;
      }
      for (const attr of [...child.attributes]) {
        const keep =
          (child.tagName === "A" && attr.name === "href" && /^(https?:|mailto:)/i.test(attr.value)) ||
          (child.tagName === "IMG" && (attr.name === "alt" || (attr.name === "src" && /^(data:image\/|https?:)/i.test(attr.value))));
        if (!keep) child.removeAttribute(attr.name);
      }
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

  useLayoutEffect(() => {
    if (el.current) el.current.innerHTML = toDisplay(initialHtml, true);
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
      if (el.current) el.current.innerHTML = toDisplay(html, true);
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
    cmd("formatBlock", inQuote ? "p" : "blockquote");
  };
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

  const tools: { title: string; keys: string; icon: ReactNode; on: () => void; active?: boolean }[] = [
    { title: "Bold", keys: "⌘B", icon: <IconBold size={14} />, on: () => cmd("bold"), active: marks.b },
    { title: "Italic", keys: "⌘I", icon: <IconItalic size={14} />, on: () => cmd("italic"), active: marks.i },
    { title: "Underline", keys: "⌘U", icon: <IconUnderline size={14} />, on: () => cmd("underline"), active: marks.u },
    { title: "Bulleted list", keys: "⌘⇧8", icon: <IconListBullet size={14} />, on: () => cmd("insertUnorderedList") },
    { title: "Numbered list", keys: "⌘⇧7", icon: <IconListNumber size={14} />, on: () => cmd("insertOrderedList") },
    { title: "Quote", keys: "⌘⇧9", icon: <IconQuote size={14} />, on: quote },
    { title: "Link", keys: "⌘K", icon: <IconLink size={14} />, on: openLink },
  ];

  return (
    <div className="ed">
      <div className="ed-tools" role="toolbar" aria-label="Formatting">
        {tools.map((t) => (
          <button
            key={t.title}
            className={`ed-tool${t.active ? " is-on" : ""}`}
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
        {empty && placeholder && <div className="ed-placeholder" aria-hidden="true">{placeholder}</div>}
        <div
          ref={el}
          className="ed-body selectable"
          contentEditable
          suppressContentEditableWarning
          role="textbox"
          aria-multiline="true"
          aria-label="Message"
          spellCheck
          onInput={(e) => {
            // ⌘Z / redo may leave the signature empty (signatureSwap.ts): hide it again.
            if (el.current) syncSignature(el.current, (e.nativeEvent as InputEvent).inputType?.startsWith("history") ?? false);
            changed();
          }}
          onKeyUp={refreshMarks}
          onMouseUp={refreshMarks}
          onKeyDown={(e) => {
            // Tab never leaves the body (it would land on Send, and the next Space or Enter would
            // send). In a list it indents / outdents the item; elsewhere Tab types a tab stop (four
            // no-break spaces: a tab character collapses in mail HTML) and
            // ⇧Tab goes back to Subject; ⌥Tab goes to the footer (Composer.tsx footerKey). A snippet
            // trigger (;ty + Tab) expands first (snippets.ts).
            if (e.key === "Tab" && !e.metaKey && !e.ctrlKey && !e.altKey && !e.defaultPrevented && !isImeKey(e.nativeEvent)) {
              const at = window.getSelection()?.anchorNode ?? null;
              const atEl = at ? (at.nodeType === Node.ELEMENT_NODE ? (at as Element) : at.parentElement) : null;
              const inList = !!atEl?.closest("li") && !!el.current?.contains(atEl);
              if (inList) {
                e.preventDefault();
                cmd(e.shiftKey ? "outdent" : "indent");
              } else if (!e.shiftKey) {
                e.preventDefault();
                exec("insertText", "\u00a0\u00a0\u00a0\u00a0");
                changed();
              }
              return;
            }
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
