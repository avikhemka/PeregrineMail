// M4 workflow bridge (snooze SNZ-1..6, follow-up SNZ-5, late / rescheduled sends SND-3/5).
// Typed wrappers for the commands the M4 backend adds (src-tauri/src/types.rs "Workflow (M4)",
// compose::commands outbox_send_now / outbox_reschedule). Times are unix seconds.

import { inTauri, type OutboxItem, type OutboxNoticeEvent, type Participant } from "../../lib/api";
import type { ThinkLaterEntry } from "../focus/api";

export interface SnoozeTarget {
  accountId: string;
  threadId: string;
}

/** `snoozes_list` row (Rust `SnoozeView`). */
export interface SnoozeItem {
  /** Snooze id (for `snooze_edit`). */
  id: string;
  accountId: string;
  threadId: string;
  /** Unix seconds when it returns. */
  until: number;
  createdAt?: number;
  subject?: string;
  participants?: Participant[];
  lastMessageAt?: number;
  snippet?: string;
}

export interface ReturnedItem {
  accountId: string;
  threadId: string;
  returnedAt: number;
  /** "snooze" (due) | "reply" (SNZ-4) | "followUp" (SNZ-5) */
  reason: string;
  /** followUp: when the unanswered message was sent ("No reply · sent 3 days ago"). */
  sentAt?: number;
  /** followUp fired without a sync pass (R16). */
  unchecked?: boolean;
  /** followUp in "regardless" mode: marked "Reminder", not "No reply". */
  regardless?: boolean;
  /** followUp: it waited on a message the user sent ("No reply · sent …"); otherwise the
   *  marker says "Reminder" (a reminder on mail they only received). */
  sentByMe?: boolean;
  /** Lifted into the unified inbox though not in an inbox category (kept for Z). */
  inject?: boolean;
}

/** One reminder (Rust `ReminderView`, docs/remind-me.md §6.1). The user sees one thing,
 *  "Remind me"; `kind` is internal: "away" left the inbox (a snooze), "watch" moved nothing
 *  (a follow-up). */
export interface ReminderItem {
  kind: "away" | "watch";
  id: string;
  accountId: string;
  threadId: string;
  /** Unix seconds when it comes back. */
  due: number;
  /** "If no reply" (true) or "regardless". */
  ifNoReply: boolean;
  createdAt: number;
  subject?: string;
  participants?: Participant[];
  lastMessageAt?: number;
  sentAt?: number | null;
  snippet?: string;
}

/** `remind_set`: what was set and what it replaced (as it was, for Z). */
export interface RemindSetResult {
  reminders: ReminderItem[];
  replaced: ReminderItem[];
  /** Think later entries it took off the pile (Z puts them back). */
  unpiled?: ThinkLaterEntry[];
  /** "Reminder" / "New reply" markers it cleared (Z puts them back). */
  returned?: ReturnedItem[];
}

/** `follow_ups_list` row (Rust `FollowUpView`). */
export interface FollowUpItem {
  id: string;
  accountId: string;
  threadId: string;
  /** Unix seconds. */
  due: number;
  createdAt: number;
  subject: string;
  /** "if no reply" (true) or "regardless". */
  cancelOnReply: boolean;
  sentAt?: number | null;
  recipients?: Participant[];
}

export interface SnoozeReturnedEvent {
  threadIds: string[];
  items?: ReturnedItem[];
}

export interface OutboxLateEvent {
  outboxId: string;
  accountId?: string;
  /** The original scheduled time. */
  sendAt?: number;
  lateBySec?: number;
}

/** OutboxItem with the SND-5 fields (`needsConfirmation`, `lateSendAt`). */
/** `scheduledFor`: the time an explicit Send later picked (null for an ordinary send in its
 *  undo window; cleared by Send now and by a retry). Scheduled lists only rows that have one,
 *  or that need the user. */
