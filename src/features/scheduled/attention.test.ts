// Review fixes: duplicate warning before risky retries (SND-6), late holds found by scanning
// outbox_list (SND-5 cold launch), failed / unknown sends surfaced without their toast.

import { describe, expect, it, vi } from "vitest";
import type { OutboxItemM4 } from "../snooze/api";

vi.mock("../../app/toasts", () => ({ showToast: () => 1, dismissToast: () => {}, updateToast: () => {} }));
const { duplicateWarning, isPartial, lateEventFor, lateHeld, mayHaveBeenDelivered, needsYou, stateText } = await import("./model");
const { noticeText, toAnnounce } = await import("./attention");

const NOW = new Date(2026, 11, 1, 10, 0, 0);
const nowSec = Math.floor(NOW.getTime() / 1000);
const item = (id: string, state: OutboxItemM4["state"], extra: Partial<OutboxItemM4> = {}): OutboxItemM4 => ({
  id,
  accountId: "a1",
  headerMessageId: `<${id}@x>`,
  draftId: null,
  subject: `Subject ${id}`,
  to: [{ name: "Ana", email: "ana@acme.com" }],
  state,
  sendAt: null,
  createdAt: nowSec - 100,
  updatedAt: nowSec - 10,
  error: null,
  interrupted: false,
  attempts: 1,
  ...extra,
});

describe("retry duplicate warning (SND-6)", () => {
  it("flags unknown and partially failed sends, not plain failures", () => {
    const partial = item("p", "failed", { error: "send-partially-failed: 1 of 2 rejected" });
    expect(mayHaveBeenDelivered(item("u", "unknown"))).toBe(true);
    expect(mayHaveBeenDelivered(partial)).toBe(true);
    expect(mayHaveBeenDelivered(item("f", "failed", { error: "send-failed: 550" }))).toBe(false);
    expect(isPartial(partial)).toBe(true);
    expect(stateText(partial, NOW)).toBe("Sent to some, not all");
    expect(stateText(item("f", "failed"), NOW)).toBe("Didn’t send");
    expect(duplicateWarning(partial)).toMatch(/twice/);
    expect(duplicateWarning(item("u", "unknown"))).toMatch(/second copy/);
  });
});

describe("late holds at a cold launch (SND-5)", () => {
  it("finds held rows in outbox_list and builds the prompt's event", () => {
    const held = item("late", "scheduled", { needsConfirmation: true, lateSendAt: nowSec - 3 * 3600 });
    const list = [held, item("s", "scheduled", { sendAt: nowSec + 600 }), item("x", "sent")];
    expect(lateHeld(list).map((o) => o.id)).toEqual(["late"]);
    expect(lateEventFor(held, nowSec)).toEqual({ outboxId: "late", accountId: "a1", sendAt: nowSec - 3 * 3600, lateBySec: 3 * 3600 });
    expect(lateEventFor(item("n", "scheduled", { needsConfirmation: true }), nowSec).sendAt).toBeUndefined();
  });
});

describe("sends that need you, without their toast", () => {
  const list = [
    item("f", "failed", { error: "send-failed: 550 rejected" }),
    item("u", "unknown"),
    item("late", "scheduled", { needsConfirmation: true }),
    item("ok", "sent"),
    item("q", "queued"),
  ];

  it("counts every row in Needs you (badge)", () => {
    expect(needsYou(list).map((o) => o.id)).toEqual(["f", "u", "late"]);
  });

  it("announces failed / unknown rows no live toast owns, once per outcome", () => {
    const announced = new Set<string>();
    const owned = (id: string) => id === "u";
    const first = toAnnounce(list, announced, owned);
    expect(first.map((o) => o.id)).toEqual(["f"]);
    for (const o of first) announced.add(`${o.id}:${o.state}:${o.attempts}`);
    expect(toAnnounce(list, announced, owned)).toEqual([]);
    // Retried and failed again: a new outcome, announced again.
    const again = list.map((o) => (o.id === "f" ? { ...o, attempts: 2 } : o));
    expect(toAnnounce(again, announced, owned).map((o) => o.id)).toEqual(["f"]);
  });

  it("words the notice", () => {
    expect(noticeText([list[0]]).text).toBe("A message didn’t send");
    expect(noticeText([list[0]]).detail).toContain("550 rejected");
    expect(noticeText([list[1]]).text).toBe("Not sure a message was sent");
    expect(noticeText([item("p", "failed", { error: "send-partially-failed: x" })]).text).toMatch(/only some/);
    expect(noticeText(list.slice(0, 2)).text).toBe("2 messages need you");
  });
});
