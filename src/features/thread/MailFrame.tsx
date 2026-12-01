// READ-2: message HTML in a sandboxed iframe.
//
// Security model (see docs/m1-design.md, W4 notes):
//   sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
//   - no allow-scripts: nothing in the message can execute, ever. Scripts,
//     inline handlers and javascript: URLs are all dead in a script-less sandbox.
//   - allow-same-origin is what lets the *parent* read contentDocument to size
//     the frame, hide/show quoted text and intercept link clicks. The dangerous
//     combination is allow-scripts + allow-same-origin (the frame could remove
//     its own sandbox); with scripts off there is no code on the other side.
//   - CSP meta inside the srcdoc: default-src 'none'; img-src data: cid:;
//     style-src 'unsafe-inline' — no network fetches at all (remote images,
//     fonts, CSS imports, tracking pixels are blocked; READ-3).
//   - forms can't submit (no allow-forms); no top navigation.
//   The HTML has already been sanitised in Rust (W3); this is defence in depth.

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { inTauri } from "../../lib/api";
import { dispatchKey } from "../../app/keyboard";

const FRAME_CSP = "default-src 'none'; img-src data: cid:; style-src 'unsafe-inline'";

// Styles for the message document. Light-authored: mail is designed for light
// grounds, so in dark mode the frame sits on a dimmed paper card instead.
const FRAME_BASE_CSS = `
html{color-scheme:light;-webkit-text-size-adjust:100%}
html,body{margin:0;padding:0;background:transparent}
body{font:15px/1.55 -apple-system,BlinkMacSystemFont,"Helvetica Neue",sans-serif;color:#1d232b;overflow-wrap:anywhere;word-break:normal}
#pg-root{display:flow-root;overflow-x:auto}
#pg-root>:first-child{margin-top:0}
p{margin:0 0 .8em}
img{max-width:100%;height:auto}
table{max-width:100%!important}
a{color:#335a86}
pre,code{font:13px/1.45 ui-monospace,"SF Mono",Menlo,monospace;white-space:pre-wrap}
blockquote{margin:.4em 0 .4em .2em;padding:0 0 0 .9em;border-left:2px solid #d6d0c2;color:#5b626c}
.pg-quoted{color:#5b626c}
hr{border:0;border-top:1px solid #e3ded2}
`;
const HIDE_QUOTED_CSS = ".pg-quoted{display:none!important}";

export function buildSrcDoc(html: string): string {
  return (
    `<!doctype html><html><head><meta charset="utf-8">` +
    `<meta http-equiv="Content-Security-Policy" content="${FRAME_CSP}">` +
    `<base target="_blank"><style>${FRAME_BASE_CSS}</style>` +
    `<style id="pg-quoted-style">${HIDE_QUOTED_CSS}</style>` +
    `</head><body><div id="pg-root">${html}</div></body></html>`
  );
}

async function openExternal(url: string) {
  if (!/^(https?:|mailto:)/i.test(url)) return;
  if (inTauri) {
    const { openUrl } = await import("@tauri-apps/plugin-opener");
    await openUrl(url);
  } else {
    window.open(url, "_blank", "noopener,noreferrer");
  }
}

interface Props {
  html: string;
  title: string;
}

export const MailFrame = memo(function MailFrame({ html, title }: Props) {
  const ref = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(80);
  const [hasQuoted, setHasQuoted] = useState(false);
  const [showQuoted, setShowQuoted] = useState(false);
  const srcDoc = useMemo(() => buildSrcDoc(html), [html]);
  const roRef = useRef<ResizeObserver | null>(null);

  const measure = useCallback(() => {
    const doc = ref.current?.contentDocument;
    const root = doc?.getElementById("pg-root");
    if (!root) return;
    const h = Math.ceil(root.getBoundingClientRect().height);
    setHeight((prev) => (Math.abs(prev - h) > 1 ? h : prev));
  }, []);

  const onLoad = useCallback(() => {
    const frame = ref.current;
    const doc = frame?.contentDocument;
    if (!doc) return;
    const root = doc.getElementById("pg-root");
    setHasQuoted(!!doc.querySelector(".pg-quoted"));
    roRef.current?.disconnect();
    if (root) {
      const ro = new ResizeObserver(measure);
      ro.observe(root);
      roRef.current = ro;
    }
    measure();
    // Links open in the system browser; nothing navigates inside the app.
    // <area href> (image maps) and middle-click (auxclick) too: otherwise
    // WebKit's target=_blank asks for a new window, which Tauri denies.
    const open = (e: MouseEvent) => {
      const a = (e.target as Element | null)?.closest?.("a[href], area[href]") as HTMLAnchorElement | HTMLAreaElement | null;
      if (!a) return;
      e.preventDefault();
      void openExternal(a.href);
    };
    doc.addEventListener("click", open);
    doc.addEventListener("auxclick", (e) => {
      if (e.button === 1) open(e);
    });
    // Keep shortcuts working after a click into the message.
    doc.addEventListener("keydown", (e) => dispatchKey(e));
  }, [measure]);

  useEffect(() => () => roRef.current?.disconnect(), []);

  useLayoutEffect(() => {
    const style = ref.current?.contentDocument?.getElementById("pg-quoted-style") as HTMLStyleElement | null;
    if (style) style.textContent = showQuoted ? "" : HIDE_QUOTED_CSS;
  }, [showQuoted]);

  return (
    <div className="mail-frame">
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
          title={showQuoted ? "Hide quoted text" : "Show quoted text"}
          aria-expanded={showQuoted}
        >
          •••
        </button>
      )}
    </div>
  );
});
