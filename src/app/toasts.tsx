// Toasts: one small store + one host. P4 "toast diet": a toast is for what the user can't
// otherwise see: a failure (ACT-5, with the reason), an undo for something that is not
// obvious on screen (Trash, Move, Mute, bulk actions), and "Sent · Undo" for the undo-send
// window (SND-1). Routine E / S / U say nothing: the row leaving or changing is the
// feedback, and Z still undoes them. Compact, bottom-left of the mail column (the sync
// indicator is bottom-right), ~3 s.
//
// A toast with a `key` replaces the live toast with the same key instead of stacking (so
// rapid # # # shows one undo toast, always for the newest action).

import { useSyncExternalStore } from "react";

export type ToastTone = "neutral" | "danger" | "progress" | "ok";

/** Default lifetime of a toast (danger: DANGER_TTL_MS). */
export const TOAST_TTL_MS = 3000;
export const DANGER_TTL_MS = 8000;
/** At most this many on screen (they sit over the bottom of the list). */
const MAX_TOASTS = 3;

export interface ToastSpec {
  key?: string;
  tone?: ToastTone;
  text: string;
  /** Secondary line (e.g. the server's reason). */
  detail?: string;
  /** Keyboard hint shown as kbd chips, e.g. ["Z"]. */
  keys?: string[];
  /** Tooltip for the kbd chips (e.g. "to undo"). */
  keysLabel?: string;
  action?: { label: string; run: () => void };
  /** ms until it disappears; null = until dismissed/updated. Default 3 s (danger: 8 s). */
  ttl?: number | null;
}

export interface Toast extends ToastSpec {
  id: number;
  createdAt: number;
}

type Listener = () => void;
let toasts: readonly Toast[] = [];
const listeners = new Set<Listener>();
const timers = new Map<number, ReturnType<typeof setTimeout>>();
let nextId = 1;

function emit() {
  for (const l of listeners) l();
}

function disarm(id: number) {
  const old = timers.get(id);
  if (old) clearTimeout(old);
  timers.delete(id);
}

function arm(t: Toast) {
  disarm(t.id);
  const ttl = t.ttl === undefined ? (t.tone === "danger" ? DANGER_TTL_MS : TOAST_TTL_MS) : t.ttl;
  if (ttl !== null) timers.set(t.id, setTimeout(() => dismissToast(t.id), ttl));
}

const advertisesZ = (keys?: string[]) => !!keys?.includes("Z");

/** Only the newest toast may show the Z chip: Z undoes the newest action, so an older toast's
 *  chip would promise an undo Z no longer does (its Undo button still works). */
export function dropUndoKeys(except?: number): void {
  let hit = false;
  const next = toasts.map((t) => {
    if (t.id === except || !advertisesZ(t.keys)) return t;
    hit = true;
    const keys = t.keys!.filter((k) => k !== "Z");
    return { ...t, keys: keys.length ? keys : undefined, keysLabel: keys.length ? t.keysLabel : undefined };
  });
  if (!hit) return;
  toasts = next;
  emit();
}

export function showToast(spec: ToastSpec): number {
  const id = showToastInner(spec);
  if (advertisesZ(spec.keys)) dropUndoKeys(id);
  return id;
}

function showToastInner(spec: ToastSpec): number {
  if (spec.key) {
    const cur = toasts.find((t) => t.key === spec.key);
    if (cur) {
      const next: Toast = { ...spec, id: cur.id, createdAt: Date.now() };
      toasts = toasts.map((t) => (t.id === cur.id ? next : t));
      arm(next);
      emit();
      return cur.id;
    }
  }
  const t: Toast = { ...spec, id: nextId++, createdAt: Date.now() };
  const all = [...toasts, t];
  for (const gone of all.slice(0, -MAX_TOASTS)) disarm(gone.id);
  toasts = all.slice(-MAX_TOASTS);
  arm(t);
  emit();
  return t.id;
}

/** Patch a live toast. False when it has gone (dismissed or expired). */
export function updateToast(id: number, patch: Partial<ToastSpec>): boolean {
  const cur = toasts.find((t) => t.id === id);
  if (!cur) return false;
  const next: Toast = { ...cur, ...patch };
  toasts = toasts.map((t) => (t.id === id ? next : t));
  if ("ttl" in patch) arm(next);
  emit();
  if (advertisesZ(patch.keys)) dropUndoKeys(id);
  return true;
}

export function dismissToast(id: number): void {
  disarm(id);
  if (!toasts.some((t) => t.id === id)) return;
  toasts = toasts.filter((t) => t.id !== id);
  emit();
}

export function dismissToastKey(key: string): void {
  const t = toasts.find((x) => x.key === key);
  if (t) dismissToast(t.id);
}

function subscribe(l: Listener) {
  listeners.add(l);
  return () => listeners.delete(l);
}

/** A toast still on screen, by id (undefined once dismissed or expired). */
export function liveToast(id: number): Toast | undefined {
  return toasts.find((t) => t.id === id);
}

export function useToasts(): readonly Toast[] {
  return useSyncExternalStore(subscribe, () => toasts);
}

/** `top`: the composer owns the bottom of the window, so toasts move up. */
export function ToastHost({ top = false }: { top?: boolean }) {
  const list = useToasts();
  if (list.length === 0) return null;
  return (
    <div className={`toasts${top ? " toasts--top" : ""}`} role="region" aria-label="Notifications" aria-live="polite">
      {list.map((t) => (
        <ToastView key={t.id} t={t} />
      ))}
    </div>
  );
}

function ToastView({ t }: { t: Toast }) {
  return (
    <div className={`toast toast--${t.tone ?? "neutral"}`} role={t.tone === "danger" ? "alert" : "status"}>
      <div className="toast-main">
        <span className="toast-text">{t.text}</span>
        {t.detail && <span className="toast-detail">{t.detail}</span>}
      </div>
      {t.keys && (
        <span className="toast-keys" data-tip={t.keysLabel}>
          {t.keys.map((k) => (
            <kbd key={k}>{k}</kbd>
          ))}
        </span>
      )}
      {t.action && (
        // A click on a toast never takes focus from the field or composer the owner is in.
        <button className="toast-action" onMouseDown={(e) => e.preventDefault()} onClick={() => t.action!.run()}>
          {t.action.label}
        </button>
      )}
      <button className="toast-close" onMouseDown={(e) => e.preventDefault()} onClick={() => dismissToast(t.id)} data-tip="Dismiss" aria-label="Dismiss">
        ×
      </button>
    </div>
  );
}
