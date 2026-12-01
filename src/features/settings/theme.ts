// SET-3: light / dark following the system by default. Tokens (src/styles/tokens.css) key the
// dark palette on `:root[data-theme="dark"]`; this keeps that attribute resolved. The
// preference is cached in localStorage so main.tsx can set it before the first paint.

import type { Theme } from "./schema";

const CACHE = "pg.theme";
let pref: Theme = "system";
let mql: MediaQueryList | null = null;

function systemDark(): boolean {
  try {
    return typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: dark)").matches;
  } catch {
    return false;
  }
}

export function resolveTheme(p: Theme, sysDark: boolean): "light" | "dark" {
  return p === "system" ? (sysDark ? "dark" : "light") : p;
}

function paint() {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.dataset.theme = resolveTheme(pref, systemDark());
  root.dataset.themePref = pref;
}

const onSystemChange = () => {
  if (pref === "system") paint();
};

export function applyTheme(p: Theme): void {
  pref = p;
  try {
    localStorage.setItem(CACHE, p);
  } catch {
    /* private mode: fine, just a flash-avoidance cache */
  }
  if (!mql && typeof matchMedia === "function") {
    mql = matchMedia("(prefers-color-scheme: dark)");
    mql.addEventListener?.("change", onSystemChange);
  }
  paint();
}

/** Called from main.tsx before React renders: no flash of the wrong theme. */
export function applyCachedTheme(): void {
  let p: Theme = "system";
  try {
    const v = localStorage.getItem(CACHE);
    if (v === "light" || v === "dark" || v === "system") p = v;
  } catch {
    /* ignore */
  }
  applyTheme(p);
}
