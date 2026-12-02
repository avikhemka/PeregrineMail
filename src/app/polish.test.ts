// Wave 3 perceived-speed polish: P3 hover intent, P4 toast diet, P5 unsubscribe undo,
// P6 hidden-window frames.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dismissToast, showToast, TOAST_TTL_MS, DANGER_TTL_MS, updateToast, useToasts } from "./toasts";
import { quietAction, quietUndo } from "./toastPolicy";
import { dropUndoKeys } from "./toasts";

// The store is module state; read it through a tiny subscribe shim.
let current: readonly { id: number; text: string; key?: string; action?: { label: string; run: () => void } }[] = [];
vi.mock("react", async (orig) => ({
  ...(await orig<typeof import("react")>()),
  useSyncExternalStore: (_s: unknown, get: () => typeof current) => get(),
}));
const list = () => (current = useToasts());

describe("P4 toasts", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    for (const t of list()) dismissToast(t.id);
    vi.useRealTimers();
  });

  it("default to ~3 s (danger 8 s)", () => {
    showToast({ text: "a" });
    showToast({ text: "b", tone: "danger" });
    vi.advanceTimersByTime(TOAST_TTL_MS - 1);
    expect(list().map((t) => t.text)).toEqual(["a", "b"]);
    vi.advanceTimersByTime(2);
    expect(list().map((t) => t.text)).toEqual(["b"]);
    vi.advanceTimersByTime(DANGER_TTL_MS);
    expect(list()).toEqual([]);
  });

  it("keep at most three on screen; a key replaces in place", () => {
    for (const t of ["1", "2", "3", "4"]) showToast({ text: t });
    expect(list().map((t) => t.text)).toEqual(["2", "3", "4"]);
    showToast({ key: "undo", text: "Trashed" });
    showToast({ key: "undo", text: "Moved" });
    expect(list().filter((t) => t.key === "undo").map((t) => t.text)).toEqual(["Moved"]);
  });

  it("updateToast says when the toast has gone", () => {
    const id = showToast({ text: "x", ttl: 100 });
    expect(updateToast(id, { text: "y" })).toBe(true);
    vi.advanceTimersByTime(101);
    expect(updateToast(id, { text: "z" })).toBe(false);
  });

  it("routine E / S / U are quiet; Trash, Spam, Move, Mute and select-all are not", () => {
    expect(quietAction({ kind: "archive" })).toBe(true);
    expect(quietAction({ kind: "star" })).toBe(true);
    expect(quietAction({ kind: "unread" })).toBe(true);
    for (const kind of ["trash", "spam", "move", "labels", "restore"] as const) expect(quietAction({ kind }), kind).toBe(false);
    // Mute archives with its own text: it keeps its toast.
    expect(quietAction({ kind: "archive" }, { text: "Muted · later replies skip the inbox" })).toBe(false);
    // Select all reaches rows that are not on screen.
    expect(quietAction({ kind: "archive", bulk: {} as never })).toBe(false);
  });

  it("E is quiet only when the row left the list (Starred, All Mail, search keep it)", () => {
    expect(quietAction({ kind: "archive" }, { removed: 1 })).toBe(true);
    expect(quietAction({ kind: "archive" }, { removed: 0 })).toBe(false);
    // S / U change the row in place: quiet either way.
    expect(quietAction({ kind: "star" }, { removed: 0 })).toBe(true);
  });

  it("undo is quiet only for a quiet action whose row is back on screen", () => {
    expect(quietUndo({ wasQuiet: true, restoredShown: true })).toBe(true);
    expect(quietUndo({ wasQuiet: true, restoredShown: false })).toBe(false); // other view / thread
    expect(quietUndo({ wasQuiet: false, restoredShown: true })).toBe(false); // e.g. "Sent and marked done"
  });

  it("only the newest toast shows the Z chip (Z undoes the newest action)", () => {
    const unsub = showToast({ key: "unsub:m", text: "Unsubscribing from X", keys: ["Z"], keysLabel: "to undo", action: { label: "Undo", run: () => {} } });
    const trash = showToast({ key: "undo", text: "Trashed", keys: ["Z"], action: { label: "Undo", run: () => {} } });
    const keysOf = (id: number) => (list() as readonly { id: number; keys?: string[]; action?: unknown }[]).find((t) => t.id === id);
    expect(keysOf(unsub)?.keys).toBeUndefined();
    expect(keysOf(unsub)?.action).toBeDefined(); // its Undo button still works
    expect(keysOf(trash)?.keys).toEqual(["Z"]);
    // A quiet E: nothing on screen advertises Z any more.
    dropUndoKeys();
    expect(keysOf(trash)?.keys).toBeUndefined();
    // Z arriving later through updateToast (the "Sent" toast) wins too.
    const other = showToast({ text: "Snoozed", keys: ["Z"] });
    const sent = showToast({ text: "Sent" });
    updateToast(sent, { keys: ["Z"] });
    expect(keysOf(other)?.keys).toBeUndefined();
    expect(keysOf(sent)?.keys).toEqual(["Z"]);
  });
});

