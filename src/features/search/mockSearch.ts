// Browser-mock implementation of search_threads / search_recent* (installed by src/lib/mock.ts).

import type { AccountSummary, Mailbox, Participant, ThreadPage, ThreadRow, View } from "../../lib/api";
import { compileLocal, type LocalRecord } from "./localQuery";

interface MockThreadLike {
  row: ThreadRow;
  role: string;
  labels: string[];
  senders: Participant[];
  inSent: boolean;
}

type Handler = (args: Record<string, unknown>) => Promise<unknown>;

export interface SearchMockDeps<T extends MockThreadLike> {
  register: (cmd: string, h: Handler) => void;
  threads: () => readonly T[];
  mailboxes: () => readonly Mailbox[];
  accounts: () => readonly AccountSummary[];
  /** The mock's own view membership test. */
  matches: (t: T, v: View) => boolean;
  latency: (lo: number, hi: number) => Promise<void>;
  /** The wire row for a thread (with categoryIds); default: a copy of `row`. */
  rowOf?: (t: T) => ThreadRow;
}

const ROLE_ALIASES: Record<string, string> = { junk: "spam", "sent mail": "sent", "all mail": "all" };
const UNIFIED = new Set(["inbox", "sent", "drafts", "trash", "spam", "starred", "all"]);
const RECENT_KEY = "pg.mock.recentSearches";

function loadRecent(): string[] {
  try {
    const raw = localStorage.getItem(RECENT_KEY);
    return raw ? (JSON.parse(raw) as string[]) : [];
  } catch {
    return [];
  }
}

function saveRecent(l: string[]) {
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(l));
  } catch {
    /* private window: in-memory only */
  }
}

export function installSearchMock<T extends MockThreadLike>(d: SearchMockDeps<T>): void {
  const records = new WeakMap<T, LocalRecord>();
  const rec = (t: T): LocalRecord => {
    // rows change in place (triage), so only cache the text parts
    let r = records.get(t);
    if (!r) {
      const acc = d.accounts().find((a) => a.id === t.row.accountId);
      const people = (ps: Participant[]) => ps.flatMap((p) => [p.name ?? "", p.email]).filter(Boolean);
      r = {
        subject: t.row.subject,
        text: t.row.snippet,
        from: people(t.senders),
        to: t.inSent ? people(t.row.participants) : acc ? [acc.displayName, acc.email] : [],
        unread: false,
        starred: false,
        attachment: false,
        date: 0,
        hidden: false,
      };
      records.set(t, r);
    }
    r.unread = t.row.unread;
    r.starred = t.row.starred;
    r.attachment = t.row.hasAttachments;
    r.date = t.row.lastMessageAt;
    r.hidden = t.role === "trash" || t.role === "spam";
    return r;
  };
  const byRecord = new WeakMap<LocalRecord, T>();

  const inMailbox = (r: LocalRecord, name: string): boolean => {
    const t = byRecord.get(r);
    if (!t) return false;
    const n = ROLE_ALIASES[name] ?? name;
    if (UNIFIED.has(n)) return d.matches(t, { kind: "role", role: n as "inbox" });
    if (n === "archive") return d.matches(t, { kind: "mailbox", id: `${t.row.accountId}:archive` });
    return d
      .mailboxes()
      .filter((m) => m.accountId === t.row.accountId)
      .some((m) => {
        const path = m.path.toLowerCase().replace(/^(\[gmail\]\/|inbox[/.])/, "");
        return (path === n || m.name.toLowerCase() === n || m.role === n) && d.matches(t, { kind: "mailbox", id: m.id });
      });
  };

  let lastQuery = "";
  let lastHits: T[] = [];
  let lastAt = 0;

  d.register("search_threads", async (args) => {
    const query = String(args.query ?? "");
    const offset = Number(args.offset ?? 0);
    const limit = Math.max(1, Math.min(1000, Number(args.limit ?? 200)));
    await d.latency(2, 6);
    if (!query.trim()) return { total: 0, offset, rows: [] } satisfies ThreadPage;
    const now = Date.now();
    // the result list is reused for paging the same query (as the Rust result cache does)
    if (query !== lastQuery || now - lastAt > 1000 || offset === 0) {
      const pred = compileLocal(query);
      const ctx = { inMailbox, now: new Date() };
      lastHits = [];
      for (const t of d.threads()) {
        const r = rec(t);
        byRecord.set(r, t);
        if (pred(r, ctx)) lastHits.push(t);
      }
      lastHits.sort((a, b) => b.row.lastMessageAt - a.row.lastMessageAt);
      lastQuery = query;
    }
    lastAt = now;
    return {
      total: lastHits.length,
      offset,
      rows: lastHits.slice(offset, offset + limit).map((t) => (d.rowOf ? d.rowOf(t) : { ...t.row, participants: [...t.row.participants] })),
    } satisfies ThreadPage;
  });

  let recent = loadRecent();
  d.register("search_recent", async () => [...recent]);
  d.register("search_recent_add", async (args) => {
    const q = String(args.query ?? "").trim();
    if (q) {
      recent = [q, ...recent.filter((x) => x !== q)].slice(0, 20);
      saveRecent(recent);
    }
    return [...recent];
  });
  d.register("search_recent_clear", async () => {
    recent = [];
    saveRecent(recent);
  });
}
