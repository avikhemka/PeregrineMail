// Review fixes (M2–M5 send/outbox): Z only undoes sends inside their undo window; the final
// edits travel with the send; crash-recovered drafts are offered once; inline parts.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DraftState, SendOptions } from "../../lib/api";

const draftSend = vi.fn<(id: string, o: SendOptions) => Promise<{ outboxId: string; releaseAt: number; archiveThreadId: string | null }>>();
vi.mock("./api-compose", async (orig) => ({
  ...(await orig<typeof import("./api-compose")>()),
  composeApi: {
    draftSend: (id: string, o: SendOptions) => draftSend(id, o),
    sendUndo: vi.fn(),
    onOutboxUpdate: () => Promise.resolve(() => {}),
  },
}));

const updates: { id: number; patch: { action?: { label: string; run: () => void } } }[] = [];
vi.mock("../../app/toasts", () => ({
  showToast: () => 1,
  updateToast: (id: number, patch: never) => void updates.push({ id, patch }),
  dismissToast: () => {},
}));

const { latestHeldSend, sendDraft, withPatch, _resetForTests, ownsOutbox } = await import("./sendController");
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
