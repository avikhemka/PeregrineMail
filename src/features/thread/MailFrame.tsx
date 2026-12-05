// READ-2: message HTML in a sandboxed iframe.
//
// Security model (see docs/m1-design.md, W4 notes):
//   sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
//   - no allow-scripts: nothing in the message can execute, ever. Scripts,
//     inline handlers and javascript: URLs are all dead in a script-less sandbox.
//   - allow-same-origin is what lets the *parent* read contentDocument to size
//     the frame, hide/show quoted text, resolve images and read the selection for
//     ⌘C. The dangerous combination is allow-scripts + allow-same-origin (the frame
//     could remove its own sandbox); with scripts off there is no code on the other side.
//   - Listeners the parent adds to contentDocument do NOT run in WebKit (the app's
//     engine): the frame's document has scripting disabled, and WebKit applies that
//     to every listener on it, wherever it was added (Chromium runs them). So:
//       links: every <a>/<area> has target=_blank (sanitiser + <base>); WebKit turns
//         a click (also ⌘-click and middle-click) into a navigation/new-window request
//         that the Rust side (links.rs) opens in the default browser or mail app.
//         allow-popups(-to-escape-sandbox) is what lets that request exist.
//       keys: focus that lands in a frame (a click in the body) is handed straight
//         back to the app document (installFrameFocus below), so shortcuts keep
//         working; the frame keeps its text selection, and ⌘C copies it from here.
//   - CSP meta inside the srcdoc: default-src 'none'; img-src data: cid:;
//     style-src 'unsafe-inline' — no network fetches at all (remote images,
//     fonts, CSS imports, tracking pixels are blocked; READ-3).
//   - forms can't submit (no allow-forms); no top navigation.
//   - READ-3/4: img[data-pg-remote] (only after "Load images") and img[data-pg-cid] are
//     resolved here to data: URLs — remote ones through the Rust image proxy, inline ones from
//     the local attachment file — so the CSP above never needs a network source.
//   The HTML has already been sanitised in Rust (W3); this is defence in depth.
//   - ⌘F (FindBar.tsx, findDom.ts) reads the frame's text nodes from the parent and paints its
//     matches through the frame's own CSS highlight registry (::highlight(pg-find) below): no
//     node is added to the message, nothing runs in it.

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { isEditableTarget } from "../../lib/keys";
import { readingApi } from "./readingApi";

// data: URLs per remote URL / file id, shared by every frame (the Rust side caches too).
const imageCache = new Map<string, Promise<string>>();
function cachedImage(key: string, load: () => Promise<string>): Promise<string> {
  let p = imageCache.get(key);
  if (!p) {
    p = load();
    p.catch(() => imageCache.delete(key));
    if (imageCache.size > 300) imageCache.delete(imageCache.keys().next().value as string);
    imageCache.set(key, p);
  }
  return p;
}

/** Swap placeholders for real images, at most 6 fetches at a time. */
function resolveImages(doc: Document, cidFiles: Record<string, string> | undefined, alive: () => boolean) {
  const jobs: (() => Promise<void>)[] = [];
  const apply = (img: HTMLImageElement, p: Promise<string>) =>
    p.then(
      (url) => {
        if (alive()) img.src = url;
      },
      () => {
        if (alive()) img.classList.add("pg-img-failed");
      },
    );
  for (const img of doc.querySelectorAll<HTMLImageElement>("img[data-pg-cid]")) {
    const fileId = cidFiles?.[img.getAttribute("data-pg-cid") ?? ""];
    if (fileId) jobs.push(() => apply(img, cachedImage(`file:${fileId}`, () => readingApi.fileDataUrl(fileId))));
  }
  for (const img of doc.querySelectorAll<HTMLImageElement>("img[data-pg-remote]")) {
    const url = img.getAttribute("data-pg-remote") ?? "";
    if (/^https?:/i.test(url)) jobs.push(() => apply(img, cachedImage(url, () => readingApi.remoteImage(url))));
  }
  let next = 0;
  const worker = async () => {
    while (next < jobs.length && alive()) await jobs[next++]();
  };
  for (let i = 0; i < Math.min(6, jobs.length); i++) void worker();
}

