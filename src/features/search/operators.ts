// Search query editing helpers (SRC-2): the token under the caret, operator hints,
// value completions and syntax spans for the highlighted input. Pure functions, no React.
// The grammar itself lives in Rust (src-tauri/src/search/parser.rs); this only needs to be
// close enough to help the user type it.

import type { Mailbox, Participant } from "../../lib/api";

export interface OperatorDef {
  /** What gets inserted ("from:" or the complete "has:attachment"). */
  insert: string;
  /** Label for the chip. */
  label: string;
  hint: string;
  /** Inserting it finishes the term (no value to type). */
  complete: boolean;
}

export const OPERATORS: OperatorDef[] = [
  { insert: "from:", label: "from:", hint: "Sender name or address", complete: false },
  { insert: "to:", label: "to:", hint: "Recipient name or address", complete: false },
  { insert: "subject:", label: "subject:", hint: "Words in the subject", complete: false },
  { insert: "in:", label: "in:", hint: "Folder, label or inbox, sent, trash…", complete: false },
  { insert: "is:unread", label: "is:unread", hint: "Unread conversations", complete: true },
  { insert: "is:starred", label: "is:starred", hint: "Starred conversations", complete: true },
  { insert: "has:attachment", label: "has:attachment", hint: "With attachments", complete: true },
  { insert: "after:", label: "after:", hint: "On or after a date: 2026-11-01, dec, 7d", complete: false },
  { insert: "before:", label: "before:", hint: "Before a date: 2026-11-01, yesterday, 1y", complete: false },
];

/** Operator names the parser understands (incl. aliases), for highlighting. */
const KNOWN = new Set(["from", "to", "subject", "in", "label", "is", "has", "before", "after", "older_than", "newer_than"]);

export interface Token {
  start: number;
  end: number;
  text: string;
  /** Leading "-" (negation) stripped from `op`/`value`. */
  neg: boolean;
  /** Operator name, lower case, when the token is `name:value`. */
  op: string | null;
  /** The value after the colon (quotes stripped), or the whole word. */
  value: string;
}

/** Split into whitespace-separated tokens; a double-quoted run ("…") stays in one token. */
export function tokenize(text: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < text.length) {
    while (i < text.length && /\s/.test(text[i])) i++;
    if (i >= text.length) break;
    const start = i;
    let quoted = false;
    while (i < text.length && (quoted || !/\s/.test(text[i]))) {
      if (text[i] === '"' || text[i] === "“" || text[i] === "”") quoted = !quoted;
      i++;
    }
    out.push(parseToken(text.slice(start, i), start));
  }
  return out;
}

function parseToken(raw: string, start: number): Token {
  const neg = raw.startsWith("-") && raw.length > 1;
  const body = neg ? raw.slice(1) : raw;
  const m = /^([a-zA-Z_]+):(.*)$/s.exec(body);
  const unq = (s: string) => s.replace(/^["“”]|["“”]$/g, "");
  return {
    start,
    end: start + raw.length,
    text: raw,
    neg,
    op: m ? m[1].toLowerCase() : null,
    value: unq(m ? m[2] : body),
  };
}

/** The token the caret is in or touching at its end; null when the caret follows a space. */
export function tokenAt(text: string, caret: number): Token | null {
  for (const t of tokenize(text)) if (caret > t.start && caret <= t.end) return t;
  return null;
}

export type Suggestion =
  | { kind: "operator"; op: OperatorDef }
  | { kind: "contact"; field: "from" | "to"; person: Participant }
  | { kind: "mailbox"; value: string; label: string; detail: string; accountId: string | null; role: string | null }
  | { kind: "date"; field: "before" | "after"; value: string; label: string };

/** What the caret position asks for (drives the dropdown). */
export type Want =
  | { kind: "operators"; prefix: string; token: Token | null }
  | { kind: "contacts"; field: "from" | "to"; prefix: string; token: Token }
  | { kind: "mailboxes"; prefix: string; token: Token }
  | { kind: "dates"; field: "before" | "after"; prefix: string; token: Token }
  | { kind: "none" };

export function wantAt(text: string, caret: number): Want {
  const t = tokenAt(text, caret);
  if (!t) return { kind: "operators", prefix: "", token: null };
  if (t.op === "from" || t.op === "to") return { kind: "contacts", field: t.op, prefix: t.value, token: t };
  if (t.op === "in" || t.op === "label") return { kind: "mailboxes", prefix: t.value, token: t };
  if (t.op === "before" || t.op === "after") return { kind: "dates", field: t.op, prefix: t.value, token: t };
  if (t.op === null && !t.text.includes('"') && /^[a-z_]+$/i.test(t.value) && t.value.length >= 1) {
    return { kind: "operators", prefix: t.value.toLowerCase(), token: t };
  }
  return { kind: "none" };
}

/** Operators whose name starts with `prefix` ("" = all). */
export function operatorSuggestions(prefix: string): Suggestion[] {
  const p = prefix.toLowerCase();
  return OPERATORS.filter((o) => o.insert.startsWith(p) && o.insert !== p).map((op) => ({ kind: "operator", op }));
}

const ROLE_VALUES: { value: string; label: string; role: string }[] = [
  { value: "inbox", label: "Inbox", role: "inbox" },
  { value: "sent", label: "Sent", role: "sent" },
  { value: "drafts", label: "Drafts", role: "drafts" },
  { value: "starred", label: "Starred", role: "starred" },
  { value: "archive", label: "Archive", role: "archive" },
  { value: "trash", label: "Trash", role: "trash" },
  { value: "spam", label: "Spam", role: "spam" },
  { value: "all", label: "All mail (incl. Trash and Spam)", role: "all" },
];

