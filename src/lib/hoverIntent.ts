// P3: keyboard navigation owns the highlight until the mouse really moves.
//
// After a keydown, a pointer resting over the list would otherwise light up whatever row
// scrolls under it (J/K, the palette's ↑/↓), so two rows look "current". A keydown sets
// `data-kbd-nav` on <html> (app.css drops row hover styling under it); a mousemove whose
// screen position actually changed clears it. WebKit sends synthetic mousemoves when content
// scrolls under a still pointer: those keep the flag, so `pointerMoved()` lets mouse-move
// handlers (the palette's hover-to-select) ignore them too.

const ATTR = "data-kbd-nav";
const MODIFIERS = new Set(["Shift", "Meta", "Control", "Alt", "CapsLock", "Fn"]);

let kbdNav = false;
let lastX = Number.NaN;
let lastY = Number.NaN;
let installed = false;

function setNav(on: boolean) {
  if (kbdNav === on) return;
  kbdNav = on;
  const el = document.documentElement;
  if (on) el.setAttribute(ATTR, "");
  else el.removeAttribute(ATTR);
}

function onKey(e: KeyboardEvent) {
  if (!MODIFIERS.has(e.key)) setNav(true);
}

function onMove(e: MouseEvent) {
  const moved = e.screenX !== lastX || e.screenY !== lastY;
  lastX = e.screenX;
  lastY = e.screenY;
  if (moved) setNav(false);
}

/** Start tracking (idempotent; window capture listeners, so they run before React's). */
export function installHoverIntent(): () => void {
  if (installed || typeof window === "undefined") return () => {};
  installed = true;
  window.addEventListener("keydown", onKey, true);
  window.addEventListener("mousemove", onMove, true);
  return () => {
    installed = false;
    window.removeEventListener("keydown", onKey, true);
    window.removeEventListener("mousemove", onMove, true);
    setNav(false);
  };
}

/** False while the keyboard owns the highlight (the pointer has not moved since a keydown). */
export function pointerMoved(): boolean {
  return !kbdNav;
}
