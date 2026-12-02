// Q3: what a `mail:changed` event can change, from its model classes (docs/engine-protocol.md
// §5, modelClass values). The engine re-saves the Thread row whenever list membership, order,
// unread/starred or the snippet change (`Thread::afterSave` rewrites ThreadCategory and
// ThreadCounts), so an event without `Thread` cannot move a row, a split or a badge:
//   - Message / MessageBody / File alone: a body or attachment fetched (need-bodies, open).
//     The row's snippet comes from its newest message and can first appear with the body, so
//     a list holding one of the event's threads refreshes ("touched"); other lists, splits
//     and the sidebar do not;
//   - Task alone: task progress (the overlay reads it, not the lists);
//   - Folder alone: mostly `localStatus` sync progress (a rename or a new folder is also a
//     Folder change, so the sidebar still refetches, throttled);
//   - Label alone: a label renamed or added (sidebar only);
//   - contacts, calendars, Process* pseudo-classes: nothing the lists show.
// Anything else, and an event with no classes, refreshes everything.

import type { MailChangedEvent } from "../../lib/api";

export interface ChangeScope {
  /** Thread lists (and the per-view page cache) must refresh: "all", only lists holding one
   *  of the event's threads ("touched"), or none. */
  list: "all" | "touched" | false;
  /** Split names and counts must refresh. */
  splits: boolean;
  /** The sidebar's mailboxes and counts: "now", "lazy" (throttled: folder status), or no. */
  mailboxes: "now" | "lazy" | false;
}

const BODY = new Set(["Message", "MessageBody", "File"]);
const NOTHING = new Set(["Task", "Contact", "ContactBook", "ContactGroup", "Calendar", "Event"]);

export const EVERYTHING: ChangeScope = { list: "all", splits: true, mailboxes: "now" };

export function changeScope(ev: Pick<MailChangedEvent, "classes">): ChangeScope {
  const classes = ev.classes ?? [];
  if (classes.length === 0) return EVERYTHING;
  let mailboxes: ChangeScope["mailboxes"] = false;
  let list: ChangeScope["list"] = false;
  for (const c of classes) {
    if (c === "Thread") return EVERYTHING;
    if (BODY.has(c)) {
      list = "touched";
      continue;
    }
    if (NOTHING.has(c) || c.startsWith("Process")) continue;
    if (c === "Folder") {
      if (mailboxes === false) mailboxes = "lazy";
      continue;
    }
    if (c === "Label") {
      mailboxes = "now";
      continue;
    }
    return EVERYTHING; // unknown class: be safe
  }
  return { list, splits: false, mailboxes };
}
