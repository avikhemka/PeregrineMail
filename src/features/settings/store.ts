// Client cache of the settings (one `settings_get_all` at startup), with optimistic writes.
// Applies what the UI itself owns: the theme (SET-3), the sidebar layout and the shortcut
// overrides (SET-4).
// Everything else is read by its owner in Rust from the same appdb keys.

import { useSyncExternalStore } from "react";
import { keymap } from "../../lib/keys";
import { errorText, settingsApi } from "./api";
import { applyOverrides, knownOverrides } from "./keymapEdit";
import { DEFAULTS, validateSetting, type SettingKey, type SettingsSnapshot, type SettingsValues } from "./schema";
import { applyReadingPane, applySidebarCollapsed, cachedReadingPane, isSidebarCollapsed } from "./layout";
import { applyTheme } from "./theme";

interface State {
  values: SettingsValues;
  loaded: boolean;
  path: string;
  warnings: string[];
}

let state: State = { values: { ...DEFAULTS }, loaded: false, path: "", warnings: [] };
const subs = new Set<() => void>();
let loading: Promise<void> | null = null;
let loadFailed = false;
/** Bumped by each seed: a fetch that fails after a seed doesn't undo the seeded values. */
let seeded = 0;

function emit(next: State) {
  state = next;
  for (const f of subs) f();
}

function applyOwned(v: SettingsValues) {
  applyTheme(v["appearance.theme"]);
  applySidebarCollapsed(v["layout.sidebarCollapsed"]);
  applyReadingPane(v["layout.readingPane"]);
  applyOverrides(keymap, knownOverrides(keymap.definitions(), v["keys.bindings"]));
}

/** B4: take the snapshot `bootstrap` carried (src/lib/boot.ts) instead of a startup fetch. */
export function seedSettings(snap: SettingsSnapshot): void {
  const values = { ...DEFAULTS, ...(snap.values as Partial<SettingsValues>) } as SettingsValues;
  seeded++;
  loadFailed = false;
  applyOwned(values);
  emit({ values, loaded: true, path: snap.path, warnings: snap.warnings ?? [] });
  loading = Promise.resolve();
}

/** Load once (startup); later calls re-fetch. */
export function loadSettings(): Promise<void> {
  const seedAtStart = seeded;
  loading = settingsApi
    .getAll()
    .then((snap) => {
      loadFailed = false;
      const values = { ...DEFAULTS, ...(snap.values as Partial<SettingsValues>) } as SettingsValues;
      applyOwned(values);
      emit({ values, loaded: true, path: snap.path, warnings: snap.warnings ?? [] });
    })
    .catch((e) => {
      // The stored values arrived another way (a seed) while this fetch was out: keep them.
      if (seeded !== seedAtStart) return;
      loadFailed = true;
      // Defaults stay in force; the panel shows the problem. The sidebar keeps the layout that
      // was painted from the cache (main.tsx), so the store and the screen agree.
      const values = { ...state.values, "layout.sidebarCollapsed": isSidebarCollapsed(), "layout.readingPane": cachedReadingPane() ? ("right" as const) : ("off" as const) };
      emit({ ...state, values, loaded: true, warnings: [`Couldn’t load settings: ${errorText(e)}`] });
    });
  return loading;
}

export function settingsReady(): Promise<void> {
  return loading ?? loadSettings();
}

/** The last load fell back to defaults (the values are not what is stored). */
export function settingsLoadFailed(): boolean {
  return loadFailed;
}

export function getSetting<K extends SettingKey>(key: K): SettingsValues[K] {
  return state.values[key];
}

export type SetResult = { ok: true } | { ok: false; reason: string };

/** Validate locally, show at once, persist; roll back with the backend's reason on failure. */
export async function setSetting<K extends SettingKey>(key: K, value: SettingsValues[K]): Promise<SetResult> {
  const c = validateSetting(key, value);
  if (!c.ok) return { ok: false, reason: c.reason };
  const prev = state.values[key];
  const optimistic = { ...state.values, [key]: c.value };
  applyOwned(optimistic);
  emit({ ...state, values: optimistic });
  try {
    const stored = await settingsApi.set(key, c.value);
    if (JSON.stringify(stored) !== JSON.stringify(c.value)) {
      const v = { ...state.values, [key]: stored ?? DEFAULTS[key] };
      applyOwned(v);
      emit({ ...state, values: v });
    }
    return { ok: true };
  } catch (e) {
    const v = { ...state.values, [key]: prev };
    applyOwned(v);
    emit({ ...state, values: v });
    return { ok: false, reason: errorText(e) };
  }
}

export function dismissWarnings(): void {
  emit({ ...state, warnings: [] });
}

const subscribe = (f: () => void) => {
  subs.add(f);
  return () => subs.delete(f);
};

export function useSettings(): State {
  return useSyncExternalStore(subscribe, () => state, () => state);
}

/** Tests only. */
export function __resetSettingsStore(): void {
  state = { values: { ...DEFAULTS }, loaded: false, path: "", warnings: [] };
  loading = null;
  loadFailed = false;
}

/** ⌘\ / palette "Toggle sidebar" / the sidebar's button: collapse to the icon rail or expand. */
export function toggleSidebar(): Promise<SetResult> {
  const now = sidebarCollapsedNow(state);
  if (state.values["layout.sidebarCollapsed"] !== now) emit({ ...state, values: { ...state.values, "layout.sidebarCollapsed": now } });
  return setSetting("layout.sidebarCollapsed", !now);
}

/** What the screen shows: the setting once loaded, before that the layout painted from the cache. */
export function sidebarCollapsedNow(s: State = state): boolean {
  return s.loaded ? s.values["layout.sidebarCollapsed"] : isSidebarCollapsed();
}

/** The reading pane setting as the screen shows it: once loaded the setting, before that the
 *  layout cached from the last run (docs/reading-pane.md §9). */
export function readingPaneNow(s: State = state): boolean {
  return s.loaded ? s.values["layout.readingPane"] === "right" : cachedReadingPane();
}

/** ⌘⇧\ / palette / View › Reading Pane: the reading pane on or off. */
export function toggleReadingPane(): Promise<SetResult> {
  return setSetting("layout.readingPane", readingPaneNow() ? "off" : "right");
}
