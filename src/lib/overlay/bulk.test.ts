// ACT-4 select all over a Rust-side selection: templates, predicate patches, parts, undo.
import { describe, expect, it } from "vitest";
import type { Mailbox, ThreadRow, View } from "../api";
import {
  bulkCount,
  createActionContext,
  createActions,
  createOverlay,
  viewKey,
  type BulkScope,
  type BulkSelection,
  type ChangeFolderTask,
  type ChangeLabelsTask,
  type ChangeStarredTask,
} from "./index";

const mb = (id: string, accountId: string, kind: Mailbox["kind"], role: string | null, path = id): Mailbox => ({
  id, accountId, name: path, path, role, kind, unread: 0, total: 0,
});
const MAILBOXES: Mailbox[] = [
  mb("g-inbox", "g", "label", "inbox", "INBOX"),
  mb("g-all", "g", "folder", "all"),
  mb("g-trash", "g", "folder", "trash"),
  mb("g-acme", "g", "label", null, "Clients/Acme"),
  mb("m-inbox", "m", "folder", "inbox", "Inbox"),
  mb("m-archive", "m", "folder", "archive", "Archive"),
  mb("m-trash", "m", "folder", "trash", "Deleted Items"),
];
const ctx = createActionContext(
  [
    { id: "g", provider: "google" },
    { id: "m", provider: "microsoft" },
  ],
  MAILBOXES,
);
const A = createActions(ctx);
const INBOX: View = { kind: "role", role: "inbox" };
const STARRED: View = { kind: "role", role: "starred" };
const ALL: View = { kind: "role", role: "all" };

const row = (id: string, accountId = "g", ts = 100, extra: Partial<ThreadRow> = {}): ThreadRow => ({
  id, accountId, subject: id, snippet: "", participants: [], messageCount: 1, unread: false, starred: false, hasAttachments: false, lastMessageAt: ts, ...extra,
});

function scope(over: Partial<BulkScope> = {}): BulkScope {
  return {
    handle: "b1",
    viewKey: viewKey(INBOX),
    skip: new Set(),
    cutoff: 1000,
    whole: true,
    accounts: [
      { accountId: "g", count: 30_000, unread: 12_000, starred: 10 },
      { accountId: "m", count: 1_000, unread: 1_000, starred: 0 },
    ],
    ...over,
  };
}

let n = 0;
const ids = () => `T${++n}`;
const sel = (loaded: ThreadRow[], s = scope()): BulkSelection => ({ bulk: s, loaded });

