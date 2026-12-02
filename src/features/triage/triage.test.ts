import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Mailbox, MailChangedEvent, TaskQueueResult, TaskUpdateEvent, ThreadRow, View } from "../../lib/api";
import { Keymap, M1_COMMANDS, M2_COMMANDS } from "../../lib/keys";
import type { Notice, TaskPayload } from "../../lib/overlay";
import { PageCache } from "../../lib/pageCache";
import { TriageController, shortLabel } from "./controller";
import { fuzzyScore } from "./MovePicker";
import { ProjectedRows } from "./projected";

const mb = (id: string, accountId: string, kind: Mailbox["kind"], role: string | null, path = id): Mailbox => ({
  id, accountId, name: path, path, role, kind, unread: 0, total: 0,
});
const MAILBOXES = [
  mb("g-inbox", "g", "label", "inbox", "INBOX"),
  mb("g-all", "g", "folder", "all"),
  mb("g-trash", "g", "folder", "trash"),
  mb("g-spam", "g", "folder", "spam"),
  mb("g-acme", "g", "label", null, "Clients/Acme"),
];
const INBOX: View = { kind: "role", role: "inbox" };
const row = (id: string, ts: number, extra: Partial<ThreadRow> = {}): ThreadRow => ({
  id, accountId: "g", subject: id, snippet: "", participants: [], messageCount: 1, unread: false, starred: false, hasAttachments: false, lastMessageAt: ts, ...extra,
});

