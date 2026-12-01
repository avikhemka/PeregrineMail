// SRC-4: the server-search side of SearchSession (when it starts, cancels, refreshes) and the
// search bar's server line. The backend's merge is tested in Rust (search::eval_tests).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountRemote, RemoteStatus, ThreadPage, ThreadRow } from "../../lib/api";
import { PageCache, type PageFetcher } from "../../lib/pageCache";
import { SERVER_AUTO_BELOW, SERVER_AUTO_DELAY_MS, SERVER_AUTO_MIN_CHARS, SearchSession } from "./session";
import { serverLine } from "./serverStatus";

const row = (id: string, server = false): ThreadRow => ({
  id,
  accountId: "a1",
  subject: id,
  snippet: "",
  participants: [],
  messageCount: 1,
  unread: false,
  starred: false,
  hasAttachments: false,
  lastMessageAt: 0,
  ...(server ? { server: true } : {}),
});

const acct = (state: AccountRemote["state"], extra: Partial<AccountRemote> = {}): AccountRemote => ({
  accountId: "a1",
  state,
  detail: null,
  matched: 0,
  ...extra,
});

/** Backend model: `local(q)` local hits; once the server answered for q, `server` rows follow. */
function setup(local: (q: string) => number = () => 2) {
  const calls: string[] = [];
  const serverIds = new Map<string, string[]>();
  const search = vi.fn(async (q: string, offset: number, limit: number): Promise<ThreadPage> => {
    calls.push(q);
    const n = q.trim() ? local(q) : 0;
    const loc = Array.from({ length: n }, (_, i) => row(`${q}-${i}`));
    const srv = (serverIds.get(q.trim()) ?? []).map((id) => row(id, true));
    const all = [...loc, ...srv];
    return { total: all.length, offset, rows: all.slice(offset, offset + limit), ...(srv.length ? { serverTotal: srv.length } : {}) };
  });
  let rev = 0;
  const started: string[] = [];
  const remoteStart = vi.fn(async (q: string): Promise<RemoteStatus | null> => {
    started.push(q);
    return { searchId: `s${started.length}`, query: q, rev: ++rev, done: false, accounts: [acct("searching")] };
  });
  const remoteCancel = vi.fn(async (_q: string) => {});
  const base: PageFetcher<ThreadRow> = async () => ({ total: 0, rows: [] });
  const cache = new PageCache<ThreadRow>(base, { pageSize: 200 });
  const s = new SearchSession({ search, cache, baseFetcher: () => base, asOf: () => 1, remoteStart, remoteCancel });
  /** The engine answered: `ids` are the server-only threads for `q`. */
  const answer = (q: string, ids: string[], done = true) => {
    serverIds.set(q, ids);
    s.onRemote({ searchId: `s${started.length}`, query: q, rev: ++rev, done, accounts: [acct(done ? "done" : "searching", { matched: ids.length })] });
  };
  return { s, cache, calls, started, remoteStart, remoteCancel, answer };
}

