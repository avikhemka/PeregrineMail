// Scheduled-send actions shared by the Scheduled view and the late prompt.

import { api, type DraftState } from "../../lib/api";
import { showToast } from "../../app/toasts";
import { workflowApi } from "../snooze/api";

const errText = (e: unknown) =>
  e && typeof e === "object" && "message" in e ? String((e as { message: unknown }).message) : String(e);

/** Take the send back to a draft and open it in the composer. SND-3: the draft carries the
 *  time it was scheduled for (`scheduledFor`), so sending it again keeps that time. */
export async function editSend(outboxId: string, reopen: (d: DraftState) => void): Promise<boolean> {
  try {
    reopen(await api.sendUndo(outboxId));
    return true;
  } catch (e) {
    showToast({ tone: "danger", text: "Couldn’t open it for editing", detail: errText(e) });
    return false;
  }
}

export async function rescheduleSend(outboxId: string, at: Date, label: string): Promise<boolean> {
  try {
    await workflowApi.outboxReschedule(outboxId, Math.floor(at.getTime() / 1000));
    showToast({ text: `Scheduled for ${label}`, ttl: 2500 });
    return true;
  } catch (e) {
    showToast({ tone: "danger", text: "Couldn’t reschedule", detail: errText(e) });
    return false;
  }
}

export async function sendNow(outboxId: string): Promise<boolean> {
  try {
    await workflowApi.outboxSendNow(outboxId);
    showToast({ text: "Sending now", ttl: 2000 });
    return true;
  } catch (e) {
    showToast({ tone: "danger", text: "Couldn’t send it now", detail: errText(e) });
    return false;
  }
}

/** A cancelled send is an ordinary draft again: no schedule or follow-up comes with it. */
export function plainDraft(d: DraftState): DraftState {
  const { scheduledFor: _s, followUpDays: _f, ...rest } = d;
  return rest;
}

/** Cancel the send; the message stays in Drafts. */
export async function cancelSend(outboxId: string, reopen: (d: DraftState) => void): Promise<boolean> {
  try {
    const d = plainDraft(await api.sendUndo(outboxId));
    showToast({ text: "Send cancelled — it’s in Drafts", action: { label: "Open", run: () => reopen(d) }, ttl: 5000 });
    return true;
  } catch (e) {
    showToast({ tone: "danger", text: "Couldn’t cancel the send", detail: errText(e) });
    return false;
  }
}

/** Retry a failed / unknown send. `confirmDuplicate`: the user accepted the duplicate
 *  warning (required by the backend for unknown / partially failed sends). */
export async function retrySend(outboxId: string, confirmDuplicate = false): Promise<boolean> {
  try {
    await api.outboxRetry(outboxId, confirmDuplicate);
    showToast({ text: "Trying again", ttl: 2000 });
    return true;
  } catch (e) {
    showToast({ tone: "danger", text: "Couldn’t retry", detail: errText(e) });
    return false;
  }
}
