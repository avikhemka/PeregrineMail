import { describe, expect, it } from "vitest";
import type { Mailbox, ThreadRow, View } from "../api";
import {
  createActionContext,
  createActions,
  createOverlay,
  OverlayError,
  selectionAfterRemoval,
  removedIds,
  type ChangeFolderTask,
  type ChangeLabelsTask,
  type OverlayEvent,
  type TaskPayload,
} from "./index";

const mb = (id: string, accountId: string, kind: Mailbox["kind"], role: string | null, path = id): Mailbox => ({
  id,
  accountId,
  name: path,
  path,
  role,
  kind,
  unread: 0,
  total: 0,
});

const MAILBOXES: Mailbox[] = [
  mb("g-inbox", "g", "label", "inbox", "INBOX"),
  mb("g-all", "g", "folder", "all", "[Gmail]/All Mail"),
  mb("g-trash", "g", "folder", "trash", "[Gmail]/Trash"),
  mb("g-spam", "g", "folder", "spam", "[Gmail]/Spam"),
  mb("g-acme", "g", "label", null, "Clients/Acme"),
  mb("m-inbox", "m", "folder", "inbox", "Inbox"),
  mb("m-archive", "m", "folder", "archive", "Archive"),
  mb("m-trash", "m", "folder", "trash", "Deleted Items"),
  mb("m-spam", "m", "folder", "spam", "Junk Email"),
  mb("m-proj", "m", "folder", null, "Projects"),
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
const TRASH: View = { kind: "role", role: "trash" };

function row(id: string, accountId = "g", ts = 1000, extra: Partial<ThreadRow> = {}): ThreadRow {
  return {
    id,
    accountId,
    subject: id,
    snippet: "",
    participants: [],
    messageCount: 1,
    unread: false,
    starred: false,
    hasAttachments: false,
    lastMessageAt: ts,
    ...extra,
  };
}

function setup(opts: { ackTimeoutMs?: number; hardTimeoutMs?: number; undoLimit?: number } = {}) {
  let t = 0;
  let n = 0;
  const clock = { now: () => t, advance: (ms: number) => (t += ms) };
  const ov = createOverlay({ ctx, now: clock.now, newId: () => `t${++n}`, ...opts });
  return { ov, clock };
}

const ids = (rows: readonly ThreadRow[]) => rows.map((r) => r.id);
const task = (id: string, status: "local" | "remote" | "complete" | "cancelled", extra = {}) =>
  ({ kind: "task", task: { id, status, ...extra } }) as const;

// ---------------------------------------------------------------------------------------------

describe("task shapes (Gmail vs M365)", () => {
  it("Gmail archive is a thread-scoped ChangeLabelsTask removing the inbox label", () => {
    const [p] = A.archive([row("a"), row("b")], INBOX).toTasks(() => "id1");
    const t = p.task as ChangeLabelsTask;
    expect(t).toEqual({
      __cls: "ChangeLabelsTask",
      id: "id1",
      aid: "g",
      status: "local",
      v: 0,
      metadata: [],
      source: "peregrine",
      canBeUndone: true,
      threadIds: ["a", "b"],
      labelsToAdd: [],
      labelsToRemove: [{ __cls: "Label", id: "g-inbox", aid: "g", path: "INBOX", role: "inbox" }],
    });
    expect("messageIds" in t).toBe(false);
    expect(p.threadIds).toEqual(["a", "b"]);
  });

  it("Gmail archive from a label view also removes that label", () => {
    const [p] = A.archive([row("a")], { kind: "mailbox", id: "g-acme" }).toTasks(() => "x");
    expect((p.task as ChangeLabelsTask).labelsToRemove.map((l) => l.id)).toEqual(["g-inbox", "g-acme"]);
    expect((p.task as ChangeLabelsTask).labelsToRemove[1].role).toBe("");
  });

  it("M365 archive is a ChangeFolderTask to Archive scoped to the viewed folder", () => {
    const [p] = A.archive([row("a", "m")], INBOX).toTasks(() => "id1");
    const t = p.task as ChangeFolderTask;
    expect(t.__cls).toBe("ChangeFolderTask");
    expect(t.aid).toBe("m");
    expect(t.folder).toEqual({ __cls: "Folder", id: "m-archive", aid: "m", path: "Archive", role: "archive" });
    expect(t.sourceFolderIds).toEqual(["m-inbox"]);
    expect(t.threadIds).toEqual(["a"]);
    expect("messageIds" in t).toBe(false);
  });

  it("M365 archive from the Starred view moves every copy (no sourceFolderIds)", () => {
    const [p] = A.archive([row("a", "m")], STARRED).toTasks(() => "x");
    expect("sourceFolderIds" in p.task).toBe(false);
  });

  it("a unified selection gives one task per account with its own aid and id", () => {
    let n = 0;
    const planned = A.archive([row("a", "g"), row("b", "m"), row("c", "g")], INBOX).toTasks(() => `id${++n}`);
    expect(planned.map((p) => [p.task.__cls, p.task.aid, p.task.id, p.threadIds])).toEqual([
      ["ChangeLabelsTask", "g", "id1", ["a", "c"]],
      ["ChangeFolderTask", "m", "id2", ["b"]],
    ]);
  });

  it("trash and spam move every copy to the role folder on both providers", () => {
    const planned = A.trash([row("a", "g"), row("b", "m")], INBOX).toTasks(() => "x");
    expect(planned.map((p) => (p.task as ChangeFolderTask).folder.id)).toEqual(["g-trash", "m-trash"]);
    expect(planned.every((p) => !("sourceFolderIds" in p.task))).toBe(true);
    const [s] = A.spam([row("a", "m")], INBOX).toTasks(() => "x");
    expect((s.task as ChangeFolderTask).folder.role).toBe("spam");
  });

  it("message-scoped tasks carry messageIds and no threadIds key", () => {
    const sel = [{ accountId: "m", threadId: "a", messageIds: ["m1", "m2"] }];
    const [star] = A.setStarred(sel, INBOX, true).toTasks(() => "x");
    expect(star.task).toMatchObject({ __cls: "ChangeStarredTask", messageIds: ["m1", "m2"], starred: true });
    expect("threadIds" in star.task).toBe(false);
    expect(star.threadIds).toEqual(["a"]);
    const [tr] = A.trash(sel, INBOX).toTasks(() => "x");
    expect("threadIds" in tr.task).toBe(false);
  });

  it("thread-scoped flag tasks carry threadIds only", () => {
    const [p] = A.setUnread([row("a")], INBOX, true).toTasks(() => "x");
    expect(p.task).toMatchObject({ __cls: "ChangeUnreadTask", threadIds: ["a"], unread: true });
    expect("messageIds" in p.task).toBe(false);
  });

  it("move to a Gmail label adds it and removes inbox; M365 move is a ChangeFolderTask", () => {
    const acme = MAILBOXES.find((m) => m.id === "g-acme")!;
    const [g] = A.moveTo([row("a")], INBOX, acme).toTasks(() => "x");
    expect((g.task as ChangeLabelsTask).labelsToAdd.map((l) => l.id)).toEqual(["g-acme"]);
    expect((g.task as ChangeLabelsTask).labelsToRemove.map((l) => l.id)).toEqual(["g-inbox"]);
    const proj = MAILBOXES.find((m) => m.id === "m-proj")!;
    const [m] = A.moveTo([row("b", "m")], INBOX, proj).toTasks(() => "x");
    expect(m.task).toMatchObject({ __cls: "ChangeFolderTask", sourceFolderIds: ["m-inbox"] });
    expect((m.task as ChangeFolderTask).folder.id).toBe("m-proj");
    expect((m.task as ChangeFolderTask).folder.role).toBeUndefined();
  });

  it("ChangeLabels is Gmail-only and dispatch is atomic when it throws", () => {
    const { ov } = setup();
    const acme = MAILBOXES.find((m) => m.id === "g-acme")!;
    expect(() => ov.dispatch(A.changeLabels([row("a", "m")], INBOX, [acme], []))).toThrow(OverlayError);
    expect(ov.pendingCount).toBe(0);
    expect(ov.canUndo).toBe(false);
  });
});

describe("projection", () => {
  it("returns the same array when nothing is pending", () => {
    const { ov } = setup();
    const rows = [row("a"), row("b")];
    expect(ov.project(rows, INBOX, ov.version)).toBe(rows);
  });

  it("archive removes from Inbox but not from Starred; star patches the row", () => {
    const { ov } = setup();
    const rows = [row("a"), row("b"), row("c")];
    const v = ov.version;
    ov.dispatch(A.archive([rows[1]], INBOX));
    ov.dispatch(A.setStarred([rows[2]], INBOX, true));
    const out = ov.project(rows, INBOX, v);
    expect(ids(out)).toEqual(["a", "c"]);
    expect(out[1].starred).toBe(true);
    expect(out[0]).toBe(rows[0]); // untouched rows keep identity
    expect(ids(ov.project(rows, STARRED, v))).toEqual(["a", "b", "c"]);
  });

  it("trash removes everywhere except the Trash view", () => {
    const { ov } = setup();
    const rows = [row("a")];
    ov.dispatch(A.trash(rows, INBOX));
    expect(ov.project(rows, STARRED, 0)).toEqual([]);
    expect(ids(ov.project(rows, TRASH, 0))).toEqual(["a"]);
  });

  it("unstar in the Starred view removes the row", () => {
    const { ov } = setup();
    const rows = [row("a", "g", 1, { starred: true })];
    ov.dispatch(A.toggleStar(rows, STARRED));
    expect(ov.project(rows, STARRED, 0)).toEqual([]);
    expect(ov.project(rows, INBOX, 0)[0].starred).toBe(false);
  });

  it("message-scoped unstar does not touch the thread row; star does", () => {
    const { ov } = setup();
    const rows = [row("a", "g", 1, { starred: true }), row("b")];
    ov.dispatch(A.setStarred([{ accountId: "g", threadId: "a", messageIds: ["m1"] }], INBOX, false));
    ov.dispatch(A.setStarred([{ accountId: "g", threadId: "b", messageIds: ["m2"] }], INBOX, true));
    const out = ov.project(rows, INBOX, 0);
    expect(out[0]).toBe(rows[0]);
    expect(out[1].starred).toBe(true);
  });
});

describe("reconcile", () => {
  it("success: ack, settle, then drop once rows as of a later version arrive", () => {
    const { ov } = setup();
    const rows = [row("a"), row("b")];
    const stale = ov.version;
    const [p] = ov.dispatch(A.archive([rows[0]], INBOX));
    ov.reconcile(task(p.task.id, "local"));
    expect(ids(ov.project(rows, INBOX, ov.version))).toEqual(["b"]); // local: not acked yet
    ov.reconcile(task(p.task.id, "remote"));
    ov.reconcile(task(p.task.id, "complete", { error: null }));
    // Confirmation arrived before the requery: stale rows still get the patch (no flicker).
    expect(ids(ov.project(rows, INBOX, stale))).toEqual(["b"]);
    expect(ov.pendingCount).toBe(1);
    // Fresh query issued after the confirmation: rows already reflect it; entry dropped.
    const fresh = ov.version;
    expect(ids(ov.project([rows[1]], INBOX, fresh))).toEqual(["b"]);
    expect(ov.pendingCount).toBe(0);
  });

  it("an acked (local phase done) entry stops patching fresh rows but survives until complete", () => {
    const { ov } = setup();
    const rows = [row("a")];
    const [p] = ov.dispatch(A.setUnread(rows, INBOX, true));
    ov.reconcile(task(p.task.id, "remote"));
    const fresh = ov.version;
    const dbRow = [row("a", "g", 1000, { unread: true })];
    expect(ov.project(dbRow, INBOX, fresh)).toBe(dbRow);
    expect(ov.pendingCount).toBe(1); // still tracked for failure notices
  });

  it("a Thread change naming the thread counts as the engine reflecting it", () => {
    const { ov } = setup();
    const rows = [row("a"), row("b")];
    ov.dispatch(A.archive([rows[0]], INBOX));
    const before = ov.version;
    ov.reconcile({ kind: "mail", event: { accountId: "g", classes: ["Thread"], threadIds: ["a"], messageIds: [] } });
    expect(ids(ov.project(rows, INBOX, before))).toEqual(["b"]);
    expect(ids(ov.project([rows[1]], INBOX, ov.version))).toEqual(["b"]);
    // Another account's event with the same id does not ack.
    const { ov: ov2 } = setup();
    ov2.dispatch(A.archive([rows[0]], INBOX));
    ov2.reconcile({ kind: "mail", event: { accountId: "m", classes: ["Thread"], threadIds: ["a"], messageIds: [] } });
    expect(ids(ov2.project(rows, INBOX, ov2.version))).toEqual(["b"]);
  });

  it("failure: the row comes back, a notice explains why, and it leaves the undo history", () => {
    const { ov } = setup();
    const rows = [row("a"), row("b")];
    const [p] = ov.dispatch(A.archive([rows[0]], INBOX));
    ov.reconcile(task(p.task.id, "remote"));
    const notices = ov.reconcile(
      task(p.task.id, "complete", { error: { key: "ErrorConnection", what: "Connection lost" } }),
    );
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ kind: "failed", taskId: p.task.id, threadIds: ["a"] });
    expect(notices[0].message).toContain("Connection lost");
    expect(notices[0].compensation).toBeUndefined(); // engine reverts folder/label moves itself
    expect(ids(ov.project(rows, INBOX, 0))).toEqual(["a", "b"]);
    expect(ov.canUndo).toBe(false);
  });

  it("failed flag change queues a compensating task back to the prior value", () => {
    const { ov } = setup();
    const rows = [row("a", "g", 1, { unread: true })];
    const [p] = ov.dispatch(A.toggleUnread(rows, INBOX));
    expect(p.task).toMatchObject({ unread: false });
    const [n] = ov.reconcile(task(p.task.id, "complete", { error: { key: "unhandled-exception" } }));
    expect(n.compensation).toHaveLength(1);
    expect(n.compensation![0].task).toMatchObject({ __cls: "ChangeUnreadTask", unread: true, isUndo: true, threadIds: ["a"] });
    // Engine's local copy still says read until the compensation lands; overlay shows unread.
    expect(ov.project([row("a", "g", 1, { unread: false })], INBOX, 0)[0].unread).toBe(true);
  });

  it("cancelled tasks are dropped silently", () => {
    const { ov } = setup();
    const rows = [row("a")];
    const [p] = ov.dispatch(A.archive(rows, INBOX));
    expect(ov.reconcile(task(p.task.id, "cancelled"))).toEqual([]);
    expect(ids(ov.project(rows, INBOX, 0))).toEqual(["a"]);
  });

  it("ack timeout: says 'still working', reverts nothing and keeps the undo history", () => {
    const { ov, clock } = setup({ ackTimeoutMs: 5000, hardTimeoutMs: 60_000 });
    const rows = [row("a")];
    const [p] = ov.dispatch(A.archive(rows, INBOX));
    expect(ov.nextDeadline()).toBe(5000);
    clock.advance(4999);
    expect(ov.tick()).toEqual([]);
    clock.advance(1);
    const notices = ov.tick();
    expect(notices).toMatchObject([{ kind: "slow", taskId: p.task.id }]);
    expect(notices[0].message).not.toMatch(/undone/);
    expect(notices[0].compensation).toBeUndefined();
    expect(ids(ov.project(rows, INBOX, 0))).toEqual([]); // still archived on screen
    expect(ov.canUndo).toBe(true);
    expect(ov.tick()).toEqual([]); // one notice only
    expect(ov.nextDeadline()).toBe(60_000);
    // The engine gets to it late: a normal ack, still undoable.
    ov.reconcile(task(p.task.id, "remote"));
    expect(ov.nextDeadline()).toBeNull();
    expect(ov.undo()!.planned[0].task).toMatchObject({ __cls: "ChangeLabelsTask", labelsToAdd: [{ id: "g-inbox" }] });
  });

  it("hard timeout drops the patch only; a late completion stays undoable", () => {
    const { ov, clock } = setup({ ackTimeoutMs: 1000, hardTimeoutMs: 5000 });
    const rows = [row("a", "m")];
    const [p] = ov.dispatch(A.trash(rows, INBOX));
    clock.advance(1000);
    ov.tick();
    clock.advance(4000);
    expect(ov.tick()).toEqual([]);
    expect(ids(ov.project(rows, INBOX, 0))).toEqual(["a"]); // the DB's view of it
    expect(ov.nextDeadline()).toBeNull();
    ov.reconcile(task(p.task.id, "complete", { undoPlacements: { "a:m0": [{ folderId: "m-inbox", bits: 0 }] } }));
    const u = ov.undo()!;
    expect(u.planned[0].task).toMatchObject({ __cls: "ChangeFolderTask", sourceFolderIds: ["m-trash"], folder: { id: "m-inbox" } });
  });

  it("a slow flag action is not compensated (it may still run)", () => {
    const { ov, clock } = setup({ ackTimeoutMs: 1000 });
    ov.dispatch(A.setStarred([row("a")], INBOX, true));
    clock.advance(1000);
    const n = ov.tick();
    expect(n).toHaveLength(1);
    expect(n[0].compensation).toBeUndefined();
    expect(ov.pendingCount).toBe(1);
  });

  it("B8: a task the core holds (engine starting) keeps its patch past the hard timeout", () => {
    const { ov, clock } = setup({ ackTimeoutMs: 1000, hardTimeoutMs: 5000 });
    const rows = [row("a")];
    const [p] = ov.dispatch(A.archive(rows, INBOX));
    ov.markHeld([p.task.id]);
    clock.advance(1000);
    expect(ov.tick()).toMatchObject([{ kind: "slow" }]);
    expect(ov.nextDeadline()).toBeNull(); // waiting for the engine, however long
    clock.advance(600_000);
    expect(ov.tick()).toEqual([]);
    expect(ids(ov.project(rows, INBOX, 0))).toEqual([]); // still archived on screen
    expect(ov.pending()).toHaveLength(1); // still listed by the sync indicator
    // The engine has it (first Task delta): the clock restarts from here.
    ov.reconcile(task(p.task.id, "local"));
    expect(ov.nextDeadline()).toBe(clock.now() + 5000);
  });

  it("B8: a held task that fails after its patch timed out still raises a failure", () => {
    const { ov, clock } = setup({ ackTimeoutMs: 1000, hardTimeoutMs: 5000 });
    const rows = [row("a")];
    const [p] = ov.dispatch(A.archive(rows, INBOX));
    clock.advance(1000);
    ov.tick();
    clock.advance(4000);
    ov.tick(); // patch dropped
    expect(ids(ov.project(rows, INBOX, 0))).toEqual(["a"]);
    const n = ov.reconcile(task(p.task.id, "complete", { error: { key: "engine-not-running", what: "the engine is not running" } }));
    expect(n).toMatchObject([{ kind: "failed", taskId: p.task.id, threadIds: ["a"] }]);
    // Undone meanwhile: no notice for it.
    const [p2] = ov.dispatch(A.archive([row("b")], INBOX));
    clock.advance(5000);
    ov.tick();
    ov.tick();
    ov.undo();
    expect(ov.reconcile(task(p2.task.id, "complete", { error: { key: "x" } }))).toEqual([]);
  });

  it("acked entries never time out", () => {
    const { ov, clock } = setup({ ackTimeoutMs: 100 });
    const [p] = ov.dispatch(A.archive([row("a")], INBOX));
    ov.reconcile(task(p.task.id, "remote"));
    clock.advance(10_000);
    expect(ov.tick()).toEqual([]);
    expect(ov.nextDeadline()).toBeNull();
  });
});

