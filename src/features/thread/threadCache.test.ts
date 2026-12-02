// Q4 / B5: thread-detail cache — prefetch without timers (capped, latest wins), stale-while-
// revalidate after mail:changed with re-warm, lean bodies (expandedOnly + expand), newest
// body requested on load, own flag changes patched in place.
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

  it("patches the user's own star / read changes into the cached detail and tells views", async () => {
    const seen: string[][] = [];
    cache.onThreadChanges((t) => seen.push(t));
    void cache.loadThread("t1");
    await answer("t1", detail("t1", [msg("t1:m1", { unread: true }), msg("t1:m2", { unread: true })]));
    cache.patchThreadFlags("t1", { starred: true, unread: false });
    const d = cache.peekThread("t1")!;
    expect(d.messages.map((m) => [m.unread, m.starred])).toEqual([
      [false, false],
      [false, true],
    ]);
    expect(seen).toEqual([["t1"]]);
    await expect(cache.loadThread("t1")).resolves.toBe(d);
    expect(calls).toEqual([]);
    // Nothing to change: no notification.
    cache.patchThreadFlags("t1", { starred: true });
    expect(seen.length).toBe(1);
  });

  it("missingBodies lists expanded messages whose bodies were deferred", () => {
    const d = detail("t1", [msg("a", { bodyHtml: null, bodyDeferred: true }), msg("b", { bodyHtml: null }), msg("c")]);
    expect(cache.missingBodies(d, ["a", "b", "c"])).toEqual(["a"]);
  });
});
