// Controller: micro-batching (E E E → one engine task) with per-action undo, and bulk
// templates through bulk_queue.
import { describe, expect, it } from "vitest";
import type { BulkQueued, Mailbox, TaskUpdateEvent, ThreadRow, View } from "../../lib/api";
import type { BulkFilter, ChangeLabelsTask, Notice, TaskPayload } from "../../lib/overlay";
import { viewKey } from "../../lib/overlay";
import { TriageController } from "./controller";

const mb = (id: string, accountId: string, kind: Mailbox["kind"], role: string | null): Mailbox => ({
  id, accountId, name: id, path: id, role, kind, unread: 0, total: 0,
});
const MAILBOXES = [mb("g-inbox", "g", "label", "inbox"), mb("g-all", "g", "folder", "all"), mb("g-trash", "g", "folder", "trash")];
const INBOX: View = { kind: "role", role: "inbox" };
const row = (id: string, ts = 10): ThreadRow => ({
  id, accountId: "g", subject: id, snippet: "", participants: [], messageCount: 1, unread: false, starred: false, hasAttachments: false, lastMessageAt: ts, categoryIds: ["g-inbox", "g-all"],
});
const flush = () => new Promise((r) => setTimeout(r, 0));

function harness(bulkReply?: (templates: { task: TaskPayload; filter: BulkFilter }[]) => BulkQueued[]) {
  let t = 0;
  const sent: TaskPayload[][] = [];
  const bulk: { handle: string; skip: string[]; templates: { task: TaskPayload; filter: BulkFilter }[] }[] = [];
  const notices: Notice[] = [];
  let onTask: (e: TaskUpdateEvent) => void = () => {};
  const timers: { fn: () => void; at: number }[] = [];
  const c = new TriageController(
    {
      send: async (tasks) => {
        sent.push(tasks.map((x) => structuredClone(x)));
        return tasks.map((x) => ({ id: x.id, accountId: x.aid, accepted: true, error: null }));
      },
      bulkQueue: async (handle, skip, templates) => {
        bulk.push({ handle, skip, templates });
        return bulkReply ? bulkReply(templates) : templates.map((x) => ({ id: x.task.id, parts: 2, count: 700, rejected: [] }));
      },
      batchMs: 150,
      onTaskUpdate: async (cb) => ((onTask = cb), () => {}),
      onMailChanged: async () => () => {},
      onNotice: (n) => notices.push(n),
      now: () => t,
      setTimer: (fn, ms) => {
        const h = { fn, at: t + ms };
        timers.push(h);
        return h;
      },
      clearTimer: (h) => {
        const i = timers.indexOf(h as (typeof timers)[number]);
        if (i >= 0) timers.splice(i, 1);
      },
    },
    [{ id: "g", provider: "google" }],
    MAILBOXES,
  );
  c.start();
  const advance = (ms: number) => {
    t += ms;
    for (const h of [...timers].sort((a, b) => a.at - b.at)) if (h.at <= t && timers.includes(h)) {
      timers.splice(timers.indexOf(h), 1);
      h.fn();
    }
  };
  const task = (e: Partial<TaskUpdateEvent>) => onTask({ aid: "g", accountId: "g", __cls: "ChangeLabelsTask", error: null, ...e } as TaskUpdateEvent);
  return { c, sent, bulk, notices, advance, task };
}

