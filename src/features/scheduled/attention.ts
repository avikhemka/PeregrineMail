// Sends that need the user (failed, unknown, late-held) must be visible even when the
// composer toast that tracked them is gone: after a restart or reload, for sends released
// from Scheduled or the late prompt, and for scheduled sends whose toast expired long ago
// (engine-protocol §3.5 "make lost sends visible"). This hook keeps the Scheduled badge
// count and raises one persistent notice for failed / unknown rows no live toast owns.

import { useEffect, useRef, useState } from "react";
import { api } from "../../lib/api";
import { nextFrame } from "../../lib/frame";
import { showToast, dismissToast } from "../../app/toasts";
import { ownsOutbox } from "../composer/sendController";
import { workflowApi, type OutboxItemM4 } from "../snooze/api";
import { isPartial, needsYou } from "./model";

const NOTICE_KEY = "outbox-attention";

/** failed / unknown rows to announce: not owned by a composer toast, not announced yet. */
export function toAnnounce(items: OutboxItemM4[], announced: Set<string>, owned: (id: string) => boolean): OutboxItemM4[] {
  return items.filter(
    // A failed send with an automatic retry pending (R9) is not announced until the retries are used up.
    (o) => (o.state === "failed" || o.state === "unknown") && !(o.state === "failed" && o.autoRetryAt) && !owned(o.id) && !announced.has(`${o.id}:${o.state}:${o.attempts}`),
  );
}

export function noticeText(list: OutboxItemM4[]): { text: string; detail: string } {
  if (list.length === 1) {
    const o = list[0];
    const subj = o.subject.trim() ? `“${o.subject.trim().slice(0, 48)}”` : "A message";
    if (o.state === "unknown") return { text: "Not sure a message was sent", detail: `${subj} didn’t show up in Sent. Check before sending again.` };
    if (isPartial(o)) return { text: "A message reached only some recipients", detail: `${subj}: ${o.error ?? ""}`.trim() };
    return { text: "A message didn’t send", detail: `${subj}${o.error ? `: ${o.error}` : ""}` };
  }
  return { text: `${list.length} messages need you`, detail: "They didn’t send, or may not have. Open Scheduled to retry, edit or cancel them." };
}

/** What the sidebar's Scheduled row shows (docs/sidebar-redesign.md §2.2): sends the user
 *  scheduled for a time, and sends that need the user (failed, unknown, late-held). A send in
 *  its undo window or on its way out is neither, so an ordinary send never promotes the row. */
export interface OutboxSummary {
  /** Scheduled for a time the user picked, still waiting. */
  scheduled: number;
  /** Needs the user: failed, not sure it was sent, or held late. */
  needsYou: number;
}

export function outboxSummary(items: OutboxItemM4[]): OutboxSummary {
  const need = needsYou(items);
  const ids = new Set(need.map((o) => o.id));
  return { scheduled: items.filter((o) => o.state === "scheduled" && !ids.has(o.id)).length, needsYou: need.length };
}

const NONE: OutboxSummary = { scheduled: 0, needsYou: 0 };

/** The Scheduled row's summary (sidebar); raises the notice for failed / unknown sends. */
export function useOutboxAttention(openScheduled: () => void): OutboxSummary {
  const [count, setCount] = useState<OutboxSummary>(NONE);
  const announced = useRef(new Set<string>());
  const open = useRef(openScheduled);
  open.current = openScheduled;

  useEffect(() => {
    let dead = false;
    // P6: coalesced on nextFrame, so it still runs while the window is hidden.
    let cancel: (() => void) | null = null;
    let toast: number | null = null;
    const load = () =>
      void workflowApi
        .outboxList()
        .then((items) => {
          if (dead) return;
          const next = outboxSummary(items);
          setCount((cur) => (cur.scheduled === next.scheduled && cur.needsYou === next.needsYou ? cur : next));
          const fresh = toAnnounce(items, announced.current, ownsOutbox);
          const pending = items.filter((o) => (o.state === "failed" || o.state === "unknown") && !ownsOutbox(o.id));
          if (!pending.length && toast !== null) {
            dismissToast(toast);
            toast = null;
          }
          if (!fresh.length) return;
          for (const o of fresh) announced.current.add(`${o.id}:${o.state}:${o.attempts}`);
          toast = showToast({
            key: NOTICE_KEY,
            tone: "danger",
            ...noticeText(pending),
            action: { label: "Open Scheduled", run: () => open.current() },
            ttl: null,
          });
        })
        .catch(() => {});
    const again = () => {
      cancel?.();
      cancel = nextFrame(load);
    };
    load();
    const un = [api.onOutboxUpdate(again), workflowApi.onOutboxLate(again)];
    window.addEventListener("focus", again);
    return () => {
      dead = true;
      cancel?.();
      window.removeEventListener("focus", again);
      for (const p of un) void p.then((f) => f()).catch(() => {});
    };
  }, []);
  return count;
}
