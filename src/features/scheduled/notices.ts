// Things about a send the owner should hear about now (`outbox:notice`, R6–R9, R13), and the
// quit warning (R10). Failures and "unknown" sends are announced by useOutboxAttention (and by
// the composer's own toast while it tracks the send), so they are not repeated here.

import { showToast, updateToast } from "../../app/toasts";
import { workflowApi } from "../snooze/api";
import { shortWhen } from "../snooze/remind";
import type { OutboxNoticeEvent } from "../../lib/api";

const subj = (s: string) => (s.trim() ? `“${s.trim().slice(0, 48)}”` : "A message");

/** Toast spec for a notice, or null when another surface already says it. */
export function noticeToast(e: OutboxNoticeEvent): { text: string; detail?: string; tone?: "danger"; ttl?: number | null } | null {
  switch (e.kind) {
    case "waiting-engine":
      return { text: "Waiting to send — mail engine is restarting", detail: `${subj(e.subject)} goes as soon as it is back.`, ttl: 8000 };
    case "still-sending":
      return { text: "Still sending…", detail: `${subj(e.subject)} is taking longer than usual.`, ttl: 6000 };
    case "remind-skipped":
      return { text: "Reminder not set", detail: `Its time${e.at ? ` (${shortWhen(e.at)})` : ""} had passed by the time ${subj(e.subject)} was sent.`, ttl: 8000 };
    case "remind-failed":
      return { tone: "danger", text: "Reminder not set", detail: `${subj(e.subject)} was sent. ${e.detail ?? "The reminder could not be set."}`, ttl: null };
    default:
      return null;
  }
}

/** "2 scheduled sends will wait until Peregrine is open again." */
export function quitWarningText(count: number): string {
  return count === 1 ? "1 scheduled send will wait until Peregrine is open again." : `${count} scheduled sends will wait until Peregrine is open again.`;
}

let started = false;

export function startSendNotices(): () => void {
  if (started) return () => {};
  started = true;
  const un = [
    workflowApi.onOutboxNotice((e) => {
      const t = noticeToast(e);
      if (t) showToast({ key: `notice-${e.outboxId}-${e.kind}`, ...t });
    }),
    workflowApi.onQuitWarning((e) => {
      const id = showToast({
        key: "quit-warning",
        tone: "danger",
        text: quitWarningText(e.count),
        detail: "Peregrine sends only while it is running and the Mac is awake.",
        action: {
          label: "Quit anyway",
          run: () => {
            updateToast(id, { text: "Quitting…", ttl: 1500 });
            void workflowApi.appQuit().catch(() => {});
          },
        },
        ttl: null,
      });
    }),
  ];
  return () => {
    started = false;
    for (const p of un) void p.then((f) => f()).catch(() => {});
  };
}