describe("overlapping actions on one thread", () => {
  it("apply in dispatch order; later patch survives an earlier failure", () => {
    const { ov } = setup();
    const rows = [row("a")];
    const [p1] = ov.dispatch(A.setStarred(rows, INBOX, true));
    const [p2] = ov.dispatch(A.setStarred(rows, INBOX, false));
    expect(ov.project(rows, INBOX, 0)[0].starred).toBe(false);
    ov.reconcile(task(p1.task.id, "complete", { error: { key: "x" } }));
    expect(ov.project(rows, INBOX, 0)[0].starred).toBe(false);
    ov.reconcile(task(p2.task.id, "complete"));
    expect(ov.project(rows, INBOX, 0)[0].starred).toBe(false);
  });

  it("first settles and drops while second is still pending", () => {
    const { ov } = setup();
    const rows = [row("a")];
    const [p1] = ov.dispatch(A.setUnread(rows, INBOX, true));
    ov.dispatch(A.setStarred(rows, INBOX, true));
    ov.reconcile(task(p1.task.id, "complete"));
    const fresh = ov.version;
    const db = [row("a", "g", 1000, { unread: true })];
    const out = ov.project(db, INBOX, fresh);
    expect(out[0]).toMatchObject({ unread: true, starred: true });
    expect(ov.pendingCount).toBe(1);
  });

  it("mark read then archive: the read patch shows in views the row stays in", () => {
    const { ov } = setup();
    const rows = [row("a", "g", 1, { unread: true, starred: true })];
    ov.dispatch(A.setUnread(rows, INBOX, false));
    ov.dispatch(A.archive(rows, INBOX));
    expect(ov.project(rows, INBOX, 0)).toEqual([]);
    expect(ov.project(rows, STARRED, 0)[0].unread).toBe(false);
  });
});

