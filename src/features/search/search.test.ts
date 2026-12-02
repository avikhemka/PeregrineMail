import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ThreadPage, ThreadRow } from "../../lib/api";
import { PageCache, type PageFetcher } from "../../lib/pageCache";
import { activeFilters, applySuggestion, dateSuggestions, highlight, mailboxSuggestions, operatorSuggestions, tokenAt, wantAt } from "./operators";
import { compileLocal, resolveDate, type LocalRecord } from "./localQuery";
import { SearchSession } from "./session";

// ── operators ─────────────────────────────────────────────────────────

describe("query editing", () => {
  it("finds the token under the caret, quotes included", () => {
    const t = 'from:ana "quarterly rep';
    expect(tokenAt(t, 3)).toMatchObject({ op: "from", value: "ana" });
    expect(tokenAt(t, t.length)).toMatchObject({ op: null, value: "quarterly rep" });
    expect(tokenAt("a b ", 4)).toBeNull();
    expect(tokenAt("-in:trash", 9)).toMatchObject({ neg: true, op: "in", value: "trash" });
  });

  it("knows what the caret wants", () => {
    expect(wantAt("", 0)).toMatchObject({ kind: "operators", prefix: "" });
    expect(wantAt("fr", 2)).toMatchObject({ kind: "operators", prefix: "fr" });
    expect(wantAt("from:al", 7)).toMatchObject({ kind: "contacts", field: "from", prefix: "al" });
    expect(wantAt("to:", 3)).toMatchObject({ kind: "contacts", field: "to", prefix: "" });
    expect(wantAt("x in:rec", 8)).toMatchObject({ kind: "mailboxes", prefix: "rec" });
    expect(wantAt("before:2", 8)).toMatchObject({ kind: "dates", field: "before" });
    expect(wantAt("subject:x", 9)).toEqual({ kind: "none" });
  });

  it("suggests operators by prefix", () => {
    expect(operatorSuggestions("i").map((s) => (s.kind === "operator" ? s.op.insert : ""))).toEqual(["in:", "is:unread", "is:starred"]);
    expect(operatorSuggestions("").length).toBe(9); // every SRC-2 operator
  });

  it("applies a completion in place, keeping negation, spacing complete terms", () => {
    const t = "invoice -fr";
    const tok = tokenAt(t, t.length)!;
    expect(applySuggestion(t, t.length, tok, operatorSuggestions("fr")[0])).toEqual({ text: "invoice -from:", caret: 14 });
    const t2 = "from:al report";
    const tok2 = tokenAt(t2, 7)!;
    const r = applySuggestion(t2, 7, tok2, { kind: "contact", field: "from", person: { name: "Alice", email: "alice@x.test" } });
    expect(r.text).toBe("from:alice@x.test report");
    expect(r.caret).toBe("from:alice@x.test ".length);
    const r3 = applySuggestion("is", 2, tokenAt("is", 2), operatorSuggestions("is")[0]);
    expect(r3).toEqual({ text: "is:unread ", caret: 10 });
    // inserting at an empty caret after text adds the separating space
    expect(applySuggestion("bob", 3, null, operatorSuggestions("has")[0]).text).toBe("bob has:attachment ");
  });

  it("completes in: with roles first, then labels/folders (quoted when needed)", () => {
    const mbs = [
      { id: "1", accountId: "a", name: "Receipts", path: "Receipts", role: null, kind: "label" as const, unread: 0, total: 0 },
      { id: "2", accountId: "b", name: "Big Clients", path: "INBOX/Big Clients", role: null, kind: "folder" as const, unread: 0, total: 0 },
      { id: "3", accountId: "a", name: "Inbox", path: "INBOX", role: "inbox", kind: "label" as const, unread: 0, total: 0 },
    ];
    const s = mailboxSuggestions("", mbs, (id) => `${id}@x`);
    expect(s.slice(0, 2).map((x) => (x.kind === "mailbox" ? x.value : ""))).toEqual(["inbox", "sent"]);
    const big = mailboxSuggestions("big", mbs, () => "");
    expect(big).toHaveLength(1);
    expect(applySuggestion("in:big", 6, tokenAt("in:big", 6), big[0]).text).toBe('in:"Big Clients" ');
  });

  it("offers relative dates", () => {
    const now = new Date(2026, 11, 1);
    expect(dateSuggestions("after", "", now).map((s) => (s.kind === "date" ? s.value : ""))).toContain("7d");
    expect(dateSuggestions("before", "1", now).map((s) => (s.kind === "date" ? s.value : ""))).toEqual(["1y"]);
  });

  it("highlights operators, values, negation and OR, covering every character", () => {
    const t = 'from:ana  -is:unread "q r" OR x';
    const spans = highlight(t);
    expect(spans.map((s) => s.text).join("")).toBe(t);
    expect(spans.filter((s) => s.kind === "op").map((s) => s.text)).toEqual(["from:", "is:"]);
    expect(spans.find((s) => s.kind === "neg")!.text).toBe("-");
    expect(spans.find((s) => s.kind === "or")!.text).toBe("OR");
    expect(activeFilters(t)).toEqual([
      { op: "from", value: "ana", neg: false },
      { op: "is", value: "unread", neg: true },
    ]);
  });
});