const FRAME_CSP = "default-src 'none'; img-src data: cid:; style-src 'unsafe-inline'";

// Styles for the message document. Light-authored: mail is designed for light
// grounds, so in dark mode the frame sits on a dimmed paper card instead.
const FRAME_BASE_CSS = `
html{color-scheme:light;-webkit-text-size-adjust:100%}
html,body{margin:0;padding:0;background:transparent}
body{font:15px/1.55 -apple-system,BlinkMacSystemFont,"Helvetica Neue",sans-serif;color:#1d232b;overflow-wrap:anywhere;word-break:normal}
#pg-root{display:flow-root;overflow-x:auto}
#pg-root:not(:has(table)){max-width:64em}
#pg-root>:first-child{margin-top:0}
#pg-root>:last-child{margin-bottom:0}
p{margin:0 0 .8em}
p.pg-line{margin:0}
p.pg-line:has(+:not(p.pg-line,br)){margin-bottom:1em}
img{max-width:100%;height:auto}
img.pg-img-failed{visibility:hidden}
table{max-width:100%!important}
a{color:#335a86}
pre,code{font:13px/1.45 ui-monospace,"SF Mono",Menlo,monospace;white-space:pre-wrap}
blockquote{margin:.4em 0 .4em .2em;padding:0 0 0 .9em;border-left:2px solid #d6d0c2;color:#5b626c}
.pg-quoted{color:#5b626c;margin-top:1em}
.pg-quoted+.pg-quoted,.pg-quoted+br+.pg-quoted,.pg-quoted .pg-quoted{margin-top:.2em}
hr{border:0;border-top:1px solid #e3ded2}
::highlight(pg-find){background-color:rgba(255,206,58,.5);color:inherit}
::highlight(pg-find-current){background-color:#ff9f1c;color:#111}
`;
const HIDE_QUOTED_CSS = ".pg-quoted{display:none!important}";

// `p.pg-line` (db::sanitize::mark_lines): mail written one <p> per line with empty <p> as blank
// lines reads with paragraph margins off on those paragraphs only, so "hello", a blank line and
// "content" stay one line apart instead of three; a gap stays before a following non-line block.

export function buildSrcDoc(html: string): string {
  return (
    `<!doctype html><html><head><meta charset="utf-8">` +
    `<meta http-equiv="Content-Security-Policy" content="${FRAME_CSP}">` +
    `<base target="_blank"><style>${FRAME_BASE_CSS}</style>` +
    `<style id="pg-quoted-style">${HIDE_QUOTED_CSS}</style>` +
    `</head><body><div id="pg-root">${html}</div></body></html>`
  );
}

// ── focus and copy (see the header) ────────────────────────────────────
/** The message frame the user last clicked into, while its selection is the one ⌘C means. */
let selectionFrame: HTMLIFrameElement | null = null;
let focusInstalled = false;

const isMailFrame = (el: Element | null): el is HTMLIFrameElement =>
  el instanceof HTMLIFrameElement && !!el.closest(".mail-frame");

function frameSelection(frame: HTMLIFrameElement | null): Selection | null {
  if (!frame?.isConnected) return null;
  try {
    const sel = frame.contentDocument?.getSelection() ?? null;
    return sel && !sel.isCollapsed && sel.rangeCount ? sel : null;
  } catch {
    return null;
  }
}

function clearFrameSelection(frame: HTMLIFrameElement) {
  try {
    frame.contentDocument?.getSelection()?.removeAllRanges();
  } catch {
    /* frame gone */
  }
}

