// The one time picker for snooze (H, SNZ-1) and send later (⌘⇧L, SND-2).
//
// Presets are one keypress (1–5 while the field is empty, or ↑↓ + Enter);
// typing switches to free text parsed live by parseWhen, with the resolved time
// shown as you type. Enter applies the typed time when there is text, else the
// highlighted preset. Esc closes.

import { useEffect, useMemo, useRef, useState } from "react";
import { formatWhen, parseWhen, presets, type Preset } from "../../lib/when";
import { useCommand } from "../../app/keyboard";
import { pickerChoice } from "./model";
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
  useEffect(() => input.current?.focus(), []);

  const choose = (p: { at: Date; label: string } | null) => {
    if (!p) {
      setShake((s) => s + 1);
      return;
    }
    onPick(p.at, p.label);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown" || (e.ctrlKey && e.key === "n")) {
      e.preventDefault();
      setActive((a) => Math.min(list.length - 1, a + 1));
    } else if (e.key === "ArrowUp" || (e.ctrlKey && e.key === "p")) {
      e.preventDefault();
      setActive((a) => Math.max(0, a - 1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      choose(pickerChoice(q, parsed, list, active));
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    } else if (!q && /^[1-9]$/.test(e.key) && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const p = list[Number(e.key) - 1];
      if (p) {
        e.preventDefault();
        choose(p);
      }
    }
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
              <span className="when-resolved-label">{parsed.label}</span>
              <span className="when-resolved-hint">
                <kbd>↵</kbd> {verb}
              </span>
            </>
          ) : (
            <span className="when-resolved-miss">Not a time I know yet — try “{example}”, “2h” or “dec 24 3pm”</span>
          )
        ) : (
          <span className="when-resolved-miss">Pick one, or type any time</span>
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
            <kbd className="when-num">{i + 1}</kbd>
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
          <kbd>1</kbd>–<kbd>{list.length}</kbd> Preset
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
