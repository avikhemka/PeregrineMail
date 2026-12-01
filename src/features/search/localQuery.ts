// A small in-memory twin of the Rust search grammar, for the browser mock (`search_threads`
// without Tauri). Supports AND of terms, `-term`, `"phrases"`, `a OR b` between two terms,
// and the SRC-2 operators. Not the source of truth: src-tauri/src/search is.

import { tokenize } from "./operators";

export interface LocalRecord {
  subject: string;
  /** Snippet / body text. */
  text: string;
  /** Sender names and addresses. */
  from: string[];
  /** Recipient names and addresses. */
  to: string[];
  unread: boolean;
  starred: boolean;
  attachment: boolean;
  /** Unix seconds. */
  date: number;
  /** Only in Trash or Spam. */
  hidden: boolean;
}

export interface LocalCtx {
  /** Is the thread in this mailbox (role name like "inbox", or a folder/label name/path)? */
  inMailbox: (rec: LocalRecord, name: string) => boolean;
  now: Date;
}

type Pred = (r: LocalRecord, c: LocalCtx) => boolean;

const has = (hay: string, needle: string) => hay.toLowerCase().includes(needle.toLowerCase());
const anyHas = (xs: string[], needle: string) => xs.some((x) => has(x, needle));

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** Start of the named period in local time, or a relative instant; null = not a date (yet). */
export function resolveDate(v: string, now: Date): number | null {
  const s = v.trim().toLowerCase();
  let m: RegExpExecArray | null;
  const day = (y: number, mo: number, d: number) => new Date(y, mo, d).getTime() / 1000;
  if ((m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(s))) return day(+m[1], +m[2] - 1, +m[3]);
  if ((m = /^(\d{4})[-/](\d{1,2})$/.exec(s))) return day(+m[1], +m[2] - 1, 1);
  if ((m = /^(\d{4})$/.exec(s))) return day(+m[1], 0, 1);
  if ((m = /^(\d+)([hdwmy])$/.exec(s))) {
    const n = +m[1];
    const unit = { h: 3600, d: 86400, w: 7 * 86400, m: 30 * 86400, y: 365 * 86400 }[m[2] as "h"]!;
    return Math.floor(now.getTime() / 1000) - n * unit;
  }
  if (s === "today") return day(now.getFullYear(), now.getMonth(), now.getDate());
  if (s === "yesterday") return day(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  const mi = MONTHS.indexOf(s.slice(0, 3));
  if (mi >= 0 && /^[a-z]+$/.test(s) && (s.length === 3 || MONTHS[mi] === s.slice(0, 3))) {
    // a bare month is its most recent occurrence
    const y = mi > now.getMonth() ? now.getFullYear() - 1 : now.getFullYear();
    return day(y, mi, 1);
  }
  return null;
}

function termPred(raw: string, op: string | null, value: string): Pred | null {
  if (!op) {
    if (!value) return null;
    return (r) => has(r.subject, value) || has(r.text, value) || anyHas(r.from, value) || anyHas(r.to, value);
  }
  if (!value) return null; // half-typed operator: ignored, like the Rust parser
  switch (op) {
    case "from":
      return (r) => anyHas(r.from, value);
    case "to":
      return (r) => anyHas(r.to, value);
    case "subject":
      return (r) => has(r.subject, value);
    case "has":
      return value.toLowerCase().startsWith("attach") ? (r) => r.attachment : null;
    case "is": {
      const v = value.toLowerCase();
      if (v === "unread") return (r) => r.unread;
      if (v === "read") return (r) => !r.unread;
      if (v === "starred") return (r) => r.starred;
      if (v === "unstarred") return (r) => !r.starred;
      return null;
    }
    case "in":
    case "label": {
      const v = value.toLowerCase();
      if (v === "all" || v === "anywhere") return () => true;
      return (r, c) => c.inMailbox(r, v);
    }
    case "before":
    case "older_than":
      return (r, c) => {
        const t = resolveDate(value, c.now);
        return t === null ? true : r.date < t;
      };
    case "after":
    case "newer_than":
      return (r, c) => {
        const t = resolveDate(value, c.now);
        return t === null ? true : r.date >= t;
      };
    default:
      // unknown operator: treat the whole thing as text
      return termPred(raw, null, raw);
  }
}

const HIDDEN = /^-?(in|label):["“]?(trash|spam|junk|all|anywhere)/i;

/** Compile `query` to a predicate. An empty / operator-only-half-typed query matches all non-hidden threads. */
export function compileLocal(query: string): (r: LocalRecord, c: LocalCtx) => boolean {
  const toks = tokenize(query);
  const preds: Pred[] = [];
  const showHidden = toks.some((t) => HIDDEN.test(t.text));
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.text === "OR" || t.text === "AND") continue;
    let p = termPred(t.text, t.op, t.value);
    if (!p) continue;
    if (t.neg) {
      const inner = p;
      p = (r, c) => !inner(r, c);
    }
    // a OR b
    if (toks[i + 1]?.text === "OR" && toks[i + 2]) {
      const n = toks[i + 2];
      const q = termPred(n.text, n.op, n.value);
      if (q) {
        const a = p;
        const b = n.neg ? (r: LocalRecord, c: LocalCtx) => !q(r, c) : q;
        p = (r, c) => a(r, c) || b(r, c);
      }
      i += 2;
    }
    preds.push(p);
  }
  return (r, c) => (showHidden || !r.hidden) && preds.every((p) => p(r, c));
}
