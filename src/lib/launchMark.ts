// B4 proof and the P8 preload trigger: one watcher for the first list rows of the launch.
//
// `firstRows()` settles once per launch: `painted` right after the first frame that shows
// real list rows (not skeletons), `empty` when the list settled on its empty state (inbox
// zero), `noFrame` when rows reached the DOM but no frame followed within NO_FRAME_MS (a
// hidden or occluded window), or `gaveUp` after GIVE_UP_MS. It costs one DOM check per frame
// until then, and nothing after.
//
// `installLaunchMark()` logs the result to the core log (target `ui`) for bench/launch.py,
// which times exec → `bench: first rows painted` as app.launch_to_rows_ms. Only a real paint
// uses that line; the other outcomes log different text, so the bench can not mistake them
// for a paint. Installed only when the boot reply has the debug-timings flag
// (PEREGRINE_DEBUG_TIMINGS=1: scripts/debug-app.sh, bench/launch.py), so a normal launch
// writes no bench lines.

import { invoke } from "@tauri-apps/api/core";

export const ROWS_PAINTED = "bench: first rows painted";

const ROW = ".row:not(.row--skeleton)";
const EMPTY = ".empty";
const GIVE_UP_MS = 10_000;
/** Rows in the DOM with no frame for this long: the window is not on screen. */
export const NO_FRAME_MS = 500;

export type FirstRows =
  | { kind: "painted"; at: number }
  | { kind: "empty"; at: number }
  | { kind: "noFrame"; at: number; visibility: string }
  | { kind: "gaveUp"; frames: number; visibility: string };

/** Watch for the first rows (exported for tests; the app uses `firstRows`). */
export function watchFirstRows(done: (r: FirstRows) => void, now: () => number = () => performance.now()): void {
  const t0 = now();
  let frames = 0;
  let finished = false;
  let observer: MutationObserver | null = null;
  let noFrame: ReturnType<typeof setTimeout> | null = null;
  let giveUp: ReturnType<typeof setTimeout> | null = null;
  const finish = (r: FirstRows) => {
    if (finished) return;
    finished = true;
    observer?.disconnect();
    if (noFrame) clearTimeout(noFrame);
    if (giveUp) clearTimeout(giveUp);
    done(r);
  };
  const seen = (): "rows" | "empty" | null =>
    document.querySelector(ROW) ? "rows" : document.querySelector(EMPTY) ? "empty" : null;
  const frame = () => {
    if (finished) return;
    frames++;
    const s = seen();
    if (s === "rows") {
      // This rAF runs before the frame's paint; a message posted from it runs right after.
      const ch = new MessageChannel();
      ch.port1.onmessage = () => finish({ kind: "painted", at: now() });
      ch.port2.postMessage(0);
      return;
    }
    if (s === "empty") return finish({ kind: "empty", at: now() });
    if (now() - t0 < GIVE_UP_MS) requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
  // Rows usually reach the DOM before the window's first frame; the frame loop above then
  // reports the paint. Only when no frame follows (hidden window) is the DOM time reported.
  if (typeof MutationObserver !== "undefined") {
    observer = new MutationObserver(() => {
      if (finished || noFrame) return;
      if (seen() !== "rows") return;
      const at = now();
      const f = frames;
      noFrame = setTimeout(
        () => {
          if (frames === f) finish({ kind: "noFrame", at, visibility: document.visibilityState });
        },
        document.visibilityState === "hidden" ? 0 : NO_FRAME_MS,
      );
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }
  giveUp = setTimeout(() => finish({ kind: "gaveUp", frames, visibility: document.visibilityState }), GIVE_UP_MS);
}

let watch: Promise<FirstRows> | null = null;

/** The launch's first-rows outcome (one shared watcher). */
export function firstRows(): Promise<FirstRows> {
  watch ??= new Promise((resolve) => watchFirstRows(resolve));
  return watch;
}

/** The log line for an outcome; only a real paint starts with ROWS_PAINTED. */
export function launchLine(r: FirstRows, at: (name: string) => string = markAt): string {
  const marks = `${at("boot:sent")}${at("boot:reply")}${at("boot:mount")}`;
  switch (r.kind) {
    case "painted":
      return `${ROWS_PAINTED} (ms after navigation start:${marks} rows ${Math.round(r.at)})`;
    case "noFrame":
      return `bench: first rows in DOM, no frame within ${NO_FRAME_MS} ms (ms after navigation start:${marks} rows ${Math.round(r.at)}; ${r.visibility})`;
    case "empty":
      return `bench: list empty, no rows to paint (ms after navigation start:${marks} empty ${Math.round(r.at)})`;
    case "gaveUp":
      return `bench: no rows painted in ${GIVE_UP_MS / 1000} s (${r.frames} frames, ${r.visibility})`;
  }
}

function markAt(name: string): string {
  const e = performance.getEntriesByName(name)[0];
  return e ? ` ${name.replace("boot:", "")} ${Math.round(e.startTime)}` : "";
}

export function installLaunchMark(): void {
  if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return;
  void firstRows().then((r) => void invoke("ui_log", { level: "info", message: launchLine(r) }).catch(() => {}));
}