describe("a mail:changed acks only the oldest unfinished change on a thread", () => {
  const changed = (threadIds: string[]): OverlayEvent => ({ kind: "mail", event: { accountId: "g", classes: ["Thread"], threadIds, messageIds: [] } });

  it("U U U: the earlier task's commit does not ack the later presses (no flip back)", () => {
    const { ov } = setup();
    const rows = [row("a", "g", 1000, { unread: true })];
    const [p1] = ov.dispatch(A.setUnread(rows, INBOX, false));
    const [p2] = ov.dispatch(A.setUnread(rows, INBOX, true));
    const [p3] = ov.dispatch(A.setUnread(rows, INBOX, false));
    // The engine commits task 1 (task 2 and 3 are still batched / queued).
    ov.reconcile(task(p1.task.id, "remote"));
    ov.reconcile(changed(["a"]));
    expect(ov.project([row("a", "g", 1000, { unread: false })], INBOX, ov.version)[0].unread).toBe(false);
    // Task 2 commits: the DB says unread, task 3 is still pending.
    ov.reconcile(task(p2.task.id, "remote"));
    ov.reconcile(changed(["a"]));
    expect(ov.project([row("a", "g", 1000, { unread: true })], INBOX, ov.version)[0].unread).toBe(false);
    ov.reconcile(task(p3.task.id, "remote"));
    ov.reconcile(changed(["a"]));
    expect(ov.project([row("a", "g", 1000, { unread: false })], INBOX, ov.version)[0].unread).toBe(false);
  });

  it("E then Z: the archive's commit does not hide the row the undo brought back", () => {
    const { ov } = setup();
    const rows = [row("a", "g", 2000), row("b", "g", 1000)];
    const [p] = ov.dispatch(A.archive([rows[0]], INBOX));
    const u = ov.undo()!;
    expect(ids(ov.project(rows, INBOX, ov.version))).toEqual(["a", "b"]);
    // The archive lands in the engine; the requery no longer has "a" (the undo has not run yet).
    ov.reconcile(task(p.task.id, "remote"));
    ov.reconcile(changed(["a"]));
    expect(ids(ov.project([rows[1]], INBOX, ov.version))).toEqual(["a", "b"]);
    // The undo lands: fresh rows have "a" again and it stays.
    ov.reconcile(task(u.planned[0].task.id, "remote"));
    ov.reconcile(changed(["a"]));
    expect(ids(ov.project(rows, INBOX, ov.version))).toEqual(["a", "b"]);
  });

  it("a mail:changed still acks a lone pending change (the Task delta may come later)", () => {
    const { ov } = setup();
    const rows = [row("a", "g", 1000, { starred: false })];
    ov.dispatch(A.setStarred(rows, INBOX, true));
    ov.reconcile(changed(["a"]));
    const db = [row("a", "g", 1000, { starred: false })];
    // Acked: fresh rows are taken as they are.
    expect(ov.project(db, INBOX, ov.version)).toBe(db);
  });
});

