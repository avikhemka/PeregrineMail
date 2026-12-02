// ProjectedRows over a pending whole-view select-all removal (ACT-4) on a large view.
import { describe, expect, it } from "vitest";
import type { Mailbox, ThreadRow, View } from "../../lib/api";
import { createActionContext, createActions, createOverlay, viewKey, type BulkScope } from "../../lib/overlay";
import { MAX_BATCH_PAGES, PageCache, type BatchFetcher, type PageFetcher } from "../../lib/pageCache";
import { LOOKAHEAD, MAX_PAGES, PAGE_SIZE } from "../threads/useThreadPages";
import { ProjectedRows } from "./projected";

const mb = (id: string, accountId: string, kind: Mailbox["kind"], role: string | null): Mailbox => ({
  id, accountId, name: id, path: id, role, kind, unread: 0, total: 0,
});
const ctx = createActionContext([{ id: "g", provider: "google" }], [mb("g-inbox", "g", "label", "inbox"), mb("g-all", "g", "folder", "all")]);
const A = createActions(ctx);
const INBOX: View = { kind: "role", role: "inbox" };
const row = (id: string, ts: number): ThreadRow => ({
  id, accountId: "g", subject: id, snippet: "", participants: [], messageCount: 1, unread: false, starred: false, hasAttachments: false, lastMessageAt: ts,
});

describe("ProjectedRows with a whole-view removal pending", () => {
  it("does not load or pin the view's unloaded pages; refresh stays inside the batch limit", async () => {
    const TOTAL = 31_000;
    const data = Array.from({ length: TOTAL }, (_, i) => row(`t${i}`, 100_000 - i));
    let n = 0;
    const o = createOverlay({ ctx, newId: () => `T${++n}` });
    const calls: number[][] = [];
    const batch: BatchFetcher<ThreadRow> = async (offsets, limit) => {
      calls.push(offsets);
      if (offsets.length > MAX_BATCH_PAGES) throw { code: "invalid", message: "expected 1..=16 offsets" };
      return { total: TOTAL, totalExact: true, version: "1", asOf: o.version, pages: offsets.map((x) => data.slice(x, x + limit)) };
    };
    const one = async (offset: number, limit: number) => {
      const r = await batch([offset], limit);
      return { total: r.total, rows: r.pages![0], asOf: r.asOf, version: r.version };
    };
    const fetcher: PageFetcher<ThreadRow> = Object.assign(one, { batch });
    const cache = new PageCache<ThreadRow>(fetcher, { pageSize: PAGE_SIZE, maxPages: MAX_PAGES, lookahead: LOOKAHEAD });
    await cache.ensure(0, 30);
    // ⌘A, X on t3, E.
    const scope: BulkScope = {
      handle: "b1",
      viewKey: viewKey(INBOX),
      skip: new Set(["t3"]),
      cutoff: 100_000,
      whole: true,
      accounts: [{ accountId: "g", count: TOTAL - 1, unread: 0, starred: 0 }],
    };
    const loaded = [0, 1].flatMap((p) => cache.page(p)?.rows ?? []);
    o.dispatch(A.archive({ bulk: scope, loaded }, INBOX));
    expect(o.clearsView(INBOX)).toBe(true);

    calls.length = 0;
    const p = new ProjectedRows(cache, o, INBOX);
    expect(p.total).toBe(1);
    expect(p.get(0)?.id).toBe("t3");
    await p.ensure(0, 1);
    await new ProjectedRows(cache, o, INBOX).ensure(0, 1);
    expect(calls.length).toBeLessThanOrEqual(MAX_PAGES);
    expect(cache.loadedPages().length).toBeLessThanOrEqual(MAX_PAGES);

    calls.length = 0;
    await cache.refresh();
    expect(cache.error).toBeNull();
    expect(calls).toHaveLength(1);
    expect(calls[0].length).toBeLessThanOrEqual(MAX_PAGES);
  });
});

describe("ProjectedRows.current (targets on pages not loaded)", () => {
  it("keeps starred rows, drops archived ones, and collects nothing", () => {
    let n = 0;
    const o = createOverlay({ ctx, newId: () => `T${++n}` });
    const rows = Array.from({ length: 5 }, (_, i) => row(`u${i}`, 1000 - i));
    o.dispatch(A.toggleStar(rows, INBOX));
    const starred = ProjectedRows.current(rows, o, INBOX);
    expect([...starred.keys()]).toEqual(rows.map((r) => r.id));
    expect([...starred.values()].every((r) => r.starred)).toBe(true);
    o.dispatch(A.archive(rows.slice(0, 2), INBOX));
    expect([...ProjectedRows.current(rows, o, INBOX).keys()]).toEqual(["u2", "u3", "u4"]);
    // Read-only: the patches are still there to project the loaded pages.
    expect(o.project(rows, INBOX, 0).map((r) => r.id)).toEqual(["u2", "u3", "u4"]);
  });
});
