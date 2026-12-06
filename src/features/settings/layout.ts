// Sidebar layout: expanded (labels) or collapsed to an icon rail (`layout.sidebarCollapsed`).
// `:root[data-sidebar="collapsed"]` follows the setting. `:root[data-rail]` says the rail is on
// screen, for either reason: collapsed by choice ("collapsed") or a window too narrow for the
// full sidebar ("narrow", which wins). All rail CSS keys on `data-rail` (docs/sidebar-redesign.md
// §5). Like the theme, the setting is cached in localStorage so main.tsx can set both
// attributes before the first paint (no expanded-then-collapsed flash).

const CACHE = "pg.sidebar";

/** At this width the shell always shows the rail, so the toggle has nothing to change. */
export const NARROW_QUERY = "(max-width: 860px)";

let collapsed = false;
let narrow = false;
let watching = false;
const listeners = new Set<() => void>();

export function narrowNow(): boolean {
  try {
    return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(NARROW_QUERY).matches;
  } catch {
    return false;
  }
}

function watchNarrow(): void {
  if (watching || typeof window === "undefined" || typeof window.matchMedia !== "function") return;
  try {
    const mq = window.matchMedia(NARROW_QUERY);
    if (typeof mq?.addEventListener !== "function") return;
    watching = true;
    mq.addEventListener("change", (e) => {
      narrow = e.matches;
      paint();
    });
  } catch {
    /* no media queries: the wide layout */
  }
}

function paint() {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (collapsed) root.dataset.sidebar = "collapsed";
  else delete root.dataset.sidebar;
  const rail = narrow ? "narrow" : collapsed ? "collapsed" : null;
  if (rail) root.dataset.rail = rail;
  else delete root.dataset.rail;
  for (const fn of listeners) fn();
}

export function applySidebarCollapsed(v: boolean): void {
  collapsed = !!v;
  narrow = narrowNow();
  watchNarrow();
  try {
    localStorage.setItem(CACHE, collapsed ? "collapsed" : "expanded");
  } catch {
    /* private mode: fine, just a flash-avoidance cache */
  }
  paint();
}

/** Called from main.tsx before React renders. */
export function applyCachedLayout(): void {
  let v = false;
  try {
    v = localStorage.getItem(CACHE) === "collapsed";
  } catch {
    /* ignore */
  }
  applySidebarCollapsed(v);
}

export function isSidebarCollapsed(): boolean {
  return collapsed;
}

/** "collapsed" | "narrow" while the rail is on screen, else null. */
export function railMode(): "collapsed" | "narrow" | null {
  return narrow ? "narrow" : collapsed ? "collapsed" : null;
}

export function onRailChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

// ── Reading pane (docs/reading-pane.md §8, §9) ──────────────────────────
// `layout.readingPane` is cached in localStorage like the sidebar, so the first paint already has
// the right layout (no single-then-pane flash while settings load).

const PANE_CACHE = "pg.pane";
/** List column minimum and pane minimum (px): the pane shows when the main area holds both. */
export const PANE_LIST_MIN = 300;
export const PANE_MIN = 480;
export const PANE_FIT_MIN = PANE_LIST_MIN + PANE_MIN; // 780
/** Once on, the pane stays until the main area is this much narrower (no flapping on a drag). */
export const PANE_HYSTERESIS = 16;
export const PANE_LIST_DEFAULT = 380;

let paneCached: boolean | null = null;

/** The cached reading-pane setting (true: "right"), read once. */
export function cachedReadingPane(): boolean {
  if (paneCached !== null) return paneCached;
  try {
    paneCached = localStorage.getItem(PANE_CACHE) === "right";
  } catch {
    paneCached = false;
  }
  return paneCached;
}

export function applyReadingPane(v: "off" | "right"): void {
  paneCached = v === "right";
  try {
    localStorage.setItem(PANE_CACHE, v);
  } catch {
    /* private mode: fine, just a flash-avoidance cache */
  }
}

/** Does the reading pane fit a main area `width` px wide? `was`: it fitted at the last check
 *  (16 px of hysteresis: on at 780, off below 764). A resize never changes the setting. */
export function paneFits(width: number, was: boolean): boolean {
  if (width <= 0) return was;
  return was ? width >= PANE_FIT_MIN - PANE_HYSTERESIS : width >= PANE_FIT_MIN;
}

/** The list column's width for a main area `main` px wide: the stored width, clamped so the pane
 *  keeps its minimum (the window shrinking eats the list down to its own minimum first). */
export function clampListWidth(want: number, main: number): number {
  const max = Math.max(PANE_LIST_MIN, main - PANE_MIN);
  return Math.round(Math.max(PANE_LIST_MIN, Math.min(want, max)));
}
