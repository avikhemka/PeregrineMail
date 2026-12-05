// Review fixes (M2–M5 send/outbox): Z only undoes sends inside their undo window; the final
// edits travel with the send; crash-recovered drafts are offered once; inline parts.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DraftState, OutboxUpdateEvent, SendOptions } from "../../lib/api";

let outboxCb: ((e: OutboxUpdateEvent) => void) | null = null;

const draftSend = vi.fn<(id: string, o: SendOptions) => Promise<{ outboxId: string; releaseAt: number; archiveThreadId: string | null }>>();
const sendUndo = vi.fn<(id: string) => Promise<unknown>>();
vi.mock("./api-compose", async (orig) => ({
  ...(await orig<typeof import("./api-compose")>()),
  composeApi: {
    draftSend: (id: string, o: SendOptions) => draftSend(id, o),
    sendUndo: (id: string) => sendUndo(id),
    onOutboxUpdate: (cb: (e: OutboxUpdateEvent) => void) => {
      outboxCb = cb;
      return Promise.resolve(() => {});
    },
  },
}));

const updates: { id: number; patch: { text?: string; action?: { label: string; run: () => void } } }[] = [];
vi.mock("../../app/toasts", () => ({
  showToast: () => 1,
  updateToast: (id: number, patch: never) => void updates.push({ id, patch }),
  dismissToast: () => {},
}));

const { latestHeldSend, sendDraft, withPatch, _resetForTests, ownsOutbox, undoSendAndDone, undoSend, unlinkDone } = await import("./sendController");
const { markDraftClosed, markDraftOpen, takeRecoverable, isInlinePart } = await import("./recovery");

const draft = (over: Partial<DraftState> = {}): DraftState => ({
  draftId: "d1",
  accountId: "a",
  headerMessageId: "<h@x>",
  kind: "new",
  from: { id: "i", accountId: "a", email: "me@x.com", name: "Me", signatureHtml: "", isDefault: true, accountDefault: true },
  to: [{ name: null, email: "bob@x.com" }],
  cc: [],
  bcc: [],
  subject: "Old",
  bodyHtml: "<p>old</p>",
  attachments: [],
  replyToMessageId: null,
  threadId: null,
  fromReason: { kind: "manual" },
  fromWarning: null,
  fromPinned: false,
  saveError: null,
  outboxId: null,
  updatedAt: 0,
  ...over,
});

const req = (over: Record<string, unknown> = {}) => ({
  prepare: async () => draft(),
  markDone: false,
  threadId: null,
  subject: "New",
  patch: { subject: "New", bodyHtml: "<p>new</p>", to: [{ name: null, email: "carol@x.com" }] },
  ...over,
});