export type OutboxItemM4 = OutboxItem & { needsConfirmation?: boolean; lateSendAt?: number | null; scheduledFor?: number | null };

type Unlisten = () => void;

async function backend() {
  if (inTauri) {
    const [core, ev] = await Promise.all([import("@tauri-apps/api/core"), import("@tauri-apps/api/event")]);
    return {
      invoke: <T,>(cmd: string, args?: Record<string, unknown>) => core.invoke<T>(cmd, args),
      listen: async <T,>(event: string, cb: (p: T) => void): Promise<Unlisten> => ev.listen<T>(event, (e) => cb(e.payload)),
    };
  }
  return (await import("../../lib/mock")).mockBackend;
}

const call = async <T,>(cmd: string, args?: Record<string, unknown>) => (await backend()).invoke<T>(cmd, args);
const listen = async <T,>(event: string, cb: (p: T) => void) => (await backend()).listen<T>(event, cb);

export const workflowApi = {
  // Remind me (docs/remind-me.md §6.1): what the UI uses.
  remindSet: (items: SnoozeTarget[], due: number, ifNoReply: boolean) => call<RemindSetResult>("remind_set", { items, due, ifNoReply }),
  remindEdit: (threadId: string, due: number, ifNoReply: boolean) => call<ReminderItem>("remind_edit", { threadId, due, ifNoReply }),
  remindCancel: (threadIds: string[]) => call<ReminderItem[]>("remind_cancel", { threadIds }),
  /** Z: back to `previous` (and the pile entries and markers a `remind_set` took away). */
  remindRestore: (threadIds: string[], previous: ReminderItem[], unpiled: ThinkLaterEntry[] = [], returned: ReturnedItem[] = []) =>
    call<unknown>("remind_restore", { threadIds, previous, unpiled, returned }),
  remindersList: () => call<ReminderItem[]>("reminders_list"),
  snoozeSet: (items: SnoozeTarget[], until: number) => call<unknown>("snooze_set", { items, until }),
  snoozeCancel: (threadIds: string[]) => call<unknown>("snooze_cancel", { threadIds }),
  snoozesList: () => call<SnoozeItem[]>("snoozes_list"),
  snoozeEdit: (id: string, until: number) => call<unknown>("snooze_edit", { id, until }),
  /** Threads still badged "returned" (survives restarts; the backend is the source of truth). */
  snoozeReturnedList: () => call<ReturnedItem[]>("snooze_returned_list"),
  /** Drops the "returned" badge (the backend keeps it until then). */
  snoozeReturnedClear: (threadIds: string[]) => call<unknown>("snooze_returned_clear", { threadIds }),
  followUpSet: (threadId: string, accountId: string, due: number, cancelOnReply: boolean) =>
    call<FollowUpItem>("follow_up_set", { threadId, accountId, due, cancelOnReply }),
  followUpsList: () => call<FollowUpItem[]>("follow_ups_list"),
  followUpCancel: (threadIds: string[]) => call<unknown>("follow_up_cancel", { threadIds }),
  onSnoozeChanged: (cb: () => void) => listen("snooze:changed", cb),
  onOutboxNotice: (cb: (e: OutboxNoticeEvent) => void) => listen("outbox:notice", cb),
  onQuitWarning: (cb: (e: { count: number; nextAt?: number | null }) => void) => listen("app:quit-warning", cb),
  appQuit: () => call<unknown>("app_quit"),
  outboxSendNow: (outboxId: string) => call<OutboxItemM4>("outbox_send_now", { outboxId }),
  outboxReschedule: (outboxId: string, sendAt: number) => call<OutboxItemM4>("outbox_reschedule", { outboxId, sendAt }),
  outboxList: () => call<OutboxItemM4[]>("outbox_list"),
  onSnoozeReturned: (cb: (e: SnoozeReturnedEvent) => void) => listen("snooze:returned", cb),
  onOutboxLate: (cb: (e: OutboxLateEvent) => void) => listen("outbox:late", cb),
};
