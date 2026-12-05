// Think later actions (docs/focus-mode.md §5): optimistic through `thinkLaterStore` (the rows
// leave the inbox views in the keypress), then the bridge call; Z undoes the newest one.

import type { ThreadRow } from "../../lib/api";
import { showToast } from "../../app/toasts";
import { keymap, displayKeys } from "../../lib/keys";
import { focusApi } from "./api";
import { thinkLaterStore, type ThinkLaterChange } from "./thinkLaterStore";

const errText = (e: unknown) => (e && typeof e === "object" && "message" in e ? String((e as { message: unknown }).message) : String(e));

const n = (k: number) => (k === 1 ? "" : ` ${k.toLocaleString()}`);

/** Park `rows` (or set / change their time). `label`: the time as the picker said it.
 *  `onSetTime`: the toast's "Set a time" (opens the picker for these rows). */
export async function parkThreads(
  rows: Pick<ThreadRow, "id" | "accountId" | "unread">[],
  resurfaceAt: Date | null,
  label?: string,
  onSetTime?: () => void,
): Promise<boolean> {
  if (!rows.length) return false;
  const at = resurfaceAt ? Math.floor(resurfaceAt.getTime() / 1000) : null;
  const change = thinkLaterStore.park(rows, at);
  const until = keymap.keysFor("thinkLater.until")[0];
  showToast({
    key: "undo",
    text: at ? `Think later${n(rows.length)} · back ${label ?? "then"}` : `Think later${n(rows.length)}`,
    keys: ["Z"],
    keysLabel: "to undo",
    action:
      at || !onSetTime
        ? { label: "Undo", run: () => void keymap.run("triage.undo") }
        : { label: until ? `Set a time ${displayKeys(until).join("")}` : "Set a time", run: onSetTime },
  });
  try {
    change.pending = focusApi.thinkLaterSet(
      rows.map((r) => ({ accountId: r.accountId, threadId: r.id })),
      at,
    );
    await change.pending;
    return true;
  } catch (e) {
    thinkLaterStore.restore(change);
    showToast({ key: "undo", tone: "danger", text: "Couldn’t put it on Think later — put back", detail: errText(e) });
    return false;
  }
}

/** Take `ids` off the pile: back in the Inbox. */
export async function unparkThreads(ids: string[]): Promise<boolean> {
  if (!ids.length) return false;
  const change = thinkLaterStore.unpark(ids);
  showToast({ key: "undo", text: ids.length === 1 ? "Back in your Inbox" : `${ids.length.toLocaleString()} back in your Inbox`, keys: ["Z"], keysLabel: "to undo", action: { label: "Undo", run: () => void keymap.run("triage.undo") } });
  try {
    change.pending = focusApi.thinkLaterRemove(ids);
    await change.pending;
    return true;
  } catch (e) {
    thinkLaterStore.restore(change);
    showToast({ key: "undo", tone: "danger", text: "Couldn’t take it off Think later", detail: errText(e) });
    return false;
  }
}

/** When the newest Think later change happened (ms; 0 = none), for choosing what Z undoes. */
export const lastThinkLaterAt = (): number => thinkLaterStore.last?.at ?? 0;

/** Z: put the pile back as it was before the newest change. Returns the conversations it
 *  touched (focus goes back to them), or null when there was nothing to undo. */
export function undoThinkLater(): string[] | null {
  const change: ThinkLaterChange | null = thinkLaterStore.last;
  if (!change) return null;
  thinkLaterStore.restore(change);
  const ids = [...change.before.keys()];
  showToast({ key: "undo", text: change.kind === "park" ? "Undone: off Think later" : "Undone: back on Think later", ttl: 2500 });
  // The backend gets the entries as they were, verbatim (a conversation that had come back is
  // back again), once the change's own call is done (never overtaken by it).
  const entries = [...change.before.values()].filter((e): e is NonNullable<typeof e> => !!e);
  void (change.pending ?? Promise.resolve())
    .catch(() => {})
    .then(() => focusApi.thinkLaterRestore(ids, entries))
    .then(
    () => thinkLaterStore.refresh(),
    (e) => {
      showToast({ key: "undo", tone: "danger", text: "Couldn’t undo Think later", detail: errText(e) });
      void thinkLaterStore.refresh();
    },
  );
  return ids;
}