describe("send controller", () => {
  beforeEach(() => {
    _resetForTests();
    draftSend.mockReset();
  });

  it("sends the final patch with the send", async () => {
    draftSend.mockResolvedValue({ outboxId: "o1", releaseAt: Date.now() / 1000 + 10, archiveThreadId: null });
    await sendDraft(req(), { reopen: () => {} });
    expect(draftSend).toHaveBeenCalledWith("d1", expect.objectContaining({ patch: expect.objectContaining({ subject: "New", bodyHtml: "<p>new</p>" }) }));
  });

  it("Z reaches only a send inside its undo window, never a scheduled one", async () => {
    const t0 = Date.now();
    draftSend.mockResolvedValueOnce({ outboxId: "held", releaseAt: t0 / 1000 + 10, archiveThreadId: null });
    await sendDraft(req(), { reopen: () => {} });
    expect(latestHeldSend(t0 + 1000)?.outboxId).toBe("held");
    expect(latestHeldSend(t0 + 11_000)).toBeNull();

    _resetForTests();
    draftSend.mockResolvedValueOnce({ outboxId: "sched", releaseAt: t0 / 1000 + 86_400, archiveThreadId: null });
    await sendDraft(req({ sendAt: Math.floor(t0 / 1000) + 86_400, sendAtLabel: "Tomorrow" }), { reopen: () => {} });
    expect(ownsOutbox("sched")).toBe(true);
    expect(latestHeldSend(t0 + 1000)).toBeNull();
    expect(latestHeldSend(t0 + 3_600_000)).toBeNull();
  });

  it("a refused send reopens what was on screen, not the stale backend copy", async () => {
    draftSend.mockRejectedValue({ code: "app-db", message: "disk I/O error" });
    updates.length = 0;
    const reopen = vi.fn();
    await sendDraft(req(), { reopen });
    const open = updates.map((u) => u.patch.action).find((a) => a?.label === "Open draft");
    expect(open).toBeDefined();
    open!.run();
    expect(reopen).toHaveBeenCalledWith(expect.objectContaining({ subject: "New", bodyHtml: "<p>new</p>", to: [{ name: null, email: "carol@x.com" }] }));
    expect(withPatch(draft(), undefined).subject).toBe("Old");
  });

  it("a failed send that is retried automatically is not reported as failed (R9)", async () => {
    draftSend.mockResolvedValue({ outboxId: "o9", releaseAt: Date.now() / 1000, archiveThreadId: null });
    await sendDraft(req(), { reopen: () => {} }, 0);
    updates.length = 0;
    const ev = (state: OutboxUpdateEvent["state"], autoRetryAt?: number): OutboxUpdateEvent => ({ outboxId: "o9", accountId: "a", headerMessageId: "<h@x>", state, error: "not sent: engine not running", autoRetryAt });
    outboxCb!(ev("failed", Date.now() / 1000 + 5));
    expect(updates.map((u) => u.patch.text)).toEqual(["Sending…"]);
    expect(updates.some((u) => u.patch.action?.label === "Open draft")).toBe(false);
    expect(ownsOutbox("o9")).toBe(true);
    // Handed over again but not out yet: still "Sending…".
    outboxCb!(ev("queued"));
    outboxCb!(ev("sending"));
    expect(updates.map((u) => u.patch.text)).toEqual(["Sending…"]);
    outboxCb!(ev("confirm-pending"));
    expect(updates[updates.length - 1]?.patch.text).toBe("Sent");
    // Out of retries: now it is a failure.
    outboxCb!(ev("failed", Date.now() / 1000 + 15));
    outboxCb!(ev("failed"));
    expect(updates[updates.length - 1]?.patch.text).toBe("Couldn’t send your message");
  });
});

