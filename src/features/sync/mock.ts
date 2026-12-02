// Browser mock of the bulk selection commands (src-tauri/src/db/bulk.rs) and of the
// `engine:sync-state` event, installed by src/lib/mock.ts.
//
//   bulk_select / bulk_queue / bulk_rows / bulk_drop
//                                          same contract as Rust: the selection stays here,
//                                          bulk_queue expands templates into tasks of at most
//                                          MAX_TASK_TARGETS threads (`id.0`, `id.1`…) and hands
//                                          them to the mock's tasks_queue
//   engine:sync-state                      follows the mock's account:state; console:
//                                          __peregrineMock.syncState("acc", "offline")

import type { AccountStateEvent, BulkQueued, BulkSummary, EngineSyncState, TaskQueueResult, ThreadRow, View } from "../../lib/api";
import { MAX_TASK_TARGETS, chunkIds, type BulkFilter } from "../../lib/overlay";

type Handler = (args: Record<string, unknown>) => Promise<unknown>;

interface MockThreadLike {
  row: ThreadRow;
}

export interface SyncMockDeps<T extends MockThreadLike> {
  register: (cmd: string, h: Handler) => void;
  emit: (event: string, payload: unknown) => void;
  invoke: (cmd: string, args: Record<string, unknown>) => Promise<unknown>;
  listen: (event: string, cb: (payload: unknown) => void) => Promise<() => void>;
  /** The mock's list of a view, in list order. */
  threadsFor: (v: View) => readonly T[];
  /** The wire row (with categoryIds). */
  rowOf: (t: T) => ThreadRow;
  latency: (lo: number, hi: number) => Promise<void>;
}

interface Prior {
  id: string;
  accountId: string;
  unread: boolean;
  starred: boolean;
  ts: number;
  cats: string[] | null;
}

interface Sel<T> {
  threads: T[];
  priors: Prior[];
  tasks: Map<string, number[]>;
}

const KEEP = 32;

