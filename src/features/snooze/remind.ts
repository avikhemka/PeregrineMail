// "Remind me" (SNZ-5) in the composer and on threads: pure helpers (tested in remind.test.ts).
//
// A reminder is either relative (a duration typed or a preset: due that long after the
// confirmed send, R13) or absolute (any other time: it keeps its time). Mode: "if no reply"
// (cancels on a reply, D3) or "regardless".

import { formatWhen, isWhenOk, parseWhen, type WhenOk, type WhenOptions } from "../../lib/when";
import type { Participant, RemindOptions } from "../../lib/api";

export interface RemindState {
  /** Absolute due time (unix s). */
  at?: number;
  /** Due this long after the confirmed send. */
  afterSendSecs?: number;
  ifNoReply: boolean;
  /** What was typed or picked ("2d", "mon 9am"), for the picker's "Now …" line. */
  input?: string;
}

/** ⌘1–⌘4 in the Remind picker (from the brief): they keep the clock time, like typing "2d". */
export const REMIND_PRESETS = [
  { id: "1d", name: "1 day", input: "1d" },
  { id: "2d", name: "2 days", input: "2d" },
  { id: "3d", name: "3 days", input: "3d" },
  { id: "1w", name: "1 week", input: "1w" },
] as const;

const DURATION_RE =
  /^\s*(?:in\s+)?(?:(?:\d+(?:\.\d+)?\s*(?:m|mins?|minutes?|h|hrs?|hours?|d|days?|w|wks?|weeks?|mo|mos|months?)\s*)+|(?:a|an|one)\s+(?:day|week|hour|month)|half\s+(?:an\s+)?hour)\s*(?:from\s+now)?\s*$/i;

/** A pure duration ("2d", "in 3 days", "1w", "an hour"): counts from the send. */
export function isRelativeInput(input: string): boolean {
  return DURATION_RE.test(input);
}

/** The reminder a picked time makes. `base` is what the input was read against (the send time). */
export function remindFrom(input: string, r: WhenOk, base: Date, ifNoReply: boolean): RemindState {
  const at = Math.floor(r.at.getTime() / 1000);
  if (isRelativeInput(input)) {
    return { afterSendSecs: at - Math.floor(base.getTime() / 1000), ifNoReply, input: input.trim() };
  }
  return { at, ifNoReply, input: input.trim() };
}

/** When the reminder is due if the message goes at `sendAt` (unix s). */
export function remindDue(r: RemindState, sendAt: number): number {
  return r.afterSendSecs != null ? sendAt + r.afterSendSecs : (r.at ?? 0);
}

/** The backend shape. */
export function remindOptions(r: RemindState | null): RemindOptions | undefined {
  if (!r) return undefined;
  return r.afterSendSecs != null ? { afterSendSecs: r.afterSendSecs, ifNoReply: r.ifNoReply } : { at: r.at, ifNoReply: r.ifNoReply };
}

/** From a reopened draft (R14). */
export function remindFromDraft(d: { remind?: RemindOptions; followUpDays?: number } | undefined): RemindState | null {
  if (d?.remind) return { at: d.remind.at, afterSendSecs: d.remind.afterSendSecs, ifNoReply: d.remind.ifNoReply !== false };
  if (d?.followUpDays) return { afterSendSecs: d.followUpDays * 86400, ifNoReply: true };
  return null;
}

/** The backend's limit (compose MAX_REMIND_SECS, workflow MAX_FOLLOW_UP_DAYS): a year after the send. */
export const MAX_REMIND_SECS = 365 * 86_400;

/** Why a reminder cannot be kept with a send at `sendAt` (unix s, default now), or null. */
export function remindConflictReason(r: RemindState | null, sendAt: number | undefined): string | null {
  if (!r) return null;
  const send = sendAt ?? Math.floor(Date.now() / 1000);
  if (r.afterSendSecs != null) return r.afterSendSecs > MAX_REMIND_SECS ? "The reminder is more than a year after the send. Pick a new one." : null;
  if (r.at == null) return null;
  if (r.at <= send) return "The reminder is not after the send time. Pick a new one.";
  if (r.at - send > MAX_REMIND_SECS) return "The reminder is more than a year after the send. Pick a new one.";
  return null;
}

/** E2: a reminder that is not after the send time (or over a year after it) cannot be kept. */
export function remindConflicts(r: RemindState | null, sendAt: number | undefined): boolean {
  return remindConflictReason(r, sendAt) != null;
}

/**
 * The Remind picker's check (WhenPicker `validate`): after the send (when Send later is set)
 * and at most a year after it, the backend's limit, so Enter refuses with the reason instead
 * of the send or the thread reminder failing after the picker closed.
 */
