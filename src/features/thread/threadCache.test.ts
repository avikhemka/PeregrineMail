// Q4 / B5: thread-detail cache — prefetch without timers (capped, latest wins), stale-while-
// revalidate after mail:changed with re-warm, lean bodies (expandedOnly + expand), newest
// body requested on load (deduplicated for a while, forced on open), a change during a fetch
// chains a refetch; thread-level flags from the projected row (withThreadFlags).
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MailChangedEvent, MessageView, ThreadDetail, ThreadGetOptions } from "../../lib/api";

const calls: { id: string; options?: ThreadGetOptions; resolve: (d: ThreadDetail) => void }[] = [];
const bodies: string[][] = [];
let emit: (e: MailChangedEvent) => void = () => {};

vi.mock("../../lib/api", () => ({
  api: {
    threadGet: (id: string, options?: ThreadGetOptions) => new Promise<ThreadDetail>((resolve) => calls.push({ id, options, resolve })),
    bodiesRequest: async (ids: string[]) => void bodies.push(ids),
    onMailChanged: async (cb: (e: MailChangedEvent) => void) => {
      emit = cb;
      return () => {};
    },
  },
}));

const cache = await import("./threadCache");
const { withThreadFlags } = await import("./threadFlags");

const msg = (id: string, over: Partial<MessageView> = {}): MessageView => ({
  id,
  accountId: "a",
  from: [{ name: null, email: "x@y.test" }],
  to: [],
  cc: [],
  date: 0,
  unread: false,
  starred: false,
  draft: false,
  snippet: "",
  bodyHtml: `<p>${id}</p>`,
  hasRemoteContent: false,
  files: [],
  ...over,
});
const detail = (id: string, messages: MessageView[] = [msg(`${id}:m1`)]): ThreadDetail => ({ id, accountId: "a", subject: id, messages });
const flush = () => new Promise((r) => setTimeout(r, 0));
const answer = async (id: string, d = detail(id)) => {
  const i = calls.findIndex((c) => c.id === id);
  expect(i, `a request for ${id}`).toBeGreaterThanOrEqual(0);
  calls.splice(i, 1)[0].resolve(d);
  await flush();
};

beforeEach(() => {
  cache._resetThreadCache();
  calls.length = 0;
  bodies.length = 0;
});

describe("Q4 prefetch", () => {
  it("warms at once, nearest first, at most 3 in flight; a newer call replaces the queue", async () => {
    cache.warmAround(["t1", "t2", "t3", "t4", "t5"]);
    expect(calls.map((c) => c.id)).toEqual(["t1", "t2", "t3"]);
    // The cursor moved on before those answered: t4/t5 are no longer wanted.
    cache.warmAround(["t6", "t7"]);
    expect(calls.map((c) => c.id)).toEqual(["t1", "t2", "t3"]);
    await answer("t1");
    expect(calls.map((c) => c.id)).toEqual(["t2", "t3", "t6"]);
    await answer("t2");
    await answer("t3");
    expect(calls.map((c) => c.id)).toEqual(["t6", "t7"]);
    await answer("t6");
    await answer("t7");
    expect(calls).toEqual([]);
    expect(cache.peekThread("t4")).toBeUndefined();
    expect(cache.peekThread("t7")?.id).toBe("t7");
    // Cached ones are not fetched again.
    cache.warmAround(["t1", "t6"]);
    expect(calls).toEqual([]);
  });

  it("hover (warmExtra) queues under the same cap; the next warmAround replaces it", async () => {
    cache.warmAround(["t1", "t2", "t3"]);
    cache.warmExtra("h1");
    expect(calls.map((c) => c.id)).toEqual(["t1", "t2", "t3"]);
    await answer("t1");
    expect(calls.map((c) => c.id)).toEqual(["t2", "t3", "h1"]);
    // Cached / in flight: nothing more.
    cache.warmExtra("h1");
    cache.warmExtra("t2");
    expect(calls.map((c) => c.id)).toEqual(["t2", "t3", "h1"]);
    cache.warmExtra("h2");
    cache.warmAround(["t4"]);
    await answer("t2");
    expect(calls.map((c) => c.id)).toEqual(["t3", "h1", "t4"]);
  });

  it("asks for lean bodies plus what the view expanded", async () => {
    cache.wantBodies("t1", ["t1:m1"]);
    void cache.loadThread("t1");
    expect(calls[0].options).toEqual({ expandedOnly: true, expand: ["t1:m1"] });
  });

  it("requests the newest body when it is not downloaded, once", async () => {
    cache.warmAround(["t1"]);
    await answer("t1", detail("t1", [msg("t1:m1"), msg("t1:m2", { bodyHtml: null })]));
    expect(bodies).toEqual([["t1:m2"]]);
    // A deferred (collapsed, downloaded) body is never requested from the engine.
    cache.warmAround(["t2"]);
    await answer("t2", detail("t2", [msg("t2:m1", { bodyHtml: null, bodyDeferred: true }), msg("t2:m2")]));
    cache.requestBodies(["t1:m2"]);
    expect(bodies).toEqual([["t1:m2"]]);
  });
});

