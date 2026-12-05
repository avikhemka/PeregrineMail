// Settings primitives (docs/settings-redesign.md §3): one line per setting (label left, control
// right), the explanation in a hover / focus tip on the label, a ✓ on commit and the reason under
// the row on failure. Two disclosure mechanisms only: the Fold and the ⋯ RowMenu.

import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { isImeKey } from "../../lib/keys";
import { normalizeClock, DEFAULTS, type SettingKey, type SettingsValues } from "./schema";
import { setSetting, useSettings } from "./store";
import { differs, rowDef, rowsInFold } from "./registry";
import { useFoldOpen } from "./folds";

// ── saving ──────────────────────────────────────────────────────────────

export type SaveState = { kind: "idle" } | { kind: "saving" } | { kind: "ok"; n: number } | { kind: "error"; reason: string; n: number };
export type SaveResult = { ok: true } | { ok: false; reason: string } | void;

/** How long the ✓ stays after a commit. */
export const TICK_MS = 900;

const reasonOf = (e: unknown) => String((e as { message?: string })?.message ?? e);

/** One async action: ✓ for 900 ms on success; on failure the reason stays until the next success. */
export function useSaver() {
  const [st, setSt] = useState<SaveState>({ kind: "idle" });
  const t = useRef<ReturnType<typeof setTimeout>>(undefined);
  const n = useRef(0);
  useEffect(() => () => clearTimeout(t.current), []);
  const run = async (fn: () => Promise<SaveResult> | SaveResult): Promise<boolean> => {
    clearTimeout(t.current);
    setSt((s) => (s.kind === "error" ? s : { kind: "saving" }));
    try {
      const r = await fn();
      if (r && !r.ok) {
        setSt({ kind: "error", reason: r.reason, n: ++n.current });
        return false;
      }
      setSt({ kind: "ok", n: ++n.current });
      t.current = setTimeout(() => setSt({ kind: "idle" }), TICK_MS);
      return true;
    } catch (e) {
      setSt({ kind: "error", reason: reasonOf(e), n: ++n.current });
      return false;
    }
  };
  const fail = (reason: string) => setSt({ kind: "error", reason, n: ++n.current });
  return { state: st, run, fail, clear: () => setSt({ kind: "idle" }) };
}

export type Saver = ReturnType<typeof useSaver>;

/** Write settings through the store, reporting into one saver (a row that edits several keys). */
export function useSettingWriter() {
  const saver = useSaver();
  const write = <K extends SettingKey>(key: K, value: SettingsValues[K]) => saver.run(() => setSetting(key, value));
  return { ...saver, write };
}

/** One setting: its value, a setter that reports into the row, and the row's state. */
export function useSetting<K extends SettingKey>(key: K) {
  const { values } = useSettings();
  const saver = useSaver();
  return { value: values[key], set: (v: SettingsValues[K]) => saver.run(() => setSetting(key, v)), state: saver.state, saver };
}

// ── row ─────────────────────────────────────────────────────────────────

/** ✓ after a commit; the reason under the row after a failure (and one shake of the control). */
function Feedback({ state }: { state?: SaveState }) {
  if (state?.kind !== "ok") return null;
  return <span key={state.n} className="set-tick" role="img" aria-label="Saved" />;
}

