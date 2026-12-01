// M4 workflow bridge (snooze SNZ-1..6, follow-up SNZ-5, late / rescheduled sends SND-3/5).
// Typed wrappers for the commands the M4 backend adds (src-tauri/src/types.rs "Workflow (M4)",
// compose::commands outbox_send_now / outbox_reschedule). Times are unix seconds.

import { inTauri, type OutboxItem, type Participant } from "../../lib/api";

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
export type OutboxItemM4 = OutboxItem & { needsConfirmation?: boolean; lateSendAt?: number | null };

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
  snoozeSet: (items: SnoozeTarget[], until: number) => call<unknown>("snooze_set", { items, until }),
  snoozeCancel: (threadIds: string[]) => call<unknown>("snooze_cancel", { threadIds }),
  snoozesList: () => call<SnoozeItem[]>("snoozes_list"),
  snoozeEdit: (id: string, until: number) => call<unknown>("snooze_edit", { id, until }),
  /** Threads still badged "returned" (survives restarts; the backend is the source of truth). */
  snoozeReturnedList: () => call<ReturnedItem[]>("snooze_returned_list"),
  /** Drops the "returned" badge (the backend keeps it until then). */
  snoozeReturnedClear: (threadIds: string[]) => call<unknown>("snooze_returned_clear", { threadIds }),
  followUpSet: (threadId: string, accountId: string, days: number) => call<unknown>("follow_up_set", { threadId, accountId, days }),
  outboxSendNow: (outboxId: string) => call<OutboxItemM4>("outbox_send_now", { outboxId }),
  outboxReschedule: (outboxId: string, sendAt: number) => call<OutboxItemM4>("outbox_reschedule", { outboxId, sendAt }),
  outboxList: () => call<OutboxItemM4[]>("outbox_list"),
  onSnoozeReturned: (cb: (e: SnoozeReturnedEvent) => void) => listen("snooze:returned", cb),
  onOutboxLate: (cb: (e: OutboxLateEvent) => void) => listen("outbox:late", cb),
};