describe("undo (ACT-3)", () => {
  it("undo Gmail archive swaps the labels and re-inserts the row after the engine applied it", () => {
    const { ov } = setup();
    const rows = [row("a", "g", 3000), row("b", "g", 2000), row("c", "g", 1000)];
    const [p] = ov.dispatch(A.archive([rows[1]], INBOX));
    ov.reconcile(task(p.task.id, "complete"));
    const fresh = ov.version;
    const db = [rows[0], rows[2]];
    expect(ids(ov.project(db, INBOX, fresh))).toEqual(["a", "c"]);
    const u = ov.undo()!;
    expect(u.planned).toHaveLength(1);
    const t = u.planned[0].task as ChangeLabelsTask;
    expect(t).toMatchObject({ __cls: "ChangeLabelsTask", isUndo: true, threadIds: ["b"], labelsToRemove: [] });
    expect(t.labelsToAdd.map((l) => l.id)).toEqual(["g-inbox"]);
    expect(t.id).not.toBe(p.task.id);
    expect(ids(ov.project(db, INBOX, fresh))).toEqual(["a", "b", "c"]); // sorted back in place
    expect(ov.canUndo).toBe(false);
  });

  it("undo M365 move uses undoPlacements → restorePlacements", () => {
    const { ov } = setup();
    const rows = [row("a", "m")];
    const [p] = ov.dispatch(A.archive(rows, INBOX));
    const placements = { m1: [{ folderId: "m-inbox", bits: 1 }] };
    ov.reconcile(task(p.task.id, "remote", { undoPlacements: placements }));
    ov.reconcile(task(p.task.id, "complete"));
    const { planned } = ov.undo()!;
    expect(planned).toHaveLength(1);
    const t = planned[0].task as ChangeFolderTask;
    expect(t).toMatchObject({
      __cls: "ChangeFolderTask",
      aid: "m",
      threadIds: ["a"],
      sourceFolderIds: ["m-archive"],
      restorePlacements: placements,
      isUndo: true,
    });
    expect(t.folder.id).toBe("m-inbox");
    expect("messageIds" in t).toBe(false);
  });

  it("undo of a move that moved nothing (no undoPlacements in the Task delta) sends no task", () => {
    const { ov } = setup();
    const [p] = ov.dispatch(A.trash([row("a", "m")], { kind: "mailbox", id: "m-proj" }));
    ov.reconcile(task(p.task.id, "complete"));
    const u = ov.undo()!;
    expect(u.action).not.toBeNull();
    expect(u.planned).toEqual([]); // not "move the whole thread out of Deleted Items to Inbox"
    // and the row shows as the DB has it (the original patch no longer applies)
    expect(ids(ov.project([row("a", "m")], { kind: "mailbox", id: "m-proj" }, 0))).toEqual(["a"]);
  });

  it("undo before the first Task delta waits for undoPlacements, then restores each copy", () => {
    const { ov } = setup();
    const rows = [row("a", "m")];
    const [p] = ov.dispatch(A.trash(rows, { kind: "mailbox", id: "m-proj" }));
    const u = ov.undo()!;
    expect(u.action).toBeNull();
    expect(u.planned).toEqual([]);
    expect(ov.undoPending).toBe(true);
    expect(ov.takeReady()).toEqual([]);
    // mail:changed alone doesn't carry placements: keep waiting
    ov.reconcile({ kind: "mail", event: { accountId: "m", classes: ["Thread"], threadIds: ["a"], messageIds: [] } });
    expect(ov.takeReady()).toEqual([]);
    const placements = { "a:m0": [{ folderId: "m-proj", bits: 1 }], "a:m1": [{ folderId: "m-archive", bits: 0 }] };
    ov.reconcile(task(p.task.id, "remote", { undoPlacements: placements }));
    const ready = ov.takeReady();
    expect(ready).toHaveLength(1);
    const back = ready[0].planned[0].task as ChangeFolderTask;
    expect(back).toMatchObject({ folder: { id: "m-proj" }, sourceFolderIds: ["m-trash"], restorePlacements: placements, isUndo: true });
    expect(ov.undoPending).toBe(false);
    expect(ids(ov.project([], { kind: "mailbox", id: "m-proj" }, 0))).toEqual(["a"]);
  });

  it("a held undo whose original failed sends nothing", () => {
    const { ov } = setup();
    const [p] = ov.dispatch(A.archive([row("a", "m")], INBOX));
    expect(ov.undo()!.action).toBeNull();
    ov.reconcile(task(p.task.id, "complete", { error: { what: "nope" } }));
    expect(ov.takeReady()).toEqual([]);
    expect(ov.undoPending).toBe(false);
  });

  it("undo restores rows into the view they left and out of the trash", () => {
    const { ov } = setup();
    const rows = [row("a", "m")];
    const [p] = ov.dispatch(A.trash(rows, INBOX));
    ov.reconcile(task(p.task.id, "remote", { undoPlacements: { "a:m0": [{ folderId: "m-inbox", bits: 0 }] } }));
    ov.undo();
    expect(ids(ov.project(rows, INBOX, 0))).toEqual(["a"]);
    expect(ids(ov.project([], INBOX, 0))).toEqual(["a"]);
    expect(ov.project(rows, TRASH, 0)).toEqual([]);
  });

  it("undo walks back a short history in reverse order and is bounded", () => {
    const { ov } = setup({ undoLimit: 2 });
    const rows = [row("a", "g", 3), row("b", "g", 2), row("c", "g", 1)];
    ov.dispatch(A.archive([rows[0]], INBOX));
    ov.dispatch(A.trash([rows[1]], INBOX));
    ov.dispatch(A.setStarred([rows[2]], INBOX, true));
    expect(ov.history).toEqual(["Trashed 1 conversation", "Starred 1 conversation"]);
    expect(ids(ov.project(rows, INBOX, 0))).toEqual(["c"]);
    const u1 = ov.undo()!;
    expect(u1.undone.kind).toBe("star");
    expect(u1.planned[0].task).toMatchObject({ starred: false });
    expect(ov.project(rows, INBOX, 0)[0].starred).toBe(false);
    const u2 = ov.undo()!;
    expect(u2.undone.kind).toBe("trash");
    expect(ids(ov.project(rows, INBOX, 0))).toEqual(["b", "c"]);
    expect(ov.undo()).toBeNull(); // archive fell off the bounded history
  });

  it("undo of a still-pending action inverts it and silences its later failure", () => {
    const { ov } = setup();
    const rows = [row("a"), row("b")];
    const [p] = ov.dispatch(A.archive([rows[0]], INBOX));
    expect(ids(ov.project(rows, INBOX, 0))).toEqual(["b"]);
    const u = ov.undo()!;
    expect(ids(ov.project(rows, INBOX, 0))).toEqual(["a", "b"]);
    expect(ov.reconcile(task(p.task.id, "complete", { error: { key: "x" } }))).toEqual([]);
    ov.reconcile(task(u.planned[0].task.id, "complete"));
    expect(ids(ov.project(rows, INBOX, ov.version))).toEqual(["a", "b"]);
  });

  it("undo of a mixed toggle restores each thread's prior value", () => {
    const { ov } = setup();
    const rows = [row("a", "g", 2, { starred: true }), row("b", "g", 1)];
    const [p] = ov.dispatch(A.toggleStar(rows, INBOX));
    expect(p.task).toMatchObject({ starred: true, threadIds: ["a", "b"] });
    const { planned } = ov.undo()!;
    const shapes = planned.map((x) => [(x.task as TaskPayload & { starred: boolean }).starred, x.threadIds]);
    expect(shapes).toEqual([
      [true, ["a"]],
      [false, ["b"]],
    ]);
    const out = ov.project(rows, INBOX, 0);
    expect(out.map((r) => r.starred)).toEqual([true, false]);
  });

  it("undo of an unstar in the Starred view brings the row back", () => {
    const { ov } = setup();
    const rows = [row("a", "g", 1, { starred: true })];
    const [p] = ov.dispatch(A.setStarred(rows, STARRED, false));
    ov.reconcile(task(p.task.id, "complete"));
    expect(ov.project([], STARRED, ov.version)).toEqual([]);
    ov.undo();
    expect(ov.project([], STARRED, ov.version)).toMatchObject([{ id: "a", starred: true }]);
  });

  it("insertions respect the page window", () => {
    const { ov } = setup();
    const r = row("x", "g", 500);
    const [p] = ov.dispatch(A.trash([r], INBOX));
    ov.reconcile(task(p.task.id, "remote", { undoPlacements: { "x:m0": [{ folderId: "g-all", bits: 0 }] } }));
    ov.undo();
    const page = [row("p", "g", 900), row("q", "g", 800)];
    expect(ids(ov.project(page, INBOX, 0, { offset: 0, atEnd: false }))).toEqual(["p", "q"]);
    expect(ids(ov.project(page, INBOX, 0, { offset: 0, atEnd: true }))).toEqual(["p", "q", "x"]);
    expect(ids(ov.project([row("o", "g", 100)], INBOX, 0, { offset: 50 }))).toEqual(["o"]);
  });
});

