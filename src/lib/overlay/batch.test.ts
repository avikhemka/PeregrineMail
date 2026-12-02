import { describe, expect, it } from "vitest";
import type { TaskQueueResult } from "../api";
import { MAX_TASK_TARGETS } from "./actions";
import { TaskBatcher, mergeKey } from "./batch";
import type { ChangeLabelsTask, ChangeStarredTask, TaskPayload } from "./types";

const inbox = { __cls: "Label" as const, id: "g-inbox", aid: "g", path: "INBOX", role: "inbox" };
const env = (id: string) => ({ id, aid: "g", status: "local" as const, v: 0 as const, metadata: [] as [], source: "peregrine" as const, canBeUndone: true });
const archive = (id: string, threadIds: string[]): ChangeLabelsTask => ({ __cls: "ChangeLabelsTask", ...env(id), threadIds, labelsToAdd: [], labelsToRemove: [inbox] });
const unarchive = (id: string, threadIds: string[]): ChangeLabelsTask => ({ __cls: "ChangeLabelsTask", ...env(id), isUndo: true, threadIds, labelsToAdd: [inbox], labelsToRemove: [] });
const star = (id: string, threadIds: string[], starred = true): ChangeStarredTask => ({ __cls: "ChangeStarredTask", ...env(id), threadIds, starred });

function harness(windowMs = 150, maxWaitMs = 600) {
  let t = 0;
  const timers: { fn: () => void; at: number }[] = [];
  const sent: TaskPayload[][] = [];
  let reply: (tasks: TaskPayload[]) => TaskQueueResult[] = (tasks) => tasks.map((x) => ({ id: x.id, accountId: x.aid, accepted: true, error: null }));
  const b = new TaskBatcher({
    send: async (tasks) => {
      sent.push(tasks.map((x) => structuredClone(x)));
      return reply(tasks);
    },
    windowMs,
    maxWaitMs,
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
  });
  const advance = (ms: number) => {
    t += ms;
    for (const h of [...timers]) if (h.at <= t) {
      timers.splice(timers.indexOf(h), 1);
      h.fn();
    }
  };
  return { b, sent, advance, setReply: (f: typeof reply) => (reply = f) };
}

const ids = (t: TaskPayload) => (t as { threadIds: string[] }).threadIds;

