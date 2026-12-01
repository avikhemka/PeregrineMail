import { describe, expect, it } from "vitest";
import type { OutboxItemM4 } from "../snooze/api";
import { canEdit, canReschedule, canSendNow, flatOutbox, isLate, lateSentence, outboxSections, recipientsText, stateText } from "./model";

const NOW = new Date(2026, 11, 1, 10, 0, 0);
const sec = (d: Date) => Math.floor(d.getTime() / 1000);
const nowSec = sec(NOW);

const item = (id: string, state: OutboxItemM4["state"], extra: Partial<OutboxItemM4> = {}): OutboxItemM4 => ({
  id,
  accountId: "a1",
  headerMessageId: `<${id}@x>`,
  draftId: `d-${id}`,
  subject: id,
  to: [{ name: "Ana", email: "ana@acme.com" }],
  state,
  sendAt: null,
  createdAt: nowSec - 100,
  updatedAt: nowSec - 10,
  error: null,
  interrupted: false,
  attempts: 0,
  ...extra,
});

describe("Scheduled view (SND-3)", () => {
  const items = [
    item("later", "scheduled", { sendAt: sec(new Date(2026, 11, 3, 9)) }),
    item("soon", "scheduled", { sendAt: sec(new Date(2026, 11, 1, 15)) }),
    item("late", "scheduled", { needsConfirmation: true, lateSendAt: nowSec - 3 * 3600 }),
    item("held", "held"),
    item("failed", "failed", { error: "550" }),
    item("sent-old", "sent", { updatedAt: nowSec - 3 * 86400 }),
    item("sent", "sent"),
  ];
  it("groups and orders", () => {
    const s = outboxSections(items, NOW);
    expect(s.map((x) => [x.section, x.items.map((i) => i.id)])).toEqual([
      ["Needs you", ["failed", "late"]],
      ["Scheduled", ["soon", "later"]],
      ["Sending", ["held"]],
      ["Sent", ["sent"]],
    ]);
    expect(flatOutbox(items, NOW).map((i) => i.id)).toEqual(["failed", "late", "soon", "later", "held", "sent"]);
  });
  it("labels states", () => {
    expect(stateText(items[1], NOW)).toBe("Today 3:00 PM");
    expect(stateText(items[0], NOW)).toBe("Thu 9:00 AM");
    expect(stateText(items[2], NOW)).toBe("Was due Today 7:00 AM");
    expect(stateText(items[4], NOW)).toBe("Didn’t send");
  });
  it("allows only what the backend accepts", () => {
    const [later, , late, held, failed, , sent] = items;
    expect([canEdit(later), canReschedule(later), canSendNow(later)]).toEqual([true, true, true]);
    expect([canEdit(late), canReschedule(late), canSendNow(late), isLate(late)]).toEqual([true, true, true, true]);
    expect([canEdit(held), canReschedule(held), canSendNow(held)]).toEqual([true, true, false]);
    expect([canEdit(failed), canReschedule(failed), canSendNow(failed)]).toEqual([true, false, false]);
    expect([canEdit(sent), canReschedule(sent), canSendNow(sent)]).toEqual([false, false, false]);
    expect(canEdit(item("sending", "sending"))).toBe(false);
  });
});

describe("late-send prompt (SND-5)", () => {
  it("says when it was due and how late", () => {
    expect(lateSentence(nowSec - 3 * 3600, NOW)).toBe("This was due Today 7:00 AM — 3 h ago, while your Mac was off.");
    expect(lateSentence(nowSec - 20 * 60, NOW)).toMatch(/20 min ago/);
    expect(lateSentence(null, NOW)).toMatch(/while your Mac was off/);
  });
  it("names recipients compactly", () => {
    expect(recipientsText({ to: [{ name: "A", email: "a@x" }, { name: null, email: "b@x" }, { name: "C", email: "c@x" }] })).toBe("A, b@x +1");
    expect(recipientsText({ to: [] })).toBe("No recipients");
  });
});
