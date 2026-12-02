// B4 proof: logs `bench: first rows painted` to the core log (target `ui`) right after the
// first frame that shows real list rows (not skeletons), once per launch. bench/launch.py
// times exec → this line as app.launch_to_rows_ms. Tauri only; costs one check per frame
// until the rows appear (at most ~10 s), then nothing.
//
// A window that is not on screen (occluded, another Space) gets no frames: then the rows are
// noted when they reach the DOM (a MutationObserver), and the line says `no frame`.

import { invoke } from "@tauri-apps/api/core";

export const ROWS_PAINTED = "bench: first rows painted";

const ROW = ".row:not(.row--skeleton)";
const GIVE_UP_MS = 10_000;
export interface RowsSeen {
  /** True: after a real paint; false: rows reached the DOM while the window had no frames. */
  painted: boolean;
}

/** Calls `done` once after the paint of the first frame with a real row in the DOM (or, while
 *  the window has had no frame at all, as soon as the rows reach the DOM); `gaveUp` when none
 *  appeared in time. */
export function whenRowsPainted(done: (s: RowsSeen) => void, gaveUp?: (frames: number) => void): void {
  const t0 = performance.now();
  let frames = 0;
  let finished = false;
  let observer: MutationObserver | null = null;
  const finish = (s: RowsSeen) => {
    if (finished) return;
    finished = true;
    observer?.disconnect();
    done(s);
  };
  const frame = () => {
    if (finished) return;
    frames++;
    if (document.querySelector(ROW)) {
      // This rAF runs before the frame's paint; a message posted from it runs right after.
      const ch = new MessageChannel();
      ch.port1.onmessage = () => finish({ painted: true });
      ch.port2.postMessage(0);
      return;
    }
    if (performance.now() - t0 < GIVE_UP_MS) requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
  // A window that is not on screen gets no frames: note the rows when they reach the DOM.
  if (typeof MutationObserver !== "undefined") {
    observer = new MutationObserver(() => {
      if (frames === 0 && document.querySelector(ROW)) finish({ painted: false });
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }
  setTimeout(() => {
    if (finished) return;
    finished = true;
    observer?.disconnect();
    gaveUp?.(frames);
  }, GIVE_UP_MS);
}

export function installLaunchMark(): void {
  if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return;
  const log = (message: string) => void invoke("ui_log", { level: "info", message }).catch(() => {});
  const at = (name: string) => {
    const e = performance.getEntriesByName(name)[0];
    return e ? ` ${name.replace("boot:", "")} ${Math.round(e.startTime)}` : "";
  };
  whenRowsPainted(
    (s) =>
      log(
        `${ROWS_PAINTED} (ms after navigation start:${at("boot:sent")}${at("boot:reply")}${at("boot:mount")} rows ${Math.round(performance.now())}${s.painted ? "" : "; no frame: window not visible"})`,
      ),
    (frames) => log(`bench: no rows painted in ${GIVE_UP_MS / 1000} s (${frames} frames, ${document.visibilityState})`),
  );
}
