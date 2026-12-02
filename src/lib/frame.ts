// P6: "next frame" that still runs while the window is hidden.
//
// requestAnimationFrame does not fire while the document is hidden (window minimised, on
// another Space, or closed to the tray), so live refreshes coalesced on it stalled until you
// came back, and the list caught up a beat after the window appeared. Hidden: a timer
// instead. Visible: the frame, raced against a timer in case the window hides before the
// frame comes (a frame never comes then).

/** Delay of the timer used while hidden (and the visible fallback). */
export const HIDDEN_FRAME_MS = 250;

/** Run `cb` once, at the next animation frame or (hidden) after HIDDEN_FRAME_MS. Returns a cancel. */
export function nextFrame(cb: () => void): () => void {
  let done = false;
  let raf = 0;
  const run = () => {
    if (done) return;
    done = true;
    if (raf) cancelAnimationFrame(raf);
    clearTimeout(timer);
    cb();
  };
  const hidden = typeof document !== "undefined" && document.hidden;
  const timer = setTimeout(run, HIDDEN_FRAME_MS);
  if (!hidden && typeof requestAnimationFrame === "function") raf = requestAnimationFrame(run);
  return () => {
    done = true;
    if (raf) cancelAnimationFrame(raf);
    clearTimeout(timer);
  };
}
