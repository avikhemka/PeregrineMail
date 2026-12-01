// SND-3: editing a scheduled send keeps its time; clearing it sends now; a new pick replaces it.
import { describe, expect, it, vi } from "vitest";
import type { DraftState } from "../../lib/api";

const sendUndo = vi.fn<(id: string) => Promise<DraftState>>();
vi.mock("../../lib/api", async (orig) => ({
  ...(await orig<typeof import("../../lib/api")>()),
  api: { sendUndo: (id: string) => sendUndo(id) },
}));
const toasts: { text: string; action?: { run: () => void } }[] = [];
vi.mock("../../app/toasts", () => ({ showToast: (t: (typeof toasts)[number]) => toasts.push(t) }));

const { initialSchedule, sendTime } = await import("./schedule");
const { cancelSend, editSend } = await import("../scheduled/actions");

const AT = 1_900_000_000;
const back = (over: Partial<DraftState> = {}) => ({ draftId: "d1", outboxId: null, scheduledFor: AT, followUpDays: 3, ...over }) as DraftState;

describe("SND-3 edit a scheduled send", () => {
  it("the reopened composer starts with the original time", () => {
    const s = initialSchedule(back(), new Date(AT * 1000 - 3600_000));
    expect(s?.at).toBe(AT);
    expect(s?.label).toMatch(/^Today /);
    expect(initialSchedule(back({ scheduledFor: undefined }))).toBeNull();
    expect(initialSchedule(undefined)).toBeNull();
  });

  it("⌘↵ re-queues for the original time", () => {
    const kept = initialSchedule(back())!;
    expect(sendTime(undefined, kept, AT - 10)).toEqual(kept);
  });

  it("clearing the time sends now", () => {
    expect(sendTime(undefined, null, AT - 10)).toBeUndefined();
  });

  it("a new time from Send later replaces it", () => {
    const kept = initialSchedule(back())!;
    const later = { at: AT + 86400, label: "Tomorrow" };
    expect(sendTime(later, kept, AT - 10)).toEqual(later);
  });

  it("a time that has already passed sends now", () => {
    expect(sendTime(undefined, initialSchedule(back())!, AT + 1)).toBeUndefined();
  });

  it("Edit in Scheduled reopens the draft with its time; Cancel leaves a plain draft", async () => {
    sendUndo.mockResolvedValue(back());
    const opened: DraftState[] = [];
    expect(await editSend("out-1", (d) => opened.push(d))).toBe(true);
    expect(opened[0].scheduledFor).toBe(AT);
    expect(opened[0].followUpDays).toBe(3);

    expect(await cancelSend("out-2", (d) => opened.push(d))).toBe(true);
    toasts[toasts.length - 1].action!.run();
    expect(opened[1].scheduledFor).toBeUndefined();
    expect(opened[1].followUpDays).toBeUndefined();
    expect(opened[1].draftId).toBe("d1");
  });
});

describe("SND-3 closing an edited scheduled send", () => {
  it("says it is no longer scheduled unless the time was cleared", async () => {
    const { closeKind } = await import("./schedule");
    expect(closeKind(initialSchedule(back()))).toBe("unscheduled");
    expect(closeKind(null)).toBe("kept");
  });
});