describe("Gmail undo restores the thread's exact prior labels", () => {
  const ACME: View = { kind: "mailbox", id: "g-acme" };
  const acme = MAILBOXES.find((m) => m.id === "g-acme")!;
  const labelsOf = (planned: { task: TaskPayload }[]) =>
    planned.map((p) => {
      const t = p.task as ChangeLabelsTask;
      return { threads: t.threadIds, add: t.labelsToAdd.map((l) => l.id), remove: t.labelsToRemove.map((l) => l.id) };
    });

  it("archive in a label view of a thread never in the Inbox: undo re-adds only the label", () => {
    const { ov } = setup();
    ov.dispatch(A.archive([row("a", "g", 1, { categoryIds: ["g-all", "g-acme"] })], ACME));
    expect(labelsOf(ov.undo()!.planned)).toEqual([{ threads: ["a"], add: ["g-acme"], remove: [] }]);
  });

  it("without category ids, undo re-adds inbox only when the action started in an inbox view", () => {
    const { ov } = setup();
    ov.dispatch(A.archive([row("a")], ACME));
    expect(labelsOf(ov.undo()!.planned)).toEqual([{ threads: ["a"], add: ["g-acme"], remove: [] }]);
    ov.dispatch(A.archive([row("b")], INBOX));
    expect(labelsOf(ov.undo()!.planned)).toEqual([{ threads: ["b"], add: ["g-inbox"], remove: [] }]);
  });

  it("move to a label from All Mail: undo removes the label and never adds inbox", () => {
    const { ov } = setup();
    ov.dispatch(A.moveTo([row("a", "g", 1, { categoryIds: ["g-all"] })], { kind: "role", role: "all" }, acme));
    expect(labelsOf(ov.undo()!.planned)).toEqual([{ threads: ["a"], add: [], remove: ["g-acme"] }]);
  });

  it("adding a label some threads already had: undo strips it only from the others", () => {
    const { ov } = setup();
    const rows = [
      row("a", "g", 3, { categoryIds: ["g-all", "g-inbox", "g-acme"] }),
      row("b", "g", 2, { categoryIds: ["g-all", "g-inbox"] }),
      row("c", "g", 1, { categoryIds: ["g-all", "g-inbox"] }),
    ];
    ov.dispatch(A.changeLabels(rows, INBOX, [acme], []));
    expect(labelsOf(ov.undo()!.planned)).toEqual([{ threads: ["b", "c"], add: [], remove: ["g-acme"] }]);
  });

  it("mixed priors become one undo task per distinct change", () => {
    const { ov } = setup();
    const rows = [row("a", "g", 2, { categoryIds: ["g-all", "g-inbox", "g-acme"] }), row("b", "g", 1, { categoryIds: ["g-all", "g-acme"] })];
    ov.dispatch(A.archive(rows, ACME));
    expect(labelsOf(ov.undo()!.planned)).toEqual([
      { threads: ["a"], add: ["g-inbox", "g-acme"], remove: [] },
      { threads: ["b"], add: ["g-acme"], remove: [] },
    ]);
  });

  it("nothing to put back: no task", () => {
    const { ov } = setup();
    ov.dispatch(A.changeLabels([row("a", "g", 1, { categoryIds: ["g-all", "g-acme"] })], INBOX, [acme], []));
    const u = ov.undo()!;
    expect(u.planned).toEqual([]);
  });
});

