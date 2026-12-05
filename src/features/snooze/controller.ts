// Remind me (docs/remind-me.md): the one action behind H, the Reminders view and the
// conversation chip. Optimistic first (rows in an inbox view leave it through `snoozeStore`,
// the bell shows through `remindStore`), then the bridge call, toasts and Z undo. The backend
// picks the mechanism (a snooze for a conversation in an inbox, a follow-up for the rest).

import type { ThreadRow } from "../../lib/api";
import { showToast } from "../../app/toasts";
import { workflowApi, type ReminderItem, type ReturnedItem } from "./api";
import type { ThinkLaterEntry } from "../focus/api";
import { reminderRemovedText, reminderSetText, toUnix } from "./model";
import { remindStore } from "./remindStore";
import { remindWhen } from "./remind";
import { snoozeStore, type ReturnedWhy } from "./store";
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

/** What `remind_restore` needs to put things back (null: the call failed, nothing to undo). */
interface Restore {
  previous: ReminderItem[];
  unpiled?: ThinkLaterEntry[];
  returned?: ReturnedItem[];
}

/** The newest reminder change (set, change, remove), for Z. */
interface LastRemind {
  kind: "set" | "edit" | "remove";
  threadIds: string[];
  at: number;
  /** Settles with what to restore (null: it failed, nothing to undo). */
  result: Promise<Restore | null>;
  /** The reminders shown before (optimistic rows put back on Z at once). */
  before: ReminderItem[];
  /** Rows that left the list (back on Z). */
  hidden: string[];
  /** Rows that came back to the inbox (Remove on one that was away): they leave again on Z. */
  rehide: string[];
  /** "Reminder" / "New reply" markers the change cleared (back on Z). */
  marks: (ReturnedWhy & { threadId: string })[];
  /** Z already took it back. */
  undone?: boolean;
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

const undoToast = (text: string) =>
  showToast({ key: "undo", text, keys: ["Z"], keysLabel: "to undo", action: { label: "Undo", run: () => void undoLastRemind() } });

/** H + a time on these conversations. The rows leave an inbox view (or get the bell) in this
 *  task; the bridge call follows. */
export async function remindThreads(rows: Target[], at: Date, ifNoReply: boolean, opts: RemindOptions): Promise<boolean> {
  if (!rows.length) return false;
  const ids = rows.map((r) => r.id);
  const due = toUnix(at);
  const before = ids.map((id) => remindStore.get(id)).filter((f): f is ReminderItem => !!f);
  const prevById = new Map(before.map((f) => [f.threadId, f]));
  // The backend clears their "Reminder" / "New reply" markers: so does the list (Z puts them back).
  const marks = ids.flatMap((id) => {
    const w = snoozeStore.returnedWhy(id);
    return w ? [{ ...w, threadId: id }] : [];
  });
  for (const m of marks) snoozeStore.clearReturned(m.threadId);
  if (opts.leave) snoozeStore.hide(ids);
  remindStore.put(rows.map((r) => optimistic(r, due, ifNoReply, prevById.get(r.id))));
  let settle!: (r: Restore | null) => void;
  const rec: LastRemind = {
    kind: "set",
    threadIds: ids,
    at: Date.now(),
    result: new Promise((res) => (settle = res)),
    before,
    hidden: opts.leave ? ids : [],
    rehide: [],
    marks,
  };
  last = rec;
  snoozeStore.remember({ threadIds: ids, until: due, at: rec.at });
  undoToast(reminderSetText(ids.length, remindWhen(due), ifNoReply, opts.offPile));
  try {
    const r = await syncStore.track(
      workflowApi.remindSet(rows.map((t) => ({ accountId: t.accountId, threadId: t.id })), due, ifNoReply),
      ids.length === 1 ? "Setting a reminder" : `Setting ${ids.length.toLocaleString("en-US")} reminders`,
      [...new Set(rows.map((t) => t.accountId))],
    );
    settle(r ? { previous: r.replaced, unpiled: r.unpiled, returned: r.returned } : { previous: [] });
    if (r) {
      // Whatever happened since (another H, an undo), these rows' own outcome applies: nothing
      // moved for "watch" ones (outside every inbox, or no Snoozed folder), so they are back in
      // the list, with the bell. An undo already put them back (and dropped the bell).
      if (!rec.undone) {
        // A newer H on the same conversation keeps its own (optimistic) row.
        remindStore.put(r.reminders.filter((x) => remindStore.get(x.threadId)?.due === due));
        const stay = r.reminders.filter((x) => x.kind === "watch").map((x) => x.threadId);
        if (opts.leave && stay.length) snoozeStore.unhide(stay);
      }
    }
    return true;
  } catch (e) {
    settle(null);
    snoozeStore.unhide(ids);
    remindStore.drop(ids);
    if (before.length) remindStore.put(before);
    if (marks.length) snoozeStore.markReturned(marks.map((m) => m.threadId), Date.now(), marks);
    if (snoozeStore.last?.threadIds === ids) snoozeStore.last = null;
    if (last === rec) last = null;
    showToast({ key: "undo", tone: "danger", text: "Couldn’t set the reminder — put back", detail: errText(e) });
    return false;
  }
}

/** Z after Remind me, a changed time or a Remove: the reminders go back exactly as they were
 *  (what a new one replaced, the Think later pile, the "Reminder" markers). The rows come back
 *  at once; the backend follows. */
export async function undoLastRemind(): Promise<boolean> {
  const rec = last;
  if (!rec) return false;
  last = null;
  rec.undone = true;
  if (rec.kind === "set") snoozeStore.last = null;
  snoozeStore.unhide(rec.hidden);
  if (rec.rehide.length) snoozeStore.hide(rec.rehide);
  remindStore.drop(rec.threadIds);
  if (rec.before.length) remindStore.put(rec.before);
  if (rec.marks.length) snoozeStore.markReturned(rec.marks.map((m) => m.threadId), Date.now(), rec.marks);
  const n = rec.threadIds.length;
  showToast({
    key: "undo",
    text: rec.kind === "set" ? reminderRemovedText(n) : n === 1 ? "Reminder put back" : `${n.toLocaleString("en-US")} reminders put back`,
    ttl: 2500,
  });
  try {
    const r = await rec.result;
    if (!r) return true;
    await workflowApi.remindRestore(rec.threadIds, r.previous, r.unpiled ?? [], r.returned ?? []);
    void remindStore.refresh();
  } catch (e) {
    showToast({ key: "undo", tone: "danger", text: "Couldn’t undo the reminder", detail: errText(e) });
  }
  return true;
}

/** When the newest reminder change happened (ms), for choosing what Z undoes. */
export const lastRemindAt = () => (last ? last.at : 0);

/** New time or mode for one conversation's reminder (H in Reminders, H on a conversation that
 *  has one); it keeps its kind (one that is away stays away, one in the Inbox stays there). Z
 *  puts the old time back. */
export async function editReminder(item: ReminderItem, at: Date, ifNoReply: boolean): Promise<boolean> {
  const due = toUnix(at);
  remindStore.put({ ...item, due, ifNoReply });
  let settle!: (r: Restore | null) => void;
  const rec: LastRemind = {
    kind: "edit",
    threadIds: [item.threadId],
    at: Date.now(),
    result: new Promise((res) => (settle = res)),
    before: [item],
    hidden: [],
    rehide: [],
    marks: [],
  };
  last = rec;
  undoToast(reminderSetText(1, remindWhen(due), ifNoReply));
  try {
    const r = await workflowApi.remindEdit(item.threadId, due, ifNoReply);
    settle({ previous: [item] });
    if (r && !rec.undone) remindStore.put({ ...item, ...r, snippet: item.snippet });
    return true;
  } catch (e) {
    settle(null);
    if (last === rec) last = null;
    remindStore.put(item);
    showToast({ key: "undo", tone: "danger", text: "Couldn’t change the reminder", detail: errText(e) });
    return false;
  }
}

/** Remove (⌫ in Reminders, Remove in the picker): every reminder of these conversations ends;
 *  one that was out of the inbox comes back to it now. Z puts them back. */
export async function removeReminders(threadIds: string[]): Promise<boolean> {
  if (!threadIds.length) return false;
  const prev = threadIds.map((id) => remindStore.get(id)).filter((f): f is ReminderItem => !!f);
  const away = prev.filter((f) => f.kind === "away").map((f) => f.threadId);
  remindStore.drop(threadIds);
  snoozeStore.unhide(threadIds);
  let settle!: (r: Restore | null) => void;
  const rec: LastRemind = {
    kind: "remove",
    threadIds,
    at: Date.now(),
    result: new Promise((res) => (settle = res)),
    before: prev,
    hidden: [],
    rehide: away,
    marks: [],
  };
  last = rec;
  undoToast(reminderRemovedText(threadIds.length, away.length > 0));
  try {
    const removed = await workflowApi.remindCancel(threadIds);
    settle({ previous: removed?.length ? removed : prev });
    return true;
  } catch (e) {
    settle(null);
    if (last === rec) last = null;
    remindStore.put(prev);
    showToast({ key: "undo", tone: "danger", text: "Couldn’t remove the reminder", detail: errText(e) });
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
