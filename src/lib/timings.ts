// B10: real-app timings. In the release WKWebView build, behind the debug flag
// (PEREGRINE_DEBUG_TIMINGS=1, set by scripts/debug-app.sh; `bootstrap` reports it), log to the
// core log (target `ui`, debug level, via ui_log) so the numbers can be read from
// ~/Library/Logs/Peregrine/latest.log:
//
//   timing: key=<key> paint_ms=<keydown → the frame after it painted>
//   timing: thread_open via=<key|click> head_ms=<…> body_ms=<…>
//
// Keys typed into a text field are logged as `key=(typing)`: never what was typed. Nothing
// about the mail (subjects, ids) is logged. Off: nothing is installed.

import { invoke } from "@tauri-apps/api/core";
import { isEditableTarget } from "./keys";

/** Most time a thread-open watch waits for the conversation to change. */
const OPEN_WATCH_MS = 3000;

type Sink = (line: string) => void;

const tauriSink: Sink = (line) => {
  void invoke("ui_log", { level: "debug", message: line }).catch(() => {});
};

/** After the paint of the frame that follows now (rAF runs before the paint; a message posted
 *  from it runs right after). */
export function afterNextPaint(cb: () => void): void {
  requestAnimationFrame(() => {
    const ch = new MessageChannel();
    ch.port1.onmessage = () => cb();
    ch.port2.postMessage(0);
  });
}

const r1 = (ms: number) => Math.round(ms * 10) / 10;

/** Name of a key for the log: shortcut keys by name, anything typed into a field hidden. */
export function keyLabel(e: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">, editable: boolean): string {
  if (editable && !e.metaKey && !e.ctrlKey && e.key !== "Escape" && e.key !== "Enter") return "(typing)";
  const mods = `${e.metaKey ? "Meta+" : ""}${e.ctrlKey ? "Ctrl+" : ""}${e.altKey ? "Alt+" : ""}`;
  const k = e.key === " " ? "Space" : e.key;
  return mods + (k.length === 1 && editable ? "(char)" : k);
}

/** Identity of the conversation on screen: the ThreadView element and the thread it draws.
 *  The view is not remounted per J (Q4/B6), so the element alone does not change; the
 *  `data-thread-id` attribute does (compared here only, never logged). */
function threadMark(): { el: Element | null; id: string | null } {
  const el = document.querySelector("article.tv");
  return { el, id: el?.getAttribute("data-thread-id") ?? null };
}

/** A body frame of the conversation shown, not of the hidden pre-layout of the next one (B6). */
export const SHOWN_BODY = ".tv-msgs:not(.tv-prerender) .msg--open .mail-frame";

/**
 * Watch for the conversation on screen to change after an input at `t0`: logs when its header
 * and then a message body (mail frame) first painted. Gives up silently when nothing opens.
 */
let watchSeq = 0;

export function watchThreadOpen(t0: number, via: string, sink: Sink, now: () => number = () => performance.now()): void {
  // One watch at a time: a newer input replaces it.
  const seq = ++watchSeq;
  const before = threadMark();
  let head: number | null = null;
  let headAsked = false;
  const tick = () => {
    if (seq !== watchSeq) return;
    const t = now();
    if (t - t0 > OPEN_WATCH_MS) {
      if (head !== null) sink(`timing: thread_open via=${via} head_ms=${r1(head)} body_ms=none`);
      return;
    }
    const m = threadMark();
    const changed = m.el !== null && (m.el !== before.el || m.id !== before.id);
    if (changed && !headAsked && m.el?.querySelector(".tv-head")) {
      headAsked = true;
      afterNextPaint(() => {
        head ??= now() - t0;
      });
    }
    if (changed && m.el?.querySelector(SHOWN_BODY)) {
      afterNextPaint(() => {
        const body = now() - t0;
        sink(`timing: thread_open via=${via} head_ms=${r1(head ?? body)} body_ms=${r1(body)}`);
      });
      return;
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

let installed = false;

/** Install the listeners (once). `sink` is for tests. */
export function installTimings(sink: Sink = tauriSink): void {
  if (installed) return;
  installed = true;
  // Capture phase on window: before the app's own handler, so t0 is the earliest JS sees it.
  window.addEventListener(
    "keydown",
    (e) => {
      const t0 = performance.now();
      if (e.repeat && e.key.length > 1 && e.key !== "Enter") return;
      const editable = isEditableTarget(e.target);
      const key = keyLabel(e, editable);
      afterNextPaint(() => sink(`timing: key=${key} paint_ms=${r1(performance.now() - t0)}`));
      if (!editable) watchThreadOpen(t0, `key:${key}`, sink);
    },
    true,
  );
  window.addEventListener(
    "pointerdown",
    (e) => {
      const t = e.target as Element | null;
      if (t?.closest?.(".row")) watchThreadOpen(performance.now(), "click", sink);
    },
    true,
  );
  sink("timing: installed (keypress → paint and thread open, ms)");
}