describe("stale-while-revalidate", () => {
  it("mail:changed keeps the old detail readable and re-warms the warm set", async () => {
    cache.onThreadChanges(() => {});
    await flush();
    cache.warmAround(["t1", "t2"]);
    await answer("t1");
    await answer("t2");
    expect(cache.isFresh("t1")).toBe(true);
    emit({ accountId: "a", classes: ["Message"], threadIds: [], messageIds: ["t1:m1"] });
    // Still painted from the cache while it revalidates (no skeleton), already re-fetching.
    expect(cache.peekThread("t1")?.id).toBe("t1");
    expect(cache.isFresh("t1")).toBe(false);
    expect(calls.map((c) => c.id)).toEqual(["t1"]);
    const next = detail("t1", [msg("t1:m1", { snippet: "new" })]);
    await answer("t1", next);
    expect(cache.peekThread("t1")).toBe(next);
    expect(cache.isFresh("t1")).toBe(true);
    // loadThread shares the revalidation instead of starting another.
    emit({ accountId: "a", classes: ["Thread"], threadIds: ["t2"], messageIds: [] });
    const p = cache.loadThread("t2");
    expect(calls.filter((c) => c.id === "t2").length).toBe(1);
    await answer("t2");
    await expect(p).resolves.toMatchObject({ id: "t2" });
  });

  it("a change during an in-flight fetch chains one more fetch; waiters get the newer detail", async () => {
    const seen: string[][] = [];
    cache.onThreadChanges((t) => seen.push(t));
    await flush();
    void cache.loadThread("t1");
    await answer("t1");
    emit({ accountId: "a", classes: ["Message"], threadIds: ["t1"], messageIds: [] });
    // The view revalidates; that fetch (F1) may read the DB before the next commit.
    const p = cache.loadThread("t1");
    expect(calls.filter((c) => c.id === "t1").length).toBe(1);
    emit({ accountId: "a", classes: ["Message"], threadIds: ["t1"], messageIds: [] });
    // Joins F1 (no second request while it runs) ...
    expect(cache.loadThread("t1")).toBe(p);
    expect(calls.filter((c) => c.id === "t1").length).toBe(1);
    await answer("t1", detail("t1", [msg("t1:m1", { snippet: "pre" })]));
    // ... and F1 landing starts F2, whose result everyone waiting gets.
    expect(calls.filter((c) => c.id === "t1").length).toBe(1);
    const fresh = detail("t1", [msg("t1:m1", { snippet: "post" })]);
    await answer("t1", fresh);
    await expect(p).resolves.toBe(fresh);
    expect(cache.peekThread("t1")).toBe(fresh);
    expect(cache.isFresh("t1")).toBe(true);
    expect(calls).toEqual([]);
  });

  it("body asks expire and a forced ask (thread opened) goes out again", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      cache.requestBodies(["m1"]);
      cache.requestBodies(["m1"]);
      expect(bodies).toEqual([["m1"]]);
      // Opening the thread again asks again (offline earlier, engine restarted, ...).
      cache.requestBodies(["m1"], { force: true });
      expect(bodies).toEqual([["m1"], ["m1"]]);
      vi.setSystemTime(Date.now() + cache.BODY_ASK_TTL_MS + 1);
      cache.requestBodies(["m1"]);
      expect(bodies.length).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("withThreadFlags shows the row's star / read state on the detail", () => {
    const d = detail("t1", [msg("t1:m1", { unread: true }), msg("t1:m2", { unread: true })]);
    const p = withThreadFlags(d, { starred: true, unread: false });
    expect(p.messages.map((m) => [m.unread, m.starred])).toEqual([
      [false, false],
      [false, true],
    ]);
    expect(d.messages[0].unread).toBe(true);
    // Already matching: the same object (no re-render churn).
    expect(withThreadFlags(p, { starred: true, unread: false })).toBe(p);
    expect(withThreadFlags(p, {})).toBe(p);
    const back = withThreadFlags(p, { starred: false, unread: true });
    expect(back.messages.map((m) => [m.unread, m.starred])).toEqual([
      [false, false],
      [true, false],
    ]);
  });

  it("missingBodies lists expanded messages whose bodies were deferred", () => {
    const d = detail("t1", [msg("a", { bodyHtml: null, bodyDeferred: true }), msg("b", { bodyHtml: null }), msg("c")]);
    expect(cache.missingBodies(d, ["a", "b", "c"])).toEqual(["a"]);
  });
});

describe("READ-3 image policy change", () => {
  it("marks every cached render stale (still shown), re-warms and tells open views", async () => {
    cache.warmAround(["t1", "t2"]);
    await answer("t1");
    await answer("t2");
    const seen: string[][] = [];
    const un = cache.onThreadChanges((tids) => seen.push(tids));
    expect(cache.isFresh("t1") && cache.isFresh("t2")).toBe(true);
    cache.refreshImagePolicy({ narrowed: false });
    // Old renders keep painting while the new policy's render is fetched.
    expect(cache.peekThread("t1")?.id).toBe("t1");
    expect(cache.isFresh("t1")).toBe(false);
    expect(calls.map((c) => c.id).sort()).toEqual(["t1", "t2"]);
    expect(seen[0]?.sort()).toEqual(["t1", "t2"]);
    await answer("t1");
    expect(cache.isFresh("t1")).toBe(true);
    un();
  });

  it("a narrowing change drops renders that loaded images (never painted under the old policy)", async () => {
    cache.warmAround(["t1", "t2"]);
    await answer("t1", detail("t1", [msg("t1:m1", { hasRemoteContent: true, remoteLoaded: true, remoteReason: "org" })]));
    await answer("t2");
    // t3: cached but outside the warm set (LRU), loaded images.
    cache.prefetchThread("t3");
    await answer("t3", detail("t3", [msg("t3:m1", { hasRemoteContent: true, remoteLoaded: true, remoteReason: "frequent" })]));
    cache.refreshImagePolicy(); // default: narrowed
    expect(cache.peekThread("t1")).toBeUndefined();
    expect(cache.peekThread("t3")).toBeUndefined();
    // No loaded images: safe to keep painting.
    expect(cache.peekThread("t2")?.id).toBe("t2");
    expect(cache.isFresh("t2")).toBe(false);
    expect(calls.map((c) => c.id).sort()).toEqual(["t1", "t2"]);
  });

  it("the trust listener is installed once at start and catches a build that finished first", async () => {
    let fire: (e: { narrowed?: boolean } | null) => void = () => {};
    const listen = vi.fn(async (cb: (e: { narrowed?: boolean } | null) => void) => {
      fire = cb;
      return () => {};
    });
    cache.warmAround(["t1"]);
    await answer("t1", detail("t1", [msg("t1:m1", { hasRemoteContent: true, remoteLoaded: false })]));
    cache.installImageTrustRefresh(listen, async () => true);
    cache.installImageTrustRefresh(listen, async () => true);
    await flush();
    expect(listen).toHaveBeenCalledTimes(1);
    // The build finished before the listener: the launch prefetch is revalidated.
    expect(cache.isFresh("t1")).toBe(false);
    expect(calls.map((c) => c.id)).toEqual(["t1"]);
    await answer("t1", detail("t1", [msg("t1:m1", { hasRemoteContent: true, remoteLoaded: true, remoteReason: "frequent" })]));
    expect(cache.isFresh("t1")).toBe(true);
    // A later narrowing event drops the loaded render.
    fire({ narrowed: true });
    expect(cache.peekThread("t1")).toBeUndefined();
  });
});

describe("extras read with the detail (AI cache: stored summary, translations)", () => {
  it("the detail resolves once the extras are in, so the view's first frame has them", async () => {
    let release: () => void = () => {};
    const seen: string[] = [];
    cache.setThreadExtras((d) => {
      seen.push(d.id);
      return new Promise<void>((r) => (release = r));
    });
    let got: ThreadDetail | undefined;
    void cache.loadThread("tx").then((d) => (got = d));
    await answer("tx");
    expect(seen).toEqual(["tx"]);
    expect(got).toBeUndefined(); // waiting on the extras
    release();
    await flush();
    expect(got?.id).toBe("tx");
    cache.setThreadExtras(null);
  });

  it("waits at most EXTRAS_WAIT_MS; nothing to read (no AI key) costs no wait", async () => {
    cache.setThreadExtras(() => new Promise(() => {}));
    let got: ThreadDetail | undefined;
    void cache.loadThread("slow").then((d) => (got = d));
    await answer("slow");
    expect(got).toBeUndefined();
    await new Promise((r) => setTimeout(r, cache.EXTRAS_WAIT_MS + 10));
    expect(got?.id).toBe("slow");
    cache.setThreadExtras(() => undefined);
    let fast: ThreadDetail | undefined;
    void cache.loadThread("fast").then((d) => (fast = d));
    await answer("fast");
    expect(fast?.id).toBe("fast");
    cache.setThreadExtras(null);
  });
});
