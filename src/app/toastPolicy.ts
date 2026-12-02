// P4 toast diet: which triage actions say nothing.
//
// E (done/archive), S (star) and U (unread) are the routine keys: the row leaving the list or
// changing its star/weight in the same frame is the feedback, and a toast after each one
// covers the lower rows you are about to work through. Z still undoes them, and a failure
// still raises its danger toast (and is listed by the sync indicator, with Undo/Retry).
// Everything else keeps its undo toast: Trash, Spam, Move/labels and Mute change more than
// the eye can confirm, and a select-all (bulk) action reaches rows that are not on screen.

import type { Action } from "../lib/overlay";

const ROUTINE = new Set<Action["kind"]>(["archive", "star", "unread"]);

export function quietAction(action: Pick<Action, "kind" | "bulk">, opts: { text?: string } = {}): boolean {
  return ROUTINE.has(action.kind) && !action.bulk && opts.text === undefined;
}