/** Focus went into a message frame: give it back to the app document, to the frame's own
 *  wrapper (`.mail-frame`, tabIndex -1: not a field, so every key reaches the keymap, and it is
 *  where the user clicked, so nothing scrolls). Selection is per frame, so a selection (or a
 *  drag still selecting) inside the message is untouched. Not `iframe.blur()`: in WKWebView
 *  that leaves the frame focused and drops a drag selection in progress. */
function reclaimFocus() {
  const el = document.activeElement;
  if (!isMailFrame(el)) return;
  // One message selection at a time, as in a single document: clicking into another message
  // drops the old one's highlight, so what looks selected is always what ⌘C copies.
  if (selectionFrame && selectionFrame !== el) clearFrameSelection(selectionFrame);
  selectionFrame = el;
  const wrapper = el.closest<HTMLElement>(".mail-frame");
  wrapper?.focus({ preventScroll: true });
  if (document.activeElement === el) el.blur();
  // The one place that knows a pointer put focus into this message: the conversation makes it
  // the current message (ThreadView). A bare focusin can't say that (focus restores look the same).
  wrapper?.dispatchEvent(new CustomEvent("pg:frame-picked", { bubbles: true }));
}

/** ⌘C (or Edit ▸ Copy) with focus back in the app: copy the message selection the user made. */
function onCopy(e: ClipboardEvent) {
  // A field (input, textarea, the composer) copies its own text: its selection is not in
  // document.getSelection() (always collapsed for inputs), so test the focus, not the selection.
  if (isEditableTarget(e.target) || isEditableTarget(document.activeElement)) return;
  const own = document.getSelection();
  if (own && !own.isCollapsed) return; // a selection in the app itself wins
  const sel = frameSelection(selectionFrame);
  if (!sel || !e.clipboardData) return;
  const div = document.createElement("div");
  for (let i = 0; i < sel.rangeCount; i++) div.appendChild(sel.getRangeAt(i).cloneContents());
  e.clipboardData.setData("text/plain", sel.toString());
  e.clipboardData.setData("text/html", div.innerHTML);
  e.preventDefault();
}

/** Window-level, once: blur of the app window toward a message frame, and copy. The message
 *  selection stays the one ⌘C copies for as long as it is highlighted: a click elsewhere in the
 *  app leaves it (the app's own selection, or a focused field, still wins in onCopy); a click
 *  into another message replaces it. */
export function installFrameFocus() {
  if (focusInstalled || typeof window === "undefined") return;
  focusInstalled = true;
  // `blur` on the window fires when focus moves into a frame; activeElement is the frame then.
  window.addEventListener("blur", () => setTimeout(reclaimFocus, 0));
  // The frame can also take focus without the window losing it (focusin on the iframe element).
  document.addEventListener("focusin", (e) => {
    if (isMailFrame(e.target as Element)) setTimeout(reclaimFocus, 0);
  });
  document.addEventListener("copy", onCopy);
}

// B6: frame heights per (message, width bucket), so a message opened again (J back, the
// hidden pre-render of the next thread) paints at its final height instead of 80 px and a
// jump. Quoted text hidden (the default) only; bounded.
const HEIGHT_CACHE_MAX = 2000;
const WIDTH_BUCKET_PX = 24;
const heights = new Map<string, number>();
/** The last frame width seen: frames in the reading column all share it. */
let lastWidth = 0;
const heightKey = (id: string, width: number) => `${id}|${Math.round(width / WIDTH_BUCKET_PX)}`;
export function cachedFrameHeight(id: string, width = lastWidth): number | undefined {
  return width ? heights.get(heightKey(id, width)) : undefined;
}
function rememberHeight(id: string, width: number, h: number) {
  if (!width || h <= 0) return;
  const k = heightKey(id, width);
  heights.delete(k);
  heights.set(k, h);
  if (heights.size > HEIGHT_CACHE_MAX) heights.delete(heights.keys().next().value as string);
}

