// P1/B5: the open conversation shows the thread-level star / unread state of its projected
// row (server state + the overlay), so the user's own S / U, mark-read-on-open, Z and a
// rolled-back failure all show at once without touching the cached detail.

import type { ThreadDetail } from "../../lib/api";

export interface ThreadFlags {
  starred?: boolean;
  unread?: boolean;
}

/** `d` with its thread-level flags matching `flags` (the same detail when they already do).
 *  Star: set on the last message / cleared on all. Unread: the same. */
export function withThreadFlags(d: ThreadDetail, flags: ThreadFlags): ThreadDetail {
  let messages = d.messages;
  if (!messages.length) return d;
  const last = messages.length - 1;
  if (flags.starred !== undefined && messages.some((m) => m.starred) !== flags.starred) {
    messages = messages.map((m, i) => (flags.starred ? (i === last ? { ...m, starred: true } : m) : m.starred ? { ...m, starred: false } : m));
  }
  if (flags.unread !== undefined && messages.some((m) => m.unread) !== flags.unread) {
    messages = messages.map((m, i) => (flags.unread ? (i === last ? { ...m, unread: true } : m) : m.unread ? { ...m, unread: false } : m));
  }
  return messages === d.messages ? d : { ...d, messages };
}