describe("micro-batching in the triage controller", () => {
  it("E E E within the window: one engine task; each action keeps its own undo", async () => {
    const h = harness();
    const rows = [row("a", 3), row("b", 2), row("c", 1)];
    for (const r of rows) {
      h.c.run(h.c.actions.archive([r], INBOX));
      h.advance(40);
    }
    // On screen at once, before anything is sent.
    expect(h.c.overlay.project(rows, INBOX, 0)).toEqual([]);
    expect(h.sent).toHaveLength(0);
    h.advance(150);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toHaveLength(1);
    const wire = h.sent[0][0] as ChangeLabelsTask;
    expect(wire.threadIds).toEqual(["a", "b", "c"]);
    // The engine reports on the merged task: every action is acked and settles.
    h.task({ id: wire.id, status: "remote" });
    h.task({ id: wire.id, status: "complete" });
    expect(h.c.overlay.pending()).toEqual([]);
    // Z undoes only the newest (c).
    const u = h.c.undo()!;
    expect(u.undone.targets.map((x) => x.threadId)).toEqual(["c"]);
    h.advance(150);
    await flush();
    expect((h.sent[1][0] as ChangeLabelsTask).threadIds).toEqual(["c"]);
    expect((h.sent[1][0] as ChangeLabelsTask).labelsToAdd.map((l) => l.id)).toEqual(["g-inbox"]);
  });

  it("a failed merged task puts back every action in it", async () => {
    const h = harness();
    h.c.run(h.c.actions.archive([row("a")], INBOX));
    h.c.run(h.c.actions.archive([row("b")], INBOX));
    h.advance(150);
    const wire = h.sent[0][0];
    h.task({ id: wire.id, status: "complete", error: { what: "nope" } });
    expect(h.notices.map((n) => n.kind)).toEqual(["failed", "failed"]);
    expect(h.c.overlay.project([row("a"), row("b")], INBOX, 0).map((r) => r.id)).toEqual(["a", "b"]);
  });
});

describe("bulk templates (select all) in the triage controller", () => {
  const scope = { handle: "b7", viewKey: viewKey(INBOX), skip: new Set(["x"]), cutoff: 100, whole: true, accounts: [{ accountId: "g", count: 700, unread: 0, starred: 0 }] };

  it("go to bulk_queue (with the skip list) and set the parts", async () => {
    const h = harness();
    h.c.run(h.c.actions.archive({ bulk: scope, loaded: [row("a")] }, INBOX));
    await flush();
    expect(h.sent).toHaveLength(0); // no tasks_queue for templates
    expect(h.bulk).toHaveLength(1);
    expect(h.bulk[0]).toMatchObject({ handle: "b7", skip: ["x"] });
    expect(h.bulk[0].templates[0]).toMatchObject({ task: { __cls: "ChangeLabelsTask", threadIds: [] }, filter: {} });
    const id = h.bulk[0].templates[0].task.id;
    h.task({ id: `${id}.0`, status: "remote" });
    expect(h.c.overlay.pending()[0].state).toBe("queued");
    h.task({ id: `${id}.1`, status: "remote" });
    expect(h.c.overlay.pending()[0].state).toBe("applied");
  });

  it("a refused bulk_queue puts everything back with one notice", async () => {
    const h = harness((ts) => ts.map((x) => ({ id: x.task.id, parts: 2, count: 700, rejected: [{ id: `${x.task.id}.0`, error: { code: "engine-not-running", message: "down" } }, { id: `${x.task.id}.1`, error: { code: "engine-not-running", message: "down" } }] })));
    h.c.run(h.c.actions.archive({ bulk: scope, loaded: [row("a")] }, INBOX));
    await flush();
    expect(h.notices).toHaveLength(1);
    expect(h.notices[0].error?.what).toBe("down");
    expect(h.c.overlay.project([row("a")], INBOX, 0).map((r) => r.id)).toEqual(["a"]);
    expect(h.c.canUndo).toBe(false); // nothing happened: nothing to undo
  });

  it("tasks made after a select-all action wait until bulk_queue has written it (engine order = action order)", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const order: string[] = [];
    const c = new TriageController(
      {
        send: async (tasks) => (order.push(`tasks:${tasks.length}`), tasks.map((x) => ({ id: x.id, accountId: x.aid, accepted: true, error: null }))),
        bulkQueue: async (_h, _s, templates) => {
          await gate;
          order.push("bulk");
          return templates.map((x) => ({ id: x.task.id, parts: 1, count: 700, rejected: [] }));
        },
        onTaskUpdate: async () => () => {},
        onMailChanged: async () => () => {},
        onNotice: () => {},
      },
      [{ id: "g", provider: "google" }],
      MAILBOXES,
    );
    c.run(c.actions.archive([row("before")], INBOX)); // windowMs 0: sent at once
    c.run(c.actions.setStarred({ bulk: scope, loaded: [] }, INBOX, true));
    c.run(c.actions.setStarred([row("a")], INBOX, false));
    await flush();
    expect(order).toEqual(["tasks:1"]); // the single unstar waits for the star-all
    release();
    await flush();
    await flush();
    expect(order).toEqual(["tasks:1", "bulk", "tasks:1"]);
  });
});
