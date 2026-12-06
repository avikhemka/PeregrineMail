// Every active reminder (docs/remind-me.md §6.3), both kinds, one per conversation, kept for
// what the UI shows synchronously: the bell on list rows, the chip in the conversation header,
// H choosing edit mode, and the Reminders view (G H). Loaded once, then refreshed on
// `snooze:changed` / `snooze:returned` (the backend emits them on every change). Optimistic
// rows (`put`) show at once and are replaced by the next refresh.

import { useSyncExternalStore } from "react";
import { workflowApi, type ReminderItem } from "./api";

type Listener = () => void;

export class RemindStore {
  private byThread = new Map<string, ReminderItem>();
  private listeners = new Set<Listener>();
  private started = false;
  private seq = 0;
  /** Sorted cache of `list()` (rebuilt on change, not per read: the view reads it every render). */
  private sorted: ReminderItem[] | null = null;
  /** The first list has arrived (the Reminders view shows a skeleton until then). */
  loaded = false;
  /** Why the last refresh failed (cleared by the next good one). */
  error: string | null = null;
  version = 0;

  constructor(private api: Pick<typeof workflowApi, "remindersList" | "onSnoozeChanged" | "onSnoozeReturned"> = workflowApi) {}

  subscribe = (fn: Listener) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  private emit() {
    this.version++;
    this.sorted = null;
    for (const l of this.listeners) l();
  }

  get(threadId: string): ReminderItem | undefined {
    return this.byThread.get(threadId);
  }

  /** Soonest first; ties by thread id so the order is stable across refreshes. */
  list(): ReminderItem[] {
    return (this.sorted ??= [...this.byThread.values()].sort((a, b) => a.due - b.due || a.threadId.localeCompare(b.threadId)));
  }

  /** One row per conversation: the sooner reminder when a list has two for one (legacy data). */
  set(items: ReminderItem[]) {
    const m = new Map<string, ReminderItem>();
    for (const r of items) {
      const cur = m.get(r.threadId);
      if (!cur || r.due < cur.due) m.set(r.threadId, r);
    }
    this.byThread = m;
    this.loaded = true;
    this.error = null;
    this.emit();
  }

  /** Optimistic: shown at once, corrected by the next refresh. */
  put(f: ReminderItem | ReminderItem[]) {
    this.seq++; // a list asked for before this change is stale
    for (const r of Array.isArray(f) ? f : [f]) this.byThread.set(r.threadId, r);
    this.emit();
  }

  drop(threadIds: string[]) {
    this.seq++;
    let changed = false;
    for (const id of threadIds) changed = this.byThread.delete(id) || changed;
    if (changed) this.emit();
  }

  /** A refresh that started before a local change must not undo it: only the newest applies. */
  refresh(): Promise<void> {
    const n = ++this.seq;
    return this.api.remindersList().then(
      (l) => {
        if (n === this.seq) this.set(l ?? []);
      },
      (e) => {
        if (n !== this.seq) return;
        this.error = e && typeof e === "object" && "message" in e ? String((e as { message: unknown }).message) : String(e);
        this.emit();
      },
    );
  }

  start() {
    if (this.started) return;
    this.started = true;
    void this.refresh();
    void this.api.onSnoozeChanged(() => void this.refresh()).catch(() => {});
    void this.api.onSnoozeReturned(() => void this.refresh()).catch(() => {});
  }
}

export const remindStore = new RemindStore();

/** Re-render on reminder changes; returns the store's version. */
export function useReminders(): number {
  return useSyncExternalStore(remindStore.subscribe, () => remindStore.version, () => remindStore.version);
}