/** Quote a value when it holds spaces or quotes. */
export function quoteValue(v: string): string {
  return /[\s"]/.test(v) ? `"${v.replace(/"/g, "")}"` : v;
}

/** in: values: the unified roles, then every non-role folder/label (by path), deduped. */
export function mailboxSuggestions(prefix: string, mailboxes: readonly Mailbox[], accountEmail: (id: string) => string, limit = 8): Suggestion[] {
  const p = prefix.toLowerCase();
  const out: Suggestion[] = [];
  for (const r of ROLE_VALUES) {
    if (r.value.startsWith(p) || r.label.toLowerCase().startsWith(p)) {
      out.push({ kind: "mailbox", value: r.value, label: r.label, detail: "All accounts", accountId: null, role: r.role });
    }
  }
  const seen = new Set<string>();
  for (const m of mailboxes) {
    if (m.role || m.path === "Peregrine" || m.path.startsWith("Peregrine/")) continue;
    const path = m.path.replace(/^(\[Gmail\]\/|INBOX[/.])/i, "");
    const key = path.toLowerCase();
    if (seen.has(key)) continue;
    const name = path.split("/").pop() ?? path;
    if (!(key.startsWith(p) || name.toLowerCase().startsWith(p) || (p.length > 1 && key.includes(p)))) continue;
    seen.add(key);
    out.push({ kind: "mailbox", value: path, label: path, detail: accountEmail(m.accountId), accountId: m.accountId, role: null });
  }
  return out.slice(0, limit);
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** Date shortcuts for before:/after:, relative to `now`. */
export function dateSuggestions(field: "before" | "after", prefix: string, now: Date): Suggestion[] {
  const month = MONTHS[now.getMonth()];
  const lastMonth = MONTHS[(now.getMonth() + 11) % 12];
  const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const weekAgo = new Date(now.getTime() - 7 * 86_400_000);
  const opts: [string, string][] =
    field === "after"
      ? [["today", "Today"], ["yesterday", "Since yesterday"], ["7d", "Last 7 days"], ["30d", "Last 30 days"], [month, `Since 1 ${cap(month)}`], [iso(weekAgo), iso(weekAgo)]]
      : [["today", "Before today"], ["7d", "Older than 7 days"], ["30d", "Older than 30 days"], ["1y", "Older than a year"], [lastMonth, `Before ${cap(lastMonth)}`], [String(now.getFullYear()), `Before ${now.getFullYear()}`]];
  const p = prefix.toLowerCase();
  return opts.filter(([v]) => v.startsWith(p) && v !== p).map(([value, label]) => ({ kind: "date", field, value, label }));
}

const cap = (s: string) => s[0].toUpperCase() + s.slice(1);

/** Text inserted for a suggestion (the whole term, with its operator). */
export function suggestionText(s: Suggestion): { text: string; complete: boolean } {
  switch (s.kind) {
    case "operator":
      return { text: s.op.insert, complete: s.op.complete };
    case "contact":
      return { text: `${s.field}:${s.person.email}`, complete: true };
    case "mailbox":
      return { text: `in:${quoteValue(s.value)}`, complete: true };
    case "date":
      return { text: `${s.field}:${s.value}`, complete: true };
  }
}

/**
 * Replace `token` (or insert at `caret` when null) with the suggestion. Complete terms get a
 * trailing space so the next keystroke starts a new term. Keeps a leading "-".
 */
export function applySuggestion(text: string, caret: number, token: Token | null, s: Suggestion): { text: string; caret: number } {
  const { text: ins, complete } = suggestionText(s);
  const neg = token?.neg ? "-" : "";
  const start = token ? token.start : caret;
  const end = token ? token.end : caret;
  const before = text.slice(0, start);
  const sep = before && !/\s$/.test(before) ? " " : "";
  const after = text.slice(end);
  // complete terms end with a space (an existing one is reused); the caret goes after it
  const tail = complete && !after.startsWith(" ") ? " " : "";
  const next = `${before}${sep}${neg}${ins}${tail}${after}`;
  const pos = before.length + sep.length + neg.length + ins.length + (complete ? 1 : 0);
  return { text: next, caret: Math.min(pos, next.length) };
}

export type SpanKind = "op" | "value" | "neg" | "or" | "text" | "space" | "quote";

/** Syntax spans for the highlighted input mirror (covers every character of `text`). */
export function highlight(text: string): { kind: SpanKind; text: string }[] {
  const out: { kind: SpanKind; text: string }[] = [];
  let at = 0;
  for (const t of tokenize(text)) {
    if (t.start > at) out.push({ kind: "space", text: text.slice(at, t.start) });
    let raw = t.text;
    if (t.neg) {
      out.push({ kind: "neg", text: "-" });
      raw = raw.slice(1);
    }
    const colon = raw.indexOf(":");
    if (t.op && KNOWN.has(t.op) && colon > 0) {
      out.push({ kind: "op", text: raw.slice(0, colon + 1) });
      if (colon + 1 < raw.length) out.push({ kind: "value", text: raw.slice(colon + 1) });
    } else if (raw === "OR" || raw === "AND" || raw === "NOT") {
      out.push({ kind: "or", text: raw });
    } else if (/^["“]/.test(raw)) {
      out.push({ kind: "quote", text: raw });
    } else {
      out.push({ kind: "text", text: raw });
    }
    at = t.end;
  }
  if (at < text.length) out.push({ kind: "space", text: text.slice(at) });
  return out;
}

/** The operator terms in a query, for the "filters" summary and tests. */
export function activeFilters(text: string): { op: string; value: string; neg: boolean }[] {
  return tokenize(text)
    .filter((t) => t.op && KNOWN.has(t.op) && t.value)
    .map((t) => ({ op: t.op!, value: t.value, neg: t.neg }));
}
