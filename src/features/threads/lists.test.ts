// Wave 3 "lists": change scoping (Q3), the per-view first-page cache (B2), row reuse and
// optimistic counts (P2).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Mailbox, ThreadRow, View } from "../../lib/api";
import { createActionContext, createActions, createOverlay } from "../../lib/overlay";
import { PageCache, type PageFetcher } from "../../lib/pageCache";
import type { SplitSummary } from "../splits/api";
import { changeScope } from "./changeScope";
import { adjustMailboxes, adjustSplits, COUNT_HOLD_MAX_MS, CountGate, PatchCarry, setCountsClock } from "./optimisticCounts";
import { ProjectedRows } from "../triage/projected";
import { sameRow } from "./useThreadPages";
import {
  changeSeq,
  clearViewPages,
  firstPageFor,
  noteInput,
  noteViewChange,
  pageState,
  peekFirstPage,
  prefetchTargets,
  prefetchViews,
  putFirstPage,
  splitOfThread,
  stopPrefetch,
  type FirstPage,
} from "./viewPages";

function row(id: string, extra: Partial<ThreadRow> = {}): ThreadRow {
  return {
    id,
    accountId: "g",
    subject: id,
    snippet: "",
    participants: [{ name: "A", email: "a@x" }],
    messageCount: 1,
    unread: false,
    starred: false,
    hasAttachments: false,
    lastMessageAt: 1000,
    ...extra,
  };
}
/** A first page read now (changeSeq() as its read stamp). */
const page = (ids: string[], asOf = 0, extra: Partial<FirstPage> = {}): FirstPage => ({
  rows: ids.map((i) => row(i)),
  total: ids.length,
  totalExact: true,
  version: "v1",
  asOf,
  seq: changeSeq(),
  ...extra,
});

describe("Q3 changeScope", () => {
  it("thread commits and unknown classes refresh everything", () => {
    expect(changeScope({ classes: ["Thread"] })).toEqual({ list: "all", splits: true, mailboxes: "now" });
    expect(changeScope({ classes: ["Message", "Thread"] }).list).toBe("all");
    expect(changeScope({ classes: ["Bogus"] }).splits).toBe(true);
    expect(changeScope({ classes: [] }).list).toBe("all");
  });
  it("bodies touch only lists holding the thread; tasks and contacts nothing", () => {
    expect(changeScope({ classes: ["Message"] })).toEqual({ list: "touched", splits: false, mailboxes: false });
    expect(changeScope({ classes: ["MessageBody", "File"] }).list).toBe("touched");
    expect(changeScope({ classes: ["Task"] })).toEqual({ list: false, splits: false, mailboxes: false });
    expect(changeScope({ classes: ["Contact", "ContactBook", "ProcessState"] }).list).toBe(false);
  });
  it("folder status refetches the sidebar lazily, labels at once", () => {
    expect(changeScope({ classes: ["Folder"] })).toEqual({ list: false, splits: false, mailboxes: "lazy" });
    expect(changeScope({ classes: ["Folder", "Label"] }).mailboxes).toBe("now");
  });
});

