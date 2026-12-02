// One idle gate for background work (B2 view prefetch, P8 chunk preload, Q2 search warm).
//
// WKWebView has no requestIdleCallback, so "idle" there was a plain timer in each caller and
// none of them knew about the others or about the keyboard. This gate waits until no key or
// click has come for `quietMs` (input owns the main thread), then for an idle callback when the
// engine has one (a 0 ms timer otherwise), and checks the input again before running.

/** Background work waits this long after the last key or click. */
export const INPUT_QUIET_MS = 250;

type IdleGlobal = typeof globalThis & {
  requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number;
  cancelIdleCallback?: (h: number) => void;
};

let lastInputAt = -Infinity;
let hooked = false;

function hookInput(): void {
  if (hooked || typeof window === "undefined" || typeof window.addEventListener !== "function") return;
  hooked = true;
  const note = () => {
    lastInputAt = Date.now();
  };
  window.addEventListener("keydown", note, { capture: true, passive: true });
  window.addEventListener("pointerdown", note, { capture: true, passive: true });
}

/** Record input at `at` (tests; the window listeners do it in the app). */
export function noteInput(at = Date.now()): void {
  lastInputAt = at;
}

/** Milliseconds since the last key or click (Infinity before any). */
export function sinceInput(): number {
  hookInput();
  return Date.now() - lastInputAt;
}

/** For tests. */
export function resetInput(): void {
  lastInputAt = -Infinity;
}

/**
 * Run `fn` once input has been quiet for `quietMs` and the main thread is idle (at most
 * `timeout` ms after that). Returns a cancel.
 */
export function whenIdle(fn: () => void, o: { quietMs?: number; timeout?: number } = {}): () => void {
  hookInput();
  const quietMs = o.quietMs ?? INPUT_QUIET_MS;
  const g = globalThis as IdleGlobal;
  let dead = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let idleHandle: number | null = null;
  const fire = () => {
    idleHandle = null;
    timer = null;
    if (dead) return;
    // A key came in while waiting for idle: wait for quiet again.
    if (Date.now() - lastInputAt < quietMs) return arm();
    dead = true;
    fn();
  };
  const arm = () => {
    const quiet = Date.now() - lastInputAt;
    if (quiet < quietMs) {
      timer = setTimeout(arm, quietMs - quiet);
      return;
    }
    if (g.requestIdleCallback) idleHandle = g.requestIdleCallback(fire, { timeout: o.timeout ?? 1000 });
    else timer = setTimeout(fire, 0);
  };
  arm();
  return () => {
    dead = true;
    if (timer) clearTimeout(timer);
    if (idleHandle !== null) g.cancelIdleCallback?.(idleHandle);
  };
}