// ── local (mock) query ────────────────────────────────────────────────

describe("mock search grammar", () => {
  const now = new Date(2026, 11, 1, 12);
  const rec = (p: Partial<LocalRecord>): LocalRecord => ({
    subject: "",
    text: "",
    from: [],
    to: [],
    unread: false,
    starred: false,
    attachment: false,
    date: now.getTime() / 1000,
    hidden: false,
    ...p,
  });
  const ctx = { now, inMailbox: (r: LocalRecord, n: string) => (n === "inbox" && r.subject.includes("[in]")) || (n === "trash" && r.hidden) };
  const m = (q: string, r: LocalRecord) => compileLocal(q)(r, ctx);

  it("honours operators", () => {
    const r = rec({ subject: "Quarterly report [in]", from: ["Ana", "ana@x.test"], unread: true, attachment: true });
    expect(m("from:ana", r)).toBe(true);
    expect(m("from:bob", r)).toBe(false);
    expect(m("subject:quarterly is:unread has:attachment in:inbox", r)).toBe(true);
    expect(m("-is:unread", r)).toBe(false);
    expect(m("is:starred OR has:attachment", r)).toBe(true);
    expect(m("after:7d", r)).toBe(true);
    expect(m("before:2026-11-01", r)).toBe(false);
    expect(m("from:", r)).toBe(true); // half-typed: constrains nothing
  });

  it("hides trash/spam unless asked", () => {
    const r = rec({ subject: "x", hidden: true });
    expect(m("x", r)).toBe(false);
    expect(m("x in:trash", r)).toBe(true);
  });

  it("resolves dates", () => {
    expect(resolveDate("2026-11-05", now)).toBe(new Date(2026, 10, 5).getTime() / 1000);
    expect(resolveDate("dec", now)).toBe(new Date(2026, 11, 1).getTime() / 1000);
    expect(resolveDate("de", now)).toBeNull();
  });
});

// ── session (search as you type) ──────────────────────────────────────

const row = (id: string): ThreadRow => ({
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
});

function setup(latency: (q: string) => number = () => 5) {
  const calls: string[] = [];
  const search = vi.fn(
    (q: string, offset: number, limit: number) =>
      new Promise<ThreadPage>((resolve) => {
        calls.push(q);
        const ids = q.trim() ? [`${q}-1`, `${q}-2`, `${q}-3`] : [];
        setTimeout(() => resolve({ total: ids.length, offset, rows: ids.slice(offset, offset + limit).map(row) }), latency(q));
      }),
  );
  const base: PageFetcher<ThreadRow> = async (offset) => ({ total: 2, rows: offset === 0 ? [row("base-1"), row("base-2")] : [] });
  const cache = new PageCache<ThreadRow>(base, { pageSize: 200 });
  const notified: number[] = [];
  cache.subscribe(() => notified.push(cache.total ?? -1));
  const results: string[] = [];
  const s = new SearchSession({ search, cache, baseFetcher: () => base, asOf: () => 7, onResults: (q) => results.push(q) });
  return { s, cache, search, calls, results, notified };
}