function harness(results?: (tasks: TaskPayload[]) => TaskQueueResult[]) {
  let t = 0;
  const sent: TaskPayload[][] = [];
  const notices: Notice[] = [];
  let onTask: (e: TaskUpdateEvent) => void = () => {};
  let onMail: (e: MailChangedEvent) => void = () => {};
  const timers: { fn: () => void; at: number }[] = [];
  const c = new TriageController(
    {
      send: async (tasks) => {
        sent.push(tasks);
        return results ? results(tasks) : tasks.map((x) => ({ id: x.id, accountId: x.aid, accepted: true, error: null }));
      },
      onTaskUpdate: async (cb) => ((onTask = cb), () => {}),
      onMailChanged: async (cb) => ((onMail = cb), () => {}),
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
    for (const h of [...timers]) if (h.at <= t) {
      timers.splice(timers.indexOf(h), 1);
      h.fn();
    }
  };
  return { c, sent, notices, task: (e: Partial<TaskUpdateEvent>) => onTask(e as TaskUpdateEvent), mail: (e: MailChangedEvent) => onMail(e), advance, timers };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("keybindings → triage commands", () => {
  const k = new Keymap();
  for (const c of [...M1_COMMANDS, ...M2_COMMANDS]) k.define(c);

  it("maps the PRD §6 keys to triage, selection and compose commands", () => {
    const hits: string[] = [];
    for (const c of [...M1_COMMANDS, ...M2_COMMANDS]) k.on(c.id, () => void hits.push(c.id));
    const press = (key: string, mods: Partial<{ shiftKey: boolean; metaKey: boolean }> = {}) => k.handle({ key, ...mods }, 0);
    press("e");
    press("#", { shiftKey: true });
    press("u");
    press("s");
    press("!", { shiftKey: true });
    press("l");
    press("z");
    press("x");
    press("J", { shiftKey: true });
    press("K", { shiftKey: true });
    press("a", { metaKey: true });
    press("c");
    press("r");
    press("f");
    press("Enter", { metaKey: true });
    press("F", { shiftKey: true, metaKey: true });
    expect(hits).toEqual([
      "triage.archive", "triage.trash", "triage.unread", "triage.star", "triage.spam", "triage.move", "triage.undo",
      "select.toggle", "select.extendDown", "select.extendUp", "select.all",
      "compose.new", "compose.reply", "compose.forward", "composer.send", "composer.from",
    ]);
  });

  it("Enter opens a conversation, or replies all when the open handler declines", () => {
    const k2 = new Keymap();
    for (const c of [...M1_COMMANDS, ...M2_COMMANDS]) k2.define(c);
    let open = false;
    const ran: string[] = [];
    k2.on("thread.open", () => (open ? false : (ran.push("open"), (open = true))));
    k2.on("compose.replyAll", () => void ran.push("replyAll"));
    k2.handle({ key: "Enter" }, 0);
    k2.handle({ key: "Enter" }, 10);
    expect(ran).toEqual(["open", "replyAll"]);
    expect(k2.commands().find((c) => c.id === "compose.replyAll")?.keys).toEqual(["enter"]);
  });

  it("E dispatches through the overlay before anything reaches the engine", () => {
    const h = harness();
    const k3 = new Keymap();
    for (const c of M2_COMMANDS) k3.define(c);
    const rows = [row("a", 3), row("b", 2)];
    k3.on("triage.archive", () => void h.c.run(h.c.actions.archive([rows[0]], INBOX)));
    expect(k3.handle({ key: "e" }, 0)).toBe(true);
    // Projected synchronously: the row is gone on the same tick as the keypress.
    expect(h.c.overlay.project(rows, INBOX, 0).map((r) => r.id)).toEqual(["b"]);
    expect(h.sent[0][0]).toMatchObject({ __cls: "ChangeLabelsTask", threadIds: ["a"] });
  });
});

describe("TriageController", () => {
  it("rolls back and reports when the server rejects (ACT-5)", async () => {
    const h = harness();
    const rows = [row("a", 3), row("b", 2)];
    const [p] = h.c.run(h.c.actions.archive([rows[0]], INBOX));
    h.task({ id: p.task.id, status: "remote" });
    expect(h.c.overlay.project(rows, INBOX, 0).map((r) => r.id)).toEqual(["b"]);
    h.task({ id: p.task.id, status: "complete", error: { what: "label deleted" } });
    expect(h.c.overlay.project(rows, INBOX, h.c.overlay.version).map((r) => r.id)).toEqual(["a", "b"]);
    expect(h.notices).toHaveLength(1);
    expect(h.notices[0].error?.what).toBe("label deleted");
  });

  it("a task the bridge refuses (accepted: false) fails the same way", async () => {
    const h = harness((tasks) => tasks.map((t) => ({ id: t.id, accountId: t.aid, accepted: false, error: { code: "engine-not-running", message: "engine down" } })));
    h.c.run(h.c.actions.toggleStar([row("a", 1)], INBOX));
    await flush();
    expect(h.notices[0].message).toContain("engine down");
    // Never reached the engine: nothing to compensate, and the patch is gone.
    expect(h.sent.length).toBe(1);
    expect(h.c.overlay.project([row("a", 1)], INBOX, h.c.overlay.version)[0].starred).toBe(false);
  });

  it("a quiet action (P1 mark read on open) is put back on refusal or failure with no notice", async () => {
    const h = harness((tasks) => tasks.map((t) => ({ id: t.id, accountId: t.aid, accepted: false, error: { code: "engine-not-running", message: "engine down" } })));
    h.c.run(h.c.actions.setUnread([row("a", 1, { unread: true })], INBOX, false), { undoable: false, quiet: true });
    expect(h.c.overlay.project([row("a", 1, { unread: true })], INBOX, 0)[0].unread).toBe(false);
    await flush();
    expect(h.notices).toEqual([]);
    expect(h.c.overlay.project([row("a", 1, { unread: true })], INBOX, h.c.overlay.version)[0].unread).toBe(true);
    expect(h.c.canUndo).toBe(false);
    // Accepted, then failed by the server: compensated, still no notice.
    const ok = harness();
    const [p] = ok.c.run(ok.c.actions.setUnread([row("b", 1, { unread: true })], INBOX, false), { undoable: false, quiet: true });
    await flush();
    ok.task({ id: p.task.id, status: "complete", error: { what: "nope" } });
    await flush();
    expect(ok.notices).toEqual([]);
    expect(ok.sent.length).toBe(2);
  });

  it("a rejected flag change sends compensation once (never loops)", async () => {
    let n = 0;
    const h = harness((tasks) => tasks.map((t) => ({ id: t.id, accountId: t.aid, accepted: n++ === 0, error: n > 1 ? { code: "engine-not-running", message: "down" } : null })));
    const [p] = h.c.run(h.c.actions.toggleStar([row("a", 1)], INBOX));
    await flush();
    h.task({ id: p.task.id, status: "complete", error: { what: "nope" } });
    await flush();
    expect(h.sent.length).toBe(2); // original + one compensation, refused, dropped
    expect(h.notices).toHaveLength(1);
  });

  it("arms exactly one timer at the ack deadline and says 'still working' on timeout", () => {
    const h = harness();
    h.c.run(h.c.actions.archive([row("a", 2)], INBOX));
    h.advance(1000);
    h.c.run(h.c.actions.archive([row("b", 1)], INBOX));
    expect(h.timers).toHaveLength(1);
    expect(h.timers[0].at).toBe(10_000);
    h.advance(9000);
    expect(h.notices.map((n) => n.kind)).toEqual(["slow"]);
    expect(h.timers).toHaveLength(1); // re-armed for the second action
    expect(h.timers[0].at).toBe(11_000);
  });

  it("an undo issued before undoPlacements arrive is sent when they do", async () => {
    const h = harness();
    const [p] = h.c.run(h.c.actions.trash([row("a", 2)], INBOX));
    await flush();
    const u = h.c.undo();
    expect(u?.action).toBeNull();
    await flush();
    expect(h.sent).toHaveLength(1); // nothing sent yet
    h.task({ id: p.task.id, aid: "g", status: "remote", undoPlacements: { "a:m0": [{ folderId: "g-all", bits: 0 }] } });
    await flush();
    expect(h.sent).toHaveLength(2);
    expect(h.sent[1][0]).toMatchObject({ __cls: "ChangeFolderTask", folder: { id: "g-all" }, sourceFolderIds: ["g-trash"], isUndo: true });
  });

  it("an ack disarms the timer; undo queues the inverse", () => {
    const h = harness();
    const [p] = h.c.run(h.c.actions.archive([row("a", 2)], INBOX));
    h.mail({ accountId: "g", classes: ["Thread"], threadIds: ["a"], messageIds: [] });
    expect(h.timers).toHaveLength(0);
    const u = h.c.undo();
    expect(u?.undone.kind).toBe("archive");
    const inv = h.sent[h.sent.length - 1][0] as { __cls: string; labelsToAdd: { id: string }[] };
    expect(inv.__cls).toBe("ChangeLabelsTask");
    expect(inv.labelsToAdd.map((l) => l.id)).toEqual(["g-inbox"]);
    expect(p.task.id).not.toBe((inv as unknown as { id: string }).id);
  });

  it("shortLabel trims single-conversation labels", () => {
    expect(shortLabel("Archived 1 conversation")).toBe("Archived");
    expect(shortLabel("Moved 1 conversation to Acme")).toBe("Moved to Acme");
    expect(shortLabel("Archived 3 conversations")).toBe("Archived 3 conversations");
  });
});

describe("ProjectedRows", () => {
  it("folds pending removals into the paged list and shifts later indexes", async () => {
    const h = harness();
    const data = Array.from({ length: 5 }, (_, i) => row(`r${i}`, 100 - i));
    const cache = new PageCache<ThreadRow>(async (o, l) => ({ total: data.length, rows: data.slice(o, o + l), asOf: h.c.overlay.version }), { pageSize: 2 });
    await cache.ensure(0, 5);
    h.c.run(h.c.actions.archive([data[1]], INBOX));
    const p = new ProjectedRows(cache, h.c.overlay, INBOX);
    expect(p.total).toBe(4);
    expect([0, 1, 2, 3].map((i) => p.get(i)?.id)).toEqual(["r0", "r2", "r3", "r4"]);
    expect(p.indexOf("r3")).toBe(2);
  });
});

describe("move picker matching", () => {
  it("prefers prefix and word-start matches; null for no match", () => {
    expect(fuzzyScore("acm", "Clients/Acme")).not.toBeNull();
    expect(fuzzyScore("acm", "Clients/Acme")!).toBeLessThan(fuzzyScore("acm", "Teamcamp")!);
    expect(fuzzyScore("pa", "Projects/Atlas")).not.toBeNull();
    expect(fuzzyScore("zz", "Inbox")).toBeNull();
  });
});

beforeEach(() => vi.useRealTimers());
afterEach(() => vi.useRealTimers());