describe("Gmail All Mail, Trash and Spam (engine-protocol §6)", () => {
  const all = MAILBOXES.find((m) => m.id === "g-all")!;
  const acme = MAILBOXES.find((m) => m.id === "g-acme")!;
  const inbox = MAILBOXES.find((m) => m.id === "g-inbox")!;
  const SEARCH: View = { kind: "role", role: "all" };

  it("Move to All Mail from the Inbox is an archive (remove the inbox label)", () => {
    const [p] = A.moveTo([row("a")], INBOX, all).toTasks(() => "x");
    expect(p.task).toMatchObject({ __cls: "ChangeLabelsTask", labelsToAdd: [], labelsToRemove: [{ id: "g-inbox" }] });
  });

  it("Move to All Mail from a label view also removes that label", () => {
    const [p] = A.moveTo([row("a")], { kind: "mailbox", id: "g-acme" }, all).toTasks(() => "x");
    expect((p.task as ChangeLabelsTask).labelsToRemove.map((l) => l.id)).toEqual(["g-inbox", "g-acme"]);
  });

  it("archive in Trash / Spam moves the copy back to All Mail", () => {
    for (const v of [TRASH, { kind: "role", role: "spam" } as View, { kind: "mailbox", id: "g-trash" } as View]) {
      const planned = A.archive([row("a")], v).toTasks(() => "x");
      const bin = v.kind === "role" ? `g-${v.role}` : "g-trash";
      expect(planned.map((p) => p.task)).toMatchObject([{ __cls: "ChangeFolderTask", folder: { id: "g-all" }, sourceFolderIds: [bin], threadIds: ["a"] }]);
    }
  });

  it("move to a label (or Inbox) out of Trash: back to All Mail, then the label", () => {
    const planned = A.moveTo([row("a")], TRASH, acme).toTasks(() => "x");
    expect(planned.map((p) => p.task)).toMatchObject([
      { __cls: "ChangeFolderTask", folder: { id: "g-all" }, sourceFolderIds: ["g-trash"] },
      { __cls: "ChangeLabelsTask", labelsToAdd: [{ id: "g-acme" }], labelsToRemove: [] },
    ]);
    const toInbox = A.moveTo([row("a")], { kind: "role", role: "spam" }, inbox).toTasks(() => "x");
    expect(toInbox.map((p) => p.task.__cls)).toEqual(["ChangeFolderTask", "ChangeLabelsTask"]);
    expect((toInbox[1].task as ChangeLabelsTask).labelsToAdd.map((l) => l.id)).toEqual(["g-inbox"]);
  });

  it("search results use the row's categories: a trashed hit leaves Trash, others archive", () => {
    const rows = [row("t", "g", 2, { categoryIds: ["g-trash"] }), row("n", "g", 1, { categoryIds: ["g-all", "g-inbox"] })];
    const planned = A.archive(rows, SEARCH).toTasks(() => "x");
    expect(planned.map((p) => [p.task.__cls, p.threadIds])).toEqual([
      ["ChangeFolderTask", ["t"]],
      ["ChangeLabelsTask", ["n"]],
    ]);
  });

  it("undo of a move out of Trash removes the label first, then restores the placement", () => {
    const { ov } = setup();
    const planned = ov.dispatch(A.moveTo([row("a", "g", 1, { categoryIds: ["g-trash"] })], TRASH, acme));
    ov.reconcile(task(planned[0].task.id, "remote", { undoPlacements: { "a:m0": [{ folderId: "g-trash", bits: 0 }] } }));
    const u = ov.undo()!;
    expect(u.planned.map((p) => p.task)).toMatchObject([
      { __cls: "ChangeLabelsTask", labelsToAdd: [], labelsToRemove: [{ id: "g-acme" }] },
      { __cls: "ChangeFolderTask", folder: { id: "g-trash" }, sourceFolderIds: ["g-all"] },
    ]);
  });
});

