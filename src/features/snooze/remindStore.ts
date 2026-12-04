// Active reminders (SNZ-5) the UI shows synchronously: the bell on list rows, the chip in the
// thread header, H choosing Remind over Snooze, and the Reminders view. Loaded once, then
// refreshed on `snooze:changed` / `snooze:returned` (the backend emits them on every change).

import { useSyncExternalStore } from "react";
import { workflowApi, type FollowUpItem } from "./api";

type Listener = () => void;

class RemindStore {
  private byThread = new Map<string, FollowUpItem>();
  private listeners = new Set<Listener>();
  private started = false;
  version = 0;

  subscribe = (fn: Listener) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  private emit() {
    this.version++;
    for (const l of this.listeners) l();
  }

  get(threadId: string): FollowUpItem | undefined {
    return this.byThread.get(threadId);
  }

  list(): FollowUpItem[] {
    return [...this.byThread.values()].sort((a, b) => a.due - b.due || a.threadId.localeCompare(b.threadId));
  }

  set(items: FollowUpItem[]) {
    this.byThread = new Map(items.map((f) => [f.threadId, f]));
    this.emit();
  }

  /** Optimistic: shown at once, corrected by the next refresh. */
  put(f: FollowUpItem) {
    this.byThread.set(f.threadId, f);
    this.emit();
  }

  drop(threadIds: string[]) {
    let changed = false;
    for (const id of threadIds) changed = this.byThread.delete(id) || changed;
    if (changed) this.emit();
  }

  refresh(): Promise<void> {
    return workflowApi.followUpsList().then(
      (l) => this.set(l ?? []),
      () => {},
    );
  }

  start() {
    if (this.started) return;
    this.started = true;
    void this.refresh();
    void workflowApi.onSnoozeChanged(() => void this.refresh()).catch(() => {});
    void workflowApi.onSnoozeReturned(() => void this.refresh()).catch(() => {});
  }
}

export const remindStore = new RemindStore();

/** Re-render on reminder changes; returns the store's version. */
export function useReminders(): number {
  return useSyncExternalStore(remindStore.subscribe, () => remindStore.version, () => remindStore.version);
}
