// CMP-7 crash recovery. Every draft open in a composer is remembered (per browser
// profile / webview) until the composer closes, sends or discards it. A crash or quit
// leaves it listed, so the next launch offers to reopen it.

import type { DraftAttachment, DraftState } from "./api-compose";

const KEY = "pg.openDrafts";

function read(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function write(ids: string[]) {
  try {
    if (ids.length) localStorage.setItem(KEY, JSON.stringify(ids));
    else localStorage.removeItem(KEY);
  } catch {
    /* storage unavailable: recovery is best-effort */
  }
}

export function markDraftOpen(draftId: string) {
  const ids = read();
  if (!ids.includes(draftId)) write([...ids, draftId]);
}

export function markDraftClosed(draftId: string) {
  write(read().filter((x) => x !== draftId));
}

/** Drafts that were open when the app last stopped, still in the cache and not being sent.
 *  The list is cleared: each is offered once. */
export function takeRecoverable(cached: DraftState[]): DraftState[] {
  const ids = read();
  write([]);
  if (!ids.length) return [];
  return cached.filter((d) => ids.includes(d.draftId) && !d.outboxId);
}

/** A pasted image the backend turned into an inline (cid:) part. */
export const isInlinePart = (a: Pick<DraftAttachment, "contentId">) => !!a.contentId && a.contentId.endsWith("@peregrine.inline");
