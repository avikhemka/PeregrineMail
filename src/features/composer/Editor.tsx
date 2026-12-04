// CMP-6: a light rich-text body on contenteditable + execCommand.
//
// Why not TipTap/ProseMirror: the composer must be on screen within 50 ms of
// the keypress (CMP-1), and the feature set is small (bold/italic/underline,
// lists, links, quote, inline images). WKWebView (Tauri on macOS) implements
// every execCommand used here; the editor costs no bundle weight and no
// schema round-trip, and the HTML it produces is what the backend sends.
// The signature (data-peregrine-signature) and quoted text are ordinary
// blocks in the same document, so they survive editing untouched.
//
// Lines are <div>s, never <p> (bodyFormat.ts): recipients' clients give a bare <p> a margin,
// so every Enter would look like a paragraph break. The body shows the message font and size
// (Settings → Sending) that body_format.rs puts on the mail, so what is on screen is what
// recipients see. Formatting is keyboard-first (⌘B ⌘I ⌘U, ⌘⇧7/8/9, ⌘K, ⌘⇧> ⌘⇧< sizes,
// ⌘⇧X clear) with one small "Aa" menu for size, colour and clear (format.ts).

import { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { isImeKey } from "../../lib/keys";
import { IconBold, IconItalic, IconLink, IconListBullet, IconListNumber, IconQuote, IconUnderline } from "../../app/icons";
import { splitPaste } from "./attachments";
import { BODY_LINE_HEIGHT, DEFAULT_BODY_FONT, fontStack, prepareForEdit, sanitizePaste, type BodyFont } from "./bodyFormat";
import { TEXT_COLORS, clearFormatting, fixMarks, setColor, sizeAtSelection, stepFontSize, type FormatAction, type SizeState } from "./format";
import { resolveHosted, toDisplay, toStored } from "./hostedImages";
import { syncSignature, withoutEmptySignature } from "./signatureSwap";

export { sanitizePaste };

export interface EditorHandle {
  focus(atStart?: boolean): void;
  getHtml(): string;
  setHtml(html: string): void;
  insertHtml(html: string): void;
  /** Run a formatting action on the body's selection (toolbar, keys, a selection bar). */
  format(action: FormatAction): void;
  el(): HTMLDivElement | null;
  /** The body was changed in place (not through setHtml): re-check the placeholder. */
  refresh(): void;
}

interface Props {
  initialHtml: string;
  onInput: () => void;
  onFiles: (files: File[]) => void;
  placeholder?: string;
  /** The message font (Settings → Sending); the default when not given. */
  font?: BodyFont;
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

export const Editor = forwardRef<EditorHandle, Props>(function Editor({ initialHtml, onInput, onFiles, placeholder, font = DEFAULT_BODY_FONT }, ref) {
  const el = useRef<HTMLDivElement>(null);
  const [link, setLink] = useState<{ range: Range; url: string } | null>(null);
  const [empty, setEmpty] = useState(true);
  const [marks, setMarks] = useState({ b: false, i: false, u: false });
  const [menu, setMenu] = useState(false);
  const [size, setSize] = useState(font.size);
  const sizeState = useRef<SizeState>({ pending: null, at: null });
  /** A format.ts action is running: its execCommand fires input events before it has given its
   *  marker spans their real value, so the per-input pass waits (withBody runs it after). */
  const formatting = useRef(false);
  const base = useRef(font.size);
  base.current = font.size;

  useLayoutEffect(() => {
    // Enter makes <div> lines (WebKit's default too; Chromium's is <div> unless set to "p").
    document.execCommand("defaultParagraphSeparator", false, "div");
    if (el.current) el.current.innerHTML = toDisplay(prepareForEdit(initialHtml), true);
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
      if (el.current) el.current.innerHTML = toDisplay(prepareForEdit(html), true);
      resolveHosted(el.current);
      checkEmpty();
    },
    insertHtml(html) {
      el.current?.focus();
      exec("insertHTML", html);
      checkEmpty();
    },
    format: (a) => run(a),
    el: () => el.current,
    refresh: () => checkEmpty(),
  }));

  const changed = () => {
    const d = el.current;
    stripCssVars(d);
    // Marker spans (format.ts) get their real value on every input: a size chosen at the caret
    // lands with the first character typed; with none pending (cleared, caret moved away) a
    // leftover size-7 typing style becomes the body size, and the "Default" colour marker goes.
    if (d && !formatting.current) {
      const st = sizeState.current;
      const pending = st.pending;
      // A size chosen at a caret inside the quote or the signature (answering inline): the marker
      // that holds the caret is that step's, so it gets the size too (never left as size 7).
      const at = pending != null ? window.getSelection()?.anchorNode ?? null : null;
      if (fixMarks(d, pending ?? base.current, base.current, true, { at, skip: st.skip }) && pending != null) sizeState.current = { pending: null, at: null };
    }
    checkEmpty();
    onInput();
  };
  const refreshMarks = () => {
    setMarks({ b: document.queryCommandState("bold"), i: document.queryCommandState("italic"), u: document.queryCommandState("underline") });
    const d = el.current;
    const s = window.getSelection();
    if (!d || !s || !s.rangeCount || !d.contains(s.anchorNode)) return;
    // A size chosen at the caret holds only while the caret stays where it was chosen.
    const st = sizeState.current;
    if (st.pending != null && (!s.isCollapsed || st.at?.node !== s.anchorNode || st.at.offset !== s.anchorOffset)) sizeState.current = { pending: null, at: null };
    setSize(sizeState.current.pending ?? Math.round(sizeAtSelection(d)));
  };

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
  const withBody = (fn: (d: HTMLDivElement) => void) => {
    const d = el.current;
    if (!d) return;
    d.focus();
    formatting.current = true;
    try {
      fn(d);
    } finally {
      formatting.current = false;
    }
    refreshMarks();
    changed();
  };
  const run = (a: FormatAction) => {
    if (typeof a === "object") return withBody((d) => setColor(d, a.color));
    switch (a) {
      case "bold":
      case "italic":
      case "underline":
        return cmd(a);
      case "bullets":
        return cmd("insertUnorderedList");
      case "numbers":
        return cmd("insertOrderedList");
      case "quote":
        return quote();
      case "link":
        return openLink();
      case "bigger":
      case "smaller":
        return withBody((d) => {
          stepFontSize(d, a === "bigger" ? 1 : -1, base.current, sizeState.current);
          if (sizeState.current.pending != null) setSize(sizeState.current.pending);
        });
      case "clear":
        sizeState.current = { pending: null, at: null };
        return withBody(clearFormatting);
    }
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

  // `keys`: keymap syntax, shown as keycaps by the tooltip (data-keys, app/tooltip.ts).
  const tools: { title: string; keys: string; icon: ReactNode; on: () => void; active?: boolean; sep?: boolean }[] = [
    { title: "Bold", keys: "mod+b", icon: <IconBold size={14} />, on: () => run("bold"), active: marks.b },
    { title: "Italic", keys: "mod+i", icon: <IconItalic size={14} />, on: () => run("italic"), active: marks.i },
    { title: "Underline", keys: "mod+u", icon: <IconUnderline size={14} />, on: () => run("underline"), active: marks.u },
    { title: "Bulleted list", keys: "mod+shift+8", icon: <IconListBullet size={14} />, on: () => run("bullets"), sep: true },
    { title: "Numbered list", keys: "mod+shift+7", icon: <IconListNumber size={14} />, on: () => run("numbers") },
    { title: "Quote", keys: "mod+shift+9", icon: <IconQuote size={14} />, on: () => run("quote") },
    { title: "Link", keys: "mod+k", icon: <IconLink size={14} />, on: () => run("link"), sep: true },
  ];
  const keep = (e: { preventDefault(): void }) => e.preventDefault(); // keep the selection in the body

  // The Aa menu closes on a click anywhere else, and Esc closes it (not the composer) wherever
  // the focus is: it opens without taking focus, which may be in To / Cc / Subject.
  const menuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!menu) return;
    const off = (e: MouseEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) setMenu(false);
    };
    const esc = (e: KeyboardEvent) => {
      // An input method's Esc (WebKit: keyCode 229, isComposing may be false) cancels its candidate.
      if (e.key !== "Escape" || isImeKey(e)) return;
      e.preventDefault();
      e.stopPropagation();
      setMenu(false);
    };
    document.addEventListener("mousedown", off, true);
    window.addEventListener("keydown", esc, true);
    return () => {
      document.removeEventListener("mousedown", off, true);
      window.removeEventListener("keydown", esc, true);
    };
  }, [menu]);

  const bodyStyle: CSSProperties = { fontFamily: fontStack(font.family), fontSize: `${font.size}px`, lineHeight: BODY_LINE_HEIGHT };

  return (
    <div className="ed">
      <div className="ed-tools" role="toolbar" aria-label="Formatting">
        {tools.map((t) => (
          <button
            key={t.title}
            className={`ed-tool${t.active ? " is-on" : ""}${t.sep ? " ed-tool--sep" : ""}`}
            data-tip={t.title}
            data-keys={t.keys}
            aria-label={t.title}
            aria-pressed={t.active}
            tabIndex={-1}
            onMouseDown={(e) => {
              keep(e);
              t.on();
            }}
          >
            {t.icon}
          </button>
        ))}
        <div className="ed-aa-wrap" ref={menuRef}>
          <button
            className={`ed-tool ed-aa${menu ? " is-on" : ""}`}
            data-tip="Text size, colour and clear formatting"
            aria-label="Text format"
            aria-haspopup="true"
            aria-expanded={menu}
            tabIndex={-1}
            onMouseDown={(e) => {
              keep(e);
              refreshMarks();
              setMenu((m) => !m);
            }}
          >
            <span aria-hidden="true">
              A<small>a</small>
            </span>
          </button>
          {menu && (
            <div className="ed-aa-menu" role="menu" aria-label="Text format">
              <div className="ed-aa-row">
                <span className="ed-aa-label">Size</span>
                <button role="menuitem" className="ed-aa-btn" data-tip="Smaller" data-keys="mod+shift+<" aria-label="Smaller" tabIndex={-1} onMouseDown={(e) => {
                    keep(e);
                    run("smaller");
                  }}>
                  <span className="ed-aa-small">A</span>
                </button>
                <output className="ed-aa-size" aria-label="Size">{size}</output>
                <button role="menuitem" className="ed-aa-btn" data-tip="Larger" data-keys="mod+shift+>" aria-label="Larger" tabIndex={-1} onMouseDown={(e) => {
                    keep(e);
                    run("bigger");
                  }}>
                  <span className="ed-aa-big">A</span>
                </button>
              </div>
              <div className="ed-aa-row" role="group" aria-label="Text colour">
                <span className="ed-aa-label">Colour</span>
                {TEXT_COLORS.map((c) => (
                  <button
                    key={c.name}
                    role="menuitem"
                    className={`ed-aa-swatch${c.value ? "" : " ed-aa-swatch--default"}`}
                    style={c.value ? { background: c.value } : undefined}
                    data-tip={c.name}
                    aria-label={`${c.name} text`}
                    tabIndex={-1}
                    onMouseDown={(e) => {
                      keep(e);
                      run({ color: c.value });
                      setMenu(false);
                    }}
                  />
                ))}
              </div>
              <button
                role="menuitem"
                className="ed-aa-clear"
                tabIndex={-1}
                onMouseDown={(e) => {
                  keep(e);
                  run("clear");
                  setMenu(false);
                }}
              >
                <span>Clear formatting</span>
                <kbd>⌘⇧X</kbd>
              </button>
            </div>
          )}
        </div>
      </div>
      <div className="ed-wrap">
        {empty && placeholder && (
          <div className="ed-placeholder" aria-hidden="true" style={bodyStyle}>
            {placeholder}
          </div>
        )}
        <div
          ref={el}
          className="ed-body selectable"
          style={bodyStyle}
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
            else if (shift && (e.code === "Period" || k === ">")) run("bigger");
            else if (shift && (e.code === "Comma" || k === "<")) run("smaller");
            else if (shift && (e.code === "KeyX" || k === "x")) run("clear");
            // ⌘\ clears formatting too (Docs' and Notion's key for it), by key position.
            else if (!shift && (e.code === "Backslash" || k === "\\")) run("clear");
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