describe("P4 undo send: \"Sent · Undo\", no countdown", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    for (const t of list()) dismissToast(t.id);
    vi.useRealTimers();
    vi.doUnmock("../features/composer/api-compose");
  });

  it("says Sent at once, offers Undo for exactly the window, then goes quietly", async () => {
    let onUpdate: ((e: { outboxId: string; state: string; error?: string | null }) => void) | null = null;
    vi.doMock("../features/composer/api-compose", async (orig) => ({
      ...(await orig<typeof import("../features/composer/api-compose")>()),
      composeApi: {
        draftSend: async () => ({ outboxId: "o1", releaseAt: Date.now() / 1000 + 5, archiveThreadId: null }),
        sendUndo: vi.fn(),
        onOutboxUpdate: (cb: typeof onUpdate) => {
          onUpdate = cb;
          return Promise.resolve(() => {});
        },
      },
    }));
    vi.resetModules();
    const toasts = await import("./toasts");
    const { sendDraft, _resetForTests } = await import("../features/composer/sendController");
    _resetForTests();
    const shown = () => toasts.useToasts();
    const p = sendDraft({ prepare: async () => ({ draftId: "d", subject: "Hi" }) as never, markDone: false, threadId: null } as never, { reopen: () => {} });
    expect(shown().map((t) => t.text)).toEqual(["Sent"]); // on the keypress
    await p;
    const t = shown()[0];
    expect(t.text).toBe("Sent");
    expect(t.action?.label).toBe("Undo");
    expect(t.keys).toEqual(["Z"]);
    expect(JSON.stringify(t)).not.toMatch(/Sending in|deadline/);
    vi.advanceTimersByTime(5100);
    expect(shown()).toEqual([]);
    // Released and sent: nothing more is said.
    onUpdate!({ outboxId: "o1", state: "sending" });
    onUpdate!({ outboxId: "o1", state: "sent" });
    expect(shown()).toEqual([]);
  });

  it("a failure after the toast has gone raises a new one", async () => {
    let onUpdate: ((e: { outboxId: string; state: string; error?: string | null }) => void) | null = null;
    vi.doMock("../features/composer/api-compose", async (orig) => ({
      ...(await orig<typeof import("../features/composer/api-compose")>()),
      composeApi: {
        draftSend: async () => ({ outboxId: "o2", releaseAt: Date.now() / 1000 + 1, archiveThreadId: null }),
        sendUndo: vi.fn(),
        onOutboxUpdate: (cb: typeof onUpdate) => {
          onUpdate = cb;
          return Promise.resolve(() => {});
        },
      },
    }));
    vi.resetModules();
    const toasts = await import("./toasts");
    const { sendDraft, _resetForTests } = await import("../features/composer/sendController");
    _resetForTests();
    await sendDraft({ prepare: async () => ({ draftId: "d", subject: "Hi" }) as never, markDone: false, threadId: null } as never, { reopen: () => {} });
    vi.advanceTimersByTime(1500);
    expect(toasts.useToasts()).toEqual([]);
    onUpdate!({ outboxId: "o2", state: "failed", error: "550 rejected" });
    const t = toasts.useToasts();
    expect(t.map((x) => [x.tone, x.text, x.detail])).toEqual([["danger", "Couldn’t send your message", "550 rejected"]]);
  });
});

