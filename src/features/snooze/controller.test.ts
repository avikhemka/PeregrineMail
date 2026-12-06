// Remind me's controller (docs/remind-me.md): the optimistic list, and Z after a set, a changed
// time or a Remove. The bridge is a fake whose calls settle when the test says so.

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ReminderItem, RemindSetResult } from "./api";

const toasts: { text?: string }[] = [];
vi.mock("../../app/toasts", () => ({ showToast: (t: { text?: string }) => void toasts.push(t) }));
vi.mock("../sync/store", () => ({ syncStore: { track: <T,>(p: Promise<T>) => p } }));

type Pending<T> = { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void };
const pending = <T,>(): Pending<T> => {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => ((resolve = a), (reject = b)));
  return { promise, resolve, reject };
};

const calls: { cmd: string; args: unknown[] }[] = [];
let listNow: () => ReminderItem[] = () => [];
let setQueue: Pending<RemindSetResult>[] = [];
vi.mock("./api", () => ({
  workflowApi: {
    remindSet: (...args: unknown[]) => {
      calls.push({ cmd: "remindSet", args });
      const p = pending<RemindSetResult>();
      setQueue.push(p);
      return p.promise;
    },
    remindEdit: (threadId: string, due: number, ifNoReply: boolean) => {
      calls.push({ cmd: "remindEdit", args: [threadId, due, ifNoReply] });
      return Promise.resolve(null);
    },
    remindCancel: (ids: string[]) => {
      calls.push({ cmd: "remindCancel", args: [ids] });
      return Promise.resolve([]);
    },
    remindRestore: (...args: unknown[]) => {
      calls.push({ cmd: "remindRestore", args });
      return Promise.resolve(null);
    },
    // The backend's list after a restore is what the store shows (the fake keeps it as is).
    remindersList: () => Promise.resolve(listNow()),
    onSnoozeChanged: () => Promise.resolve(() => {}),
    onSnoozeReturned: () => Promise.resolve(() => {}),
  },
}));

const { remindThreads, undoLastRemind, editReminder, removeReminders, lastRemindAt } = await import("./controller");
const { remindStore } = await import("./remindStore");
const { snoozeStore } = await import("./store");
listNow = () => [...remindStore.list()];

const row = (id: string) => ({ id, accountId: "a1", subject: id });
const watch = (id: string, due: number, extra: Partial<ReminderItem> = {}): ReminderItem => ({ kind: "watch", id: `fu-${id}`, accountId: "a1", threadId: id, due, ifNoReply: true, createdAt: 1, ...extra });
const later = new Date(Date.now() + 3600_000);
const due = Math.floor(later.getTime() / 1000);
const last = <T,>(a: T[]): T | undefined => a[a.length - 1];
const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  calls.length = 0;
  toasts.length = 0;
  setQueue = [];
  remindStore.set([]);
  snoozeStore.unhide(snoozeStore.hiddenIds());
});

describe("remindThreads", () => {
  it("unhides 'watch' rows of an earlier H even when a second H landed before it resolved (no Snoozed folder)", async () => {
    const a = remindThreads([row("t1")], later, true, { leave: true });
    const b = remindThreads([row("t2")], later, true, { leave: true });
    expect(snoozeStore.isHidden("t1") && snoozeStore.isHidden("t2")).toBe(true);
    // The first resolves after the second started: nothing moved, so it is back in the list.
    setQueue[0].resolve({ reminders: [watch("t1", due)], replaced: [] });
    await a;
    expect(snoozeStore.isHidden("t1")).toBe(false);
    expect(remindStore.get("t1")?.kind).toBe("watch");
    setQueue[1].resolve({ reminders: [{ ...watch("t2", due), kind: "away" }], replaced: [] });
    await b;
    expect(snoozeStore.isHidden("t2")).toBe(true);
  });

  it("Z sends back what the set took away (replaced, the pile entries, the markers)", async () => {
    const p = remindThreads([row("t1")], later, true, { leave: true });
    const unpiled = [{ accountId: "a1", threadId: "t1", addedAt: 1, resurfaceAt: null, backAt: null, backReason: null, unread: false }];
    setQueue[0].resolve({ reminders: [{ ...watch("t1", due), kind: "away" }], replaced: [], unpiled, returned: [] });
    await p;
    expect(await undoLastRemind()).toBe(true);
    expect(snoozeStore.isHidden("t1")).toBe(false);
    expect(remindStore.get("t1")).toBeUndefined();
    expect(last(calls)).toEqual({ cmd: "remindRestore", args: [["t1"], [], unpiled, []] });
  });
});

describe("Z after a changed time or a Remove", () => {
  it("editReminder is undoable: the old time comes back", async () => {
    const old = watch("t1", due);
    remindStore.put(old);
    await editReminder(old, new Date((due + 600) * 1000), false);
    expect(remindStore.get("t1")).toMatchObject({ due: due + 600, ifNoReply: false });
    expect(lastRemindAt()).toBeGreaterThan(0);
    await undoLastRemind();
    expect(remindStore.get("t1")).toMatchObject({ due, ifNoReply: true });
    expect(last(calls)).toEqual({ cmd: "remindRestore", args: [["t1"], [old], [], []] });
    expect(last(toasts)?.text).toBe("Reminder put back");
  });

  it("removeReminders is undoable: an away one leaves the list again", async () => {
    const old: ReminderItem = { ...watch("t1", due), kind: "away" };
    remindStore.put(old);
    await removeReminders(["t1"]);
    expect(remindStore.get("t1")).toBeUndefined();
    await flush();
    await undoLastRemind();
    expect(remindStore.get("t1")).toMatchObject({ kind: "away", due });
    expect(snoozeStore.isHidden("t1")).toBe(true);
    expect(last(calls)?.cmd).toBe("remindRestore");
  });

  it("a Remove after a set is what Z undoes (not the set again)", async () => {
    const p = remindThreads([row("t1")], later, true, { leave: false });
    setQueue[0].resolve({ reminders: [watch("t1", due)], replaced: [] });
    await p;
    await removeReminders(["t1"]);
    await undoLastRemind();
    expect(remindStore.get("t1")).toMatchObject({ due });
    expect(await undoLastRemind()).toBe(false);
  });
});