export function installSyncMock<T extends MockThreadLike>(deps: SyncMockDeps<T>): void {
  const sels = new Map<string, Sel<T>>();
  let seq = 0;

  deps.register("bulk_select", async (args) => {
    await deps.latency(2, 6);
    const skip = new Set((args.skip as string[] | undefined) ?? []);
    for (const h of (args.skipHandles as string[] | undefined) ?? []) {
      const s = sels.get(h);
      if (s) for (const idx of s.tasks.values()) for (const i of idx) skip.add(s.priors[i].id);
    }
    const cutoff = typeof args.cutoff === "number" ? args.cutoff : null;
    const threads = deps.threadsFor(args.view as View).filter((t) => !skip.has(t.row.id) && (cutoff === null || t.row.lastMessageAt <= cutoff));
    const priors: Prior[] = threads.map((t) => ({ id: t.row.id, accountId: t.row.accountId, unread: t.row.unread, starred: t.row.starred, ts: t.row.lastMessageAt, cats: null }));
    const handle = `m${++seq}`;
    sels.set(handle, { threads, priors, tasks: new Map() });
    while (sels.size > KEEP) sels.delete(sels.keys().next().value!);
    const by = new Map<string, { accountId: string; count: number; unread: number; starred: number }>();
    for (const p of priors) {
      const a = by.get(p.accountId) ?? { accountId: p.accountId, count: 0, unread: 0, starred: 0 };
      by.set(p.accountId, a);
      a.count++;
      a.unread += p.unread ? 1 : 0;
      a.starred += p.starred ? 1 : 0;
    }
    const newest = priors.reduce((m, p) => Math.max(m, p.ts), 0);
    return { handle, total: priors.length, accounts: [...by.values()], newest } satisfies BulkSummary;
  });

  deps.register("bulk_drop", async (args) => sels.delete(String(args.handle)));

  const cats = (s: Sel<T>) => {
    // Read on first use, before any task of the selection runs (as Rust does).
    s.priors.forEach((p, i) => {
      if (p.cats === null) p.cats = deps.rowOf(s.threads[i]).categoryIds ?? [];
    });
  };

  deps.register("bulk_queue", async (args) => {
    // Rust expands off the UI thread (~10-50 ms at 31k-91k threads): answer after a while so
    // the mock's own work does not land in the keypress that sent it.
    await deps.latency(30, 50);
    const s = sels.get(String(args.handle));
    if (!s) throw { code: "not-found", message: `selection ${String(args.handle)} expired` };
    cats(s);
    const skip = new Set((args.skip as string[] | undefined) ?? []);
    const templates = args.templates as { task: Record<string, unknown>; filter?: BulkFilter }[];
    const tasks: Record<string, unknown>[] = [];
    const per: { id: string; parts: number; count: number }[] = [];
    for (const { task, filter = {} } of templates) {
      const id = String(task.id);
      const aid = String(task.aid);
      const except = new Set((filter.exceptTasks ?? []).flatMap((t) => s.tasks.get(t) ?? []));
      const ok = (i: number) => {
        const p = s.priors[i];
        return (
          p.accountId === aid &&
          !except.has(i) &&
          !skip.has(p.id) &&
          (filter.unread === undefined || p.unread === filter.unread) &&
          (filter.starred === undefined || p.starred === filter.starred) &&
          (filter.has ?? []).every((c) => p.cats!.includes(c)) &&
          !(filter.lacks ?? []).some((c) => p.cats!.includes(c))
        );
      };
      const rows = filter.tasks
        ? [...new Set(filter.tasks.flatMap((t) => s.tasks.get(t) ?? []))].sort((a, b) => a - b).filter(ok)
        : s.priors.map((_, i) => i).filter(ok);
      const parts = Math.ceil(rows.length / MAX_TASK_TARGETS);
      const ids = chunkIds(id, parts);
      for (let k = 0; k < parts; k++) {
        const chunk = rows.slice(k * MAX_TASK_TARGETS, (k + 1) * MAX_TASK_TARGETS);
        s.tasks.set(ids[k], chunk);
        tasks.push({ ...task, id: ids[k], threadIds: chunk.map((i) => s.priors[i].id) });
      }
      s.tasks.set(id, rows);
      per.push({ id, parts, count: rows.length });
    }
    const results = tasks.length ? ((await deps.invoke("tasks_queue", { tasks })) as TaskQueueResult[]) : [];
    return per.map((p): BulkQueued => {
      const mine = new Set(chunkIds(p.id, p.parts));
      const rejected = results
        .filter((r) => r.id && mine.has(r.id) && !r.accepted)
        .map((r) => ({ id: r.id!, error: r.error ?? { code: "engine-not-running", message: "refused" } }));
      return { ...p, rejected };
    });
  });

  deps.register("bulk_rows", async (args) => {
    const s = sels.get(String(args.handle));
    if (!s) throw { code: "not-found", message: `selection ${String(args.handle)} expired` };
    cats(s);
    await deps.latency(2, 8);
    const skip = new Set((args.skip as string[] | undefined) ?? []);
    return s.priors
      .filter((p) => !skip.has(p.id))
      .map((p): ThreadRow => ({ id: p.id, accountId: p.accountId, subject: "", snippet: "", participants: [], messageCount: 0, unread: p.unread, starred: p.starred, hasAttachments: false, lastMessageAt: p.ts, categoryIds: p.cats ?? [] }));
  });

  // engine:sync-state follows the mock's account states (contract: idle/syncing/offline/error).
  // The last state per account answers `engine_sync_states` (snapshot, then events).
  const last = new Map<string, EngineSyncState>();
  const syncState = (accountId: string, state: EngineSyncState["state"], detail: string | null = null) => {
    const e: EngineSyncState = { accountId, state, detail, at: Date.now() };
    last.set(accountId, e);
    deps.emit("engine:sync-state", e);
  };
  deps.register("engine_sync_states", async () => [...last.values()]);
  void deps.listen("account:state", (p) => {
    const e = p as AccountStateEvent;
    const state: EngineSyncState["state"] =
      e.state === "syncing" || e.state === "starting" ? "syncing" : e.state === "offline" ? "offline" : e.state === "error" ? "error" : "idle";
    syncState(e.accountId, state, e.state === "error" ? e.detail : null);
  });
  if (typeof window !== "undefined") {
    const w = window as unknown as { __peregrineMock?: Record<string, unknown> };
    w.__peregrineMock ??= {};
    w.__peregrineMock.syncState = syncState;
  }
}
