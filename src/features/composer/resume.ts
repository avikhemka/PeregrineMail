// CMP-7: reopen a saved draft in the composer — from a draft message in a thread, a row in
// Drafts, or a draft that was open when the app crashed or quit.

import { api } from "../../lib/api";
import { showToast } from "../../app/toasts";
import { composeApi, errText, type DraftState } from "./api-compose";
import { takeRecoverable } from "./recovery";

/** The draft behind an engine draft message, ready to reopen (null: refused, toast shown). */
export async function resumeDraftMessage(messageId: string): Promise<DraftState | null> {
  try {
    const d = await api.draftResume(messageId);
    if (d.outboxId) {
      showToast({ text: "This draft is on its way", detail: "It’s in Scheduled (G O): edit or cancel it there.", ttl: 3500 });
      return null;
    }
    return d;
  } catch (e) {
    showToast({ tone: "danger", text: "Couldn’t open the draft", detail: errText(e) });
    return null;
  }
}

/** The newest draft message of a thread (Drafts view). `undefined`: the thread has none. */
export async function resumeDraftInThread(threadId: string): Promise<DraftState | null | undefined> {
  let messageId: string | undefined;
  try {
    const t = await api.threadGet(threadId);
    messageId = [...t.messages].reverse().find((m) => m.draft)?.id;
  } catch {
    return undefined;
  }
  return messageId ? resumeDraftMessage(messageId) : undefined;
}

/** At launch: drafts that were open in a composer when the app stopped (crash, quit). */
export async function offerRecoveredDrafts(open: (d: DraftState) => void): Promise<void> {
  let list: DraftState[];
  try {
    list = takeRecoverable(await composeApi.draftsList());
  } catch {
    return;
  }
  if (!list.length) return;
  const [first] = list;
  const name = first.subject.trim() ? `“${first.subject.trim().slice(0, 48)}”` : "an untitled draft";
  showToast({
    text: list.length === 1 ? `Recovered ${name}` : `Recovered ${list.length} drafts`,
    detail: list.length === 1 ? "It was open when Peregrine last closed." : "They were open when Peregrine last closed. The others are in Drafts.",
    action: { label: "Open", run: () => open(first) },
    ttl: null,
  });
}
