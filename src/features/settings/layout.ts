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
