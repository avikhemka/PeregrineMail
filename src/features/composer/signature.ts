// CMP-9 signature swap, the TS twin of `apply_signature` (docs/m1-design.md
// "Identity"): remove every <div data-peregrine-signature> wrapper (balanced
// <div> matching, case-insensitive) and insert the new identity's block where
// the first one was; with none, just before the quoted text; else at the end.
// A wrapper without a matching </div> is left alone. Text outside the wrapper
// is never touched. String-based so it runs (and is tested) without a DOM.

import type { ComposeKind, Identity } from "./api-compose";

const OPEN_SIG = /<div\b[^>]*\bdata-peregrine-signature\b[^>]*>/i;
const QUOTE_MARKERS = [
  /<[a-z]+\b[^>]*\bdata-peregrine-quote\b/i,
  /<[a-z]+\b[^>]*\bclass="[^"]*\bgmail_quote\b/i,
  /<[a-z]+\b[^>]*\bid="divRplyFwdMsg"/i,
  /<[a-z]+\b[^>]*\bclass="[^"]*\bmoz-cite-prefix\b/i,
  /<blockquote\b/i,
];

function escapeAttr(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

export function signatureBlock(identity: Pick<Identity, "email" | "signatureHtml">): string {
  if (!identity.signatureHtml) return "";
  return `<div data-peregrine-signature="${escapeAttr(identity.email)}">${identity.signatureHtml}</div>`;
}

/** [start, end) of every balanced signature block (`<div data-peregrine-signature>`). */
export function signatureRanges(html: string): [number, number][] {
  const out: [number, number][] = [];
  const re = new RegExp(OPEN_SIG.source, "gi");
  for (let m = re.exec(html); m; m = re.exec(html)) {
    const end = matchDiv(html, m.index);
    if (end < 0) continue;
    out.push([m.index, end]);
    re.lastIndex = end;
  }
  return out;
}

/** End index (exclusive) of the <div> opened at `start`, or -1 if unbalanced. */
function matchDiv(html: string, start: number): number {
  const re = /<(\/?)div\b[^>]*>/gi;
  re.lastIndex = start;
  let depth = 0;
  for (let m = re.exec(html); m; m = re.exec(html)) {
    depth += m[1] ? -1 : 1;
    if (depth === 0) return m.index + m[0].length;
  }
  return -1;
}

export function stripSignatures(html: string): { html: string; at: number | null } {
  let out = html;
  let at: number | null = null;
  let from = 0;
  for (;;) {
    const rest = out.slice(from);
    const m = rest.match(OPEN_SIG);
    if (!m || m.index === undefined) break;
    const start = from + m.index;
    const end = matchDiv(out, start);
    if (end < 0) {
      from = start + m[0].length; // unbalanced: leave it
      continue;
    }
    out = out.slice(0, start) + out.slice(end);
    if (at === null) at = start;
    from = start;
  }
  return { html: out, at };
}

function quoteStart(html: string): number | null {
  let best: number | null = null;
  for (const re of QUOTE_MARKERS) {
    const m = html.match(re);
    if (m && m.index !== undefined && (best === null || m.index < best)) best = m.index;
  }
  return best;
}

export function applySignature(html: string, identity: Pick<Identity, "email" | "signatureHtml">): string {
  const { html: stripped, at } = stripSignatures(html);
  const block = signatureBlock(identity);
  if (!block) return stripped;
  const pos = at ?? quoteStart(stripped) ?? stripped.length;
  return stripped.slice(0, pos) + block + stripped.slice(pos);
}

/** The identity's default signature for a draft of `kind`: new emails, or replies and
 *  forwards (signature library; falls back to the new-email one for older payloads). */
export function signatureFor(identity: Pick<Identity, "signatureHtml" | "replySignatureHtml">, kind: ComposeKind): string {
  return kind === "new" ? identity.signatureHtml : (identity.replySignatureHtml ?? identity.signatureHtml);
}

/** Library id of the identity's default for `kind` (null = none). */
export function signatureIdFor(identity: Pick<Identity, "signatureId" | "replySignatureId" | "replySameAsNew">, kind: ComposeKind): string | null {
  if (kind === "new" || identity.replySameAsNew !== false) return identity.signatureId ?? null;
  return identity.replySignatureId ?? null;
}