describe("B2 per-view first pages", () => {
  beforeEach(() => clearViewPages());

  it("a page with no change since it was read is fresh", () => {
    putFirstPage("role:inbox", page(["a", "b"], 5));
    expect(pageState("role:inbox", peekFirstPage("role:inbox")!)).toBe("fresh");
    expect(firstPageFor("role:inbox")?.rows.map((r) => r.id)).toEqual(["a", "b"]);
  });

  it("a change naming a held row makes it stale (a confirmed action can't reappear)", () => {
    noteViewChange(["a"]); // before the read: already in the rows
    putFirstPage("role:inbox", page(["a", "b"], 5));
    expect(pageState("role:inbox", peekFirstPage("role:inbox")!)).toBe("fresh");
    noteViewChange(["b"]);
    expect(firstPageFor("role:inbox")).toBeUndefined();
  });

  it("changes naming other threads only (new mail) leave it usable", () => {
    putFirstPage("role:inbox", page(["a"], 5));
    noteViewChange(["z"]);
    expect(pageState("role:inbox", peekFirstPage("role:inbox")!)).toBe("usable");
    expect(firstPageFor("role:inbox")).toBeDefined();
  });

  it("a change naming no threads makes every page stale; split-only changes spare other views", () => {
    putFirstPage("role:inbox", page(["a"], 5));
    putFirstPage("split:s1", page(["b"], 5));
    noteViewChange(null, true);
    expect(firstPageFor("role:inbox")).toBeDefined();
    expect(firstPageFor("split:s1")).toBeUndefined();
    noteViewChange([]);
    expect(firstPageFor("role:inbox")).toBeUndefined();
  });

  it("a body for a held row is soft: the page stays usable", () => {
    putFirstPage("role:inbox", page(["a"], 5));
    noteViewChange(["a"], false, true);
    expect(pageState("role:inbox", peekFirstPage("role:inbox")!)).toBe("usable");
  });

  it("an older read never replaces a newer one; the LRU keeps 8 views", () => {
    const old = page(["old"]);
    noteViewChange(["x"]);
    putFirstPage("role:inbox", page(["new"]));
    putFirstPage("role:inbox", old);
    expect(peekFirstPage("role:inbox")!.rows[0].id).toBe("new");
    for (let i = 0; i < 8; i++) putFirstPage(`mailbox:${i}`, page([`r${i}`], 10));
    expect(peekFirstPage("role:inbox")).toBeUndefined();
    expect(peekFirstPage("mailbox:7")).toBeDefined();
  });

  it("pages read before the change log's horizon are stale", () => {
    putFirstPage("role:inbox", page(["a"], 0));
    for (let i = 1; i <= 512; i++) noteViewChange(["zz"]);
    expect(firstPageFor("role:inbox")).toBeDefined();
    noteViewChange(["zz"]);
    expect(firstPageFor("role:inbox")).toBeUndefined();
  });

  it("splitOfThread finds the split whose cached page holds a thread", () => {
    putFirstPage("split:news", page(["n1", "n2"], 1));
    putFirstPage("role:inbox", page(["n1"], 1));
    expect(splitOfThread("n2")).toBe("news");
    expect(splitOfThread("x")).toBeUndefined();
  });

  it("prefetch targets: adjacent splits first, then g targets; never the current view", () => {
    const t = prefetchTargets({ kind: "split", id: "b" }, ["a", "b", "c", "d"]);
    expect(t.slice(0, 3)).toEqual([
      { kind: "split", id: "c" },
      { kind: "split", id: "a" },
      { kind: "role", role: "starred" },
    ]);
    expect(t.some((v) => v.kind === "split" && v.id === "b")).toBe(false);
    expect(t.length).toBeLessThanOrEqual(7);
    const plain = prefetchTargets({ kind: "role", role: "sent" }, null);
    expect(plain[0]).toEqual({ kind: "role", role: "inbox" });
    expect(plain.some((v) => v.kind === "role" && v.role === "sent")).toBe(false);
  });
});

describe("B2 idle prefetch", () => {
  beforeEach(() => {
    clearViewPages();
    vi.useFakeTimers();
  });
  afterEach(() => {
    stopPrefetch();
    vi.useRealTimers();
  });

  it("reads each target's first page once, skips fresh ones, re-reads stale ones with their version", async () => {
    const calls: string[] = [];
    let asOf = 10;
    const name = (v: View) => (v.kind === "role" ? v.role : v.id);
    const fetch = vi.fn(async (v: View, since: string | undefined) => {
      calls.push(`${name(v)}:${since ?? "-"}`);
      if (since) return { unchanged: true as const, asOf, seq: changeSeq() };
      return { page: page([`${name(v)}-1`], asOf) };
    });
    const targets: View[] = [
      { kind: "role", role: "starred" },
      { kind: "role", role: "sent" },
    ];
    prefetchViews({ targets, current: "role:inbox", fetch, syncing: false, delayMs: 0 });
    await vi.runAllTimersAsync();
    expect(calls).toEqual(["starred:-", "sent:-"]);
    expect(firstPageFor("role:starred")?.rows[0].id).toBe("starred-1");
    asOf = 20;
    noteViewChange(["sent-1"]);
    await vi.runAllTimersAsync();
    // sent held the changed thread (stale) and is re-read with its version (unchanged costs no
    // rows); starred only lacks possible new rows (usable): shown as is, refreshed when opened.
    expect(calls).toEqual(["starred:-", "sent:-", "sent:v1"]);
    expect(peekFirstPage("role:sent")!.asOf).toBe(20);
    expect(firstPageFor("role:sent")).toBeDefined();
  });

  it("while syncing only stale pages are re-read", async () => {
    const calls: string[] = [];
    const fetch = vi.fn(async (v: View, since: string | undefined) => {
      calls.push(`${v.kind === "role" ? v.role : v.id}:${since ?? "-"}`);
      return { page: page([`${v.kind === "role" ? v.role : v.id}-1`], 30) };
    });
    putFirstPage("role:starred", page(["s1"], 10));
    putFirstPage("role:sent", page(["t1"], 10));
    noteViewChange(["t1"]);
    noteViewChange(["new"]);
    prefetchViews({ targets: [{ kind: "role", role: "starred" }, { kind: "role", role: "sent" }], current: "role:inbox", fetch, syncing: true, delayMs: 0 });
    await vi.runAllTimersAsync();
    expect(calls).toEqual(["sent:v1"]);
  });
});

