// The one time picker for snooze (H, SNZ-1) and send later (⌘⇧L, SND-2).
//
// Key model: the caret is always in the time field, so every printable key types
// into it (a digit starts "2w", "3d 9am", "dec 24"; it never picks a preset).
// The typed text is parsed live by parseWhen and the resolved time shown under the
// field ("2w → Wed 17 Dec 8:00 AM"). Presets are ⌘1–⌘N, or ↑/↓ + Enter while the
// field is empty. Enter applies the typed time when there is text; text that does
// not parse makes Enter do nothing (the field shakes, the line says it can't read
// it). Esc closes. See whenPickerKey in model.ts.

import { useEffect, useMemo, useRef, useState } from "react";
import { formatWhen, parseWhen, presets, type Preset } from "../../lib/when";
import { useCommand } from "../../app/keyboard";
import { pickerChoice, whenPickerKey } from "./model";
import "./snooze.css";

export interface WhenPickerProps {
  /** Header, e.g. "Snooze 3 conversations" / "Send later". */
  title: string;
  /** Verb on the Enter hint: "Snooze", "Schedule". */
  verb: string;
  /** The current time when editing (unix seconds), shown under the header. */
  current?: number | null;
  /** Inline (inside the composer) rather than a centred modal. */
  inline?: boolean;
  onPick: (at: Date, label: string) => void;
  onClose: () => void;
  /** Injected clock (tests / measurement). */
  now?: Date;
}

const EXAMPLES = ["mon 9am", "2h", "tomorrow evening", "fri 5pm", "dec 24", "next week"];

export function WhenPicker({ title, verb, current, inline, onPick, onClose, now: nowProp }: WhenPickerProps) {
  const [now] = useState(() => nowProp ?? new Date());
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0);
  const [shake, setShake] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const list: Preset[] = useMemo(() => presets(now), [now]);
  const parsed = useMemo(() => (q.trim() ? parseWhen(q, now) : null), [q, now]);
  const example = useMemo(() => EXAMPLES[Math.floor(now.getMinutes() / 10) % EXAMPLES.length], [now]);

  useCommand("nav.back", () => onClose());
  // Again after a shake: the shake remounts the field (key={shake}), and the caret must stay in it.
  useEffect(() => input.current?.focus(), [shake]);

  const choose = (p: { at: Date; label: string } | null) => {
    if (!p) {
      setShake((s) => s + 1);
      return;
    }
    onPick(p.at, p.label);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    const k = whenPickerKey({
      key: e.key,
      code: e.code,
      metaKey: e.metaKey,
      ctrlKey: e.ctrlKey,
      altKey: e.altKey,
      shiftKey: e.shiftKey,
      isComposing: e.nativeEvent.isComposing,
      keyCode: e.keyCode,
    });
    if (!k) return; // the field's own key: digits and letters type, ⌘A / ⌘C / ⌘V / ← → edit, IME composes
    e.preventDefault();
    e.stopPropagation();
    if (k.kind === "preset") {
      const p = list[k.index];
      if (p) choose(p);
    } else if (k.kind === "move") {
      setActive((a) => Math.max(0, Math.min(list.length - 1, a + k.dir)));
    } else if (k.kind === "enter") {
      choose(pickerChoice(q, parsed, list, active));
    } else onClose();
  };

  const typing = q.trim().length > 0;
  const card = (
    <div
      className={`palette when${inline ? " when--inline" : ""}`}
      role="dialog"
      aria-label={title}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <div className="picker-head when-head">
        <span>{title}</span>
        {current != null && (
          <span className="picker-note">Now {formatWhen(new Date(current * 1000), now)}</span>
        )}
      </div>
      <input
        ref={input}
        className={`palette-input when-input${shake ? " is-shake" : ""}`}
        key={shake}
        placeholder={`A time — try “${example}”`}
        value={q}
        spellCheck={false}
        autoComplete="off"
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={onKeyDown}
        aria-describedby="when-resolved"
        aria-activedescendant={!typing && list[active] ? `when-${list[active].id}` : undefined}
        aria-controls="when-list"
      />
      <div id="when-resolved" className={`when-resolved${typing ? (parsed ? " is-ok" : " is-bad") : ""}`} aria-live="polite">
        {typing ? (
          parsed ? (
            <>
              <span className="when-resolved-label">
                <span className="when-resolved-q">{q.trim()}</span> → {parsed.label}
              </span>
              <span className="when-resolved-hint">
                <kbd>↵</kbd> {verb}
              </span>
            </>
          ) : (
            <span className="when-resolved-miss">Can’t read “{q.trim()}” as a time — try “{example}”, “2w” or “dec 24 3pm”</span>
          )
        ) : (
          <span className="when-resolved-miss">
                Type a time, or <kbd>⌘1</kbd>–<kbd>⌘{list.length}</kbd>
              </span>
        )}
      </div>
      <ul className={`palette-list when-list${typing ? " is-dim" : ""}`} id="when-list" role="listbox">
        {list.map((p, i) => (
          <li
            key={p.id}
            id={`when-${p.id}`}
            role="option"
            aria-selected={!typing && i === active}
            className={`palette-item when-item${!typing && i === active ? " is-active" : ""}`}
            onMouseMove={() => setActive(i)}
            onClick={() => choose(p)}
            title={`${p.name}: ${p.at.toLocaleString(undefined, { dateStyle: "full", timeStyle: "short" })}`}
          >
            <kbd className="when-num">⌘{i + 1}</kbd>
            <span className="palette-title">{p.name}</span>
            <span className="when-at">{p.label}</span>
          </li>
        ))}
      </ul>
      <div className="palette-foot picker-foot">
        <span>
          <kbd>↵</kbd> {verb}
        </span>
        <span>
          <kbd>⌘1</kbd>–<kbd>⌘{list.length}</kbd> or <kbd>↑</kbd><kbd>↓</kbd> Preset
        </span>
        <span>
          <kbd>Esc</kbd> Cancel
        </span>
      </div>
    </div>
  );
  if (inline) return <div className="when-anchor">{card}</div>;
  return (
    <div className="modal-scrim palette-scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      {card}
    </div>
  );
}