describe("P4 send: failures are never silent; no-undo sends keep their Sent", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    for (const t of list()) dismissToast(t.id);
    vi.useRealTimers();
    vi.doUnmock("../features/composer/api-compose");
  });

  it("a draftSend failure after the optimistic Sent was dismissed raises a new toast", async () => {
    let reject!: (e: unknown) => void;
    vi.doMock("../features/composer/api-compose", async (orig) => ({
      ...(await orig<typeof import("../features/composer/api-compose")>()),
      composeApi: {
        draftSend: () => new Promise((_r, rj) => (reject = rj)),
        sendUndo: vi.fn(),
        onOutboxUpdate: () => Promise.resolve(() => {}),
      },
    }));
    vi.resetModules();
    const toasts = await import("./toasts");
    const { sendDraft, _resetForTests } = await import("../features/composer/sendController");
    _resetForTests();
    const reopen = vi.fn();
    const p = sendDraft({ prepare: async () => ({ draftId: "d", subject: "Hi" }) as never, markDone: false, threadId: null } as never, { reopen });
    const sent = toasts.useToasts()[0];
    expect(sent.text).toBe("Sent");
    toasts.dismissToast(sent.id); // the user closed it
    await vi.advanceTimersByTimeAsync(0);
    reject({ message: "no such draft" });
    await p;
    const t = toasts.useToasts();
    expect(t.map((x) => [x.tone, x.text, x.detail])).toEqual([["danger", "Couldn’t send your message", "no such draft"]]);
    t[0].action!.run();
    expect(reopen).toHaveBeenCalled();
    expect(toasts.useToasts()).toEqual([]);
  });

  it("undo window 0: Sent stays its 2 s instead of flashing away on queued", async () => {
    let onUpdate: ((e: { outboxId: string; state: string }) => void) | null = null;
    vi.doMock("../features/composer/api-compose", async (orig) => ({
      ...(await orig<typeof import("../features/composer/api-compose")>()),
      composeApi: {
        draftSend: async () => ({ outboxId: "o0", releaseAt: Date.now() / 1000, archiveThreadId: null }),
        sendUndo: vi.fn(),
        onOutboxUpdate: (cb: typeof onUpdate) => {
          onUpdate = cb;
          return Promise.resolve(() => {});
        },
      },
    }));
    vi.resetModules();
    const toasts = await import("./toasts");
    const { sendDraft, _resetForTests } = await import("../features/composer/sendController");
    _resetForTests();
    await sendDraft({ prepare: async () => ({ draftId: "d", subject: "Hi" }) as never, markDone: false, threadId: null } as never, { reopen: () => {} }, 0);
    onUpdate!({ outboxId: "o0", state: "queued" });
    onUpdate!({ outboxId: "o0", state: "sending" });
    expect(toasts.useToasts().map((t) => t.text)).toEqual(["Sent"]);
    vi.advanceTimersByTime(2001);
    expect(toasts.useToasts()).toEqual([]);
  });
});

describe("P5 one-click unsubscribe: undo, not confirm", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("holds the POST for the undo window; Undo drops it before anything is sent", async () => {
    vi.resetModules();
    const toasts = await import("./toasts");
    const u = await import("../features/thread/unsubscribeUndo");
    u._resetUnsubscribesForTests();
    const post = vi.fn(async () => 200);
    u.scheduleUnsubscribe("m1", "Acme", post);
    const t = toasts.useToasts()[0];
    expect(t.text).toBe("Unsubscribing from Acme");
    expect(t.action?.label).toBe("Undo");
    expect(u.latestPendingUnsubscribe()?.messageId).toBe("m1");
    vi.advanceTimersByTime(u.UNSUB_UNDO_MS - 100);
    expect(post).not.toHaveBeenCalled();
    t.action!.run();
    expect(toasts.useToasts().map((x) => x.text)).toEqual(["Still subscribed to Acme"]);
    vi.advanceTimersByTime(u.UNSUB_UNDO_MS * 2);
    expect(post).not.toHaveBeenCalled();
    expect(u.latestPendingUnsubscribe()).toBeNull();
  });

  it("sends once when the window ends (a second ask inside it is the same request)", async () => {
    vi.resetModules();
    const toasts = await import("./toasts");
    const u = await import("../features/thread/unsubscribeUndo");
    u._resetUnsubscribesForTests();
    const post = vi.fn(async () => 200);
    u.scheduleUnsubscribe("m1", "Acme", post);
    u.scheduleUnsubscribe("m1", "Acme", post);
    await vi.advanceTimersByTimeAsync(u.UNSUB_UNDO_MS + 1);
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith("m1");
    expect(u.cancelUnsubscribe("m1")).toBe(false); // too late
    expect(toasts.useToasts()).toEqual([]);
  });

  it("a failed POST says so", async () => {
    vi.resetModules();
    const toasts = await import("./toasts");
    const u = await import("../features/thread/unsubscribeUndo");
    u._resetUnsubscribesForTests();
    u.scheduleUnsubscribe("m2", "Acme", async () => Promise.reject({ message: "HTTP 500" }));
    await vi.advanceTimersByTimeAsync(u.UNSUB_UNDO_MS + 1);
    expect(toasts.useToasts().map((x) => [x.tone, x.text, x.detail])).toEqual([["danger", "Couldn’t unsubscribe from Acme", "HTTP 500"]]);
  });
});