export function remindValidator(sendAt?: number): (r: WhenOk) => string | null {
  return (r) => {
    const at = Math.floor(r.at.getTime() / 1000);
    const send = sendAt ?? Math.floor(Date.now() / 1000);
    if (sendAt != null && at <= sendAt) return `before it sends (${shortWhen(sendAt)})`;
    if (at - send > MAX_REMIND_SECS) return sendAt != null ? "reminders go up to a year after it sends" : "reminders go up to a year ahead";
    return null;
  };
}

export const modeText = (ifNoReply: boolean) => (ifNoReply ? "if no reply" : "regardless");

/** The Remind me picker's title tip (docs/remind-me.md §8): where mail with no time goes. */
export const REMIND_TITLE_TIP = "No time in mind? T puts it on Think later.";

const WD = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MO = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad = (n: number) => String(n).padStart(2, "0");

/** "Mon 7 Dec, 09:00" (system zone; the year when it is not this one). */
export function shortWhen(unix: number, now: Date = new Date()): string {
  const d = new Date(unix * 1000);
  const yr = d.getFullYear() !== now.getFullYear() ? ` ${d.getFullYear()}` : "";
  return `${WD[d.getDay()]} ${d.getDate()} ${MO[d.getMonth()]}${yr}, ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Chip text: "Mon 7 Dec, 09:00 · if no reply". */
export function remindChipText(r: RemindState, sendAt: number, now: Date = new Date()): string {
  return `${shortWhen(remindDue(r, sendAt), now)} · ${modeText(r.ifNoReply)}`;
}

/** Send toast: "Sent. Reminder Mon 7 Dec, 09:00 if no reply." */
export function remindToastText(r: RemindState, sendAt: number, now: Date = new Date()): string {
  return `Reminder ${shortWhen(remindDue(r, sendAt), now)} ${modeText(r.ifNoReply)}.`;
}

/** "3 days ago", "yesterday", "today". */
export function agoText(unix: number, now: Date = new Date()): string {
  const day = (x: Date) => Math.floor(new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime() / 86400000);
  const n = day(now) - day(new Date(unix * 1000));
  if (n <= 0) return "today";
  if (n === 1) return "yesterday";
  if (n < 14) return `${n} days ago`;
  if (n < 60) return `${Math.round(n / 7)} weeks ago`;
  return `${Math.round(n / 30)} months ago`;
}

/** R19 marker: "No reply · sent 3 days ago" (and "couldn't check for replies" when R16 gave up). */
export function noReplyText(sentAt: number | undefined, unchecked: boolean | undefined, now: Date = new Date()): string {
  const base = sentAt ? `No reply · sent ${agoText(sentAt, now)}` : "No reply";
  return unchecked ? `${base} · couldn’t check for replies` : base;
}

/** E4 default reminders: a recipient outside every internal domain and my own addresses' domains. */
export function hasExternalRecipient(recipients: Participant[], internalDomains: string[], myAddresses: Iterable<string>): boolean {
  const mine = new Set<string>();
  for (const a of myAddresses) {
    const d = a.split("@")[1]?.toLowerCase();
    if (d) mine.add(d);
  }
  for (const d of internalDomains) mine.add(d.toLowerCase());
  return recipients.some((p) => {
    const d = p.email.split("@")[1]?.toLowerCase();
    return !!d && !mine.has(d);
  });
}

/**
 * E4: the default reminder for a new message, or null. Relative ("N days after it sends");
 * with weekdaysOnly a due date on Saturday or Sunday moves to Monday, same time.
 */
export function autoRemind(
  o: { auto: "off" | "external"; days: number; weekdaysOnly: boolean; ifNoReply: boolean },
  recipients: Participant[],
  internalDomains: string[],
  myAddresses: Iterable<string>,
  sendAt: number,
): RemindState | null {
  if (o.auto !== "external" || !recipients.length || !hasExternalRecipient(recipients, internalDomains, myAddresses)) return null;
  let secs = o.days * 86400;
  if (o.weekdaysOnly) {
    const due = new Date((sendAt + secs) * 1000);
    const dow = due.getDay();
    if (dow === 6) secs += 2 * 86400;
    else if (dow === 0) secs += 86400;
  }
  return { afterSendSecs: secs, ifNoReply: o.ifNoReply, input: `${o.days}d` };
}

/** Parse what was typed in the Remind picker against `base` (the send time, or now). */
export function parseRemind(input: string, base: Date, opts?: WhenOptions) {
  const r = parseWhen(input, base, opts);
  return isWhenOk(r) ? r : null;
}

/** Remind me's one time format (picker presets, Reminders rows, toasts, the "Now …" note, the
 *  bell's tooltip and the conversation's chip): "Today 9:00 AM", "Tomorrow 8:00 AM",
 *  "Mon 9:00 AM", "Thu, Dec 24, 8:00 AM". */
export const remindWhen = (unix: number, now: Date = new Date()): string => formatWhen(new Date(unix * 1000), now);