describe("SearchSession", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("Q2: the first keystroke goes out at once (no debounce); results install atomically", async () => {
    const { s, cache, calls, results, notified } = setup();
    await cache.ensure(0, 1);
    s.input("inv");
    expect(calls).toEqual(["inv"]); // synchronously, no timer
    await vi.advanceTimersByTimeAsync(6);
    expect(results).toEqual(["inv"]);
    expect(cache.total).toBe(3);
    expect(cache.get(0)!.id).toBe("inv-1");
    expect(cache.page(0)!.asOf).toBe(7);
    // never an empty (total null) frame between the base view and the results
    expect(notified.every((t) => t >= 0)).toBe(true);
    expect(s.applied).toBe("inv");
  });

  it("Q2: keystrokes while a query is in flight coalesce into one trailing query (latest text)", async () => {
    const { s, calls, results, cache } = setup(() => 10);
    s.input("i");
    s.input("in");
    s.input("inv");
    expect(calls).toEqual(["i"]);
    expect(s.pending).toBe(true);
    await vi.advanceTimersByTimeAsync(10); // "i" lands, "inv" goes out
    expect(calls).toEqual(["i", "inv"]);
    await vi.advanceTimersByTimeAsync(10);
    expect(results).toEqual(["i", "inv"]);
    expect(cache.get(0)!.id).toBe("inv-1");
    expect(s.pending).toBe(false);
  });

  it("Q2: clearing the box while a query is in flight puts the base back at once; the stale answer never shows", async () => {
    const { s, cache, results } = setup(() => 80);
    await cache.ensure(0, 1);
    s.input("a");
    await vi.advanceTimersByTimeAsync(20);
    s.input("");
    await vi.advanceTimersByTimeAsync(200);
    expect(results).toEqual([]); // no results (and no cursor reset) for a cleared box
    expect(s.applied).toBeNull();
    expect(s.pending).toBe(false);
    expect(cache.get(0)!.id).toBe("base-1");
  });

  it("Q2: an in-flight answer is shown only while the newest text extends it", async () => {
    const { s, calls, results } = setup(() => 20);
    s.input("inv");
    s.input("invo"); // extends "inv": its answer is a fine interim view
    await vi.advanceTimersByTimeAsync(20);
    expect(results).toEqual(["inv"]);
    await vi.advanceTimersByTimeAsync(20);
    expect(results).toEqual(["inv", "invo"]);
    s.input("invoX");
    s.input("rec"); // a different word: "invoX" is stale and dropped
    await vi.advanceTimersByTimeAsync(20);
    expect(calls).toEqual(["inv", "invo", "invoX", "rec"]);
    await vi.advanceTimersByTimeAsync(20);
    expect(results).toEqual(["inv", "invo", "rec"]);
  });

  it("latest wins: a slow older response never replaces a newer one", async () => {
    const { s, cache, results } = setup((q) => (q === "a" ? 80 : 5));
    s.input("a");
    await vi.advanceTimersByTimeAsync(30); // "a" in flight (slow)
    s.input("ab");
    void s.flush(); // Enter: don't wait for "a"
    await vi.advanceTimersByTimeAsync(40); // "ab" done
    expect(cache.get(0)!.id).toBe("ab-1");
    await vi.advanceTimersByTimeAsync(100); // "a" lands late
    expect(cache.get(0)!.id).toBe("ab-1");
    expect(results).toEqual(["ab"]);
  });

  it("ignores superseded rejections", async () => {
    const { s, cache } = setup();
    let n = 0;
    (s as unknown as { deps: { search: unknown } }).deps.search = () =>
      ++n === 1 ? Promise.reject({ code: "superseded", message: "x" }) : Promise.resolve({ total: 1, offset: 0, rows: [row("ok")] });
    s.input("x");
    await vi.advanceTimersByTimeAsync(30);
    expect(s.status).not.toBe("error");
    s.input("xy");
    await vi.advanceTimersByTimeAsync(30);
    expect(cache.get(0)!.id).toBe("ok");
  });

  it("a refresh of the old results while a new query runs never leaves it stuck loading", async () => {
    // Backend model: a call with different text interrupts the running one (`superseded`).
    const calls: string[] = [];
    let running: { q: string; reject: (e: unknown) => void } | null = null;
    const search = (q: string, offset: number) =>
      new Promise<ThreadPage>((resolve, reject) => {
        calls.push(q);
        if (running && running.q !== q) running.reject({ code: "superseded", message: "superseded" });
        const me = { q, reject };
        running = me;
        setTimeout(() => {
          if (running === me) running = null;
          resolve({ total: 1, offset, rows: [row(`${q}-1`)] });
        }, 20);
      });
    const base: PageFetcher<ThreadRow> = async () => ({ total: 0, rows: [] });
    const cache = new PageCache<ThreadRow>(base, { pageSize: 200 });
    const s = new SearchSession({ search, cache, baseFetcher: () => base, asOf: () => 1 });
    s.input("from:alice");
    await vi.advanceTimersByTimeAsync(60);
    expect(cache.get(0)!.id).toBe("from:alice-1");
    s.input("from:bob");
    await vi.advanceTimersByTimeAsync(30); // "from:bob" in flight
    const r = cache.refresh(); // mail:changed with the old fetcher
    await vi.advanceTimersByTimeAsync(100);
    await r;
    expect(s.status).toBe("ready");
    expect(s.applied).toBe("from:bob");
    expect(cache.get(0)!.id).toBe("from:bob-1");
    expect(calls.filter((q) => q === "from:alice")).toHaveLength(1); // the old text was not re-sent
  });

  it("a superseded answer for the newest query is retried", async () => {
    const { s, cache } = setup();
    let n = 0;
    (s as unknown as { deps: { search: unknown } }).deps.search = () =>
      ++n === 1 ? Promise.reject({ code: "superseded", message: "x" }) : Promise.resolve({ total: 1, offset: 0, rows: [row("again")] });
    s.input("x");
    await vi.advanceTimersByTimeAsync(30);
    expect(n).toBe(2);
    expect(s.status).toBe("ready");
    expect(cache.get(0)!.id).toBe("again");
  });

  it("shows other errors", async () => {
    const { s } = setup();
    (s as unknown as { deps: { search: unknown } }).deps.search = () => Promise.reject({ code: "internal", message: "boom" });
    s.input("x");
    await vi.advanceTimersByTimeAsync(30);
    expect(s.status).toBe("error");
    expect(s.error).toBe("boom");
  });

  it("clearing the query or closing puts the base view back", async () => {
    const { s, cache } = setup();
    s.input("q");
    await vi.advanceTimersByTimeAsync(40);
    expect(cache.get(0)!.id).toBe("q-1");
    s.input("");
    await vi.advanceTimersByTimeAsync(40);
    expect(s.applied).toBeNull();
    expect(cache.get(0)!.id).toBe("base-1");
    s.input("z");
    await vi.advanceTimersByTimeAsync(40);
    s.close();
    await vi.advanceTimersByTimeAsync(5);
    expect(cache.get(0)!.id).toBe("base-1");
    // input after close is ignored
    s.input("late");
    await vi.advanceTimersByTimeAsync(40);
    expect(cache.get(0)!.id).toBe("base-1");
  });

  it("Enter (flush) runs the pending query at once; later pages use the same query", async () => {
    const { s, cache, calls } = setup();
    s.input("abc");
    void s.flush(); // nothing queued: the keystroke already went out
    expect(calls).toEqual(["abc"]);
    await vi.advanceTimersByTimeAsync(10);
    const p = cache.refresh(); // mail:changed → same query
    await vi.advanceTimersByTimeAsync(10);
    await p;
    expect(calls).toEqual(["abc", "abc"]);
  });

  it("search:base (B9) re-reads the query on screen once; ignored with no results shown", async () => {
    const { s, calls } = setup();
    s.onBase(); // nothing applied yet
    expect(calls).toEqual([]);
    s.input("abc");
    void s.flush();
    await vi.advanceTimersByTimeAsync(10);
    s.onBase();
    await vi.advanceTimersByTimeAsync(10);
    expect(calls).toEqual(["abc", "abc"]);
    s.close();
    s.onBase();
    await vi.advanceTimersByTimeAsync(10);
    expect(calls).toEqual(["abc", "abc"]);
  });

  it("closing drops an in-flight response", async () => {
    const { s, cache } = setup(() => 50);
    s.input("slow");
    await vi.advanceTimersByTimeAsync(30);
    s.close();
    await vi.advanceTimersByTimeAsync(100);
    expect(s.applied).toBeNull();
    expect(cache.get(0)?.id ?? null).not.toBe("slow-1");
  });
});
