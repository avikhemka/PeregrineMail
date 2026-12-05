// Remind me (docs/remind-me.md): the one action behind H, the Reminders view and the
// conversation chip. Optimistic first (rows in an inbox view leave it through `snoozeStore`,
// the bell shows through `remindStore`), then the bridge call, toasts and Z undo. The backend
// picks the mechanism (a snooze for a conversation in an inbox, a follow-up for the rest).

import type { ThreadRow } from "../../lib/api";
import { showToast } from "../../app/toasts";
import { workflowApi, type ReminderItem, type RemindSetResult } from "./api";
import { reminderRemovedText, reminderSetText, toUnix } from "./model";
import { remindStore } from "./remindStore";
import { shortWhen } from "./remind";
import { snoozeStore } from "./store";
import { syncStore } from "../sync/store";

const errText = (e: unknown) =>
  e && typeof e === "object" && "message" in e ? String((e as { message: unknown }).message) : String(e);

type Target = Pick<ThreadRow, "id" | "accountId"> & Partial<Pick<ThreadRow, "subject" | "participants" | "snippet">>;

export interface RemindOptions {
  /** The rows are in an inbox view (Inbox, a split, Think later, focus over one): they leave it now. */
  leave: boolean;
  /** Some were on the Think later pile (the toast says they left it). */
  offPile?: boolean;
}

/** The newest Remind me, for Z (`snoozeStore.last` keeps when; this keeps what it replaced). */
interface LastRemind {
  threadIds: string[];
  at: number;
  /** Settles with what the call replaced (null: it failed, nothing to undo). */
  result: Promise<RemindSetResult | null>;
  /** The reminders shown before (optimistic rows put back on Z at once). */
  before: ReminderItem[];
  /** Rows that left the list. */
  hidden: string[];
}
let last: LastRemind | null = null;

const optimistic = (r: Target, due: number, ifNoReply: boolean, prev: ReminderItem | undefined): ReminderItem => ({
  kind: prev?.kind ?? "watch",
  id: prev?.id ?? `tmp-${r.id}`,
  accountId: r.accountId,
  threadId: r.id,
  due,
  ifNoReply,
  createdAt: Math.floor(Date.now() / 1000),
  subject: r.subject ?? prev?.subject,
  participants: r.participants ?? prev?.participants,
  snippet: r.snippet ?? prev?.snippet,
});

/** H + a time on these conversations. The rows leave an inbox view (or get the bell) in this
 *  task; the bridge call follows. */
export async function remindThreads(rows: Target[], at: Date, ifNoReply: boolean, opts: RemindOptions): Promise<boolean> {
  if (!rows.length) return false;
  const ids = rows.map((r) => r.id);
  const due = toUnix(at);
  const before = ids.map((id) => remindStore.get(id)).filter((f): f is ReminderItem => !!f);
  const prevById = new Map(before.map((f) => [f.threadId, f]));
  if (opts.leave) snoozeStore.hide(ids);
  remindStore.put(rows.map((r) => optimistic(r, due, ifNoReply, prevById.get(r.id))));
  let settle!: (r: RemindSetResult | null) => void;
  const rec: LastRemind = { threadIds: ids, at: Date.now(), result: new Promise((res) => (settle = res)), before, hidden: opts.leave ? ids : [] };
  last = rec;
  snoozeStore.remember({ threadIds: ids, until: due, at: rec.at });
  showToast({
    key: "undo",
    text: reminderSetText(ids.length, shortWhen(due), ifNoReply, opts.offPile),
    keys: ["Z"],
    keysLabel: "to undo",
    action: { label: "Undo", run: () => void undoLastRemind() },
  });
  try {
    const r = await syncStore.track(
      workflowApi.remindSet(rows.map((t) => ({ accountId: t.accountId, threadId: t.id })), due, ifNoReply),
      ids.length === 1 ? "Setting a reminder" : `Setting ${ids.length.toLocaleString("en-US")} reminders`,
      [...new Set(rows.map((t) => t.accountId))],
    );
    settle(r ?? { reminders: [], replaced: [] });
    if (last === rec && r) {
      remindStore.put(r.reminders);
      // Nothing moved for these (outside every inbox, or no Snoozed folder): back in the list, with the bell.
      const stay = r.reminders.filter((x) => x.kind === "watch").map((x) => x.threadId);
      if (opts.leave && stay.length) snoozeStore.unhide(stay);
    }
    return true;
  } catch (e) {
    settle(null);
    snoozeStore.unhide(ids);
    remindStore.drop(ids);
    if (before.length) remindStore.put(before);
    if (snoozeStore.last?.threadIds === ids) snoozeStore.last = null;
    if (last === rec) last = null;
    showToast({ key: "undo", tone: "danger", text: "Couldn’t set the reminder — put back", detail: errText(e) });
    return false;
  }
}