describe("bulk actions (select all, selection kept in Rust)", () => {
  it("archive becomes one template per account, no thread ids, and counts the whole selection", () => {
    const loaded = [row("a"), row("b", "m")];
    const act = A.archive(sel(loaded), INBOX);
    expect(act.count).toBe(31_000);
    expect(act.label).toBe("Archived 31000 conversations");
    const planned = act.toTasks(ids);
    expect(planned).toHaveLength(2);
    const [g, m] = planned;
    expect(g.task).toMatchObject({ __cls: "ChangeLabelsTask", aid: "g", threadIds: [], labelsToRemove: [{ id: "g-inbox" }] });
    expect(g.threadIds).toEqual(["a"]); // loaded rows only (overlay index)
    expect(g.bulk).toEqual({ handle: "b1", filter: {}, skip: [] });
    expect(m.task).toMatchObject({ __cls: "ChangeFolderTask", aid: "m", threadIds: [], folder: { id: "m-archive" }, sourceFolderIds: ["m-inbox"] });
    // X'd rows travel as `skip` and are not targets; the count drops.
    const s2 = scope({ skip: new Set(["a"]) });
    const act2 = A.archive(sel(loaded, s2), INBOX);
    expect(act2.targets.map((t) => t.threadId)).toEqual(["b"]);
    expect(act2.toTasks(ids)[0].bulk!.skip).toEqual(["a"]);
    expect(bulkCount(s2)).toBe(30_999);
  });

  it("toggles read the selection's counts; flags are one template per account", () => {
    const s = scope();
    const u = A.toggleUnread(sel([], s), INBOX);
    // Not every thread is unread: mark all unread.
    expect(u.toTasks(ids).map((p) => p.task)).toEqual([
      expect.objectContaining({ __cls: "ChangeUnreadTask", aid: "g", unread: true, threadIds: [] }),
      expect.objectContaining({ __cls: "ChangeUnreadTask", aid: "m", unread: true, threadIds: [] }),
    ]);
    const allUnread = scope({ accounts: [{ accountId: "m", count: 5, unread: 5, starred: 5 }] });
    expect(A.toggleUnread(sel([], allUnread), INBOX).toTasks(ids)[0].task).toMatchObject({ unread: false });
    expect(A.toggleStar(sel([], allUnread), INBOX).toTasks(ids)[0].task).toMatchObject({ starred: false });
  });

  it("patches rows of the origin view loaded later, by predicate (not newer than ⌘A, not X'd, same view)", () => {
    const o = createOverlay({ ctx, newId: ids });
    const loaded = [row("a", "g", 900)];
    o.dispatch(A.archive(sel(loaded, scope({ skip: new Set(["x"]) })), INBOX));
    const page = [row("a", "g", 900), row("later", "g", 500), row("x", "g", 400), row("new", "g", 2000), row("mm", "m", 300)];
    // `a` (target) and `later`/`mm` (scope) leave; `x` was unchecked; `new` arrived after ⌘A.
    expect(o.project(page, INBOX, 0).map((r) => r.id)).toEqual(["x", "new"]);
    // Another view is not touched by the predicate (only the loaded target's own patch).
    expect(o.project([row("later", "g", 500)], ALL, 0).map((r) => r.id)).toEqual(["later"]);
    // The view empties as a whole (pages not loaded included) while it is pending.
    expect(o.clearsView(INBOX)).toBe(true);
    expect(o.clearsView(ALL)).toBe(false);
  });

  it("star over a selection patches loaded and later rows; the Starred view drops unstarred ones", () => {
    const o = createOverlay({ ctx, newId: ids });
    o.dispatch(A.setStarred(sel([row("a")], scope({ viewKey: viewKey(STARRED) })), STARRED, false));
    expect(o.project([row("a", "g", 1, { starred: true }), row("b", "g", 1, { starred: true })], STARRED, 0)).toEqual([]);
    const o2 = createOverlay({ ctx, newId: ids });
    o2.dispatch(A.setStarred(sel([]), INBOX, true));
    expect(o2.project([row("z", "m", 5)], INBOX, 0)[0].starred).toBe(true);
    expect(o2.clearsView(INBOX)).toBe(false); // a flag change removes nothing
  });

  it("acks when every part is in, settles when every part completed; Task deltas map by suffix", () => {
    const o = createOverlay({ ctx, newId: ids });
    const [g] = o.dispatch(A.archive(sel([row("a")], scope({ accounts: [{ accountId: "g", count: 1200, unread: 0, starred: 0 }] })), INBOX));
    const id = g.task.id;
    // A delta before bulk_queue answered is kept.
    o.reconcile({ kind: "task", task: { id: `${id}.0`, status: "remote" } });
    expect(o.pending()[0]).toMatchObject({ state: "queued", count: 1200 });
    o.setParts(id, 3);
    o.reconcile({ kind: "task", task: { id: `${id}.1`, status: "remote" } });
    expect(o.pending()[0].state).toBe("queued");
    o.reconcile({ kind: "task", task: { id: `${id}.2`, status: "complete" } });
    expect(o.pending()[0].state).toBe("applied");
    const asOf = o.version;
    // Rows queried now already reflect it: no patch.
    expect(o.project([row("b", "g", 1)], INBOX, asOf).map((r) => r.id)).toEqual(["b"]);
    o.reconcile({ kind: "task", task: { id: `${id}.0`, status: "complete" } });
    o.reconcile({ kind: "task", task: { id: `${id}.1`, status: "complete" } });
    expect(o.pending()).toEqual([]); // settled
  });

  it("no matching thread: nothing to wait for", () => {
    const o = createOverlay({ ctx, newId: ids });
    const [g] = o.dispatch(A.archive(sel([], scope({ accounts: [{ accountId: "g", count: 3, unread: 0, starred: 0 }] })), INBOX));
    o.setParts(g.task.id, 0);
    expect(o.pending()).toEqual([]);
  });

  it("a failed part reverts the patch once, with one notice; refused parts count as failed", () => {
    const o = createOverlay({ ctx, newId: ids });
    const [g] = o.dispatch(A.archive(sel([row("a")], scope({ accounts: [{ accountId: "g", count: 900, unread: 0, starred: 0 }] })), INBOX));
    const notices = o.setParts(g.task.id, 2, [{ id: `${g.task.id}.1`, error: { what: "engine down" } }]);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ kind: "failed", error: { what: "engine down" } });
    expect(o.project([row("a")], INBOX, 0).map((r) => r.id)).toEqual(["a"]);
    expect(o.reconcile({ kind: "task", task: { id: `${g.task.id}.0`, status: "complete", error: { what: "x" } } })).toEqual([]);
    // Part 0 failed too now: nothing left to undo.
    expect(o.undo()).toBeNull();
  });

  it("a failed part of a bulk flag change puts that part's flags back (compensation)", () => {
    const o = createOverlay({ ctx, newId: ids });
    const [g] = o.dispatch(A.setStarred(sel([], scope({ accounts: [{ accountId: "g", count: 900, unread: 0, starred: 0 }] })), INBOX, true));
    o.setParts(g.task.id, 2);
    const notices = o.reconcile({ kind: "task", task: { id: `${g.task.id}.1`, status: "complete", error: { what: "nope" } } });
    expect(notices).toHaveLength(1);
    const [comp] = o.takeCompensation();
    expect(comp.map((p) => [p.task as ChangeStarredTask, p.bulk!.filter])).toEqual([
      [expect.objectContaining({ starred: true, isUndo: true }), { tasks: [g.task.id], exceptTasks: [`${g.task.id}.0`], starred: true }],
      [expect.objectContaining({ starred: false, isUndo: true }), { tasks: [g.task.id], exceptTasks: [`${g.task.id}.0`], starred: false }],
    ]);
  });

  it("undo of a Gmail bulk archive re-adds the labels each thread had (has/lacks filters)", () => {
    const o = createOverlay({ ctx, newId: ids });
    const acme: View = { kind: "mailbox", id: "g-acme" };
    const s = scope({ viewKey: viewKey(acme), accounts: [{ accountId: "g", count: 700, unread: 0, starred: 0 }] });
    const [g] = o.dispatch(A.archive(sel([row("a")], s), acme));
    expect((g.task as ChangeLabelsTask).labelsToRemove.map((l) => l.id)).toEqual(["g-inbox", "g-acme"]);
    o.setParts(g.task.id, 2);
    const u = o.undo()!;
    expect(u.action!.kind).toBe("restore");
    const tpls = u.planned.map((p) => ({ add: (p.task as ChangeLabelsTask).labelsToAdd.map((l) => l.id), f: p.bulk!.filter }));
    expect(tpls).toEqual([
      { add: ["g-inbox"], f: { tasks: [g.task.id], exceptTasks: [], has: ["g-inbox"], lacks: ["g-acme"] } },
      { add: ["g-acme"], f: { tasks: [g.task.id], exceptTasks: [], has: ["g-acme"], lacks: ["g-inbox"] } },
      { add: ["g-inbox", "g-acme"], f: { tasks: [g.task.id], exceptTasks: [], has: ["g-inbox", "g-acme"], lacks: [] } },
    ]);
    expect(u.planned.every((p) => p.task.isUndo && p.bulk!.handle === "b1")).toBe(true);
  });

  it("undo of an M365 bulk move waits for every part's undoPlacements, then restores per part", () => {
    const o = createOverlay({ ctx, newId: ids });
    const s = scope({ accounts: [{ accountId: "m", count: 600, unread: 0, starred: 0 }] });
    const [m] = o.dispatch(A.archive(sel([row("b", "m")], s), INBOX));
    const id = m.task.id;
    const r = o.undo()!;
    expect(r.action).toBeNull(); // parts unknown: held
    o.setParts(id, 2);
    o.reconcile({ kind: "task", task: { id: `${id}.0`, status: "remote", undoPlacements: { m1: [{ folderId: "m-inbox", bits: 0 }] } } });
    expect(o.takeReady()).toEqual([]);
    o.reconcile({ kind: "task", task: { id: `${id}.1`, status: "remote", undoPlacements: { m2: [{ folderId: "m-inbox", bits: 1 }] } } });
    const [ready] = o.takeReady();
    expect(ready.planned.map((p) => [(p.task as ChangeFolderTask).restorePlacements, p.bulk!.filter])).toEqual([
      [{ m1: [{ folderId: "m-inbox", bits: 0 }] }, { tasks: [`${id}.0`] }],
      [{ m2: [{ folderId: "m-inbox", bits: 1 }] }, { tasks: [`${id}.1`] }],
    ]);
    expect(ready.planned[0].task).toMatchObject({ folder: { id: "m-inbox" }, sourceFolderIds: ["m-archive"], isUndo: true });
  });

  it("a hold shows an action with no task until released; it is not pending work", () => {
    const o = createOverlay({ ctx, newId: ids });
    const release = o.hold(A.archive([row("a"), row("b")], INBOX), { view: INBOX });
    expect(o.project([row("a"), row("b"), row("c")], INBOX, 0).map((r) => r.id)).toEqual(["c"]);
    expect(o.clearsView(INBOX)).toBe(true);
    expect(o.pending()).toEqual([]);
    expect(o.nextDeadline()).toBeNull();
    expect(o.canUndo).toBe(false);
    release();
    expect(o.project([row("a")], INBOX, 0).map((r) => r.id)).toEqual(["a"]);
    expect(o.clearsView(INBOX)).toBe(false);
  });

  it("hiddenIn lists what a new select all must leave out", () => {
    const o = createOverlay({ ctx, newId: ids });
    o.dispatch(A.archive([row("a")], INBOX));
    o.dispatch(A.setStarred([row("s")], INBOX, true));
    o.dispatch(A.archive(sel([], scope({ handle: "b9" })), INBOX));
    expect(o.hiddenIn(INBOX)).toEqual({ ids: ["a"], handles: ["b9"] });
    expect(o.hiddenIn(ALL)).toEqual({ ids: [], handles: [] });
  });

  it("every failed part of a bulk flag change is put back, also parts that fail before bulk_queue answers", () => {
    const o = createOverlay({ ctx, newId: ids });
    const [g] = o.dispatch(A.setStarred(sel([], scope({ accounts: [{ accountId: "g", count: 1400, unread: 0, starred: 0 }] })), INBOX, true));
    const id = g.task.id;
    const fail = (k: number) => o.reconcile({ kind: "task", task: { id: `${id}.${k}`, status: "complete", error: { what: "nope" } } });
    expect(fail(0)).toHaveLength(1); // one notice for the action
    expect(o.takeCompensation()).toEqual([]); // parts unknown yet
    o.setParts(id, 3);
    const first = o.takeCompensation();
    expect(first.map((c) => c.map((p) => p.bulk!.filter.exceptTasks))).toEqual([[[`${id}.1`, `${id}.2`], [`${id}.1`, `${id}.2`]]]);
    expect(fail(2)).toEqual([]); // no second notice...
    const second = o.takeCompensation(); // ...but its flags go back too
    expect(second.map((c) => c.map((p) => p.bulk!.filter.exceptTasks))).toEqual([[[`${id}.0`, `${id}.1`], [`${id}.0`, `${id}.1`]]]);
    fail(2); // a repeated delta does nothing
    expect(o.takeCompensation()).toEqual([]);
  });

  it("refused parts (never reached the engine) need no compensation", () => {
    const o = createOverlay({ ctx, newId: ids });
    const [g] = o.dispatch(A.setStarred(sel([], scope({ accounts: [{ accountId: "g", count: 900, unread: 0, starred: 0 }] })), INBOX, true));
    expect(o.setParts(g.task.id, 2, [{ id: `${g.task.id}.1` }])).toHaveLength(1);
    expect(o.takeCompensation()).toEqual([]);
  });

  it("Z before bulk_queue answers waits for the parts (labels and flags), then sends the inverse", () => {
    const o = createOverlay({ ctx, newId: ids });
    const s = scope({ accounts: [{ accountId: "g", count: 700, unread: 0, starred: 0 }] });
    const [g] = o.dispatch(A.archive(sel([row("a")], s), INBOX));
    const r = o.undo()!;
    expect(r.action).toBeNull();
    expect(o.undoPending).toBe(true);
    expect(o.project([row("a")], INBOX, 0).map((x) => x.id)).toEqual(["a"]); // shown undone at once
    o.setParts(g.task.id, 2);
    const [ready] = o.takeReady();
    expect(ready.action.kind).toBe("restore");
    expect(ready.planned.map((p) => (p.task as ChangeLabelsTask).labelsToAdd.map((l) => l.id))).toEqual([["g-inbox"]]);
    expect(ready.planned[0].bulk!.filter).toEqual({ tasks: [g.task.id], exceptTasks: [], has: ["g-inbox"], lacks: [] });

    const o2 = createOverlay({ ctx, newId: ids });
    const [st] = o2.dispatch(A.setStarred(sel([], s), INBOX, true));
    expect(() => o2.undo()).not.toThrow();
    expect(o2.takeReady()).toEqual([]);
    o2.setParts(st.task.id, 2);
    const [flags] = o2.takeReady();
    expect(flags.planned.map((p) => (p.task as ChangeStarredTask).starred)).toEqual([true, false]);
  });

  it("Z before bulk_queue answers, then bulk_queue fails: the held undo is dropped", () => {
    const o = createOverlay({ ctx, newId: ids });
    const [g] = o.dispatch(A.archive(sel([row("a")], scope({ accounts: [{ accountId: "g", count: 700, unread: 0, starred: 0 }] })), INBOX));
    o.undo();
    o.reconcile({ kind: "task", task: { id: g.task.id, status: "cancelled" } });
    expect(o.undoPending).toBe(false);
    expect(o.takeReady()).toEqual([]);
  });

  it("an undone bulk removal no longer hides its selection from a new select all", () => {
    const o = createOverlay({ ctx, newId: ids });
    const [g] = o.dispatch(A.archive(sel([], scope({ handle: "b1", accounts: [{ accountId: "g", count: 700, unread: 0, starred: 0 }] })), INBOX));
    o.setParts(g.task.id, 2);
    expect(o.hiddenIn(INBOX).handles).toEqual(["b1"]);
    o.undo();
    expect(o.hiddenIn(INBOX)).toEqual({ ids: [], handles: [] });
  });
});