export function Row({
  id,
  label,
  tip,
  value,
  state,
  menu,
  below,
  nested,
  className,
  labelFor,
  cmd,
  children,
}: {
  /** Registry row id (label and tip come from there unless given). */
  id: string;
  label?: ReactNode;
  /** Overrides the registry tip; null = none. */
  tip?: string | null;
  /** Muted secondary text before the control ("Up to date", "4 sent"). */
  value?: ReactNode;
  state?: SaveState;
  menu?: ReactNode;
  /** Full-width content under the line (chips, an inline form). */
  below?: ReactNode;
  nested?: boolean;
  className?: string;
  /** id of the control the label names. */
  labelFor?: string;
  /** The label's tip also shows this command's keys. */
  cmd?: string;
  children?: ReactNode;
}) {
  const def = rowDef(id);
  const text = label ?? def?.label ?? id;
  const tipText = tip === null ? undefined : (tip ?? def?.tip);
  const err = state?.kind === "error" ? state : null;
  const Label = labelFor ? "label" : "span";
  const ctl = useRef<HTMLSpanElement>(null);
  const errN = err?.n;
  useEffect(() => {
    const el = ctl.current;
    if (!errN || !el) return;
    // One shake per failure (restart the animation).
    el.classList.remove("is-shake");
    void el.offsetWidth;
    el.classList.add("is-shake");
  }, [errN]);
  return (
    <div className={`set-row${nested ? " is-nested" : ""}${err ? " is-bad" : ""}${className ? ` ${className}` : ""}`} data-setting-id={id}>
      <div className="set-row-line">
        <Label className="set-row-label" htmlFor={labelFor} data-tip={tipText} data-cmd={cmd}>
          <span className="set-row-text">{text}</span>
          {tipText && <span className="set-i" aria-hidden="true" />}
        </Label>
        {value !== undefined && value !== null && value !== false && <span className="set-row-value">{value}</span>}
        <span ref={ctl} className="set-row-ctl">
          <Feedback state={state} />
          {children}
          {menu}
        </span>
      </div>
      {below}
      {err && (
        <div className="set-row-err" role="alert">
          {err.reason}
        </div>
      )}
    </div>
  );
}

/** Rows of one group: one rounded container. */
export function Box({ children }: { children: ReactNode }) {
  return <div className="set-box">{children}</div>;
}

export function Empty({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="set-row set-row--empty">
      <div className="set-row-line">
        <span className="set-empty">{children}</span>
        {action && <span className="set-row-ctl">{action}</span>}
      </div>
    </div>
  );
}

export function Skeleton({ label = "Loading" }: { label?: string }) {
  return (
    <div className="set-row set-row--skel" aria-busy="true" aria-label={label}>
      <span className="skel" />
    </div>
  );
}

// ── controls ────────────────────────────────────────────────────────────

export function Switch({ checked, onChange, label, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <span className="set-switch">
      <input
        type="checkbox"
        role="switch"
        aria-label={label}
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !isImeKey(e.nativeEvent)) {
            e.preventDefault();
            if (!disabled) onChange(!checked);
          }
        }}
      />
      <span className="set-switch-track" aria-hidden="true" />
    </span>
  );
}

/** ←/→ on a segmented control: the next choice (clamped at the ends). */
export function segStep<V>(values: readonly V[], current: V, key: string): V | null {
  const i = values.indexOf(current);
  if (key === "ArrowRight") return values[Math.min(values.length - 1, i + 1)] ?? null;
  if (key === "ArrowLeft") return values[Math.max(0, i - 1)] ?? null;
  return null;
}