describe("TaskBatcher (micro-batching E E E)", () => {
  it("merges rapid identical changes into one task per kind and account, and fans Task deltas out", async () => {
    const h = harness();
    const a = archive("A", ["t1"]);
    const p1 = h.b.add([a]);
    h.advance(60);
    const p2 = h.b.add([archive("B", ["t2"])]);
    h.advance(60);
    const p3 = h.b.add([archive("C", ["t3", "t1"])]);
    expect(h.sent).toHaveLength(0); // still inside the window
    h.advance(149);
    expect(h.sent).toHaveLength(0);
    h.advance(1);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toHaveLength(1);
    expect(h.sent[0][0]).toMatchObject({ id: "A", threadIds: ["t1", "t2", "t3"] });
    // The caller's task is untouched (it is the overlay's record of what this action sent).
    expect(a.threadIds).toEqual(["t1"]);
    expect(h.b.members("A")).toEqual(["A", "B", "C"]);
    expect(h.b.members("X")).toEqual(["X"]);
    // Every caller gets its own result, under its own id.
    expect((await p1)[0]).toMatchObject({ id: "A", accepted: true });
    expect((await p2)[0]).toMatchObject({ id: "B", accepted: true });
    expect((await p3)[0]).toMatchObject({ id: "C", accepted: true });
  });

  it("keeps order: a different change in between ends the run (E, Z, E stays three tasks)", () => {
    const h = harness();
    void h.b.add([archive("A", ["t1"])]);
    void h.b.add([unarchive("U", ["t1"])]);
    void h.b.add([archive("B", ["t1"])]);
    h.advance(150);
    expect(h.sent[0].map((t) => t.id)).toEqual(["A", "U", "B"]);
  });

  it("does not merge different values, accounts or message-scoped tasks", () => {
    const h = harness();
    void h.b.add([star("A", ["t1"]), star("B", ["t2"], false), { ...star("C", ["t3"]), aid: "m" }]);
    void h.b.add([{ ...star("D", []), threadIds: undefined, messageIds: ["m1"] } as unknown as TaskPayload]);
    void h.b.add([{ ...star("E", []), threadIds: undefined, messageIds: ["m2"] } as unknown as TaskPayload]);
    h.advance(150);
    expect(h.sent[0].map((t) => t.id)).toEqual(["A", "B", "C", "D", "E"]);
    expect(mergeKey(star("x", ["a"]))).toBe(mergeKey(star("y", ["b", "c"])));
    expect(mergeKey(star("x", ["a"]))).not.toBe(mergeKey(star("x", ["a"], false)));
  });

  it("never grows a task past MAX_TASK_TARGETS", () => {
    const h = harness();
    const many = Array.from({ length: MAX_TASK_TARGETS - 1 }, (_, i) => `t${i}`);
    void h.b.add([archive("A", many)]);
    void h.b.add([archive("B", ["x", "y"])]);
    h.advance(150);
    expect(h.sent[0].map((t) => ids(t).length)).toEqual([MAX_TASK_TARGETS - 1, 2]);
  });

  it("a long burst still goes out after maxWaitMs; windowMs 0 sends at once", () => {
    const h = harness(150, 400);
    for (let i = 0; i < 10; i++) {
      void h.b.add([archive(`A${i}`, [`t${i}`])]);
      h.advance(100);
      if (h.sent.length) break;
    }
    expect(h.sent).toHaveLength(1);
    expect(ids(h.sent[0][0]).length).toBe(4); // 0, 100, 200, 300 ms; sent at 400

    const now = harness(0);
    void now.b.add([archive("A", ["t1"])]);
    expect(now.sent).toHaveLength(1);
  });

  it("a refused merged task is refused for every member", async () => {
    const h = harness();
    h.setReply((tasks) => tasks.map((x) => ({ id: x.id, accountId: x.aid, accepted: false, error: { code: "engine-not-running", message: "down" } })));
    const p1 = h.b.add([archive("A", ["t1"])]);
    const p2 = h.b.add([archive("B", ["t2"])]);
    h.b.flush();
    expect((await p1)[0]).toMatchObject({ id: "A", accepted: false });
    expect((await p2)[0]).toMatchObject({ id: "B", accepted: false, error: { code: "engine-not-running" } });
  });

  it("never merges changes to different folders or labels (nested ids are part of the key)", async () => {
    const folder = (id: string, path: string, role: string) => ({ __cls: "Folder" as const, id, aid: "g", path, role });
    const move = (id: string, threadIds: string[], f: ReturnType<typeof folder>): TaskPayload =>
      ({ __cls: "ChangeFolderTask", ...env(id), threadIds, folder: f }) as TaskPayload;
    const l1 = { ...inbox, id: "g-l1", path: "L1", role: "" };
    const l2 = { ...inbox, id: "g-l2", path: "L2", role: "" };
    const label = (id: string, threadIds: string[], add: (typeof l1)[], remove: (typeof l1)[]): ChangeLabelsTask => ({ __cls: "ChangeLabelsTask", ...env(id), threadIds, labelsToAdd: add, labelsToRemove: remove });
    expect(mergeKey(move("a", ["t1"], folder("trash", "[Gmail]/Trash", "trash")))).not.toBe(mergeKey(move("b", ["t2"], folder("spam", "[Gmail]/Spam", "spam"))));
    expect(mergeKey(label("a", ["t1"], [l1], []))).not.toBe(mergeKey(label("b", ["t2"], [l2], [])));
    expect(mergeKey(label("a", ["t1"], [], [l1]))).not.toBe(mergeKey(label("b", ["t2"], [], [l2])));
    expect(mergeKey(label("a", ["t1"], [l1], []))).toBe(mergeKey(label("b", ["t2"], [l1], [])));
    const h = harness();
    void h.b.add([move("A", ["t1"], folder("trash", "[Gmail]/Trash", "trash"))]);
    void h.b.add([move("B", ["t2"], folder("spam", "[Gmail]/Spam", "spam"))]);
    void h.b.add([label("C", ["t3"], [inbox], [l1])]);
    void h.b.add([label("D", ["t4"], [inbox], [l2])]);
    h.b.flush();
    expect(h.sent[0].map(ids)).toEqual([["t1"], ["t2"], ["t3"], ["t4"]]);
  });
});