describe("P3 hover intent", () => {
  it("a keydown owns the highlight until the pointer really moves", async () => {
    const handlers = new Map<string, (e: unknown) => void>();
    const attrs = new Set<string>();
    vi.stubGlobal("window", { addEventListener: (t: string, f: (e: unknown) => void) => handlers.set(t, f), removeEventListener: () => {} });
    vi.stubGlobal("document", { documentElement: { setAttribute: (a: string) => attrs.add(a), removeAttribute: (a: string) => attrs.delete(a) } });
    vi.resetModules();
    const h = await import("../lib/hoverIntent");
    const off = h.installHoverIntent();
    handlers.get("mousemove")!({ screenX: 10, screenY: 10 });
    expect(h.pointerMoved()).toBe(true);
    handlers.get("keydown")!({ key: "Shift" }); // a modifier alone changes nothing
    expect(h.pointerMoved()).toBe(true);
    handlers.get("keydown")!({ key: "j" });
    expect(h.pointerMoved()).toBe(false);
    expect(attrs.has("data-kbd-nav")).toBe(true);
    // WebKit's synthetic mousemove as the list scrolls under a still pointer
    handlers.get("mousemove")!({ screenX: 10, screenY: 10 });
    expect(h.pointerMoved()).toBe(false);
    handlers.get("mousemove")!({ screenX: 12, screenY: 10 });
    expect(h.pointerMoved()).toBe(true);
    expect(attrs.has("data-kbd-nav")).toBe(false);
    off();
    vi.unstubAllGlobals();
  });
});

describe("P6 frames while hidden", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("hidden: a timer runs it (requestAnimationFrame never would)", async () => {
    const raf = vi.fn(() => 1);
    vi.stubGlobal("document", { hidden: true });
    vi.stubGlobal("requestAnimationFrame", raf);
    vi.stubGlobal("cancelAnimationFrame", () => {});
    const { nextFrame, HIDDEN_FRAME_MS } = await import("../lib/frame");
    const cb = vi.fn();
    nextFrame(cb);
    expect(raf).not.toHaveBeenCalled();
    vi.advanceTimersByTime(HIDDEN_FRAME_MS);
    expect(cb).toHaveBeenCalledTimes(1);
  });

  it("visible: the frame, once (the fallback timer does not run it again); cancel works", async () => {
    let frame: (() => void) | null = null;
    vi.stubGlobal("document", { hidden: false });
    vi.stubGlobal("requestAnimationFrame", (f: () => void) => ((frame = f), 7));
    vi.stubGlobal("cancelAnimationFrame", () => {});
    const { nextFrame, HIDDEN_FRAME_MS } = await import("../lib/frame");
    const cb = vi.fn();
    nextFrame(cb);
    frame!();
    vi.advanceTimersByTime(HIDDEN_FRAME_MS * 2);
    expect(cb).toHaveBeenCalledTimes(1);
    const cb2 = vi.fn();
    nextFrame(cb2)();
    vi.advanceTimersByTime(HIDDEN_FRAME_MS * 2);
    expect(cb2).not.toHaveBeenCalled();
  });
});
