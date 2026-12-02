// P5: one-click unsubscribe (READ-6, RFC 8058) with undo instead of a confirm dialog.
//
// Shift+U (or the Unsubscribe button) says "Unsubscribing from X · Z / Undo" at once and holds
// the POST for the undo window, the way undo-send holds a message. Undo (the button, or Z
// while it is the newest action) drops it before anything leaves the machine. When the
// window ends the POST goes out; a failure raises a danger toast. The toast says
// "Unsubscribing", not "Unsubscribed": closing the window only hides it (the timer keeps
// running), but quitting the app inside the hold drops the request (a page reload sends it
// on `pagehide`, best effort; a quitting process does not finish the POST).
//
// Plain TS (no React) so it is unit-tested.

import { dismissToast, showToast } from "../../app/toasts";

/** How long the POST is held (and the toast shown). */
export const UNSUB_UNDO_MS = 5000;

interface Pending {
  messageId: string;
  name: string;
  at: number;
  toast: number;
  timer: ReturnType<typeof setTimeout>;
  post: (messageId: string) => Promise<unknown>;
}

const pending = new Map<string, Pending>();
let flushInstalled = false;

const errText = (e: unknown) =>
  e && typeof e === "object" && "message" in e ? String((e as { message: unknown }).message) : String(e);

async function send(p: Pending): Promise<void> {
  if (pending.get(p.messageId) !== p) return;
  pending.delete(p.messageId);
  clearTimeout(p.timer);
  try {
    await p.post(p.messageId);
  } catch (e) {
    showToast({ key: `unsub:${p.messageId}`, tone: "danger", text: `Couldn’t unsubscribe from ${p.name}`, detail: errText(e) });
  }
}

function installFlush() {
  if (flushInstalled || typeof window === "undefined") return;
  flushInstalled = true;
  // Page going away (a reload) inside the window: the user asked to unsubscribe, so try now.
  // On a real quit the process exits before the POST completes; the toast never claims it.
  window.addEventListener("pagehide", () => flushPendingUnsubscribes());
}

/** Hold a one-click unsubscribe for the undo window, then POST it. */
export function scheduleUnsubscribe(messageId: string, senderName: string, post: (messageId: string) => Promise<unknown>, delayMs = UNSUB_UNDO_MS): void {
  installFlush();
  const cur = pending.get(messageId);
  if (cur) {
    // Asked again inside the window: one request, the toast stays.
    return;
  }
  const p: Pending = {
    messageId,
    name: senderName,
    at: Date.now(),
    post,
    toast: 0,
    timer: setTimeout(() => void send(p), delayMs),
  };
  p.toast = showToast({
    key: `unsub:${messageId}`,
    text: `Unsubscribing from ${senderName}`,
    keys: ["Z"],
    keysLabel: "to undo",
    action: { label: "Undo", run: () => void cancelUnsubscribe(messageId) },
    ttl: delayMs,
  });
  pending.set(messageId, p);
}

/** Undo: drop the held request (the newest one when no id is given). False when too late. */
export function cancelUnsubscribe(messageId?: string): boolean {
  const p = messageId ? pending.get(messageId) : newest();
  if (!p) return false;
  pending.delete(p.messageId);
  clearTimeout(p.timer);
  dismissToast(p.toast);
  // Nothing on screen changes when it is undone, so say so (briefly).
  showToast({ key: `unsub:${p.messageId}`, text: `Still subscribed to ${p.name}`, ttl: 1500 });
  return true;
}

function newest(): Pending | null {
  let best: Pending | null = null;
  for (const p of pending.values()) if (!best || p.at > best.at) best = p;
  return best;
}

/** The newest unsubscribe still inside its undo window (Z ordering against other undos). */
export function latestPendingUnsubscribe(): { messageId: string; at: number } | null {
  const p = newest();
  return p ? { messageId: p.messageId, at: p.at } : null;
}

/** Send every held request now (page going away; best effort). */
export function flushPendingUnsubscribes(): void {
  for (const p of [...pending.values()]) void send(p);
}

/** Test seam. */
export function _resetUnsubscribesForTests(): void {
  for (const p of pending.values()) clearTimeout(p.timer);
  pending.clear();
}
