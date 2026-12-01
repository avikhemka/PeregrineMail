import { describe, expect, it } from "vitest";
import { PageCache, type PageFetcher } from "./pageCache";

/** A fake view over `data` that records calls and can be held open. */
function fakeBackend(data: string[]) {
  const calls: number[] = [];
  const held: (() => void)[] = [];
  let hold = false;
  const fetcher: PageFetcher<string> = (offset, limit) => {
    calls.push(offset);
    const snapshot = { total: data.length, rows: data.slice(offset, offset + limit) };
    if (!hold) return Promise.resolve(snapshot);
    return new Promise((r) => held.push(() => r(snapshot)));
  };
  return {
    fetcher,
    calls,
    data,
    setHold(v: boolean) {
      hold = v;
    },
    release() {
      held.splice(0).forEach((f) => f());
    },
  };
}

const rows = (n: number, p = "t") => Array.from({ length: n }, (_, i) => `${p}${i}`);
const flush = () => new Promise((r) => setTimeout(r, 0));

describe("PageCache", () => {
  it("loads the pages covering a range, once", async () => {
    const be = fakeBackend(rows(1000));
    const c = new PageCache(be.fetcher, { pageSize: 200 });
    await c.ensure(150, 260);
    expect(be.calls).toEqual([0, 200]);
    expect(c.total).toBe(1000);
    expect(c.get(150)).toBe("t150");
    expect(c.get(259)).toBe("t259");
    expect(c.get(400)).toBeUndefined();
    await c.ensure(0, 10);
    expect(be.calls).toEqual([0, 200]); // cached
  });

  it("dedupes concurrent requests for the same page", async () => {
    const be = fakeBackend(rows(500));
    const c = new PageCache(be.fetcher, { pageSize: 200 });
    await Promise.all([c.ensure(0, 10), c.ensure(5, 20)]);
    expect(be.calls).toEqual([0]);
  });

  it("does not fetch beyond the known total", async () => {
    const be = fakeBackend(rows(250));
    const c = new PageCache(be.fetcher, { pageSize: 200 });
    await c.ensure(0, 10);
    await c.ensure(240, 900);
    expect(be.calls).toEqual([0, 200]);
  });

  it("evicts the pages furthest from the screen, never the on-screen ones", async () => {
    const be = fakeBackend(rows(2000));
    const c = new PageCache(be.fetcher, { pageSize: 100, maxPages: 3 });
    for (const p of [0, 1, 2, 3, 4]) await c.ensure(p * 100, p * 100 + 10);
    expect(c.loadedPages()).toEqual([2, 3, 4]);
    // Jump back to 2 (on screen), then to 5: 2 is now the furthest from the screen.
    await c.ensure(200, 210);
    await c.ensure(500, 510);
    expect(c.loadedPages()).toEqual([3, 4, 5]);
    // Back up to 0: 4 and 5 are furthest; 0 stays.
    await c.ensure(0, 10);
    expect(c.loadedPages()).toContain(0);
    expect(c.loadedPages()).not.toContain(5);
  });

  // PRD §7.3.3: a long scroll through a 10k-row view never holds more than a few hundred rows,
  // and the rows on screen are always all loaded.
  it("holds at most maxPages × pageSize rows across a long scroll", async () => {
    const be = fakeBackend(rows(10_000));
    const c = new PageCache(be.fetcher, { pageSize: 100, maxPages: 4, lookahead: 50 });
    let maxHeld = 0;
    for (let top = 0; top < 10_000; top += 37) {
      const start = Math.max(0, top - 8);
      const end = Math.min(10_000, top + 30 + 8); // viewport of 30 rows, overscan 8
      await c.ensure(start, end);
      maxHeld = Math.max(maxHeld, c.heldRows());
      for (let i = start; i < end; i++) expect(c.get(i)).toBe(`t${i}`);
      // The lookahead has the next rows ready before the window reaches them.
      for (let i = end; i < Math.min(10_000, end + 50); i++) expect(c.isLoaded(i)).toBe(true);
    }
    expect(maxHeld).toBeLessThanOrEqual(400);
    // And back up again (k held down).
    for (let top = 9_970; top >= 0; top -= 41) {
      await c.ensure(Math.max(0, top - 8), top + 38);
      maxHeld = Math.max(maxHeld, c.heldRows());
      expect(c.get(top)).toBe(`t${top}`);
    }
    expect(maxHeld).toBeLessThanOrEqual(400);
  });

  it("replace keeps one page of a longer first answer", () => {
    const c = new PageCache<string>(async () => ({ total: 0, rows: [] }), { pageSize: 100 });
    c.replace(async () => ({ total: 300, rows: [] }), { total: 300, rows: rows(200) });
    expect(c.heldRows()).toBe(100);
    expect(c.get(99)).toBe("t99");
    expect(c.isLoaded(100)).toBe(false);
  });

  it("fetchRows reads a range through the fetcher without caching it", async () => {
    const be = fakeBackend(rows(2500));
    const c = new PageCache(be.fetcher, { pageSize: 100, maxPages: 2 });
    const all = await c.fetchRows(0, Infinity, 1000);
    expect(all.length).toBe(2500);
    expect(all[2499]).toBe("t2499");
    expect(be.calls).toEqual([0, 1000, 2000]);
    expect(c.heldRows()).toBe(0);
  });

  it("refresh requeries loaded pages and applies them atomically", async () => {
    const be = fakeBackend(rows(600));
    const c = new PageCache(be.fetcher, { pageSize: 200 });
    await c.ensure(0, 10);
    await c.ensure(200, 210);
    let notifications = 0;
    c.subscribe(() => notifications++);
    be.data.unshift("new1", "new2"); // new mail at the top shifts everything
    await c.refresh();
    expect(notifications).toBe(1);
    expect(c.total).toBe(602);
    expect(c.get(0)).toBe("new1");
    expect(c.get(2)).toBe("t0");
    expect(c.get(201)).toBe("t199"); // page 1 shifted too, no stale rows
    expect(c.findIndex((r) => r === "t0")).toBe(2);
  });

  it("refresh drops pages past a shrunken total", async () => {
    const be = fakeBackend(rows(450));
    const c = new PageCache(be.fetcher, { pageSize: 200 });
    await c.ensure(0, 10);
    await c.ensure(400, 410);
    be.data.splice(100, 300);
    await c.refresh();
    expect(c.total).toBe(150);
    expect(c.loadedPages()).toEqual([0]);
  });

  it("an older in-flight load cannot overwrite a newer refresh", async () => {
    const be = fakeBackend(rows(300));
    const c = new PageCache(be.fetcher, { pageSize: 200 });
    be.setHold(true);
    const slow = c.ensure(0, 10); // epoch 0, held
    be.data[0] = "fresh";
    be.setHold(false);
    await c.refresh(); // epoch 1 resolves immediately
    expect(c.get(0)).toBe("fresh");
    be.release(); // stale page 0 (but data snapshot was taken before change)
    await slow;
    expect(c.get(0)).toBe("fresh");
  });

  it("reset drops everything and ignores responses for the old view", async () => {
    const a = fakeBackend(rows(300, "a"));
    const b = fakeBackend(rows(5, "b"));
    const c = new PageCache(a.fetcher, { pageSize: 200 });
    a.setHold(true);
    const pending = c.ensure(0, 10);
    c.reset(b.fetcher);
    expect(c.total).toBeNull();
    await c.ensure(0, 10);
    a.release();
    await pending;
    await flush();
    expect(c.total).toBe(5);
    expect(c.get(0)).toBe("b0");
  });

  it("records errors and recovers on the next success", async () => {
    let fail = true;
    const c = new PageCache<string>((o, l) =>
      fail ? Promise.reject({ code: "x", message: "boom" }) : Promise.resolve({ total: 3, rows: ["a", "b", "c"].slice(o, o + l) }),
    );
    await c.ensure(0, 3);
    expect(c.error).toEqual({ code: "x", message: "boom" });
    fail = false;
    await c.refresh();
    expect(c.error).toBeNull();
    expect(c.get(2)).toBe("c");
  });

  it("refresh is single-flight: calls during one collapse into one trailing refresh", async () => {
    const be = fakeBackend(rows(10));
    const c = new PageCache(be.fetcher, { pageSize: 200 });
    await c.ensure(0, 5);
    be.calls.length = 0;
    be.setHold(true);
    const first = c.refresh();
    void c.refresh();
    void c.refresh();
    expect(be.calls).toEqual([0]);
    be.data[0] = "new";
    be.setHold(false);
    be.release();
    await first;
    await flush();
    expect(be.calls).toEqual([0, 0]); // one trailing refresh, not two
    expect(c.get(0)).toBe("new");
  });

  it("refresh re-reads when pages come from different backend versions", async () => {
    let v = 0;
    const data = rows(400);
    const c = new PageCache<string>(async (o, l) => ({ total: data.length, rows: data.slice(o, o + l), version: o === 0 ? v++ : v }), { pageSize: 200 });
    await c.ensure(0, 300);
    const before = v;
    await c.refresh();
    expect(v).toBeGreaterThan(before + 1); // re-fetched at least once
  });

  it("throttles refreshes to minRefreshIntervalMs", async () => {
    const be = fakeBackend(rows(10));
    const c = new PageCache(be.fetcher, { pageSize: 200 });
    c.minRefreshIntervalMs = 40;
    await c.ensure(0, 5);
    be.calls.length = 0;
    await c.refresh();
    await c.refresh(); // within 40 ms: deferred
    expect(be.calls).toEqual([0]);
    await new Promise((r) => setTimeout(r, 60));
    expect(be.calls).toEqual([0, 0]);
  });
});
