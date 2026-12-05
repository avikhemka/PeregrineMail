// SND-1 undo send + CMP-8 send-and-mark-done, driven by `outbox:update`.
//
//   send(req)   → draftSend → toast "Sent · Z / Undo" at once (P4: no countdown, no
//                 "Sending…"; it stays exactly as long as the undo window, then goes)
//   Z / Undo    → sendUndo → the draft reopens in the composer (that is the confirmation)
//   held → queued/sending   (released) → nothing: release never navigates or marks done
//   sent        → nothing more to say · failed → reason + "Open draft" (a new toast if the
//                 "Sent" one has gone)
//
// CMP-8 mark done is applied by the Shell when the key is pressed (like E) and linked to the
// send here (`hooks.doneAction`): Undo inside the window takes back both, and a send that
// fails for good puts the conversation back in the inbox (`hooks.restoreDone`).

import { dismissToast, showToast, updateToast } from "../../app/toasts";
import { composeApi, errText, releaseAtMs, type DraftState, type OutboxUpdateEvent } from "./api-compose";
import type { SendRequest } from "./Composer";

export interface SendHooks {
  reopen: (d: DraftState) => void;
  /** CMP-8: the mark-done action applied when the send key was pressed (an opaque token the
   *  Shell compares with its newest triage action). Linked to this send for undo / failure. */
  doneAction?: object | null;
  /** Take the linked mark-done back: undo it (or move the conversation back to the inbox).
   *  `reopen`: the user undid the send, so the conversation opens again; false on a failure
   *  (the view never moves under the user). */
  restoreDone?: (o: { reopen: boolean }) => void;
}

interface Live {
  outboxId: string;
  draft: DraftState;
  toast: number;
  state: string;
  released: boolean;
  /** CMP-8: the linked mark-done (null once taken back, or none). */
  doneAction: object | null;
  hooks: SendHooks;
  at: number;
  /** End of the undo window (ms); null for a scheduled send (never undone by Z). */
  undoUntil: number | null;
  /** The toast is the undo-window "Sent · Undo" one (it goes on release). False with an undo
   *  window of 0: then "Sent" keeps its own short ttl instead of flashing away on `queued`. */
  undoToast: boolean;
  /** R9: the toast says "Sending… trying again" (an automatic retry is pending). */
  retrying?: boolean;
}

const live = new Map<string, Live>();
const early = new Map<string, OutboxUpdateEvent>();
let listening: Promise<() => void> | null = null;

function ensureListening() {
  listening ??= composeApi.onOutboxUpdate((e) => {
    const l = live.get(e.outboxId);
    if (!l) {
      early.set(e.outboxId, e); // can beat draftSend's reply
      return;
    }
    apply(l, e);
  });
}

/** Update the send's toast, or raise a new one when it has gone (it lives only for the undo
 *  window, but a failure can come later). */
function say(l: Live, spec: Parameters<typeof updateToast>[1]) {
  if (updateToast(l.toast, spec) === false) l.toast = showToast({ text: "", ...spec });
}