describe("B2 prefetch after changes (reads per action)", () => {
  beforeEach(() => {
    clearViewPages();
    vi.useFakeTimers();
  });
  afterEach(() => {
    stopPrefetch();
    vi.useRealTimers();
  });
  const name = (v: View) => (v.kind === "role" ? v.role : v.id);

  it("waits for input to be idle, then re-reads only the likeliest stale targets", async () => {
    const calls: string[] = [];
    const fetch = vi.fn(async (v: View) => {
      calls.push(name(v));
      return { page: page(["x"], 1) };
    });
    const targets: View[] = ["a", "b", "c", "d", "e"].map((id) => ({ kind: "split", id }));
    prefetchViews({ targets, current: "role:inbox", fetch, syncing: false, delayMs: 0 });
    await vi.runAllTimersAsync();
    expect(calls).toEqual(["a", "b", "c", "d", "e"]);
    calls.length = 0;
    // Fast triage: a key every 200 ms, each confirmed by an event naming no threads.
    for (let i = 0; i < 10; i++) {
      noteInput();
      noteViewChange(null);
      await vi.advanceTimersByTimeAsync(200);
    }
    expect(calls).toEqual([]); // nothing read while keys keep coming
    await vi.runAllTimersAsync();
    expect(calls).toEqual(["a", "b", "c"]); // then one re-read of the three likeliest
  });

  it("a full pass asked for during a pass is not lost", async () => {
    const calls: string[] = [];
    let release: (() => void) | null = null;
    const fetch = vi.fn(async (v: View) => {
      calls.push(name(v));
      if (!release) await new Promise<void>((r) => (release = r));
      return { page: page([name(v)], 1) };
    });
    prefetchViews({ targets: [{ kind: "role", role: "starred" }], current: "role:inbox", fetch, syncing: false, delayMs: 0 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toEqual(["starred"]);
    prefetchViews({ targets: [{ kind: "role", role: "starred" }, { kind: "role", role: "sent" }], current: "role:inbox", fetch, syncing: false, delayMs: 0 });
    release!();
    await vi.runAllTimersAsync();
    expect(calls).toEqual(["starred", "sent"]);
  });

  it("a full pass waits for quiet input and drops its old targets when new ones come", async () => {
    const calls: string[] = [];
    let release: (() => void) | null = null;
    const fetch = vi.fn(async (v: View) => {
      calls.push(name(v));
      if (name(v) === "a") await new Promise<void>((r) => (release = r));
      return { page: page([name(v)], 1) };
    });
    noteInput();
    prefetchViews({ targets: ["a", "b", "c"].map((id) => ({ kind: "split", id }) as View), current: "role:inbox", fetch, syncing: false, delayMs: 0 });
    // Keys keep coming: no read.
    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(100);
      noteInput();
    }
    expect(calls).toEqual([]);
    await vi.advanceTimersByTimeAsync(300);
    expect(calls).toEqual(["a"]);
    // A view switch while "a" is being read: the old pass stops after it (no b, c).
    prefetchViews({ targets: ["x", "y"].map((id) => ({ kind: "split", id }) as View), current: "split:a", fetch, syncing: false, delayMs: 0 });
    release!();
    await vi.runAllTimersAsync();
    expect(calls).toEqual(["a", "x", "y"]);
  });
});

describe("Q3 PageCache keeps equal rows", () => {
  it("a refresh with equal rows keeps the row objects and the page array", async () => {
    let n = 0;
    const fetcher: PageFetcher<ThreadRow> = async (offset, limit) => {
      n++;
      const rows = ["a", "b", "c"].slice(offset, offset + limit).map((id) => row(id, id === "b" && n > 2 ? { unread: true } : {}));
      return { total: 3, rows, asOf: n };
    };
    const c = new PageCache<ThreadRow>(fetcher, { pageSize: 10, idOf: (r) => r.id, same: sameRow });
    await c.ensure(0, 3);
    const first = c.page(0)!.rows;
    await c.refresh();
    expect(c.page(0)!.rows).toBe(first);
    await c.refresh();
    const third = c.page(0)!.rows;
    expect(third).not.toBe(first);
    expect(third[0]).toBe(first[0]);
    expect(third[1]).not.toBe(first[1]);
    expect(third[1].unread).toBe(true);
    expect(c.firstPage()).toMatchObject({ total: 3, totalExact: true });
  });

  it("sameRow compares every shown field", () => {
    expect(sameRow(row("a"), row("a"))).toBe(true);
    expect(sameRow(row("a"), row("a", { snippet: "x" }))).toBe(false);
    expect(sameRow(row("a"), row("a", { participants: [{ name: "B", email: "a@x" }] }))).toBe(false);
    expect(sameRow(row("a", { categoryIds: ["i"] }), row("a", { categoryIds: ["i"] }))).toBe(true);
    expect(sameRow(row("a", { categoryIds: ["i"] }), row("a", { categoryIds: ["j"] }))).toBe(false);
  });
});

describe("P2 optimistic counts", () => {
  const mb = (id: string, role: string | null, unread: number, total: number): Mailbox => ({ id, accountId: "g", name: id, path: id, role, kind: "label", unread, total });
  const MBS = [mb("g-inbox", "inbox", 5, 10), mb("g-all", "all", 7, 50), mb("g-trash", "trash", 0, 3)];
  const ctx = createActionContext([{ id: "g", provider: "google" }], MBS);
  const A = createActions(ctx);
  const INBOX: View = { kind: "role", role: "inbox" };
  const setup = () => {
    let n = 0;
    return createOverlay({ ctx, now: () => 0, newId: () => `t${++n}` });
  };
  const inbox = (r: Mailbox[]) => r.find((m) => m.id === "g-inbox")!;
  const commit = (id: string) => ({ kind: "mail" as const, event: { accountId: "g", classes: ["Thread"], threadIds: [id], messageIds: [] } });

  it("Mark done on an unread inbox thread drops the inbox badge at once, once", () => {
    const ov = setup();
    const carry = new PatchCarry();
    const r = row("a", { unread: true, categoryIds: ["g-inbox", "g-all"] });
    const before = ov.version;
    ov.dispatch(A.archive([r], INBOX));
    const adj = adjustMailboxes(MBS, carry.take(ov, before));
    expect(inbox(adj)).toMatchObject({ unread: 4, total: 9 });
    expect(adj.find((m) => m.id === "g-all")!.unread).toBe(7); // still in All Mail
    // The engine commits; a count read after that already shows it: no second decrement.
    ov.reconcile(commit("a"));
    const fresh = MBS.map((m) => (m.id === "g-inbox" ? { ...m, unread: 4, total: 9 } : m));
    expect(inbox(adjustMailboxes(fresh, new PatchCarry().take(ov, ov.version)))).toMatchObject({ unread: 4, total: 9 });
    // A count read before the commit still gets the patch.
    expect(inbox(adjustMailboxes(MBS, carry.take(ov, before))).unread).toBe(4);
  });

  it("a confirmed patch the overlay dropped is carried until a count read after it lands", () => {
    const ov = setup();
    const carry = new PatchCarry();
    const r = row("a", { unread: true, categoryIds: ["g-inbox"] });
    const before = ov.version;
    ov.dispatch(A.archive([r], INBOX));
    expect(inbox(adjustMailboxes(MBS, carry.take(ov, before))).unread).toBe(4);
    ov.reconcile(commit("a"));
    const id = ov.pending()[0].taskId;
    ov.reconcile({ kind: "task", task: { id, status: "complete" } });
    const acked = ov.version;
    ov.project([], INBOX, acked + 1); // the list's next read drops the settled entry
    expect(ov.countPatches(before)).toHaveLength(0);
    expect(inbox(adjustMailboxes(MBS, carry.take(ov, before))).unread).toBe(4); // carried
    const after = MBS.map((m) => (m.id === "g-inbox" ? { ...m, unread: 4, total: 9 } : m));
    expect(inbox(adjustMailboxes(after, carry.take(ov, acked + 1))).unread).toBe(4); // the read shows it
  });

  it("U moves the badge; undo before the commit nets to zero; a failure puts it back", () => {
    const ov = setup();
    const carry = new PatchCarry();
    const r = row("a", { unread: true, categoryIds: ["g-inbox"] });
    const at = ov.version;
    ov.dispatch(A.setUnread([r], INBOX, false), { undoable: true });
    expect(inbox(adjustMailboxes(MBS, carry.take(ov, at)))).toMatchObject({ unread: 4, total: 10 });
    ov.undo();
    expect(inbox(adjustMailboxes(MBS, carry.take(ov, at))).unread).toBe(5);
    const fresh = setup();
    const c2 = new PatchCarry();
    fresh.dispatch(A.setUnread([r], INBOX, false));
    const id = fresh.pending()[0].taskId;
    fresh.reconcile({ kind: "task", task: { id, status: "complete", error: { what: "nope" } } });
    expect(inbox(adjustMailboxes(MBS, c2.take(fresh, at))).unread).toBe(5);
  });

  it("a count read that may already include an unconfirmed action is held, then used", () => {
    const ov = setup();
    setCountsClock(() => ov.version, (v) => ov.countPatches(v));
    const gate = new CountGate();
    expect(gate.accept(ov.version, 0)).toBe(true); // nothing pending
    const r = row("a", { unread: true, categoryIds: ["g-inbox"] });
    const issued = ov.version;
    ov.dispatch(A.archive([r], INBOX));
    // The read ran after the engine's commit, before the confirming event: it may show 4 or 5.
    expect(gate.accept(issued, 10)).toBe(false);
    ov.reconcile(commit("a"));
    expect(gate.accept(issued, 20)).toBe(false); // confirmed after the read was issued
    expect(gate.accept(ov.version, 30)).toBe(true); // a read issued after the confirmation
    // A long run of doubtful reads ends after COUNT_HOLD_MAX_MS.
    ov.dispatch(A.archive([row("b", { categoryIds: ["g-inbox"] })], INBOX));
    expect(gate.accept(ov.version, 100)).toBe(false);
    expect(gate.accept(ov.version, 100 + COUNT_HOLD_MAX_MS)).toBe(true);
    setCountsClock(() => 0, () => []);
  });

  it("projecting a newer page never drops patches an older page still needs", async () => {
    const ov = setup();
    const ids = Array.from({ length: 6 }, (_, i) => `r${i}`);
    // The backend still holds every row (page 0 is not re-read: the reviewer's hidden list).
    const fetcher: PageFetcher<ThreadRow> = async (offset, limit) => ({ total: 6, rows: ids.slice(offset, offset + limit).map((i) => row(i)), asOf: ov.version });
    const cache = new PageCache<ThreadRow>(fetcher, { pageSize: 3, maxPages: 4, lookahead: 0 });
    await cache.ensure(0, 1);
    // Archive r0 and r1 from the open thread; the engine confirms and completes both.
    for (const id of ["r0", "r1"]) {
      const [planned] = ov.dispatch(A.archive([row(id)], INBOX));
      ov.reconcile(commit(id));
      ov.reconcile({ kind: "task", task: { id: planned.task.id, status: "complete" } });
    }
    await cache.ensure(3, 4); // page 1, read at a newer version
    // Project twice (every render does): the second pass must not lose what the first collected.
    for (let pass = 0; pass < 2; pass++) {
      const rows = new ProjectedRows(cache, ov, INBOX);
      const shown: string[] = [];
      for (let i = 0; i < (rows.total ?? 0); i++) shown.push(rows.get(i)!.id);
      expect(shown).toEqual(["r2", "r3", "r4", "r5"]);
    }
  });

  it("split counts follow the split the thread was acted on in", () => {
    const ov = setup();
    const carry = new PatchCarry();
    const r = row("a", { unread: true });
    const splits = [
      { id: "news", name: "News", unread: 3, total: 5 },
      { id: "other", name: "Other", unread: 1, total: 2 },
    ] as unknown as SplitSummary[];
    const at = ov.version;
    ov.dispatch(A.archive([r], { kind: "split", id: "news" }));
    const adj = adjustSplits(splits, carry.take(ov, at));
    expect(adj[0]).toMatchObject({ unread: 2, total: 4 });
    expect(adj[1]).toBe(splits[1]);
  });
});
