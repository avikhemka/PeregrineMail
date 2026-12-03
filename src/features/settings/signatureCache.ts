// The signature library as the UI caches it (signatures_list; docs/m1-design.md
// "Signature library"). Read once and kept: the composer's "Change signature…" picker opens
// from the cache (no round trip on the keypress); Settings writes refresh it.

import { settingsApi, type Signature } from "./api";

let cached: Signature[] | null = null;
let loading: Promise<Signature[]> | null = null;
const subs = new Set<(l: Signature[]) => void>();

export function loadSignatures(): Promise<Signature[]> {
  loading ??= settingsApi.signaturesList().then(
    (l) => {
      cached = l;
      subs.forEach((f) => f(l));
      return l;
    },
    (e) => {
      loading = null;
      throw e;
    },
  );
  return loading;
}

export const peekSignatures = (): Signature[] | null => cached;

/** The library changed (Settings, a Gmail import): read it again. */
export function invalidateSignatures(): Promise<Signature[]> {
  loading = null;
  return loadSignatures();
}

/** Called with every fresh list (Settings keeps its view in step). */
export function onSignatures(f: (l: Signature[]) => void): () => void {
  subs.add(f);
  return () => subs.delete(f);
}

/** Short plain-text preview of a signature's HTML (first lines, images as “[image]”). */
export function signaturePreview(html: string, max = 80): string {
  const text = html
    .replace(/<img\b[^>]*>/gi, " [image] ")
    .replace(/<(br|\/p|\/div|\/tr|\/li)\b[^>]*>/gi, " · ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .replace(/^(\s*·\s*)+|(\s*·\s*)+$/g, "")
    .replace(/(\s*·\s*){2,}/g, " · ")
    .trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** "Gmail · a@b.com" for imported entries, else "Saved". */
export function sourceLabel(source: string): string {
  return source.startsWith("gmail:") ? `From Gmail (${source.slice(6)})` : "Saved here";
}