function apply(l: Live, e: OutboxUpdateEvent) {
  l.state = e.state;
  switch (e.state) {
    case "held":
    case "scheduled":
      return;
    case "queued":
    case "sending":
    case "confirm-pending":
      // Out of the undo window: the "Sent" toast has said all there is (failures still speak).
      release(l);
      if (l.retrying) {
        // The retry is handed over (queued / sending): still "Sending…" until it is out.
        if (e.state !== "confirm-pending") return;
        l.retrying = false;
        say(l, { text: "Sent", detail: undefined, ttl: 3000 });
      } else if (l.undoToast) dismissToast(l.toast);
      return;
    case "sent":
      release(l);
      if (l.retrying) say(l, { text: "Sent", detail: undefined, ttl: 3000 });
      else if (l.undoToast) dismissToast(l.toast);
      live.delete(l.outboxId);
      return;
    case "failed":
    case "unknown":
      // R9: certain non-delivery, retried automatically: keep tracking the send.
      if (e.state === "failed" && e.autoRetryAt) {
        l.retrying = true;
        say(l, { text: "Sending…", detail: "The mail engine wasn’t ready. Trying again.", keys: undefined, keysLabel: undefined, action: undefined, ttl: null });
        return;
      }
      {
        // The conversation was marked done on the keypress: it needs the user now, so it goes
        // back to the inbox (quietly: the view never moves).
        const back = takeDone(l, false);
        const why = e.error ?? (e.state === "unknown" ? "It didn’t show up in Sent. Check before sending again." : undefined);
        say(l, {
          tone: "danger",
          text: e.state === "failed" ? "Couldn’t send your message" : "Not sure your message was sent",
          detail: back ? [why, "The conversation is back in your inbox."].filter(Boolean).join(" ") : why,
        keys: undefined,
        keysLabel: undefined,
          // send_undo also takes a failed/unknown row back to an editable draft.
          action: { label: "Open draft", run: () => void reopenFailed(l) },
          ttl: null,
        });
      }
      shown.add(l.outboxId);
      live.delete(l.outboxId);
      return;
    case "cancelled":
      live.delete(l.outboxId);
      return;
  }
}

/** Outbox ids whose outcome a composer toast is showing (the app-level watcher skips them). */
export function ownsOutbox(outboxId: string): boolean {
  return live.has(outboxId) || shown.has(outboxId);
}
/** failed / unknown rows whose toast this controller raised (until the toast is acted on). */
const shown = new Set<string>();

async function reopenFailed(l: Live) {
  dismissToast(l.toast);
  try {
    l.hooks.reopen(await composeApi.sendUndo(l.outboxId));
  } catch {
    l.hooks.reopen(l.draft);
  }
}

function release(l: Live) {
  l.released = true;
}

/** Take back the send's linked mark-done, once. True when there was one. */
function takeDone(l: Pick<Live, "doneAction" | "hooks">, reopen: boolean): boolean {
  if (!l.doneAction) return false;
  l.doneAction = null;
  l.hooks.restoreDone?.({ reopen });
  return true;
}

/** `undoWindowSec` undefined = the backend's undoSendSeconds setting (default 10). */
export async function sendDraft(req: SendRequest, hooks: SendHooks, undoWindowSec?: number): Promise<void> {
  ensureListening();
  // P4: "Sent" on the keypress (the undo window is local; failures raise their own toast).
  // The Undo button arrives with the outbox id a few ms later; Z works from then on too.
  const toast = showToast({ text: req.sendAt ? "Scheduling…" : "Sent", ttl: null });
  let draft: DraftState | null = null;
  try {
    draft = await req.prepare();
    const res = await composeApi.draftSend(draft.draftId, {
      // The final edits go with the send (applied atomically by the backend): a failed last
      // autosave can never send stale content or the wrong From.
      ...(req.patch ? { patch: req.patch } : {}),
      undoWindowSec,
      // M4: send later (SND-2) and "remind me if no reply" (SNZ-5).
      ...(req.sendAt ? { sendAt: req.sendAt } : {}),
      ...(req.remind ? { remind: req.remind } : {}),
    });
    const deadline = releaseAtMs(res.releaseAt);
    const l: Live = { outboxId: res.outboxId, draft, toast, state: "held", released: false, doneAction: hooks.doneAction ?? null, hooks, at: Date.now(), undoUntil: req.sendAt ? null : deadline, undoToast: false };
    const done = !!l.doneAction;
    live.set(res.outboxId, l);
    if (req.sendAt) {
      updateToast(toast, {
        tone: "ok",
        text: `Scheduled for ${req.sendAtLabel ?? new Date(deadline).toLocaleString()}`,
        detail: [req.remindText ?? "It waits in Scheduled (G O) until then.", done ? "Conversation marked done." : ""].filter(Boolean).join(" "),
        // No Z here: Z only takes back sends inside the undo window. A scheduled send is
        // cancelled with this button (which also brings the conversation back) or from Scheduled.
        action: { label: "Undo", run: () => void undoSendAndDone(res.outboxId) },
        ttl: 5000,
      });
    } else if (deadline > Date.now() + 200) {
      l.undoToast = true;
      updateToast(toast, {
        text: `${done ? "Sent and marked done" : "Sent"}${req.remindText ? `. ${req.remindText}` : ""}`,
        keys: ["Z"],
        keysLabel: "to undo",
        action: { label: "Undo", run: () => void undoSendAndDone(res.outboxId) },
        // Exactly the undo window: once Undo can't work any more there is nothing to show.
        ttl: deadline - Date.now(),
      });
    } else {
      updateToast(toast, { text: `${done ? "Sent and marked done" : "Sent"}${req.remindText ? `. ${req.remindText}` : ""}`, ttl: 2000 });
    }
    const pending = early.get(res.outboxId);
    if (pending) {
      early.delete(res.outboxId);
      apply(l, pending);
    }
  } catch (e) {
    // Reopen with what was on screen (the backend may not have the last edits).
    const local = draft ? withPatch(draft, req.patch) : null;
    // Nothing went out: a mark-done made on the keypress is taken back (quietly).
    const back = takeDone({ doneAction: hooks.doneAction ?? null, hooks }, false);
    let shownId = toast;
    const spec = {
      tone: "danger" as const,
      text: "Couldn’t send your message",
      detail: back ? `${errText(e)} The conversation is back in your inbox.` : errText(e),
      keys: undefined,
      keysLabel: undefined,
      action: local ? { label: "Open draft", run: () => { dismissToast(shownId); hooks.reopen(local); } } : undefined,
      ttl: null,
    };
    // The optimistic "Sent" may already be gone (dismissed, or pushed out by newer toasts): a
    // failure must never be silent, so raise a new toast then.
    if (updateToast(toast, spec) === false) shownId = showToast(spec);
  }
}