/** Z after Remind me: what was set is cancelled and any reminder it replaced comes back
 *  exactly as it was. The rows come back at once. */
export async function undoLastRemind(): Promise<boolean> {
  const rec = last;
  if (!rec) return false;
  last = null;
  snoozeStore.last = null;
  snoozeStore.unhide(rec.hidden);
  remindStore.drop(rec.threadIds);
  if (rec.before.length) remindStore.put(rec.before);
  showToast({ key: "undo", text: reminderRemovedText(rec.threadIds.length), ttl: 2500 });
  try {
    const r = await rec.result;
    if (!r) return true;
    await workflowApi.remindRestore(rec.threadIds, r.replaced);
    void remindStore.refresh();
  } catch (e) {
    showToast({ key: "undo", tone: "danger", text: "Couldn’t undo the reminder", detail: errText(e) });
  }
  return true;
}

/** When the newest Remind me happened (ms), for choosing what Z undoes. */
export const lastRemindAt = () => (last ? last.at : 0);

/** New time (H in Reminders) or mode (Tab / ⌘⇧H on an existing reminder) for one
 *  conversation's reminder; it keeps its kind (one that is away stays away). */
export async function editReminder(item: ReminderItem, at: Date, ifNoReply: boolean, quiet = false): Promise<boolean> {
  const due = toUnix(at);
  remindStore.put({ ...item, due, ifNoReply });
  if (!quiet) showToast({ text: reminderSetText(1, shortWhen(due), ifNoReply), ttl: 2500 });
  try {
    const r = await workflowApi.remindEdit(item.threadId, due, ifNoReply);
    if (r) remindStore.put({ ...item, ...r, snippet: item.snippet });
    return true;
  } catch (e) {
    remindStore.put(item);
    showToast({ tone: "danger", text: "Couldn’t change the reminder", detail: errText(e) });
    return false;
  }
}

/** Remove (⌫ in Reminders, Remove in the picker): every reminder of these conversations ends;
 *  one that was out of the inbox comes back to it now. */
export async function removeReminders(threadIds: string[]): Promise<boolean> {
  if (!threadIds.length) return false;
  const prev = threadIds.map((id) => remindStore.get(id)).filter((f): f is ReminderItem => !!f);
  const back = prev.some((f) => f.kind === "away");
  remindStore.drop(threadIds);
  snoozeStore.unhide(threadIds);
  showToast({ text: reminderRemovedText(threadIds.length, back), ttl: 2500 });
  try {
    await workflowApi.remindCancel(threadIds);
    return true;
  } catch (e) {
    remindStore.put(prev);
    showToast({ tone: "danger", text: "Couldn’t remove the reminder", detail: errText(e) });
    return false;
  }
}

let started: Promise<() => void> | null = null;

/** Listen for returns once per app (SNZ-3). */
export function startSnoozeEvents(): void {
  if (!started) {
    void workflowApi
      .snoozeReturnedList()
      .then((items) => items.length && snoozeStore.markReturned(items.map((i) => i.threadId), Date.now(), items))
      .catch(() => {});
  }
  started ??= workflowApi
    .onSnoozeReturned((e) => {
      if (e.threadIds?.length) snoozeStore.markReturned(e.threadIds, Date.now(), e.items);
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
