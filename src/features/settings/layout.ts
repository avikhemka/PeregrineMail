// Sidebar layout: expanded (labels) or collapsed to an icon rail (`layout.sidebarCollapsed`).
// The shell CSS (src/app/app.css) keys the rail on `:root[data-sidebar="collapsed"]`; this
// keeps that attribute in step with the setting. Like the theme, the value is cached in
// localStorage so main.tsx can set it before the first paint (no expanded-then-collapsed flash).

const CACHE = "pg.sidebar";

let collapsed = false;

function paint() {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (collapsed) root.dataset.sidebar = "collapsed";
  else delete root.dataset.sidebar;
}

export function applySidebarCollapsed(v: boolean): void {
  collapsed = !!v;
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