describe("selection after removal (NAV-2, ACT-4)", () => {
  const order = ["a", "b", "c", "d", "e"];
  it("moves to the next row below", () => {
    expect(selectionAfterRemoval(order, new Set(["b"]), { cursor: "b", selected: new Set() }).cursor).toBe("c");
  });
  it("falls back to the previous row at the end of the list", () => {
    expect(selectionAfterRemoval(order, new Set(["e"]), { cursor: "e", selected: new Set() }).cursor).toBe("d");
    expect(selectionAfterRemoval(["a"], new Set(["a"]), { cursor: "a", selected: new Set() }).cursor).toBeNull();
  });
  it("multi-select: next below the lowest removed, else above the highest", () => {
    const s = selectionAfterRemoval(order, new Set(["b", "d"]), { cursor: "b", selected: new Set(["b", "d"]) });
    expect(s).toEqual({ cursor: "e", selected: new Set() });
    const t = selectionAfterRemoval(order, new Set(["c", "d", "e"]), { cursor: "d", selected: new Set(["c", "d", "e"]) });
    expect(t.cursor).toBe("b");
  });
  it("keeps the cursor when it survived and prunes removed selections", () => {
    const s = selectionAfterRemoval(order, new Set(["b"]), { cursor: "c", selected: new Set(["b", "d"]) });
    expect(s).toEqual({ cursor: "c", selected: new Set(["d"]) });
  });
  it("works off two projections", () => {
    const { ov } = setup();
    const rows = order.map((id, i) => row(id, "g", 10 - i));
    const before = ov.project(rows, INBOX, 0);
    ov.dispatch(A.archive([rows[1], rows[2]], INBOX));
    const after = ov.project(rows, INBOX, 0);
    const removed = removedIds(before, after);
    expect(selectionAfterRemoval(ids(before), removed, { cursor: "b", selected: new Set(["b", "c"]) }).cursor).toBe("d");
  });
});

describe("performance", () => {
  it("projects 1,000 rows with 50 pending entries in < 1 ms on average", () => {
    const { ov } = setup();
    const rows = Array.from({ length: 1000 }, (_, i) => row(`r${i}`, i % 2 ? "g" : "m", 100_000 - i));
    for (let i = 0; i < 50; i++) {
      const r = rows[i * 20];
      const kind = i % 3;
      if (kind === 0) ov.dispatch(A.archive([r], INBOX));
      else if (kind === 1) ov.dispatch(A.setStarred([r], INBOX, true));
      else ov.dispatch(A.setUnread([r], INBOX, true));
    }
    expect(ov.pendingCount).toBe(50);
    for (let i = 0; i < 50; i++) ov.project(rows, INBOX, 0); // warm up
    const N = 500;
    const t0 = performance.now();
    let len = 0;
    for (let i = 0; i < N; i++) len += ov.project(rows, INBOX, 0).length;
    const avg = (performance.now() - t0) / N;
    expect(len).toBe(N * (1000 - 17));
    console.log(`overlay project avg ${avg.toFixed(4)} ms`);
    expect(avg).toBeLessThan(1);
  });
});