interface Props {
  html: string;
  title: string;
  /** Content-ID → attachment file id, for inline (cid:) images. */
  cidFiles?: Record<string, string>;
  /** B6: the message id keys the height cache. */
  messageId?: string;
  /** B6 hidden pre-render: lay out and record the height only. Never resolves images (so a
   *  hidden frame never loads remote images), adds no listeners. */
  measureOnly?: boolean;
  /** Called once the document has loaded and its height is applied. */
  onStable?: (messageId: string | undefined) => void;
}

export const MailFrame = memo(function MailFrame({ html, title, cidFiles, messageId, measureOnly, onStable }: Props) {
  installFrameFocus();
  const ref = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(() => (messageId && cachedFrameHeight(messageId)) || 80);
  const [hasQuoted, setHasQuoted] = useState(false);
  const [showQuoted, setShowQuoted] = useState(false);
  const showQuotedRef = useRef(showQuoted);
  showQuotedRef.current = showQuoted;
  const srcDoc = useMemo(() => buildSrcDoc(html), [html]);
  const roRef = useRef<ResizeObserver | null>(null);

  // The real width before the first paint: a cached height for it wins over the guess.
  useLayoutEffect(() => {
    const w = ref.current?.clientWidth ?? 0;
    if (!w) return;
    lastWidth = w;
    const h = messageId ? cachedFrameHeight(messageId, w) : undefined;
    if (h) setHeight((prev) => (prev === h ? prev : h));
  }, [messageId]);

  const measure = useCallback(() => {
    const doc = ref.current?.contentDocument;
    const root = doc?.getElementById("pg-root");
    if (!root) return;
    const h = Math.ceil(root.getBoundingClientRect().height);
    const w = ref.current?.clientWidth ?? 0;
    if (messageId && !showQuotedRef.current) rememberHeight(messageId, w, h);
    setHeight((prev) => (Math.abs(prev - h) > 1 ? h : prev));
  }, [messageId]);

  const onLoad = useCallback(() => {
    const frame = ref.current;
    const doc = frame?.contentDocument;
    if (!doc) return;
    const root = doc.getElementById("pg-root");
    if (measureOnly) {
      measure();
      return;
    }
    setHasQuoted(!!doc.querySelector(".pg-quoted"));
    roRef.current?.disconnect();
    if (root) {
      // Measure on the next frame, not inside the observer's callback: resizing the frame there
      // resizes the conversation column (observed by ThreadView) in the same delivery, which
      // WebKit reports as a "ResizeObserver loop" error under load.
      let raf = 0;
      const ro = new ResizeObserver(() => {
        if (raf) return;
        raf = requestAnimationFrame(() => {
          raf = 0;
          measure();
        });
      });
      ro.observe(root);
      roRef.current = ro;
    }
    measure();
    onStable?.(messageId);
    const loadedDoc = doc;
    resolveImages(doc, cidFiles, () => ref.current?.contentDocument === loadedDoc);
    // No listeners on `doc`: WebKit never runs them (header). Links and focus are handled
    // outside the frame.
  }, [measure, cidFiles, measureOnly, onStable, messageId]);

  useEffect(() => () => roRef.current?.disconnect(), []);

  useLayoutEffect(() => {
    const style = ref.current?.contentDocument?.getElementById("pg-quoted-style") as HTMLStyleElement | null;
    if (style) style.textContent = showQuoted ? "" : HIDE_QUOTED_CSS;
  }, [showQuoted]);

  return (
    <div className="mail-frame" tabIndex={-1}>
      <iframe
        ref={ref}
        title={title}
        sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
        srcDoc={srcDoc}
        onLoad={onLoad}
        style={{ height }}
        tabIndex={-1}
      />
      {hasQuoted && (
        <button
          className="quoted-toggle"
          onClick={() => setShowQuoted((v) => !v)}
          data-tip={showQuoted ? "Hide quoted text" : "Show quoted text"}
          aria-expanded={showQuoted}
        >
          •••
        </button>
      )}
    </div>
  );
});