describe("send and mark done (CMP-8): done on the keypress, linked to the send", () => {
  beforeEach(() => {
    _resetForTests();
    draftSend.mockReset();
    sendUndo.mockReset();
  });
  const ev = (id: string, state: OutboxUpdateEvent["state"], extra: Partial<OutboxUpdateEvent> = {}): OutboxUpdateEvent => ({ outboxId: id, accountId: "a", headerMessageId: "<h@x>", state, error: null, ...extra });

  it("never asks the backend to archive, and a release does nothing", async () => {
    draftSend.mockResolvedValue({ outboxId: "r1", releaseAt: Date.now() / 1000 + 10, archiveThreadId: null });
    const restoreDone = vi.fn();
    const reopen = vi.fn();
    await sendDraft(req({ markDone: true, threadId: "t1" }), { reopen, doneAction: {}, restoreDone });
    expect(draftSend.mock.calls[0][1]).not.toHaveProperty("archiveThread");
    outboxCb!(ev("r1", "queued"));
    outboxCb!(ev("r1", "sending"));
    outboxCb!(ev("r1", "confirm-pending"));
    outboxCb!(ev("r1", "sent"));
    expect(restoreDone).not.toHaveBeenCalled();
    expect(reopen).not.toHaveBeenCalled();
  });

  it("says “Sent and marked done” in the one send toast", async () => {
    draftSend.mockResolvedValue({ outboxId: "r2", releaseAt: Date.now() / 1000 + 10, archiveThreadId: null });
    updates.length = 0;
    await sendDraft(req({ markDone: true, threadId: "t1" }), { reopen: () => {}, doneAction: {}, restoreDone: () => {} });
    expect(updates.map((u) => u.patch.text)).toEqual(["Sent and marked done"]);
  });

  it("a failure after the window puts the conversation back once, without navigating", async () => {
    draftSend.mockResolvedValue({ outboxId: "f1", releaseAt: Date.now() / 1000, archiveThreadId: null });
    const restoreDone = vi.fn();
    updates.length = 0;
    await sendDraft(req({ markDone: true, threadId: "t1" }), { reopen: () => {}, doneAction: {}, restoreDone }, 0);
    outboxCb!(ev("f1", "queued"));
    // An automatic retry is not a failure yet.
    outboxCb!(ev("f1", "failed", { error: "not sent: engine not running", autoRetryAt: Date.now() / 1000 + 5 }));
    expect(restoreDone).not.toHaveBeenCalled();
    outboxCb!(ev("f1", "failed", { error: "550" }));
    expect(restoreDone).toHaveBeenCalledTimes(1);
    expect(restoreDone).toHaveBeenCalledWith({ reopen: false });
    const last = updates[updates.length - 1]?.patch as { text?: string; detail?: string; action?: { label: string } };
    expect(last.text).toBe("Couldn’t send your message");
    expect(last.detail).toMatch(/back in your inbox/);
    expect(last.action?.label).toBe("Open draft");
  });

  it("an unknown outcome puts it back too", async () => {
    draftSend.mockResolvedValue({ outboxId: "u1", releaseAt: Date.now() / 1000, archiveThreadId: null });
    const restoreDone = vi.fn();
    await sendDraft(req({ markDone: true, threadId: "t1" }), { reopen: () => {}, doneAction: {}, restoreDone }, 0);
    outboxCb!(ev("u1", "confirm-pending"));
    outboxCb!(ev("u1", "unknown"));
    expect(restoreDone).toHaveBeenCalledTimes(1);
  });

  it("a refused send puts it back (nothing went out)", async () => {
    draftSend.mockRejectedValue({ code: "app-db", message: "disk I/O error" });
    const restoreDone = vi.fn();
    await sendDraft(req({ markDone: true, threadId: "t1" }), { reopen: () => {}, doneAction: {}, restoreDone });
    expect(restoreDone).toHaveBeenCalledWith({ reopen: false });
  });

  it("Z inside the window sees the link, and undoes both together", async () => {
    const done = {};
    draftSend.mockResolvedValue({ outboxId: "z1", releaseAt: Date.now() / 1000 + 10, archiveThreadId: null });
    sendUndo.mockResolvedValue(draft());
    const restoreDone = vi.fn();
    const reopen = vi.fn();
    await sendDraft(req({ markDone: true, threadId: "t1" }), { reopen, doneAction: done, restoreDone });
    expect(latestHeldSend()?.doneAction).toBe(done);
    expect(await undoSendAndDone("z1")).toBe(true);
    expect(restoreDone).toHaveBeenCalledWith({ reopen: true });
    expect(sendUndo).toHaveBeenCalledTimes(1);
    expect(reopen).toHaveBeenCalledTimes(1);
    expect(latestHeldSend()).toBeNull();
  });

  it("a plain send has no link", async () => {
    draftSend.mockResolvedValue({ outboxId: "p1", releaseAt: Date.now() / 1000 + 10, archiveThreadId: null });
    await sendDraft(req(), { reopen: () => {} });
    expect(latestHeldSend()?.doneAction).toBeNull();
  });

  it("Undo too late (the mail has gone): the conversation stays done and the draft does not reopen", async () => {
    draftSend.mockResolvedValue({ outboxId: "late1", releaseAt: Date.now() / 1000 + 10, archiveThreadId: null });
    sendUndo.mockReset();
    sendUndo.mockRejectedValue({ code: "conflict", message: "Already on its way" });
    const restoreDone = vi.fn();
    const reopen = vi.fn();
    await sendDraft(req({ markDone: true, threadId: "t1" }), { reopen, doneAction: {}, restoreDone });
    expect(await undoSendAndDone("late1")).toBe(false);
    expect(restoreDone).not.toHaveBeenCalled();
    expect(reopen).not.toHaveBeenCalled();
    // Still linked: a later failure of that send still puts the conversation back.
    outboxCb!(ev("late1", "failed", { error: "550" }));
    expect(restoreDone).toHaveBeenCalledWith({ reopen: false });
  });

  it("Z before the outbox id arrives waits for it, then takes back the send and the mark done", async () => {
    let answer!: (v: { outboxId: string; releaseAt: number; archiveThreadId: string | null }) => void;
    draftSend.mockReturnValue(new Promise((r) => (answer = r)));
    sendUndo.mockReset();
    sendUndo.mockResolvedValue(draft());
    const done = {};
    const restoreDone = vi.fn();
    const reopen = vi.fn();
    const sent = sendDraft(req({ markDone: true, threadId: "t1" }), { reopen, doneAction: done, restoreDone });
    const held = latestHeldSend();
    expect(held?.outboxId).toBeNull();
    expect(held?.doneAction).toBe(done);
    expect(await undoSendAndDone(held!.id)).toBe(true);
    expect(latestHeldSend()).toBeNull(); // a second Z does not reach it again
    expect(restoreDone).not.toHaveBeenCalled(); // not before the unsend has worked
    answer({ outboxId: "pz1", releaseAt: Date.now() / 1000 + 10, archiveThreadId: null });
    await sent;
    await vi.waitFor(() => expect(reopen).toHaveBeenCalledTimes(1));
    expect(sendUndo).toHaveBeenCalledWith("pz1");
    expect(restoreDone).toHaveBeenCalledWith({ reopen: true });
  });

  it("a plain Z while pending takes back only the send; onUndone runs", async () => {
    let answer!: (v: { outboxId: string; releaseAt: number; archiveThreadId: string | null }) => void;
    draftSend.mockReturnValue(new Promise((r) => (answer = r)));
    sendUndo.mockReset();
    sendUndo.mockResolvedValue(draft());
    const onUndone = vi.fn();
    const sent = sendDraft(req(), { reopen: () => {}, onUndone });
    expect(await undoSend(latestHeldSend()!.id)).toBe(true);
    answer({ outboxId: "pp1", releaseAt: Date.now() / 1000 + 10, archiveThreadId: null });
    await sent;
    await vi.waitFor(() => expect(onUndone).toHaveBeenCalledTimes(1));
  });

  it("a mark done undone on its own is unlinked: the send's failure leaves the conversation alone", async () => {
    const done = {};
    draftSend.mockResolvedValue({ outboxId: "ul1", releaseAt: Date.now() / 1000, archiveThreadId: null });
    const restoreDone = vi.fn();
    await sendDraft(req({ markDone: true, threadId: "t1" }), { reopen: () => {}, doneAction: done, restoreDone }, 0);
    unlinkDone(done);
    outboxCb!(ev("ul1", "failed", { error: "550" }));
    expect(restoreDone).not.toHaveBeenCalled();
  });

  it("a scheduled send-and-done cancelled from Scheduled puts the conversation back; its own Undo does not do it twice", async () => {
    draftSend.mockResolvedValue({ outboxId: "sc1", releaseAt: Date.now() / 1000 + 3600, archiveThreadId: null });
    const restoreDone = vi.fn();
    await sendDraft(req({ markDone: true, threadId: "t1", sendAt: Math.floor(Date.now() / 1000) + 3600 }), { reopen: () => {}, doneAction: {}, restoreDone });
    outboxCb!(ev("sc1", "cancelled"));
    expect(restoreDone).toHaveBeenCalledWith({ reopen: false });

    draftSend.mockResolvedValue({ outboxId: "sc2", releaseAt: Date.now() / 1000 + 3600, archiveThreadId: null });
    sendUndo.mockReset();
    sendUndo.mockImplementation(async () => {
      outboxCb!(ev("sc2", "cancelled")); // send_undo's own update, before it answers
      return draft();
    });
    const restore2 = vi.fn();
    await sendDraft(req({ markDone: true, threadId: "t1", sendAt: Math.floor(Date.now() / 1000) + 3600 }), { reopen: () => {}, doneAction: {}, restoreDone: restore2 });
    expect(await undoSendAndDone("sc2")).toBe(true);
    expect(restore2).toHaveBeenCalledTimes(1);
    expect(restore2).toHaveBeenCalledWith({ reopen: true });
  });
});

describe("crash recovery (CMP-7)", () => {
  const store = new Map<string, string>();
  beforeEach(() => {
    store.clear();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("offers drafts that were open when the app stopped, once", () => {
    markDraftOpen("a");
    markDraftOpen("b");
    markDraftOpen("c");
    markDraftClosed("b"); // closed normally (kept / sent / discarded)
    const cached = [draft({ draftId: "a" }), draft({ draftId: "b" }), draft({ draftId: "c", outboxId: "o9" }), draft({ draftId: "z" })];
    expect(takeRecoverable(cached).map((d) => d.draftId)).toEqual(["a"]);
    expect(takeRecoverable(cached)).toEqual([]);
  });

  it("works without storage", () => {
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
      removeItem: () => {},
    });
    expect(() => markDraftOpen("a")).not.toThrow();
    expect(takeRecoverable([draft()])).toEqual([]);
  });

  it("recognises pasted-image inline parts", () => {
    expect(isInlinePart({ contentId: "abc@peregrine.inline" })).toBe(true);
    expect(isInlinePart({ contentId: "abc@peregrine" })).toBe(false);
    expect(isInlinePart({ contentId: null })).toBe(false);
  });
});
