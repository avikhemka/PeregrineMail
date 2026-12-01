// Toasts: one small store + one host. Used for undo ("Archived · Z to undo"),
// failures (ACT-5, with the reason), and undo-send countdowns (SND-1).
//
// A toast with a `key` replaces the live toast with the same key instead of
// stacking (so rapid E E E shows one undo toast, always for the newest action).

import { useEffect, useState, useSyncExternalStore } from "react";

export type ToastTone = "neutral" | "danger" | "progress" | "ok";

export interface ToastSpec {
  key?: string;
  tone?: ToastTone;
  text: string;
  /** Secondary line (e.g. the server's reason). */
  detail?: string;
  /** Keyboard hint shown as kbd chips, e.g. ["Z"]. */
  keys?: string[];
  keysLabel?: string;
  action?: { label: string; run: () => void };
  /** ms until it disappears; null = until dismissed/updated. Default 4 s (danger: 8 s). */
  ttl?: number | null;
  /** Epoch ms; shows a live countdown ("in 9 s") and a draining bar. */
  deadline?: number;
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

function arm(t: Toast) {
  const old = timers.get(t.id);
  if (old) clearTimeout(old);
  timers.delete(t.id);
  const ttl = t.ttl === undefined ? (t.tone === "danger" ? 8000 : 4000) : t.ttl;
  if (ttl !== null) timers.set(t.id, setTimeout(() => dismissToast(t.id), ttl));
}

export function showToast(spec: ToastSpec): number {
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
  toasts = [...toasts, t].slice(-4);
  arm(t);
  emit();
  return t.id;
}

export function updateToast(id: number, patch: Partial<ToastSpec>): void {
  const cur = toasts.find((t) => t.id === id);
  if (!cur) return;
  const next: Toast = { ...cur, ...patch };
  toasts = toasts.map((t) => (t.id === id ? next : t));
  if ("ttl" in patch) arm(next);
  emit();
}

export function dismissToast(id: number): void {
  const old = timers.get(id);
  if (old) clearTimeout(old);
  timers.delete(id);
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

function Countdown({ deadline }: { deadline: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (now >= deadline) return;
    // One timeout per displayed second while the toast is visible.
    const t = setTimeout(() => setNow(Date.now()), ((deadline - now) % 1000 || 1000) + 5);
    return () => clearTimeout(t);
  }, [now, deadline]);
  const s = Math.max(0, Math.ceil((deadline - now) / 1000));
  return <span className="toast-count">{s > 0 ? `${s}s` : "a moment"}</span>;
}

function ToastView({ t }: { t: Toast }) {
  const total = t.deadline ? Math.max(1, t.deadline - t.createdAt) : 0;
  return (
    <div className={`toast toast--${t.tone ?? "neutral"}`} role={t.tone === "danger" ? "alert" : "status"}>
      <div className="toast-main">
        <span className="toast-text">
          {t.text}
          {t.deadline && (
            <>
              {" "}
              <Countdown deadline={t.deadline} />
            </>
          )}
        </span>
        {t.detail && <span className="toast-detail">{t.detail}</span>}
      </div>
      {t.keys && (
        <span className="toast-keys" title={t.keysLabel}>
          {t.keys.map((k) => (
            <kbd key={k}>{k}</kbd>
          ))}
          {t.keysLabel && <span>{t.keysLabel}</span>}
        </span>
      )}
      {t.action && (
        <button className="toast-action" onClick={() => t.action!.run()}>
          {t.action.label}
        </button>
      )}
      <button className="toast-close" onClick={() => dismissToast(t.id)} title="Dismiss" aria-label="Dismiss">
        ×
      </button>
      {t.deadline && (
        <span
          className="toast-bar"
          style={{ animationDuration: `${Math.max(0, t.deadline - Date.now())}ms`, ["--from" as string]: String((t.deadline - Date.now()) / total) }}
        />
      )}
    </div>
  );
}
