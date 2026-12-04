// Browser-mock implementation of search_threads / search_recent* / search_remote_* (installed
// by src/lib/mock.ts). The mock "server" (SRC-4) answers after ~0.6 s with up to 3 threads the
// local query missed that share a word with it (subject or snippet, any case), so the
// "On the server" section can be seen without engines. `?serverfail=1` makes it fail.
// `?searchdelay=400` holds every local search answer that long (a slow search base: the gap
// between ↵ in the field and the results replacing the list).

import type { AccountSummary, Mailbox, Participant, RemoteStatus, ThreadPage, ThreadRow, View } from "../../lib/api";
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
  emit?: (event: string, payload: unknown) => void;
  params?: URLSearchParams;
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
  // SRC-4 mock server search: one current search; its threads follow the local hits.
  let remote: { status: RemoteStatus; ids: string[] } | null = null;
  let remoteSeq = 0;
  const serverRows = (query: string, hits: readonly T[]): T[] => {
    if (!remote || remote.status.query !== query.trim()) return [];
    const local = new Set(hits);
    return d
      .threads()
      .filter((t) => remote!.ids.includes(t.row.id) && !local.has(t))
      .sort((a, b) => b.row.lastMessageAt - a.row.lastMessageAt);
  };

  d.register("search_threads", async (args) => {
    const query = String(args.query ?? "");
    const offset = Number(args.offset ?? 0);
    const limit = Math.max(1, Math.min(1000, Number(args.limit ?? 200)));
    await d.latency(2, 6);
    const slow = Number(d.params?.get("searchdelay") ?? 0);
    if (slow > 0) await new Promise((r) => setTimeout(r, slow));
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
    const wire = (t: T) => (d.rowOf ? d.rowOf(t) : { ...t.row, participants: [...t.row.participants] });
    const server = serverRows(query, lastHits);
    const all = [...lastHits.map(wire), ...server.map((t) => ({ ...wire(t), server: true }))];
    return {
      total: all.length,
      offset,
      rows: all.slice(offset, offset + limit),
      ...(server.length ? { serverTotal: server.length } : {}),
    } satisfies ThreadPage;
  });

  d.register("search_remote_start", async (args) => {
    const query = String(args.query ?? "").trim();
    if (!query) {
      remote = null;
      return null;
    }
    const retry = remote?.status.accounts.some((a) => a.state === "failed" || a.state === "not-running");
    if (remote?.status.query === query && !retry) return remote.status;
    const searchId = `mock-search-${++remoteSeq}`;
    const accounts = d.accounts().map((a) => ({ accountId: a.id, state: "searching" as const, detail: null, matched: 0 }));
    remote = { status: { searchId, query, rev: remoteSeq * 10, done: false, accounts }, ids: [] };
    const fail = d.params?.get("serverfail") === "1";
    setTimeout(() => {
      if (remote?.status.searchId !== searchId) return;
      const words = query.toLowerCase().split(/\s+/).filter((w) => w.length > 2 && !w.includes(":"));
      const pred = compileLocal(query);
      const ctx = { inMailbox, now: new Date() };
      const found = fail
        ? []
        : d
            .threads()
            .filter((t) => t.role !== "trash" && t.role !== "spam")
            .filter((t) => !pred(rec(t), ctx))
            .filter((t) => words.some((w) => `${t.row.subject} ${t.row.snippet}`.toLowerCase().includes(w.slice(0, 3))))
            .slice(0, 3);
      remote.ids = found.map((t) => t.row.id);
      remote.status = {
        ...remote.status,
        rev: remote.status.rev + 1,
        done: true,
        accounts: remote.status.accounts.map((a) => ({
          ...a,
          state: fail ? ("failed" as const) : ("done" as const),
          detail: fail ? "Can’t reach the server" : null,
          matched: found.filter((t) => t.row.accountId === a.accountId).length,
        })),
      };
      d.emit?.("search:remote", remote.status);
    }, 600);
    return remote.status;
  });
  d.register("search_remote_cancel", async (args) => {
    const q = args.query == null ? null : String(args.query).trim();
    if (q === null || remote?.status.query === q) remote = null;
  });
  d.register("search_remote_status", async () => remote?.status ?? null);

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