/** The draft as the composer last showed it (the send's final patch folded in). */
export function withPatch(d: DraftState, p: SendRequest["patch"]): DraftState {
  if (!p) return d;
  return {
    ...d,
    to: p.to ?? d.to,
    cc: p.cc ?? d.cc,
    bcc: p.bcc ?? d.bcc,
    subject: p.subject ?? d.subject,
    bodyHtml: p.bodyHtml ?? d.bodyHtml,
  };
}

/** The newest send still inside its undo window, if any. Scheduled sends are never
 *  returned: Z must not cancel a send set up hours ago (they're cancelled explicitly in
 *  Scheduled or from their own toast's Undo). */
export function latestHeldSend(now = Date.now()): { outboxId: string; at: number; doneAction: object | null } | null {
  let best: Live | null = null;
  for (const l of live.values()) {
    if (l.state !== "held" || l.undoUntil === null || l.undoUntil <= now) continue;
    if (!best || l.at > best.at) best = l;
  }
  return best ? { outboxId: best.outboxId, at: best.at, doneAction: best.doneAction } : null;
}

/** Undo a send and its linked mark-done together (Z inside the window, the toast's Undo,
 *  a scheduled send's Undo): the conversation comes back first, then the draft reopens. */
export async function undoSendAndDone(outboxId: string): Promise<boolean> {
  const l = live.get(outboxId);
  if (!l) return false;
  takeDone(l, true);
  return undoSend(outboxId);
}

/** Test seam: forget every tracked send. */
export function _resetForTests() {
  live.clear();
  early.clear();
  shown.clear();
}

export async function undoSend(outboxId: string): Promise<boolean> {
  const l = live.get(outboxId);
  if (!l) return false;
  try {
    const d = await composeApi.sendUndo(outboxId);
    live.delete(outboxId);
    dismissToast(l.toast);
    // No toast: the draft reopening in the composer is the confirmation.
    l.hooks.reopen(d ?? l.draft);
    return true;
  } catch (e) {
    showToast({ tone: "danger", text: "Too late to undo", detail: errText(e) });
    return false;
  }
}
