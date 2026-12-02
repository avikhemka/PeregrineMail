// B3 / B1: PageCache with a batch fetcher (threads_pages): one call per refresh, "unchanged"
// replies, and follow-ups while the backend's total is an estimate.
import { describe, expect, it } from "vitest";
import { MAX_BATCH_PAGES, PageCache, type BatchFetcher, type PageFetcher } from "./pageCache";

const rows = (n: number, p = "t") => Array.from({ length: n }, (_, i) => `${p}${i}`);
const flush = () => new Promise((r) => setTimeout(r, 0));

/** A versioned backend: `commit()` changes the data and bumps the version. */
function batchBackend(initial: string[]) {
  let data = initial;
  let version = 1;
  let exactAfter = 0; // replies before the total is exact
  const calls: { offsets: number[]; since?: string }[] = [];
  const batch: BatchFetcher<string> = async (offsets, limit, since) => {
    calls.push({ offsets, since });
    const v = String(version);
    const exact = exactAfter <= 0;
    exactAfter--;
    const total = exact ? data.length : data.length + 50;
    if (since === v) return { total, totalExact: exact, version: v, pages: null };
    return { total, totalExact: exact, version: v, pages: offsets.map((o) => data.slice(o, o + limit)) };
  };
  const one = async (offset: number, limit: number) => {
    const r = await batch([offset], limit);
    return { total: r.total, totalExact: r.totalExact, version: r.version, rows: r.pages?.[0] ?? [] };
  };
  const fetcher: PageFetcher<string> = Object.assign(one, { batch });
  return {
    fetcher,
    calls,
    commit(next: string[]) {
      data = next;
      version++;
    },
    inexactFor(n: number) {
      exactAfter = n;
    },
  };
}

describe("PageCache with a batch fetcher", () => {
  it("refreshes every loaded page in one call, passing the version it holds", async () => {
    const be = batchBackend(rows(1000));
    const c = new PageCache(be.fetcher, { pageSize: 100, maxPages: 4 });
    await c.ensure(0, 250);
    be.calls.length = 0;
    await c.refresh();
    expect(be.calls).toEqual([{ offsets: [0, 100, 200], since: "1" }]);
  });

  it("an unchanged reply keeps the rows and does not re-render", async () => {
    const be = batchBackend(rows(300));
    const c = new PageCache(be.fetcher, { pageSize: 100 });
    await c.ensure(0, 150);
    const before = c.page(0)!.rows;
    let notified = 0;
    c.subscribe(() => notified++);
    await c.refresh();
    expect(c.page(0)!.rows).toBe(before);
    expect(notified).toBe(0);
  });

  it("after a commit, all pages come from the new version at once (no torn pages)", async () => {
    const be = batchBackend(rows(300));
    const c = new PageCache(be.fetcher, { pageSize: 100 });
    await c.ensure(0, 250);
    // t150 moves to the top: it must not appear twice or vanish across page 0 / 1.
    const next = ["t150", ...rows(300).filter((r) => r !== "t150")];
    be.commit(next);
    await c.refresh();
    const all = [0, 1, 2].flatMap((p) => c.page(p)!.rows);
    expect(all).toEqual(next);
    expect(be.calls[be.calls.length - 1]).toEqual({ offsets: [0, 100, 200], since: "1" });
  });

  it("asks again while the total is an estimate, then stops", async () => {
    const be = batchBackend(rows(120));
    be.inexactFor(2);
    const c = new PageCache(be.fetcher, { pageSize: 100 });
    await c.ensure(0, 10);
    expect(c.total).toBe(170); // estimate
    await new Promise((r) => setTimeout(r, 450));
    expect(c.total).toBe(120);
    const n = be.calls.length;
    await new Promise((r) => setTimeout(r, 300));
    expect(be.calls.length).toBe(n); // no more follow-ups once exact
  });

  it("an estimate after a commit never replaces the exact count on screen", async () => {
    const be = batchBackend(rows(120));
    const c = new PageCache(be.fetcher, { pageSize: 100 });
    await c.ensure(0, 10);
    expect(c.total).toBe(120);
    expect(c.totalExact).toBe(true);
    const seen: (number | null)[] = [];
    c.subscribe(() => seen.push(c.total));
    be.commit(rows(121));
    be.inexactFor(1); // the commit's refresh takes the fast path (estimate 171)
    await c.refresh();
    expect(c.total).toBe(120); // still the last exact count, not 171
    expect(c.totalExact).toBe(true);
    await new Promise((r) => setTimeout(r, 300));
    expect(c.total).toBe(121);
    expect(seen).not.toContain(171);
    // A new view starts without an exact count: its estimate is shown, marked inexact.
    be.inexactFor(1);
    c.reset(be.fetcher);
    await c.ensure(0, 10);
    expect(c.total).toBe(171);
    expect(c.totalExact).toBe(false);
  });

  it("without `since` when the held pages come from different versions", async () => {
    const be = batchBackend(rows(300));
    const c = new PageCache(be.fetcher, { pageSize: 100 });
    await c.ensure(0, 50);
    be.commit(rows(300, "u"));
    await c.ensure(100, 150); // page 1 read at version 2, page 0 at 1
    be.calls.length = 0;
    await c.refresh();
    expect(be.calls[0].since).toBeUndefined();
    await flush();
    expect(c.get(0)).toBe("u0");
  });
});

describe("PageCache batch limits and unchanged replies", () => {
  it("never pins more than maxPages, however long the range", async () => {
    const be = batchBackend(rows(5000));
    const c = new PageCache(be.fetcher, { pageSize: 100, maxPages: 4 });
    await c.ensure(0, 5000);
    expect(c.loadedPages()).toEqual([0, 1, 2, 3]);
    expect(be.calls.length).toBe(4);
  });

  it("a refresh never sends more offsets than threads_pages accepts", async () => {
    const be = batchBackend(rows(5000));
    const c = new PageCache(be.fetcher, { pageSize: 100, maxPages: 40 });
    await c.ensure(0, 3000); // 30 pages, more than one batch may carry
    be.calls.length = 0;
    await c.refresh();
    expect(be.calls).toHaveLength(1);
    expect(be.calls[0].offsets.length).toBeLessThanOrEqual(MAX_BATCH_PAGES);
    expect(c.error).toBeNull();
    expect(c.loadedPages().length).toBeLessThanOrEqual(MAX_BATCH_PAGES);
  });

  it("an unchanged reply re-stamps the held pages with the request's asOf", async () => {
    let asOf = 1;
    const data = rows(250);
    const batch: BatchFetcher<string> = async (offsets, limit, since) => {
      const a = asOf;
      if (since === "v1") return { total: data.length, version: "v1", asOf: a, pages: null };
      return { total: data.length, version: "v1", asOf: a, pages: offsets.map((o) => data.slice(o, o + limit)) };
    };
    const one = async (offset: number, limit: number) => {
      const r = await batch([offset], limit);
      return { total: r.total, rows: r.pages?.[0] ?? [], asOf: r.asOf, version: r.version };
    };
    const c = new PageCache<string>(Object.assign(one, { batch }), { pageSize: 100 });
    await c.ensure(0, 150);
    expect(c.page(0)!.asOf).toBe(1);
    const before = c.page(0)!.rows;
    let notified = 0;
    c.subscribe(() => notified++);
    asOf = 7; // an overlay entry was acked since the pages were read
    await c.refresh();
    expect(c.page(0)!.rows).toBe(before);
    expect([c.page(0)!.asOf, c.page(1)!.asOf]).toEqual([7, 7]);
    expect(notified).toBe(1);
  });
});
