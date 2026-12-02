// Snooze actions (SNZ-1/3/6): optimistic removal through `snoozeStore`, the
// bridge call, toasts and Z undo.

import type { ThreadRow } from "../../lib/api";
import { showToast } from "../../app/toasts";
import { workflowApi, type SnoozeItem } from "./api";
import { snoozedText, toUnix } from "./model";
import { snoozeStore } from "./store";
import { syncStore } from "../sync/store";

const errText = (e: unknown) =>
  e && typeof e === "object" && "message" in e ? String((e as { message: unknown }).message) : String(e);

/** Snooze conversations until `at`. The rows leave the list in this task; the bridge call follows. */
export async function snoozeThreads(rows: Pick<ThreadRow, "id" | "accountId">[], at: Date, label: string): Promise<boolean> {
  if (!rows.length) return false;
  const ids = rows.map((r) => r.id);
  const until = toUnix(at);
  snoozeStore.hide(ids);
  snoozeStore.remember({ threadIds: ids, until, at: Date.now() });
  showToast({
    key: "undo",
    text: snoozedText(ids.length, label),
    keys: ["Z"],
    keysLabel: "to undo",
    action: { label: "Undo", run: () => void undoLastSnooze() },
  });
  try {
    await syncStore.track(
      workflowApi.snoozeSet(rows.map((r) => ({ accountId: r.accountId, threadId: r.id })), until),
      `Snoozing ${ids.length === 1 ? "1 conversation" : `${ids.length.toLocaleString("en-US")} conversations`}`,
      [...new Set(rows.map((r) => r.accountId))],
    );
    return true;
  } catch (e) {
    snoozeStore.unhide(ids);
    if (snoozeStore.last?.threadIds === ids) snoozeStore.last = null;
    showToast({ key: "undo", tone: "danger", text: "Couldn’t snooze — put back", detail: errText(e) });
    return false;
  }
}

/** Z after a snooze: cancel it and put the rows back. */
export async function undoLastSnooze(): Promise<boolean> {
  const last = snoozeStore.last;
  if (!last) return false;
  snoozeStore.last = null;
  snoozeStore.unhide(last.threadIds);
  showToast({ key: "undo", text: last.threadIds.length === 1 ? "Unsnoozed" : `Unsnoozed ${last.threadIds.length}`, ttl: 2500 });
  try {
    await workflowApi.snoozeCancel(last.threadIds);
  } catch (e) {
    showToast({ key: "undo", tone: "danger", text: "Couldn’t undo the snooze", detail: errText(e) });
  }
  return true;
}

/** When the newest snooze happened (ms), for choosing what Z undoes. */
export const lastSnoozeAt = () => snoozeStore.last?.at ?? 0;

/** Snoozed view: H on an item. */
export async function editSnooze(items: SnoozeItem[], at: Date, label: string): Promise<void> {
  const until = toUnix(at);
  try {
    await Promise.all(items.map((s) => workflowApi.snoozeEdit(s.id, until)));
    showToast({ text: items.length === 1 ? `Snoozed until ${label}` : `${items.length} snoozed until ${label}`, ttl: 2500 });
  } catch (e) {
    showToast({ tone: "danger", text: "Couldn’t change the snooze", detail: errText(e) });
  }
}

/** Snoozed view: Backspace — the conversations go back to the inbox now. */
export async function cancelSnoozes(items: SnoozeItem[]): Promise<void> {
  const ids = items.map((s) => s.threadId);
  try {
    await workflowApi.snoozeCancel(ids);
    snoozeStore.unhide(ids);
    showToast({ text: ids.length === 1 ? "Back in your Inbox" : `${ids.length} back in your Inbox`, ttl: 2500 });
  } catch (e) {
    showToast({ tone: "danger", text: "Couldn’t unsnooze", detail: errText(e) });
  }
}

let started: Promise<() => void> | null = null;

/** Listen for returns once per app (SNZ-3). */
export function startSnoozeEvents(): void {
  if (!started) {
    void workflowApi
      .snoozeReturnedList()
      .then((items) => items.length && snoozeStore.markReturned(items.map((i) => i.threadId)))
      .catch(() => {});
  }
  started ??= workflowApi
    .onSnoozeReturned((e) => {
      if (e.threadIds?.length) snoozeStore.markReturned(e.threadIds);
    })
    .catch(() => () => {});
}

/** The user saw a returned thread (opened or acted on it): drop the badge here and in the backend. */
export function clearReturnedBadge(threadIds: string[]): void {
  const ids = threadIds.filter((id) => snoozeStore.isReturned(id));
  if (!ids.length) return;
  for (const id of ids) snoozeStore.clearReturned(id);
  void workflowApi.snoozeReturnedClear(ids).catch(() => {});
}
