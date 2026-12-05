// Focus's earned moments (docs/delight-and-focus.md §8, §9): watches the walk's decisions and
// says what just became true in the message slot (a section finished, a month cleared, a sender
// batch decided, a day's count), records skips, sessions, active time and "caught up". All in
// memory on the key path; nothing waits for it.

import { focusStore, type FocusEvent } from "../focus/focusStore";
import { EARLY_SECTIONS, type FocusSession } from "../focus/session";
import { monthName } from "../focus/routing";
import { copy } from "./copy";
import { currentVia, ledger } from "./ledger";
import { messageSlot } from "./momentum";
import { noteOpen } from "./summary";
import type { CountLike } from "./timeModel";
import { ackKey } from "./ack";

/** Decisions-in-a-day thresholds (§8.4). */
export const DAY_THRESHOLDS = [100, 250, 500, 1000];

/** The line for a section that was just finished (null: not finished, or skips remain). */
export function sectionFinishedLine(s: FocusSession, section: string): { text: string; next?: string; pri: number } | null {
  if (s.sectionLeft(section) > 0 || s.sectionSkipped(section) > 0) return null;
  const w = s.walk;
  const idx = w.sections.findIndex((x) => x.id === section);
  if (idx < 0) return null;
  const sec = w.sections[idx];
  const nextSec = w.sections.slice(idx + 1).find((x) => s.sectionLeft(x.id) > 0);
  const next = nextSec ? copy.nextSection(nextSec.label, s.sectionLeft(nextSec.id)) : undefined;
  if (section === "needs") return { text: copy.nobodyWaiting, next, pri: 1 };
  const month = monthName(section);
  if (month) return { text: copy.monthCleared(month, sec.total), pri: 2 };
  return { text: copy.sectionHandled(sec.label, sec.total), next, pri: 2 };
}

/** "All 12 from GitHub decided." when a batch of 5 or more was just finished. */
export function batchLine(s: FocusSession, id: string): string | null {
  const it = s.item(id);
  if (!it?.batch || it.batch.size < 5) return null;
  const key = it.batch.key;
  const members = s.walk.items.filter((x) => x.section === it.section && x.batch?.key === key);
  if (members.length < it.batch.size || members.some((x) => !s.decided.has(x.row.id))) return null;
  return copy.batchDone(it.batch.size, it.batch.label);
}

let lastHandled = 0;
/** Today's counts when the session started (the session's own rows are today minus these). */
let base = new Map<string, number>();

/** What this Focus session recorded (today's counts since it started). */
export function sessionRows(): CountLike[] {
  return ledger
    .todayRows()
    .map((r) => ({ ...r, n: r.n - (base.get(`${r.kind}|${r.surface}|${r.via}`) ?? 0) }))
    .filter((r) => r.n > 0);
}

const ACK: Record<string, string> = { done: "triage.archive", replied: "compose.reply", snoozed: "snooze.open", thinking: "thinkLater.toggle", inbox: "thinkLater.toggle" };

/** A decision's key → the next conversation painted (display only, How we count). */
function measureOpen(): void {
  if (typeof requestAnimationFrame !== "function") return;
  const t0 = performance.now();
  requestAnimationFrame(() => {
    const ch = new MessageChannel();
    ch.port1.onmessage = () => noteOpen(performance.now() - t0);
    ch.port2.postMessage(0);
  });
}
let caughtUpMarked: string | null = null;

function onEvent(e: FocusEvent): void {
  const s = focusStore.session;
  switch (e.kind) {
    case "start":
      ledger.addDaily({ focusSessions: 1 });
      lastHandled = ledger.handledToday();
      base = new Map(ledger.todayRows().map((r) => [`${r.kind}|${r.surface}|${r.via}`, r.n]));
      caughtUpMarked = null;
      messageSlot.clear();
      return;
    case "exit":
      ledger.addDaily({ focusMs: Math.round(e.session.activeMs) });
      ledger.flush();
      messageSlot.clear();
      return;
    case "skip":
      ledger.record("skipped", "focus", currentVia(), [e.id]);
      ackKey("nav.down");
      measureOpen();
      return;
    case "undo":
      messageSlot.retract(e.ids);
      return;
    case "decide": {
      if (!s) return;
      const ids = [e.id];
      if (ACK[e.decision]) ackKey(ACK[e.decision]);
      measureOpen();
      const sec = e.section;
      const line = sec ? sectionFinishedLine(s, sec) : null;
      if (line) messageSlot.offer({ ...line, ids, section: true });
      else {
        const b = batchLine(s, e.id);
        if (b) messageSlot.offer({ text: b, pri: 4, ids });
      }
      // A day's count crossing a threshold (any surface; the ledger holds today's).
      const now = ledger.handledToday();
      for (const t of DAY_THRESHOLDS) {
        if (lastHandled < t && now >= t) messageSlot.offer({ text: copy.decidedToday(t), pri: 3, ids, once: `day:${t}` });
      }
      lastHandled = now;
      // Caught up: Smart's sections 1-3 have nothing undecided left (§6 `caught_up`).
      if (s.order === "smart" && caughtUpMarked !== s.arg.id) {
        const early = s.walk.sections.filter((x) => EARLY_SECTIONS.has(x.id));
        if (early.length && early.every((x) => s.sectionLeft(x.id) === 0) && s.decidedEarly() > 0) {
          caughtUpMarked = s.arg.id;
          ledger.addDaily({ caughtUp: true });
        }
      }
      return;
    }
  }
}

let installed = false;

export function installFocusDelight(): void {
  if (installed) return;
  installed = true;
  focusStore.observe(onEvent);
}
