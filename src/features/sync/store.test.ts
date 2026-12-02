import { describe, expect, it } from "vitest";
import type { Mailbox, ThreadRow, View } from "../../lib/api";
import { createActionContext, createActions, createOverlay, type Notice } from "../../lib/overlay";
import { FAILURE_TTL_MS, MIN_VISIBLE_MS, SHOW_AFTER_MS, SyncStore, progressive } from "./store";

const mb = (id: string, accountId: string, kind: Mailbox["kind"], role: string | null): Mailbox => ({
  id, accountId, name: id, path: id, role, kind, unread: 0, total: 0,
});
const ctx = createActionContext(
  [
    { id: "g", provider: "google" },
    { id: "m", provider: "microsoft" },
  ],
  [mb("g-inbox", "g", "label", "inbox"), mb("g-all", "g", "folder", "all"), mb("m-inbox", "m", "folder", "inbox"), mb("m-archive", "m", "folder", "archive")],
);
const A = createActions(ctx);
const INBOX: View = { kind: "role", role: "inbox" };
const row = (id: string, accountId = "g"): ThreadRow => ({
  id, accountId, subject: id, snippet: "", participants: [], messageCount: 1, unread: false, starred: false, hasAttachments: false, lastMessageAt: 1,
});

function harness() {
  let t = 0;
  const timers: { fn: () => void; at: number }[] = [];
  const s = new SyncStore({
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
  const overlay = createOverlay({ ctx, now: () => t, ackTimeoutMs: 10_000 });
  s.attachOverlay(overlay);
  s.setAccounts([
    { id: "g", email: "sam@northwind.dev", provider: "google" },
    { id: "m", email: "s.rivera@larkhill.co", provider: "microsoft" },
  ]);
  const advance = (ms: number) => {
    t += ms;
    for (const h of [...timers]) if (h.at <= t && timers.includes(h)) {
      timers.splice(timers.indexOf(h), 1);
      h.fn();
    }
  };
  return { s, overlay, advance, timers };
}

describe("sync indicator state", () => {
  it("lists the offline body download quietly: no spinner, not visible, headline Up to date", () => {
    const h = harness();
    h.s.setAccounts([
      { id: "g", email: "sam@northwind.dev", provider: "google", state: "idle", bodies: 0.55 },
      { id: "m", email: "s.rivera@larkhill.co", provider: "microsoft", state: "idle", bodies: null },
    ]);
    h.s.engineState({ accountId: "g", state: "idle", detail: null, at: 1 });
    h.advance(5_000);
    const v = h.s.snapshot();
    expect(v.visible).toBe(false);
    expect(v.headline).toBe("Up to date");
    expect(v.rows).toEqual([{ key: "b:g", accountId: "g", text: "Downloading Gmail for offline · 55%", tone: "info" }]);
    // Shown for other work, the popover keeps the download as an info row beside it.
    h.s.track(new Promise(() => {}), "Snoozing");
    h.advance(SHOW_AFTER_MS);
    const w = h.s.snapshot();
    expect(w.visible).toBe(true);
    expect(w.headline).toBe("Snoozing…");
    expect(w.rows.map((r) => r.key)).toContain("b:g");
    // Offline: the account's own state says so; no download line.
    h.s.engineState({ accountId: "g", state: "offline", detail: null, at: 2 });
    expect(h.s.snapshot().rows.some((r) => r.key === "b:g")).toBe(false);
  });


  it("is hidden when idle and stays hidden for work that is confirmed within a second (no flicker)", () => {
    const h = harness();
    expect(h.s.snapshot().visible).toBe(false);
    const [p] = h.overlay.dispatch(A.archive([row("a")], INBOX));
    h.advance(400);
    expect(h.s.snapshot().visible).toBe(false);
    h.overlay.reconcile({ kind: "task", task: { id: p.task.id, status: "complete" } });
    h.advance(1000);
    expect(h.s.snapshot().visible).toBe(false);
    expect(h.timers).toHaveLength(0); // nothing left to wake up for
  });

  it("shows after a second of continuous work, with one row per change and account", () => {
    const h = harness();
    h.overlay.dispatch(A.archive([row("a"), row("b"), row("c", "m")], INBOX));
    h.advance(SHOW_AFTER_MS - 1);
    expect(h.s.snapshot().visible).toBe(false);
    h.advance(1);
    const v = h.s.snapshot();
    expect(v.visible).toBe(true);
    expect(v.tone).toBe("busy");
    expect(v.rows.map((r) => r.text)).toEqual(["Archiving 2 conversations in Gmail…", "Archiving 1 conversation in Microsoft 365…"]);
    expect(v.headline).toBe("Archiving 2 conversations in Gmail…"); // one change (one action)
    h.overlay.dispatch(A.setStarred([row("d")], INBOX, true));
    expect(h.s.snapshot().headline).toBe("2 changes waiting");
  });

  it("several quick archives in one account read as one row with the total", () => {
    const h = harness();
    for (const id of ["a", "b", "c"]) h.overlay.dispatch(A.archive([row(id)], INBOX));
    h.advance(SHOW_AFTER_MS);
    expect(h.s.snapshot().rows.map((r) => r.text)).toEqual(["Archiving 3 conversations in Gmail…"]);
  });

  it("offline: shows at once when changes wait, and says they will sync on reconnect", () => {
    const h = harness();
    h.s.engineState({ accountId: "g", state: "offline", detail: null, at: 0 });
    expect(h.s.snapshot().visible).toBe(false); // offline with nothing waiting: quiet
    h.overlay.dispatch(A.archive([row("a")], INBOX));
    h.overlay.dispatch(A.setStarred([row("b")], INBOX, true));
    h.overlay.dispatch(A.setStarred([row("c")], INBOX, false));
    const v = h.s.snapshot();
    expect(v.visible).toBe(true);
    expect(v.tone).toBe("offline");
    expect(v.headline).toBe("Offline — 3 changes will sync when you reconnect");
    expect(v.rows.find((r) => r.key === "e:g")?.text).toBe("Offline — 3 changes will sync when you reconnect");
  });

  it("engine syncing counts as work, shown at once (the core already waited 1 s); an engine error shows at once, red", () => {
    const h = harness();
    h.s.engineState({ accountId: "m", state: "syncing", detail: null, at: 0 });
    expect(h.s.snapshot()).toMatchObject({ visible: true, tone: "busy", headline: "Syncing Microsoft 365…" });
    h.s.engineState({ accountId: "m", state: "idle", detail: null, at: 1 });
    expect(h.s.snapshot().visible).toBe(true); // just appeared: stays a moment
    h.advance(MIN_VISIBLE_MS);
    expect(h.s.snapshot().visible).toBe(false);
    h.s.engineState({ accountId: "g", state: "error", detail: "IMAP login failed", at: 2 });
    expect(h.s.snapshot()).toMatchObject({ visible: true, tone: "error", headline: "Gmail: IMAP login failed" });
  });

  it("a failure turns it red with Retry / Undo; Retry re-runs through the handler; it expires", () => {
    const h = harness();
    const retried: string[] = [];
    let undone = 0;
    h.s.handlers = { retry: (f) => void retried.push(f.text), undo: () => void undone++ };
    const action = A.archive([row("a")], INBOX);
    const n: Notice = { kind: "failed", taskId: "t", threadIds: ["a"], action, error: { what: "Mailbox is read-only" }, message: "" };
    h.s.notice(n);
    let v = h.s.snapshot();
    expect(v).toMatchObject({ visible: true, tone: "error", headline: "Archived didn’t go through — put back" });
    expect(v.failures[0]).toMatchObject({ detail: "Mailbox is read-only", action, accountId: "g" });
    expect(v.canUndo).toBe(false); // put back entirely: not in the undo history
    h.s.undo();
    expect(undone).toBe(1);
    h.s.retryAll();
    expect(retried).toEqual(["Archived didn’t go through — put back"]);
    expect(h.s.snapshot().visible).toBe(false);
    // A slow notice adds nothing (no toast, no failure).
    h.s.notice({ ...n, kind: "slow" });
    expect(h.s.snapshot().failures).toEqual([]);
    h.s.notice(n);
    h.advance(FAILURE_TTL_MS);
    expect(h.s.snapshot().visible).toBe(false);
  });

  it("outbox sends and tracked work count; scheduled sends are listed but are not work", async () => {
    const h = harness();
    h.s.outboxItems([
      { id: "o1", accountId: "g", subject: "Q3 plan", state: "sending", error: null, sendAt: null },
      { id: "o2", accountId: "g", subject: "Later", state: "scheduled", error: null, sendAt: 99 },
    ]);
    h.advance(SHOW_AFTER_MS);
    let v = h.s.snapshot();
    expect(v.rows.map((r) => r.text)).toEqual(["Sending “Q3 plan” in Gmail…", "1 scheduled send"]);
    h.s.outboxUpdate({ outboxId: "o1", accountId: "g", state: "sent", error: null });
    h.advance(MIN_VISIBLE_MS);
    expect(h.s.snapshot().visible).toBe(false);
    let done!: () => void;
    const p = new Promise<void>((r) => (done = r));
    h.s.track(p, "Snoozing 2 conversations", ["g"]);
    h.advance(SHOW_AFTER_MS);
    v = h.s.snapshot();
    expect(v.headline).toBe("Snoozing 2 conversations…");
    done();
    await p;
    await Promise.resolve();
    h.advance(MIN_VISIBLE_MS);
    expect(h.s.snapshot().visible).toBe(false);
    h.s.outboxUpdate({ outboxId: "o3", accountId: "m", state: "failed", error: "550 rejected" });
    expect(h.s.snapshot().failures[0]).toMatchObject({ outboxId: "o3", detail: "550 rejected" });
  });

  it("work that ends just after the indicator appeared keeps it up for a moment (no blink)", () => {
    const h = harness();
    const [p] = h.overlay.dispatch(A.archive([row("a")], INBOX));
    h.advance(1100);
    expect(h.s.snapshot().visible).toBe(true);
    h.overlay.reconcile({ kind: "task", task: { id: p.task.id, status: "complete" } });
    h.overlay.project([], INBOX, h.overlay.version); // gc
    expect(h.s.snapshot().visible).toBe(true);
    h.advance(MIN_VISIBLE_MS - 100 - 1);
    expect(h.s.snapshot().visible).toBe(true);
    // New work meanwhile: it stays up (continuous), no hide-then-show.
    const [q] = h.overlay.dispatch(A.archive([row("b")], INBOX));
    h.advance(50);
    expect(h.s.snapshot().visible).toBe(true);
    h.overlay.reconcile({ kind: "task", task: { id: q.task.id, status: "complete" } });
    h.overlay.project([], INBOX, h.overlay.version);
    h.advance(MIN_VISIBLE_MS);
    expect(h.s.snapshot().visible).toBe(false);
    expect(h.timers).toHaveLength(0);
  });

  it("offers Undo only while the failed action is the one Z would undo", () => {
    const h = harness();
    const action = A.archive([row("a")], INBOX);
    h.overlay.dispatch(action);
    h.s.notice({ kind: "failed", taskId: "t", threadIds: ["a"], action, error: null, message: "" });
    expect(h.s.snapshot().canUndo).toBe(true); // e.g. one part of a bulk action failed
    h.overlay.dispatch(A.archive([row("b")], INBOX));
    expect(h.s.snapshot().canUndo).toBe(false);
  });

  it("account states stand in until engine:sync-state arrives (startup, no emitter)", () => {
    const h = harness();
    h.s.setAccounts([
      { id: "g", email: "sam@northwind.dev", provider: "google", state: "offline" },
      { id: "m", email: "s.rivera@larkhill.co", provider: "microsoft", state: "syncing", progress: 0.4 },
    ]);
    h.advance(SHOW_AFTER_MS);
    let v = h.s.snapshot();
    expect(v.visible).toBe(true);
    expect(v.rows.map((r) => r.text)).toEqual(["Gmail is offline", "Syncing Microsoft 365 · 40%…"]);
    h.overlay.dispatch(A.archive([row("a")], INBOX));
    expect(h.s.snapshot().headline).toBe("Offline — 1 change will sync when you reconnect");
    // The engine's own state wins once it has one.
    h.s.engineState({ accountId: "g", state: "idle", detail: null, at: 1 });
    v = h.s.snapshot();
    expect(v.rows.some((r) => r.text.includes("offline"))).toBe(false);
  });

  it("a removed account's last engine error stops counting (the core sends nothing on forget)", () => {
    const h = harness();
    h.s.engineState({ accountId: "g", state: "error", detail: "Sign in again", at: 1 });
    expect(h.s.snapshot().tone).toBe("error");
    h.s.setAccounts([{ id: "m", email: "s.rivera@larkhill.co", provider: "microsoft" }]);
    expect(h.s.snapshot()).toMatchObject({ visible: false, rows: [] });
  });

  it("the engine_sync_states snapshot fills states set before listening; newer events win", () => {
    const h = harness();
    h.s.engineState({ accountId: "m", state: "idle", detail: null, at: 50 });
    h.s.engineStates([
      { accountId: "g", state: "error", detail: "login rejected; retrying", at: 10 },
      { accountId: "m", state: "offline", detail: null, at: 40 }, // older than the event
    ]);
    const v = h.s.snapshot();
    expect(v).toMatchObject({ visible: true, tone: "error", headline: "Gmail: login rejected; retrying" });
    expect(v.rows.some((r) => r.tone === "offline")).toBe(false);
    // An event older than what is held is ignored too.
    h.s.engineState({ accountId: "g", state: "idle", detail: null, at: 5 });
    expect(h.s.snapshot().tone).toBe("error");
  });

  it("progressive wording", () => {
    expect(progressive("Archived 1 conversation", 3)).toBe("Archiving 3 conversations");
    expect(progressive("Moved 12 conversations to Receipts", 1200)).toBe("Moving 1,200 conversations to Receipts");
    expect(progressive("Marked 2 conversations read")).toBe("Marking 2 conversations read");
    expect(progressive("Undo: Archived 2 conversations")).toBe("Undoing “Archived 2 conversations”");
  });
});
