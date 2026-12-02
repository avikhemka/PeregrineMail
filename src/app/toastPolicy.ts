// P4 toast diet: which triage actions say nothing.
//
// E (done/archive), S (star) and U (unread) are the routine keys: the row leaving the list or
// changing its star/weight in the same frame is the feedback, and a toast after each one
// covers the lower rows you are about to work through. Z still undoes them, and a failure
// still raises its danger toast (and is listed by the sync indicator, with Undo/Retry).
// Everything else keeps its undo toast: Trash, Spam, Move/labels and Mute change more than
// the eye can confirm, and a select-all (bulk) action reaches rows that are not on screen.
//
// Quiet only when the screen shows it: E in a view the row stays in (All Mail, Starred, Sent,
// search results...) changes nothing visible, so it keeps its "Marked done · Z" toast; and
// undoing a quiet action is quiet only when the restored row is on screen again.

import type { Action } from "../lib/overlay";

const ROUTINE = new Set<Action["kind"]>(["archive", "star", "unread"]);

export function quietAction(
  action: Pick<Action, "kind" | "bulk">,
  opts: { text?: string; /** Rows the action took off the list (archive is quiet only when > 0). */ removed?: number } = {},
): boolean {
  if (!ROUTINE.has(action.kind) || action.bulk || opts.text !== undefined) return false;
  if (action.kind === "archive" && opts.removed !== undefined && opts.removed <= 0) return false;
  return true;
}

/** Undo of `action` says nothing only when the action itself was quiet and the restored row is
 *  on screen again (in the list under the cursor, or the open conversation). Otherwise Z would
 *  appear to do nothing, and a second Z would undo an older action. */
export function quietUndo(opts: { wasQuiet: boolean; restoredShown: boolean }): boolean {
  return opts.wasQuiet && opts.restoredShown;
}
