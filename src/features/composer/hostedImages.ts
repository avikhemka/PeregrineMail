// Hosted (https) images in signatures, shown through the core image proxy.
//
// The webview CSP is `img-src 'self' data: blob:`, so a signature's hosted logo (the usual
// Gmail case) can't load in the composer or the Settings signature editor as-is, and the
// CSP must not be widened (the webview would then contact arbitrary hosts). Instead:
//   - toDisplay(): before HTML goes into an editable DOM, hosted <img src> become
//     <img data-pg-hosted="https://…"> (no src: nothing is fetched by the webview);
//   - resolveHosted(): fills each such img with a data: URL from `remote_image` (the Rust
//     proxy: public hosts only, raster only, cached), in the background — the editor is
//     usable at once and the logo appears when it arrives; failures leave it blank;
//   - toStored(): every read of the editor's HTML puts the original URL back as `src` and
//     drops the marker, so stored drafts, saved signatures and sent mail keep the hosted URL
//     (never the proxied data: copy, which would otherwise become a cid: part).
// In the composer only images inside the signature block are proxied: quoted mail keeps
// READ-3's rule (remote images load only when asked).

import { readingApi } from "../thread/readingApi";
import { signatureRanges } from "./signature";

export const HOSTED_ATTR = "data-pg-hosted";
const HOSTED_RE = /\sdata-pg-hosted="([^"]*)"/;
const IMG_TAG = /<img\b[^>]*>/gi;
const SRC_ATTR = /\ssrc="[^"]*"/;
const HOSTED_SRC = /\ssrc="\s*(https?:\/\/[^"]*?)\s*"/i;

/** Hosted image sources → markers (no src), in the whole HTML or (`signatureOnly`, the
 *  composer) only inside signature blocks. Idempotent; string-based (HTML from the core's
 *  sanitiser or the DOM serialiser: double-quoted attributes). */
export function toDisplay(html: string, signatureOnly = false): string {
  if (!/<img\b/i.test(html) || !/\ssrc="\s*https?:/i.test(html)) return html;
  const mark = (part: string) =>
    part.replace(IMG_TAG, (tag) => {
      if (HOSTED_RE.test(tag)) return tag;
      const m = tag.match(HOSTED_SRC);
      return m ? tag.replace(m[0], ` ${HOSTED_ATTR}="${m[1]}"`) : tag;
    });
  if (!signatureOnly) return mark(html);
  let out = "";
  let at = 0;
  for (const [a, b] of signatureRanges(html)) {
    out += html.slice(at, a) + mark(html.slice(a, b));
    at = b;
  }
  return out + html.slice(at);
}

/** Editor HTML → stored / sent HTML: markers back to `src="<hosted url>"`. Cheap when there
 *  are none (runs on every keystroke). Expects serialised DOM (double-quoted attributes). */
export function toStored(html: string): string {
  if (!html.includes(HOSTED_ATTR)) return html;
  return html.replace(IMG_TAG, (tag) => {
    const m = tag.match(HOSTED_RE);
    if (!m) return tag;
    const rest = tag.replace(m[0], "").replace(SRC_ATTR, "");
    return rest.replace(/^<img\b/i, `<img src="${m[1]}"`);
  });
}

// data: URL per hosted URL for this session (the Rust side caches too).
const cache = new Map<string, Promise<string>>();
function proxied(url: string): Promise<string> {
  let p = cache.get(url);
  if (!p) {
    p = readingApi.remoteImage(url);
    p.catch(() => cache.delete(url));
    if (cache.size > 100) cache.delete(cache.keys().next().value as string);
    cache.set(url, p);
  }
  return p;
}

/** Fill marked images under `root` from the proxy (background; never blocks). */
export function resolveHosted(root: HTMLElement | null | undefined): void {
  if (!root) return;
  for (const img of root.querySelectorAll<HTMLImageElement>(`img[${HOSTED_ATTR}]:not([src])`)) {
    const url = img.getAttribute(HOSTED_ATTR) ?? "";
    if (!/^https?:\/\//i.test(url)) continue;
    proxied(url).then(
      (data) => {
        if (img.isConnected && img.getAttribute(HOSTED_ATTR) === url && !img.getAttribute("src")) img.src = data;
      },
      () => {},
    );
  }
}