export function Segmented<V extends string | number>({ value, options, onChange, label, disabled }: { value: V; options: { value: V; label: string; tip?: string }[]; onChange: (v: V) => void; label: string; disabled?: boolean }) {
  return (
    <div
      className="set-seg"
      role="radiogroup"
      aria-label={label}
      aria-disabled={disabled || undefined}
      onKeyDown={(e) => {
        const next = segStep(
          options.map((o) => o.value),
          value,
          e.key,
        );
        if (next === null) return;
        e.preventDefault();
        e.stopPropagation();
        if (next !== value && !disabled) onChange(next);
        (e.currentTarget.querySelector(`[data-v="${String(next)}"]`) as HTMLElement | null)?.focus();
      }}
    >
      {options.map((o) => (
        <button
          key={String(o.value)}
          type="button"
          role="radio"
          data-v={String(o.value)}
          aria-checked={o.value === value}
          tabIndex={o.value === value ? 0 : -1}
          disabled={disabled}
          className={o.value === value ? "is-on" : undefined}
          data-tip={o.tip}
          onClick={() => o.value !== value && onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export interface SelectOption<V> {
  value: V;
  label: string;
  style?: CSSProperties;
}

export type ListStep = { kind: "move"; active: number } | { kind: "pick" } | { kind: "close" } | null;

/** Keys in an open list: ↓/↑ move (clamped), ↵ picks, Esc / Tab close. */
export function listStep(key: string, active: number, count: number): ListStep {
  if (key === "ArrowDown") return { kind: "move", active: Math.min(count - 1, active + 1) };
  if (key === "ArrowUp") return { kind: "move", active: Math.max(0, active - 1) };
  if (key === "Home") return { kind: "move", active: 0 };
  if (key === "End") return { kind: "move", active: Math.max(0, count - 1) };
  if (key === "Enter") return count ? { kind: "pick" } : null;
  if (key === "Escape" || key === "Tab") return { kind: "close" };
  return null;
}

/** Options whose label contains every typed word. */
export function filterOptions<V>(options: SelectOption<V>[], q: string): SelectOption<V>[] {
  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return options;
  return options.filter((o) => {
    const l = o.label.toLowerCase();
    return words.every((w) => l.includes(w));
  });
}

/** A select with its own listbox (fixed width; type to filter when the list is long). */
export function Select<V extends string | number | null>({
  value,
  options,
  onChange,
  label,
  disabled,
  size,
  filterAbove = 8,
}: {
  value: V;
  options: SelectOption<V>[];
  onChange: (v: V) => void;
  label: string;
  disabled?: boolean;
  /** sm: 140 px (two side by side), xs: 72 px (a number); default 200 px. */
  size?: "sm" | "xs";
  filterAbove?: number;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0);
  const btn = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const filtering = options.length > filterAbove;
  const shown = useMemo(() => (filtering ? filterOptions(options, q) : options), [options, q, filtering]);
  const cur = options.find((o) => o.value === value);

  const show = () => {
    if (disabled) return;
    setQ("");
    setActive(Math.max(0, options.findIndex((o) => o.value === value)));
    setOpen(true);
  };
  const close = (refocus: boolean) => {
    setOpen(false);
    if (refocus) btn.current?.focus();
  };
  const pick = (o: SelectOption<V> | undefined) => {
    if (!o) return;
    close(true);
    if (o.value !== value) onChange(o.value);
  };
  useEffect(() => {
    if (open && !filtering) pop.current?.focus();
  }, [open, filtering]);
  useEffect(() => {
    if (open) list.current?.querySelector(".is-active")?.scrollIntoView({ block: "nearest" });
  }, [open, active]);

  const onKey = (e: ReactKeyboardEvent) => {
    if (isImeKey(e.nativeEvent)) return;
    const step = listStep(e.key, active, shown.length);
    if (!step) return;
    e.preventDefault();
    e.stopPropagation();
    if (step.kind === "move") setActive(step.active);
    else if (step.kind === "pick") {
      if (!e.repeat) pick(shown[active]);
    } else close(e.key === "Escape");
  };

  return (
    <span className={`set-select-wrap${size ? ` is-${size}` : ""}`}>
      <button
        ref={btn}
        type="button"
        className="set-select"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`${label}: ${cur?.label ?? String(value ?? "")}`}
        disabled={disabled}
        style={cur?.style}
        onMouseDown={(e) => open && e.preventDefault()}
        onClick={() => (open ? close(true) : show())}
        onKeyDown={(e) => {
          if ((e.key === "Enter" || e.key === " ") && !isImeKey(e.nativeEvent) && !open) {
            e.preventDefault();
            show();
          }
        }}
      >
        <span className="set-select-text">{cur?.label ?? String(value ?? "")}</span>
        <span className="set-select-chev" aria-hidden="true" />
      </button>
      {open && (
        <div
          ref={pop}
          className="set-pop"
          tabIndex={-1}
          onKeyDown={onKey}
          onBlur={(e) => {
            if (!pop.current?.contains(e.relatedTarget as Node | null)) close(false);
          }}
        >
          {filtering && (
            <input
              autoFocus
              className="set-field set-pop-search"
              placeholder="Filter"
              aria-label={`Filter ${label}`}
              value={q}
              spellCheck={false}
              onChange={(e) => {
                setQ(e.target.value);
                setActive(0);
              }}
            />
          )}
          {shown.length === 0 ? (
            <div className="set-pop-empty">No match</div>
          ) : (
            <ul ref={list} className="set-pop-list scroll" role="listbox" aria-label={label}>
              {shown.map((o, i) => (
                <li
                  key={String(o.value)}
                  role="option"
                  aria-selected={o.value === value}
                  className={`set-pop-opt${i === active ? " is-active" : ""}${o.value === value ? " is-current" : ""}`}
                  style={o.style}
                  onMouseMove={() => setActive(i)}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => pick(o)}
                >
                  {o.label}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </span>
  );
}

/** A key in a draft field: ↵ commits (by leaving the field); Esc with an edit puts the stored value
 *  back (and goes no further); Esc with nothing edited is the panel's (leave the field, close). */
export function draftKey(key: string, text: string, value: string): "commit" | "revert" | null {
  if (key === "Enter") return "commit";
  if (key === "Escape" && text !== value) return "revert";
  return null;
}

/** Commit on blur or ↵; Esc (in the field) puts the stored value back first. */
function useDraft(value: string, commit: (s: string) => void) {
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  return {
    value: text,
    onChange: (e: { target: { value: string } }) => setText(e.target.value),
    onBlur: () => text !== value && commit(text),
    onKeyDown: (e: ReactKeyboardEvent<HTMLInputElement>) => {
      if (isImeKey(e.nativeEvent)) return;
      const step = draftKey(e.key, text, value);
      if (step === "commit") (e.target as HTMLInputElement).blur();
      else if (step === "revert") {
        e.preventDefault();
        e.stopPropagation();
        setText(value);
      }
    },
  };
}

export function NumberField({ value, onCommit, label, unit, min, max, tip }: { value: number; onCommit: (n: number) => void; label: string; unit?: string; min?: number; max?: number; tip?: string }) {
  const d = useDraft(String(value), (s) => {
    const n = Number(s.replace(/[,\s]/g, ""));
    onCommit(Number.isFinite(n) && s.trim() !== "" ? n : NaN);
  });
  const range = min !== undefined && max !== undefined ? `${min.toLocaleString("en-US")}–${max.toLocaleString("en-US")}` : undefined;
  return (
    <span className={`set-num${unit ? " has-unit" : ""}`}>
      <input className="set-field set-field--num" inputMode="numeric" aria-label={label} data-tip={tip && range ? `${tip} (${range})` : (tip ?? range)} {...d} />
      {unit && <span className="set-unit">{unit}</span>}
    </span>
  );
}

export function TimeField({ value, onCommit, label, tip }: { value: string; onCommit: (v: string) => void; label: string; tip?: string }) {
  const d = useDraft(value, (s) => onCommit(normalizeClock(s) ?? s));
  return <input className="set-field set-field--time" inputMode="numeric" aria-label={label} data-tip={tip} spellCheck={false} {...d} />;
}

export function TextField({ value, onCommit, label, placeholder }: { value: string; onCommit: (v: string) => void; label: string; placeholder?: string }) {
  const d = useDraft(value, (s) => onCommit(s.trim()));
  return <input className="set-field set-field--text" aria-label={label} placeholder={placeholder} spellCheck={false} {...d} />;
}

/** Editable list of short strings (domains, addresses): chips with a hover ×, and "+ Add". */
export function ChipList({
  values,
  onChange,
  normalize,
  placeholder,
  label,
  invalidText,
  empty,
}: {
  values: string[];
  onChange: (next: string[]) => void;
  normalize: (s: string) => string | null;
  placeholder: string;
  label: string;
  invalidText: (s: string) => string;
  empty?: string;
}) {
  const [adding, setAdding] = useState(false);
  const [text, setText] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const add = (raw: string): boolean => {
    const parts = raw.split(/[\s,;]+/).filter(Boolean);
    if (!parts.length) return true;
    const next = [...values];
    for (const p of parts) {
      const n = normalize(p);
      if (!n) {
        setErr(invalidText(p));
        return false;
      }
      if (!next.includes(n)) next.push(n);
    }
    setErr(null);
    setText("");
    if (next.length !== values.length) onChange(next);
    return true;
  };
  return (
    <div className="set-chips-wrap">
      <ul className="set-chips" aria-label={label}>
        {values.map((v) => (
          <li key={v} className="set-chip">
            <span className="set-chip-text">{v}</span>
            <button type="button" className="set-chip-x" onClick={() => onChange(values.filter((x) => x !== v))} data-tip={`Remove ${v}`} aria-label={`Remove ${v}`} />
          </li>
        ))}
        {values.length === 0 && !adding && empty && <li className="set-empty">{empty}</li>}
        <li>
          {adding ? (
            <input
              className={`set-field set-chips-input${err ? " is-bad" : ""}`}
              autoFocus
              value={text}
              placeholder={placeholder}
              aria-label={`Add to ${label}`}
              aria-invalid={!!err}
              spellCheck={false}
              autoCapitalize="off"
              onChange={(e) => {
                setText(e.target.value);
                setErr(null);
              }}
              onKeyDown={(e) => {
                if (isImeKey(e.nativeEvent)) return;
                if (e.key === "Enter" || e.key === ",") {
                  e.preventDefault();
                  add(text);
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  setText("");
                  setErr(null);
                  setAdding(false);
                }
              }}
              onPaste={(e) => {
                const t = e.clipboardData.getData("text");
                if (/[\s,;]/.test(t.trim())) {
                  e.preventDefault();
                  add(t);
                }
              }}
              onBlur={() => {
                if (!text.trim() || add(text)) setAdding(false);
              }}
            />
          ) : (
            <button type="button" className="set-chip-add" onClick={() => setAdding(true)} aria-label={`Add to ${label}`}>
              + Add
            </button>
          )}
        </li>
      </ul>
      {err && (
        <div className="set-row-err" role="alert">
          {err}
        </div>
      )}
    </div>
  );
}

// ── disclosure ──────────────────────────────────────────────────────────

/** A row that expands rows in place. Children mount only while open. The 5 px dot on a closed
 *  fold: something inside differs from its default (from the registry rows' `keys`, unless given). */
export function Fold({ id, rowId, label, tip, count, changed, nested, state, children }: { id: string; rowId?: string; label: ReactNode; tip?: string; count?: ReactNode; changed?: boolean; nested?: boolean; state?: SaveState; children: () => ReactNode }) {
  const [open, setOpen] = useFoldOpen(id);
  const { values } = useSettings();
  const keys = useMemo(() => rowsInFold(id).flatMap((r) => r.keys ?? []), [id]);
  const dirty = changed ?? differs(values, DEFAULTS, keys);
  const def = rowId ? rowDef(rowId) : undefined;
  const tipText = tip ?? def?.tip;
  return (
    <div className={`set-fold-wrap${open ? " is-open" : ""}`}>
      <button type="button" className={`set-row set-fold${nested ? " is-nested" : ""}`} aria-expanded={open} data-setting-id={rowId} onClick={() => setOpen(!open)}>
        <span className="set-row-line">
          <span className="set-row-label" data-tip={tipText}>
            <span className="set-row-text">{label}</span>
            {tipText && <span className="set-i" aria-hidden="true" />}
          </span>
          {count !== undefined && count !== null && <span className="set-row-value">{count}</span>}
          <span className="set-row-ctl">
            <Feedback state={state} />
            {dirty && !open && <span className="set-fold-dot" data-tip="Changed inside" aria-label="Changed inside" />}
            <span className="set-fold-chev" aria-hidden="true" />
          </span>
        </span>
      </button>
      {state?.kind === "error" && (
        <div className="set-row-err set-fold-err" role="alert">
          {state.reason}
        </div>
      )}
      {open && <div className="set-fold-body">{children()}</div>}
    </div>
  );
}

export interface MenuItem {
  label: string;
  onSelect: () => void;
  danger?: boolean;
  disabled?: boolean;
}

/** ⋯ row actions: shown on row hover or focus (always when `warn` or `shown`). ↓/↑ move, ↵ runs,
 *  Esc closes. With no items it draws nothing, or an empty 24 px slot with `keepSlot` (a list where
 *  some sibling has a ⋯, so every control ends on the same line). */
export function RowMenu({ items, label, warn, shown, keepSlot }: { items: MenuItem[]; label: string; warn?: boolean; shown?: boolean; keepSlot?: boolean }) {
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const close = (refocus: boolean) => {
    setOpen(false);
    if (refocus) btn.current?.focus();
  };
  useEffect(() => {
    if (open) pop.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
  }, [open]);
  if (!items.length) return keepSlot ? <span className="set-more-wrap set-more-slot" aria-hidden="true" /> : null;
  return (
    <span className={`set-more-wrap${warn || shown ? " is-warn" : ""}${open ? " is-open" : ""}`}>
      <button
        ref={btn}
        type="button"
        className="set-more"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={label}
        data-tip={label}
        onMouseDown={(e) => open && e.preventDefault()}
        onClick={() => (open ? close(true) : setOpen(true))}
      />
      {open && (
        <div
          ref={pop}
          className="set-pop set-pop--menu"
          role="menu"
          aria-label={label}
          onBlur={(e) => {
            if (!pop.current?.contains(e.relatedTarget as Node | null)) close(false);
          }}
          onKeyDown={(e) => {
            const all = [...(pop.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? [])];
            const i = all.indexOf(document.activeElement as HTMLButtonElement);
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              e.stopPropagation();
              all[Math.max(0, Math.min(all.length - 1, i + (e.key === "ArrowDown" ? 1 : -1)))]?.focus();
            } else if (e.key === "Escape" || e.key === "Tab") {
              e.preventDefault();
              e.stopPropagation();
              close(true);
            }
          }}
        >
          {items.map((it) => (
            <button
              key={it.label}
              type="button"
              role="menuitem"
              className={it.danger ? "is-danger" : undefined}
              disabled={it.disabled}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                close(true);
                it.onSelect();
              }}
            >
              {it.label}
            </button>
          ))}
        </div>
      )}
    </span>
  );
}

/** After a confirm (or anything focused) unmounts: focus whatever took its place in the same parent
 *  (the row that came back, or the next row when it was deleted), else the active section. */
export function restoreFocusAt(parent: Element | null, index: number): void {
  requestAnimationFrame(() => {
    const a = document.activeElement;
    if (a && a !== document.body && a.isConnected) return;
    const kids = parent?.isConnected ? [...parent.children] : [];
    for (const el of [kids[index], kids[index + 1], kids[index - 1]]) {
      const f = el?.matches("button:not(:disabled)") ? (el as HTMLElement) : el?.querySelector<HTMLElement>(".set-row-label .set-row-btn:not(:disabled), .set-more, button:not(:disabled), input:not(:disabled)");
      if (f) {
        f.focus({ preventScroll: true });
        return;
      }
    }
    document.querySelector<HTMLElement>(".set-nav-item.is-active")?.focus({ preventScroll: true });
  });
}

/** Stable (module-level), so React calls it only on mount and unmount: remember where the confirm
 *  sat, and on unmount put the cursor on what took its place. */
const confirmRef = (el: HTMLDivElement | null) => {
  if (!el) return;
  const parent = el.parentElement;
  const index = parent ? [...parent.children].indexOf(el) : -1;
  return () => restoreFocusAt(parent, index);
};

/** An inline confirm in place of a row: one sentence, Cancel, and the danger action. Esc cancels.
 *  A held ↵ (the one that chose "Remove…") never confirms: only a fresh press does. Focus goes back
 *  to the row that replaces it. */
export function Confirm({ text, action, onConfirm, onCancel, busy }: { text: ReactNode; action: string; onConfirm: () => void; onCancel: () => void; busy?: boolean }) {
  return (
    <div
      ref={confirmRef}
      className="set-row set-confirm"
      role="alertdialog"
      aria-label={typeof text === "string" ? text : action}
      onKeyDown={(e) => {
        if (e.key === "Escape" && !isImeKey(e.nativeEvent)) {
          e.preventDefault();
          e.stopPropagation();
          onCancel();
        }
      }}
    >
      <div className="set-row-line">
        <span className="set-confirm-text">{text}</span>
        <span className="set-row-ctl">
          <button type="button" className="set-btn set-btn--quiet" onClick={onCancel}>
            Cancel
          </button>
          <button type="button" className="set-btn set-btn--danger" autoFocus disabled={busy} onClick={onConfirm} onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && e.repeat && e.preventDefault()}>
            {action}
          </button>
        </span>
      </div>
    </div>
  );
}

export function Kbd({ seq }: { seq: string[] }) {
  return (
    <span className="set-kbd">
      {seq.map((k, i) => (
        <kbd key={i}>{k}</kbd>
      ))}
    </span>
  );
}
