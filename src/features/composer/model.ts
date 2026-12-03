// Composer state that doesn't need React: provisional fields for an instant
// open (before draftCreate answers), merging the backend's draft into what the
// user already typed, From switching, and identity ordering (CMP-2).

import type { Participant, ThreadDetail } from "../../lib/api";
import type { ComposeKind, DraftState, Identity } from "./api-compose";
import { applySignature, signatureFor } from "./signature";

export interface ComposerFields {
  to: Participant[];
  cc: Participant[];
  bcc: Participant[];
  subject: string;
}

export type FieldName = keyof ComposerFields | "body" | "from";

const lc = (s: string) => s.toLowerCase();

function prefixed(prefix: "Re" | "Fwd", subject: string): string {
  const s = subject.trim();
  const re = prefix === "Re" ? /^(re|aw|sv)\s*:/i : /^(fwd?|wg)\s*:/i;
  return re.test(s) ? s : `${prefix}: ${s}`;
}

/**
 * Best-effort recipients/subject from the thread we already have in memory, so
 * the composer renders on the keypress. The backend's draft replaces these
 * fields unless the user has edited them.
 */
export function provisionalFields(kind: ComposeKind, detail: ThreadDetail | undefined, mine: Set<string>): ComposerFields {
  const empty: ComposerFields = { to: [], cc: [], bcc: [], subject: "" };
  if (kind === "new" || !detail) return empty;
  const subject = prefixed(kind === "forward" ? "Fwd" : "Re", detail.subject);
  if (kind === "forward") return { ...empty, subject };
  const msgs = detail.messages.filter((m) => !m.draft);
  const isMe = (p: Participant) => mine.has(lc(p.email));
  const last = [...msgs].reverse().find((m) => !m.from.some(isMe)) ?? msgs[msgs.length - 1];
  if (!last) return { ...empty, subject };
  const fromMe = last.from.some(isMe);
  const to = fromMe ? last.to : last.from;
  if (kind === "reply") return { ...empty, to: dedupe(to), subject };
  const toKeys = new Set(to.map((p) => lc(p.email)));
  const cc = [...(fromMe ? [] : last.to), ...last.cc].filter((p) => !isMe(p) && !toKeys.has(lc(p.email)));
  return { ...empty, to: dedupe(to), cc: dedupe(cc), subject };
}

function dedupe(ps: readonly Participant[]): Participant[] {
  const seen = new Set<string>();
  return ps.filter((p) => {
    const k = lc(p.email);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** CMP-2: default first, then the given order, duplicate account+address dropped. */
export function switcherOrder(ids: readonly Identity[]): Identity[] {
  const seen = new Set<string>();
  const out: Identity[] = [];
  const push = (i: Identity) => {
    const k = `${i.accountId}\u0000${lc(i.email)}`;
    if (seen.has(k)) return;
    seen.add(k);
    out.push(i);
  };
  ids.filter((i) => i.isDefault).slice(0, 1).forEach(push);
  ids.forEach(push);
  return out;
}

/** Switching From: swap the signature block in place (the new identity's default for this
 *  kind of draft) and mark From as the user's choice. */
export function switchFrom(bodyHtml: string, to: Identity, kind: ComposeKind = "new"): { bodyHtml: string; patch: { fromIdentityId: string; bodyHtml: string } } {
  const next = applySignature(bodyHtml, { email: to.email, signatureHtml: signatureFor(to, kind) });
  return { bodyHtml: next, patch: { fromIdentityId: to.id, bodyHtml: next } };
}

/**
 * Merge the backend's draft into the composer: fields the user has touched
 * keep the user's value; From follows the backend until the user picks one.
 * Body: untouched → the backend's (signature + quote); touched → the user's
 * text followed by the backend's.
 */
export function mergeServerDraft(
  local: ComposerFields & { bodyHtml: string },
  server: DraftState,
  touched: ReadonlySet<FieldName>,
): ComposerFields & { bodyHtml: string; bodyAppended: boolean } {
  const pick = <K extends keyof ComposerFields>(k: K) => (touched.has(k) ? local[k] : server[k]);
  let bodyHtml = server.bodyHtml;
  let bodyAppended = false;
  if (touched.has("body")) {
    bodyHtml = local.bodyHtml + server.bodyHtml;
    bodyAppended = true;
  }
  return { to: pick("to"), cc: pick("cc"), bcc: pick("bcc"), subject: pick("subject"), bodyHtml, bodyAppended };
}

/** Body text check for "send an empty message?" (ignores signature + quote). */
export function hasOwnText(bodyHtml: string): boolean {
  const own = bodyHtml
    .replace(/<div\b[^>]*data-peregrine-signature[\s\S]*$/i, "")
    .replace(/<(blockquote|div)\b[^>]*(data-peregrine-quote|gmail_quote)[\s\S]*$/i, "");
  return own.replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").trim().length > 0;
}
