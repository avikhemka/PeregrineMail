// Pure helpers for the Scheduled view (SND-3) and the late-send prompt (SND-5).

import { formatWhen } from "../../lib/when";
import type { OutboxItemM4 } from "../snooze/api";

export type Section = "Needs you" | "Scheduled" | "Sending" | "Sent";

/** Held for the user because it was found too late (Mac off at send time). */
export function isLate(o: OutboxItemM4): boolean {
  return !!o.needsConfirmation;
}

/** The time the user picked (late items keep it in `lateSendAt`). */
export function dueAt(o: OutboxItemM4): number | null {
  return o.sendAt ?? o.lateSendAt ?? null;
}

export function sectionOf(o: OutboxItemM4): Section | null {
  if (isLate(o) || o.state === "failed" || o.state === "unknown") return "Needs you";
  if (o.state === "scheduled") return "Scheduled";
  if (o.state === "held" || o.state === "queued" || o.state === "sending" || o.state === "confirm-pending") return "Sending";
  if (o.state === "sent") return "Sent";
  return null;
}

const ORDER: Section[] = ["Needs you", "Scheduled", "Sending", "Sent"];

/** Sections in display order; scheduled soonest first, the rest newest first. Sent rows only from the last day. */
export function outboxSections(items: OutboxItemM4[], now: Date): { section: Section; items: OutboxItemM4[] }[] {
  const by = new Map<Section, OutboxItemM4[]>();
  const nowSec = now.getTime() / 1000;
  for (const o of items) {
    const s = sectionOf(o);
    if (!s) continue;
    if (s === "Sent" && nowSec - o.updatedAt > 86400) continue;
    (by.get(s) ?? by.set(s, []).get(s)!).push(o);
  }
  return ORDER.filter((s) => by.has(s)).map((section) => {
    const list = by.get(section)!;
    if (section === "Scheduled") list.sort((a, b) => (dueAt(a) ?? 0) - (dueAt(b) ?? 0) || a.id.localeCompare(b.id));
    else list.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
    return { section, items: list };
  });
}

/** Flattened in display order (keyboard cursor). */
export function flatOutbox(items: OutboxItemM4[], now: Date): OutboxItemM4[] {
  return outboxSections(items, now).flatMap((s) => s.items);
}

/** Right-hand status text. */
export function stateText(o: OutboxItemM4, now: Date): string {
  const due = dueAt(o);
  if (isLate(o)) return due ? `Was due ${formatWhen(new Date(due * 1000), now)}` : "Held — late";
  switch (o.state) {
    case "scheduled":
      return due ? formatWhen(new Date(due * 1000), now) : "Scheduled";
    case "held":
      return "Sending in a moment";
    case "queued":
      return "Waiting for the account";
    case "sending":
    case "confirm-pending":
      return "Sending…";
    case "sent":
      return "Sent";
    case "failed":
      return "Didn’t send";
    case "unknown":
      return "Not sure it was sent";
    default:
      return o.state;
  }
}

/** What each state allows (the backend refuses the rest). */
export function canEdit(o: OutboxItemM4): boolean {
  return ["held", "scheduled", "queued", "failed", "unknown"].includes(o.state) || isLate(o);
}
export const canReschedule = (o: OutboxItemM4) => o.state === "scheduled" || o.state === "held" || isLate(o);
export const canSendNow = (o: OutboxItemM4) => o.state === "scheduled" || isLate(o);

/** "This was due at Mon 9:00 AM (3 hours ago)." */
export function lateSentence(dueSec: number | null | undefined, now: Date): string {
  if (!dueSec) return "This message was due while your Mac was off.";
  const ago = Math.max(0, Math.round(now.getTime() / 1000 - dueSec));
  const span = ago < 3600 ? `${Math.max(1, Math.round(ago / 60))} min` : ago < 86400 * 2 ? `${Math.round(ago / 3600)} h` : `${Math.round(ago / 86400)} days`;
  return `This was due ${formatWhen(new Date(dueSec * 1000), now)} — ${span} ago, while your Mac was off.`;
}

export function recipientsText(o: Pick<OutboxItemM4, "to">): string {
  if (!o.to.length) return "No recipients";
  const names = o.to.map((p) => p.name || p.email);
  return names.length > 2 ? `${names.slice(0, 2).join(", ")} +${names.length - 2}` : names.join(", ");
}
