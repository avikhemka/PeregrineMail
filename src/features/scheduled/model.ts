// Pure helpers for the Scheduled view (SND-3) and the late-send prompt (SND-5).

import { formatWhen } from "../../lib/when";
import type { OutboxItemM4, OutboxLateEvent } from "../snooze/api";

export type Section = "Needs you" | "Scheduled" | "Sending" | "Sent";

/** Held for the user because it was found too late (Mac off at send time). */
export function isLate(o: OutboxItemM4): boolean {
  return !!o.needsConfirmation;
}

/** The time the user picked (late items keep it in `lateSendAt`). */
export function dueAt(o: OutboxItemM4): number | null {
  return o.sendAt ?? o.lateSendAt ?? null;
}

/** The longest undo window (undoSendSeconds is 0–30 s). */
const MAX_UNDO_WINDOW_SEC = 30;

/** A `held` row whose time is later than any undo window: an ordinary send moved out by
 *  Reschedule before 0.2.16 (that kept it `held` with no scheduledFor). It is a scheduled send. */
export const isMovedHeld = (o: OutboxItemM4) => o.state === "held" && o.sendAt != null && o.sendAt - o.createdAt > MAX_UNDO_WINDOW_SEC + 5;

/** An explicit Send later (the only kind Scheduled shows once it is on its way or sent). */
export const wasScheduled = (o: OutboxItemM4) => o.scheduledFor != null;

/**
 * Scheduled lists only mail you scheduled, and anything that needs you. An ordinary send in its
 * few-second undo window lives in its toast and nowhere else; once sent it is in Sent mail.
 * - Needs you: failed / unknown / late-held: every row, plain sends included (a failure must
 *   stay visible somewhere, and this is the only place).
 * - Scheduled: waiting for its time (only an explicit Send later is ever `scheduled`).
 * - Sending / Sent (last day): a scheduled send whose time has come, or that went out.
 */
export function sectionOf(o: OutboxItemM4): Section | null {
  if (isLate(o) || o.state === "failed" || o.state === "unknown") return "Needs you";
  if (o.state === "scheduled" || isMovedHeld(o)) return "Scheduled";
  if (!wasScheduled(o)) return null;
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
      return isMovedHeld(o) && due ? formatWhen(new Date(due * 1000), now) : "Sending in a moment";
    case "queued":
      return "Waiting for the account";
    case "sending":
    case "confirm-pending":
      return "Sending…";
    case "sent":
      return "Sent";
    case "failed":
      return isPartial(o) ? "Sent to some, not all" : "Didn’t send";
    case "unknown":
      return "Not sure it was sent";
    default:
      return o.state;
  }
}

/** Failed after reaching some recipients (`send-partially-failed`). */
export function isPartial(o: Pick<OutboxItemM4, "state" | "error">): boolean {
  return o.state === "failed" && !!o.error?.startsWith("send-partially-failed");
}

/** A retry may deliver a second copy: `unknown`, or partially failed (SND-6). The backend
 *  refuses these without `confirmDuplicate`. */
export function mayHaveBeenDelivered(o: Pick<OutboxItemM4, "state" | "error">): boolean {
  return o.state === "unknown" || isPartial(o);
}

/** The duplicate warning shown before such a retry. */
export function duplicateWarning(o: Pick<OutboxItemM4, "state" | "error">): string {
  return isPartial(o)
    ? "Some recipients already got this message. Sending again sends it to everyone, so they’ll get it twice."
    : "This message may already have been delivered — it just didn’t show up in Sent. Sending again may give recipients a second copy.";
}

/** failed / unknown / late-held: the rows that need the user (badge, notices). */
export function needsYou(items: OutboxItemM4[]): OutboxItemM4[] {
  return items.filter((o) => sectionOf(o) === "Needs you");
}

/** What each state allows (the backend refuses the rest). */
// `held` is listed only as a moved one (isMovedHeld); an ordinary send in its undo window is
// never shown here, but a held scheduled send whose time came is (Sending) and can be edited.
export function canEdit(o: OutboxItemM4): boolean {
  return ["held", "scheduled", "queued", "failed", "unknown"].includes(o.state) || isLate(o);
}
export const canReschedule = (o: OutboxItemM4) => o.state === "scheduled" || (o.state === "held" && (wasScheduled(o) || isMovedHeld(o))) || isLate(o);
export const canSendNow = (o: OutboxItemM4) => o.state === "scheduled" || isLate(o);

/** Rows held by SND-5 waiting for the user's answer. */
export function lateHeld(items: OutboxItemM4[]): OutboxItemM4[] {
  return items.filter((o) => isLate(o) && o.state === "scheduled");
}

/** The prompt's event for a held row found by scanning outbox_list (the live event was missed). */
export function lateEventFor(o: OutboxItemM4, nowSec: number): OutboxLateEvent {
  const at = o.lateSendAt ?? null;
  return { outboxId: o.id, accountId: o.accountId, sendAt: at ?? undefined, lateBySec: at ? Math.max(0, Math.round(nowSec - at)) : undefined };
}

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