describe("server search (SRC-4)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("starts by itself when local results are few and typing has paused", async () => {
    const { s, started } = setup(() => 2);
    s.input("inv");
    await vi.advanceTimersByTimeAsync(40);
    expect(s.total).toBe(2);
    expect(started).toEqual([]);
    // still typing: the pending auto start is dropped
    await vi.advanceTimersByTimeAsync(SERVER_AUTO_DELAY_MS - 100);
    s.input("invoice");
    await vi.advanceTimersByTimeAsync(SERVER_AUTO_DELAY_MS - 10);
    expect(started).toEqual([]);
    await vi.advanceTimersByTimeAsync(60);
    expect(started).toEqual(["invoice"]);
    expect(s.serverAsked).toBe(true);
    expect(s.serverBusy).toBe(true);
  });

  it("does not start by itself when local results are plenty, but ⌘↵ does", async () => {
    const { s, started } = setup(() => SERVER_AUTO_BELOW);
    s.input("report");
    await vi.advanceTimersByTimeAsync(SERVER_AUTO_DELAY_MS * 3);
    expect(started).toEqual([]);
    expect(s.serverAsked).toBe(false);
    await s.searchServer();
    expect(started).toEqual(["report"]);
    // the same text again asks nothing new
    await s.searchServer();
    expect(started).toEqual(["report"]);
  });

  it("⌘↵ flushes the text being typed first", async () => {
    const { s, started, calls } = setup(() => 50);
    s.input("quarterly ");
    await s.searchServer();
    expect(calls).toEqual(["quarterly "]);
    expect(started).toEqual(["quarterly"]);
  });

  it("server rows arrive after the local ones and the counts split", async () => {
    const { s, cache, answer } = setup(() => 2);
    s.input("inv");
    await vi.advanceTimersByTimeAsync(40);
    await s.searchServer();
    answer("inv", ["srv-1", "srv-2"]);
    await vi.advanceTimersByTimeAsync(10);
    expect(cache.total).toBe(4);
    expect(cache.get(0)!.server).toBeUndefined();
    expect(cache.get(2)!.id).toBe("srv-1");
    expect(cache.get(2)!.server).toBe(true);
    expect(s.total).toBe(2);
    expect(s.serverTotal).toBe(2);
    expect(s.serverBusy).toBe(false);
  });

  it("typing other text cancels the server search; stale events are ignored", async () => {
    const { s, cache, remoteCancel, answer } = setup(() => 1);
    s.input("inv");
    await vi.advanceTimersByTimeAsync(40);
    await s.searchServer();
    s.input("invx");
    expect(remoteCancel).toHaveBeenCalledTimes(1);
    // the cancel names the dropped text, so a late one can't stop a newer search
    expect(remoteCancel).toHaveBeenCalledWith("inv");
    expect(s.serverAsked).toBe(false);
    await vi.advanceTimersByTimeAsync(40);
    answer("inv", ["late"]); // the cancelled search's last event
    await vi.advanceTimersByTimeAsync(10);
    expect(s.remote).toBeNull();
    expect(cache.total).toBe(1);
    // whitespace-only edits keep the search
    await s.searchServer();
    s.input("invx ");
    expect(remoteCancel).toHaveBeenCalledTimes(1);
  });

  it("an older revision never replaces a newer one", async () => {
    const { s } = setup(() => 1);
    s.input("q");
    await vi.advanceTimersByTimeAsync(40);
    await s.searchServer();
    const st = s.remote!;
    s.onRemote({ ...st, rev: st.rev + 5, done: true });
    s.onRemote({ ...st, rev: st.rev + 1, done: false });
    expect(s.remote!.done).toBe(true);
  });

  it("closing search cancels it", async () => {
    const { s, remoteCancel } = setup(() => 0);
    s.input("nothing");
    await vi.advanceTimersByTimeAsync(40 + SERVER_AUTO_DELAY_MS);
    expect(s.serverAsked).toBe(true);
    s.close();
    expect(remoteCancel).toHaveBeenCalledTimes(1);
  });

  it("does not start by itself for very short text; ⌘↵ still asks", async () => {
    const { s, started } = setup(() => 0);
    const short = "ab".slice(0, SERVER_AUTO_MIN_CHARS - 1);
    s.input(short);
    await vi.advanceTimersByTimeAsync(40 + SERVER_AUTO_DELAY_MS * 2);
    expect(started).toEqual([]);
    await s.searchServer();
    expect(started).toEqual([short]);
  });

  it("⌘↵ on the same text retries when an account failed or was not connected", async () => {
    const { s, started, remoteStart } = setup(() => 1);
    s.input("invoice");
    await vi.advanceTimersByTimeAsync(40);
    remoteStart.mockImplementationOnce(async (q: string) => {
      started.push(q);
      return { searchId: "down", query: q, rev: 1, done: true, accounts: [acct("not-running")] };
    });
    await s.searchServer();
    expect(s.serverRetry).toBe(true);
    await s.searchServer();
    expect(started).toEqual(["invoice", "invoice"]);
    expect(s.serverRetry).toBe(false);
    expect(s.serverBusy).toBe(true);
    // a healthy search is not asked twice
    await s.searchServer();
    expect(started).toEqual(["invoice", "invoice"]);
  });

  it("a local-only session (no remote deps) never asks", async () => {
    const base: PageFetcher<ThreadRow> = async () => ({ total: 0, rows: [] });
    const cache = new PageCache<ThreadRow>(base, { pageSize: 200 });
    const s = new SearchSession({ search: async (_q, offset) => ({ total: 0, offset, rows: [] }), cache, baseFetcher: () => base, asOf: () => 1 });
    s.input("x");
    await vi.advanceTimersByTimeAsync(2000);
    await s.searchServer();
    expect(s.serverAsked).toBe(false);
  });
});

describe("server line", () => {
  const emails = new Map([
    ["a1", "me@work.test"],
    ["a2", "me@gmail.test"],
  ]);
  const st = (done: boolean, accounts: AccountRemote[]): RemoteStatus => ({ searchId: "s", query: "q", rev: 1, done, accounts });

  it("offers ⌘↵ before asking, then reports progress and the outcome", () => {
    expect(serverLine(null, false, 0, emails)).toMatchObject({ offer: true, text: "" });
    expect(serverLine(null, true, 0, emails)).toMatchObject({ busy: true, text: "searching the server…" });
    expect(serverLine(st(false, [acct("fetching")]), true, 2, emails)).toMatchObject({ busy: true, text: "2 more · searching the server…" });
    expect(serverLine(st(true, [acct("done")]), true, 3, emails)).toMatchObject({ busy: false, text: "3 more on the server", title: "" });
    expect(serverLine(st(true, [acct("done")]), true, 0, emails).text).toBe("nothing more on the server");
  });

  it("names the accounts that were not searched", () => {
    const l = serverLine(
      st(true, [acct("done"), { accountId: "a2", state: "unsupported", detail: "The server can’t search has:attachment", matched: 0 }]),
      true,
      1,
      emails,
    );
    expect(l.text).toBe("1 more on the server");
    expect(l.title).toBe("me@gmail.test: The server can’t search has:attachment");
    expect(serverLine(st(true, [acct("not-running")]), true, 0, emails)).toMatchObject({
      text: "server search unavailable",
      title: "me@work.test: Not connected\nPress ⌘↵ to try again",
      retry: true,
    });
    expect(serverLine(st(true, [acct("done")]), true, 0, emails).retry).toBe(false);
    expect(serverLine(st(true, [acct("failed", { detail: "Can’t reach the server" })]), true, 0, emails).text).toBe("server search failed");
  });
});
