// Small controls shared by the settings sections.

import { useEffect, useRef, useState, type ReactNode } from "react";
import { setSetting } from "./store";
import type { SettingKey, SettingsValues } from "./schema";
import { isImeKey } from "../../lib/keys";

export type SaveState = { kind: "idle" } | { kind: "saving" } | { kind: "saved"; at: number } | { kind: "error"; reason: string };

/** Track one async save; "Saved" fades after 1.6 s. */
export function useSaver() {
  const [st, setSt] = useState<SaveState>({ kind: "idle" });
  const t = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(t.current), []);
  const run = async (fn: () => Promise<{ ok: true } | { ok: false; reason: string } | void>) => {
    clearTimeout(t.current);
    setSt({ kind: "saving" });
    try {
      const r = await fn();
      if (r && !r.ok) {
        setSt({ kind: "error", reason: r.reason });
        return false;
      }
      setSt({ kind: "saved", at: Date.now() });
      t.current = setTimeout(() => setSt({ kind: "idle" }), 1600);
      return true;
    } catch (e) {
      setSt({ kind: "error", reason: String((e as { message?: string })?.message ?? e) });
      return false;
    }
  };
  return { state: st, run, clear: () => setSt({ kind: "idle" }) };
}

export function SaveNote({ state }: { state: SaveState }) {
  if (state.kind === "idle") return null;
  if (state.kind === "error")
    return (
      <span className="set-note is-bad" role="alert">
        {state.reason}
      </span>
    );
  return (
    <span className={`set-note${state.kind === "saved" ? " is-saved" : ""}`} role="status">
      {state.kind === "saving" ? "Saving…" : "Saved"}
    </span>
  );
}

/** Write one setting through the store, reporting into a saver. */
export function useSettingWriter() {
  const saver = useSaver();
  const write = <K extends SettingKey>(key: K, value: SettingsValues[K]) => saver.run(() => setSetting(key, value));
  return { ...saver, write };
}

export function Toggle({ checked, onChange, label, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <span className="set-switch">
      <input type="checkbox" role="switch" aria-label={label} checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span className="set-switch-track" aria-hidden="true" />
    </span>
  );
}

/** A labelled row: title + help on the left, control on the right. */
export function Row({ title, help, children, htmlFor, aside }: { title: ReactNode; help?: ReactNode; children: ReactNode; htmlFor?: string; aside?: ReactNode }) {
  return (
    <div className="set-row">
      <div className="set-row-text">
        {htmlFor ? (
          <label className="set-row-title" htmlFor={htmlFor}>
            {title}
          </label>
        ) : (
          <span className="set-row-title">{title}</span>
        )}
        {help && <p className="set-help">{help}</p>}
        {aside}
      </div>
      <div className="set-row-ctl">{children}</div>
    </div>
  );
}

export function Group({ title, children, aside, id }: { title: string; children: ReactNode; aside?: ReactNode; id?: string }) {
  return (
    <section className="set-group" aria-labelledby={id}>
      <h3 className="set-group-h" id={id}>
        <span>{title}</span>
        {aside && <span className="set-group-aside">{aside}</span>}
      </h3>
      {children}
    </section>
  );
}

/**
 * Editable list of short strings (domains, addresses): chips with a remove button on hover,
 * an input that adds on Enter / comma / paste, and inline validation.
 */
export function ChipList({
  values,
  onChange,
  normalize,
  placeholder,
  label,
  invalidText,
  empty,
  filterAbove = 12,
}: {
  values: string[];
  onChange: (next: string[]) => void;
  normalize: (s: string) => string | null;
  placeholder: string;
  label: string;
  invalidText: (s: string) => string;
  empty?: ReactNode;
  filterAbove?: number;
}) {
  const [text, setText] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const add = (raw: string) => {
    const parts = raw.split(/[\s,;]+/).filter(Boolean);
    if (!parts.length) return;
    const next = [...values];
    for (const p of parts) {
      const n = normalize(p);
      if (!n) {
        setErr(invalidText(p));
        return;
      }
      if (!next.includes(n)) next.push(n);
    }
    setErr(null);
    setText("");
    if (next.length !== values.length) onChange(next);
  };
  const filtering = values.length > filterAbove && text.trim() !== "";
  const shown = filtering ? values.filter((v) => v.includes(text.trim().toLowerCase())) : values;
  return (
    <div className="set-chips-wrap">
      <ul className="set-chips" aria-label={label}>
        {shown.map((v) => (
          <li key={v} className="set-chip">
            <span className="set-chip-text" data-tip={v}>
              {v}
            </span>
            <button className="set-chip-x" onClick={() => onChange(values.filter((x) => x !== v))} data-tip={`Remove ${v}`} aria-label={`Remove ${v}`}>
              ×
            </button>
          </li>
        ))}
        {values.length === 0 && empty && <li className="set-chips-empty">{empty}</li>}
        {filtering && shown.length === 0 && <li className="set-chips-empty">Nothing matches “{text.trim()}” — press ↵ to add it.</li>}
      </ul>
      <input
        className={`set-field set-chips-input${err ? " is-bad" : ""}`}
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
          } else if (e.key === "Backspace" && !text && values.length) {
            onChange(values.slice(0, -1));
          }
        }}
        onPaste={(e) => {
          const t = e.clipboardData.getData("text");
          if (/[\s,;]/.test(t.trim())) {
            e.preventDefault();
            add(t);
          }
        }}
        onBlur={() => text.trim() && add(text)}
      />
      {err && (
        <p className="set-help is-bad" role="alert">
          {err}
        </p>
      )}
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
