// Recipient parsing for the token field (CMP-5): typed text, pasted lists
// ("Ana Ruiz <ana@x.io>, ben@y.com; "Okafor, Ben" <b@z>"), mailto: links.

import type { Participant } from "../../lib/api";

const EMAIL = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/;

export function isValidEmail(s: string): boolean {
  return EMAIL.test(s.trim());
}

export interface ParsedRecipient extends Participant {
  valid: boolean;
}

/** Split on , ; or newlines that are outside quotes and angle brackets. */
export function splitRecipientList(text: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote = false;
  let angle = 0;
  for (const ch of text) {
    if (ch === '"') quote = !quote;
    else if (!quote && ch === "<") angle++;
    else if (!quote && ch === ">") angle = Math.max(0, angle - 1);
    if (!quote && angle === 0 && (ch === "," || ch === ";" || ch === "\n" || ch === "\r")) {
      if (cur.trim()) out.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** One recipient: `Name <a@b>`, `"Last, First" <a@b>`, `<a@b>`, `a@b`, `mailto:a@b`. */
export function parseRecipient(raw: string): ParsedRecipient | null {
  let s = raw.trim();
  if (!s) return null;
  s = s.replace(/^mailto:/i, "");
  const m = s.match(/^(.*?)<\s*([^<>]+?)\s*>\s*$/);
  let name: string | null = null;
  let email: string;
  if (m) {
    name = m[1].trim().replace(/^"(.*)"$/, "$1").replace(/\\"/g, '"').trim() || null;
    email = m[2].trim().replace(/^mailto:/i, "");
  } else {
    // "ana@x.io (Ana Ruiz)" form, else the whole thing
    const c = s.match(/^(\S+@\S+)\s*\((.+)\)$/);
    if (c) {
      email = c[1];
      name = c[2].trim() || null;
    } else {
      email = s.replace(/^"(.*)"$/, "$1");
    }
  }
  email = email.replace(/[.,;]+$/, "");
  return { name, email, valid: isValidEmail(email) };
}

/** Parse a pasted or typed list. Duplicates (case-insensitive) collapse to the first. */
export function parseRecipients(text: string): ParsedRecipient[] {
  const seen = new Set<string>();
  const out: ParsedRecipient[] = [];
  for (const part of splitRecipientList(text)) {
    const r = parseRecipient(part);
    if (!r) continue;
    const k = r.email.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(r);
  }
  return out;
}

/** True when the text holds a separator, i.e. the user meant more than one address. */
export function looksLikeList(text: string): boolean {
  return splitRecipientList(text).length > 1 || /[,;\n]\s*$/.test(text);
}

export function formatRecipient(p: Participant): string {
  if (!p.name) return p.email;
  const needsQuote = /[,;<>@"]/.test(p.name);
  return `${needsQuote ? `"${p.name.replace(/"/g, '\\"')}"` : p.name} <${p.email}>`;
}

/** Add recipients to a list, dropping addresses already present. */
export function addRecipients(list: readonly Participant[], add: readonly Participant[]): Participant[] {
  const seen = new Set(list.map((p) => p.email.toLowerCase()));
  const out = [...list];
  for (const p of add) {
    const k = p.email.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ name: p.name, email: p.email });
  }
  return out;
}

/** Most chips a collapsed field measures (one line never holds more). */
export const COLLAPSED_MEASURE_MAX = 40;

/**
 * A collapsed recipient field shows one line: how many chips (in order) fit in `avail` px
 * when each is `widths[i]` wide with `gap` between items, leaving room for the input
 * (`inputMin`) and, when some are hidden, the "+N more" chip (`moreWidth`). `total` is the
 * whole list (widths may cover only the first few). At least one chip shows.
 */
export function chipsThatFit(widths: readonly number[], total: number, gap: number, avail: number, moreWidth: number, inputMin: number): number {
  if (total === 0) return 0;
  let used = 0;
  const ends: number[] = [];
  for (const w of widths) {
    used += w + gap;
    ends.push(used);
  }
  if (widths.length >= total && ends[total - 1] + inputMin <= avail) return total;
  let k = 0;
  while (k < ends.length && ends[k] + moreWidth + gap + inputMin <= avail) k++;
  return Math.max(1, Math.min(k, total - 1));
}

/** The "+N more" chip's label and what it announces. */
export function moreLabel(hidden: readonly Participant[]): { text: string; aria: string; title: string } {
  const n = hidden.length;
  const names = hidden.slice(0, 25).map((p) => p.name || p.email);
  const rest = n - names.length;
  return {
    text: `+${n} more`,
    aria: `${n} more recipient${n === 1 ? "" : "s"} hidden. Show all`,
    title: names.join(", ") + (rest > 0 ? `, and ${rest} more` : ""),
  };
}
