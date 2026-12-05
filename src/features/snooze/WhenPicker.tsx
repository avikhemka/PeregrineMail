// The one time picker for Remind me (H and ⌘⇧H, docs/remind-me.md §3), send later (⌘⇧L,
// SND-2) and Think later until… (⌥T).
//
// Key model: the caret is always in the time field, so every printable key types
// into it (a digit starts "2w", "3d 9am", "dec 24"; it never picks a preset).
// The typed text is parsed live by parseWhen (natural language, time zones; settings
// `when.*`) and the resolved time shown under the field with every guess it made
// ("tom 10 EDT → Sat 5 Dec, 10:00 EST · 20:45 your time (Kathmandu)" + "typed EDT; New
// York is on EST that day"). Presets are ⌘1–⌘N, or ↑/↓ + Enter while the field is empty.
// Enter applies the typed time when there is text; text that does not parse makes Enter do
// nothing (the field shakes, the line says why). Esc closes. Remind me (`mode`): Tab switches
// "if no reply" ↔ "regardless" (Superhuman's key; ⌘⇧H / ⌥⌘R too) and ⇧Tab reaches the
// options row (mode, Remove), ⇧Tab or ↑ back to the field. Pickers with no mode: Tab moves to
// the options row. See whenPickerKey in model.ts.

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { isWhenOk, parseWhen, presets, type Preset, type WhenOk, type WhenResult } from "../../lib/when";
import { useCommand } from "../../app/keyboard";
import { chordFromEvent, isImeKey, keymap } from "../../lib/keys";
import { pickerChoice, remindPickerKey, whenPickerKey } from "./model";
import { isRelativeInput, modeText, remindWhen } from "./remind";
import { whenOptions } from "./whenSettings";
import "./snooze.css";

export interface WhenOption {
  id: string;
  label: string;
  /** Shown pressed (a mode that is on). */
  pressed?: boolean;
  /** Hover tooltip (app/tooltip.ts); `cmd`: the keymap command whose keys also pick it. */
  tip?: string;
  cmd?: string;
  onSelect: () => void;
}

/** Remind me's mode (docs/remind-me.md §3): shown in the header, switched by Tab, ⌘⇧H / ⌥⌘R
 *  and the options row. */
export interface WhenMode {
  ifNoReply: boolean;
  set: (ifNoReply: boolean) => void;
}

export const IF_NO_REPLY_TIP = "Comes back at the time, unless someone writes first. Then it comes back with their reply.";
export const REGARDLESS_TIP = "Comes back at the time, even if someone writes first.";

export interface WhenPickerProps {
  /** Header, e.g. "Remind me about 3 conversations" / "Send later". */
  title: string;
  /** Hover tooltip on the title (Remind me: "No time in mind? T puts it on Think later."). */
  titleTip?: string;
  /** Verb on the Enter hint: "Remind", "Schedule", "Bring back". */
  verb: string;
  /** Remind me: the mode (header note, Tab / ⌘⇧H switch it, If no reply / Regardless options). */
  mode?: WhenMode;
  /** Remind me on an existing reminder: "Remove reminder" in the options row (and ⌫ in the
   *  empty field). */
  onRemove?: () => void;
  /** Remind me on an existing reminder: ↵ in the empty field after the mode was switched keeps
   *  its time and saves the new mode (nothing is saved before ↵; Esc leaves it as it was). */
  onKeep?: () => void;
  /** The current time when editing (unix seconds), shown under the header. */
  current?: number | null;
  /** Shown after the title ("· if no reply"); with `mode`, defaults to the mode. */
  headerNote?: ReactNode;
  /** Inline (inside the composer) rather than a centred modal. */
  inline?: boolean;
  /** Typed presets ("1d", "2d", …) instead of the Snooze / Send later ones. */
  presetInputs?: readonly { id: string; name: string; input: string }[];
  /**
   * What relative input counts from (Remind with Send later set: the send time). Only
   * durations ("2d", "in 3 days") and the presets count from it; anything else ("tom",
   * "mon 9am", "3pm") is read against the real now.
   */
  base?: Date;
  /** A further check on a readable time (Remind: after the send, within a year); the reason, or null. */
  validate?: (r: WhenOk) => string | null;
  /** The options row (reached with Tab, or ⇧Tab when the picker has a mode). */
  options?: WhenOption[];
  /** A key the picker's owner handles first (⌘⇧H toggles the Remind mode); true = handled. */
  onKey?: (e: React.KeyboardEvent) => boolean;
  /** `input` is what was typed ("" for a preset), `result` the parse (presets too). */
  onPick: (at: Date, label: string, input: string, result?: WhenOk) => void;
  onClose: () => void;
  /** Injected clock (tests / measurement). */
  now?: Date;
}

// Bench hook (dev and bench builds only; bench/ui/run.mjs ui.when_keystroke_preview):
// window.__pgWhenPreview = keydown in the time field → its preview committed to the DOM (ms).
declare global {
  interface Window {
    __pgWhenPreview?: number[];
  }
}
const timing = import.meta.env.DEV;
let typedAt = -1;
if (timing && typeof window !== "undefined") {
  window.addEventListener("keydown", (e) => {
    if ((e.target as HTMLElement | null)?.classList?.contains("when-input")) typedAt = performance.now();
  }, true);
}

const EXAMPLES = ["tom 9am", "2d", "tom morn sg time", "fri 5pm", "dec 24", "later", "tom 10 EDT", "td3p"];

export function WhenPicker({ title, titleTip, verb, mode, onRemove, onKeep, current, headerNote: note, inline, presetInputs, base, validate, options: extra, onKey, onPick, onClose, now: nowProp }: WhenPickerProps) {
  const headerNote = note ?? (mode ? modeText(mode.ifNoReply) : undefined);
  const options: WhenOption[] | undefined = mode
    ? [
        { id: "ifNoReply", label: "If no reply", tip: IF_NO_REPLY_TIP, cmd: "composer.remind", pressed: mode.ifNoReply, onSelect: () => mode.set(true) },
        { id: "regardless", label: "Regardless", tip: REGARDLESS_TIP, cmd: "composer.remind", pressed: !mode.ifNoReply, onSelect: () => mode.set(false) },
        ...(onRemove ? [{ id: "remove", label: "Remove reminder", onSelect: onRemove }] : []),
        ...(extra ?? []),
      ]
    : extra;
  /** Remind me: ⌘⇧H / ⌥⌘R (composer.remind's keys) and Tab switch the mode. */
  const modeKey = (e: React.KeyboardEvent): boolean => {
    if (!mode) return false;
    const n = e.nativeEvent as KeyboardEvent;
    const k = remindPickerKey(n, isImeKey(n) ? null : chordFromEvent(n), keymap.keysFor("composer.remind"));
    if (k !== "toggle") return false;
    mode.set(!mode.ifNoReply);
    return true;
  };
  const [now] = useState(() => nowProp ?? new Date());
  // Edit mode: the mode the reminder has; switching it is pending until ↵.
  const [startMode] = useState(() => mode?.ifNoReply);
  const [moved, setMoved] = useState(false);
  const from = base && base.getTime() > now.getTime() ? base : now;
  const opts = useMemo(() => whenOptions(), []);
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0);
  const [shake, setShake] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const optRow = useRef<HTMLDivElement>(null);
  const list: (Preset & { input?: string })[] = useMemo(() => {
    if (!presetInputs) return presets(now, opts);
    const out: (Preset & { input: string })[] = [];
    for (const p of presetInputs) {
      const r = parseWhen(p.input, from, opts);
      if (isWhenOk(r) && !validate?.(r)) out.push({ id: p.id, name: p.name, at: r.at, label: r.label, input: p.input });
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [now, opts, presetInputs, from.getTime()]);
  const parsed: WhenResult | null = useMemo(() => {
    if (!q.trim()) return null;
    const r = parseWhen(q, isRelativeInput(q) ? from : now, opts);
    const bad = isWhenOk(r) ? validate?.(r) : null;
    return bad ? { error: bad } : r;
  }, [q, from.getTime(), opts]); // eslint-disable-line react-hooks/exhaustive-deps
  const example = useMemo(() => EXAMPLES[Math.floor(now.getMinutes() / 8) % EXAMPLES.length], [now]);

  useCommand("nav.back", () => onClose());
  // Committed in the same frame as the keystroke: the preview is in the DOM before the
  // browser paints (the paint itself then waits for the display's next frame).
  useLayoutEffect(() => {
    if (!timing || typedAt < 0) return;
    const arr = (window.__pgWhenPreview ??= []);
    arr.push(performance.now() - typedAt);
    typedAt = -1;
    if (arr.length > 500) arr.shift();
  }, [q]);
  // Again after a shake: the shake remounts the field (key={shake}), and the caret must stay in it.
  useEffect(() => input.current?.focus(), [shake]);

  const choose = (p: { at: Date; label: string } | null, typed: string, result?: WhenOk) => {
    if (!p) {
      setShake((s) => s + 1);
      return;
    }
    onPick(p.at, p.label, typed, result);
  };
  const choosePreset = (p: Preset & { input?: string }) => {
    const r = p.input ? parseWhen(p.input, from, opts) : null;
    if (isWhenOk(r) && validate?.(r)) return choose(null, "");
    choose(p, p.input ?? "", isWhenOk(r) ? r : undefined);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (onKey?.(e) || modeKey(e)) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    // ⌫ in the empty field removes the reminder being edited (Z puts it back).
    if (onRemove && !q && e.key === "Backspace" && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && !isImeKey(e.nativeEvent)) {
      e.preventDefault();
      e.stopPropagation();
      onRemove();
      return;
    }
    // Not during an IME composition: Tab may pick a candidate there (WebKit reports keyCode 229).
    // With a mode, Tab switches it and ⇧Tab reaches the options row; otherwise Tab does.
    const toRow = mode ? e.shiftKey : !e.shiftKey;
    if (options?.length && e.key === "Tab" && toRow && !e.metaKey && !e.ctrlKey && !e.altKey && !isImeKey(e.nativeEvent)) {
      e.preventDefault();
      e.stopPropagation();
      optRow.current?.querySelector<HTMLButtonElement>("button")?.focus();
      return;
    }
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
      if (p) choosePreset(p);
    } else if (k.kind === "move") {
      setMoved(true);
      setActive((a) => Math.max(0, Math.min(list.length - 1, a + k.dir)));
    } else if (k.kind === "enter") {
      if (keeping) onKeep?.();
      else if (q.trim()) choose(pickerChoice(q, parsed, list, active), q.trim(), isWhenOk(parsed) ? parsed : undefined);
      else if (list[active] ?? list[0]) choosePreset(list[active] ?? list[0]);
      else choose(null, "");
    } else onClose();
  };

  // The options row: ←/→ (and Tab with no mode) move, Enter / Space press, ⇧Tab, ↑ (or past
  // either end) back to the field. With a mode, Tab still switches it.
  const onOptKey = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (onKey?.(e) || modeKey(e)) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    const btns = [...(optRow.current?.querySelectorAll<HTMLButtonElement>("button") ?? [])];
    const i = btns.indexOf(document.activeElement as HTMLButtonElement);
    if ((e.key === "Tab" && e.shiftKey) || e.key === "ArrowUp") {
      e.preventDefault();
      e.stopPropagation();
      input.current?.focus();
    } else if (e.key === "Tab" || e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault();
      e.stopPropagation();
      const dir = e.key === "ArrowLeft" ? -1 : 1;
      const j = i + dir;
      if (j < 0 || j >= btns.length) input.current?.focus();
      else btns[j].focus();
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    }
  };

  const typing = q.trim().length > 0;
  const ok = isWhenOk(parsed) ? parsed : null;
  /** ↵ keeps the current time with the switched mode (edit mode, nothing typed or picked). */
  const keeping = !!onKeep && !!mode && current != null && mode.ifNoReply !== startMode && !typing && !moved;
  const card = (
    <div
      className={`palette when${inline ? " when--inline" : ""}`}
      role="dialog"
      aria-label={title}
      // Keys with the focus on the card itself (after a click on its header): Tab still
      // switches the mode.
      onKeyDown={(e) => {
        if (e.target === e.currentTarget && modeKey(e)) e.preventDefault();
        e.stopPropagation();
      }}
      // A click on the card's text keeps the caret in the field (so Tab, typing and ↵ work at once).
      onMouseDown={(e) => {
        const t = e.target as HTMLElement;
        if (!t.closest("input, button")) {
          e.preventDefault();
          input.current?.focus();
        }
      }}
      tabIndex={-1}
    >
      <div className="picker-head when-head">
        <span>
          <span className="when-title" data-tip={titleTip}>{title}</span>
          {headerNote ? <span className="when-mode"> · {headerNote}</span> : null}
        </span>
        {current != null && <span className="picker-note">Now {remindWhen(current, now)}</span>}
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
      <div
        id="when-resolved"
        className={`when-resolved${typing ? (ok ? " is-ok" : " is-bad") : ""}`}
        aria-live="polite"
        data-label={ok?.label ?? ""}
        data-at={ok ? Math.floor(ok.at.getTime() / 1000) : ""}
      >
        {typing ? (
          ok ? (
            <>
              <span className="when-resolved-label">
                <span className="when-resolved-q">{q.trim()}</span> → <span className="when-preview">{ok.preview}</span>
              </span>
              <span className="when-resolved-hint">
                <kbd>↵</kbd> {verb}
              </span>
            </>
          ) : (
            <span className="when-resolved-miss">
              Can’t read “{q.trim()}” — {parsed && "error" in parsed ? parsed.error : "try another way"}
            </span>
          )
        ) : keeping ? (
          <span className="when-resolved-miss when-keep">
            <kbd>↵</kbd> Keep {remindWhen(current!, now)}, {modeText(mode!.ifNoReply)}
          </span>
        ) : (
          <span className="when-resolved-miss">
            Type a time, or <kbd>⌘1</kbd>–<kbd>⌘{list.length}</kbd>
          </span>
        )}
      </div>
      {typing && ok && ok.flags.length > 0 && (
        <ul className="when-flags" aria-label="How it was read">
          {ok.flags.map((f) => (
            <li key={f} className="when-flag">
              {f}
            </li>
          ))}
        </ul>
      )}
      <ul className={`palette-list when-list${typing ? " is-dim" : ""}`} id="when-list" role="listbox">
        {list.map((p, i) => (
          <li
            key={p.id}
            id={`when-${p.id}`}
            role="option"
            aria-selected={!typing && i === active}
            className={`palette-item when-item${!typing && i === active ? " is-active" : ""}`}
            onMouseMove={() => setActive(i)}
            onClick={() => choosePreset(p)}
            data-tip={`${p.name}: ${p.at.toLocaleString(undefined, { dateStyle: "full", timeStyle: "short" })}`}
            data-keys={i < 9 ? `mod+${i + 1}` : undefined}
            data-at={Math.floor(p.at.getTime() / 1000)}
          >
            <kbd className="when-num">⌘{i + 1}</kbd>
            <span className="palette-title">{p.name}</span>
            <span className="when-at">{p.label}</span>
          </li>
        ))}
      </ul>
      {options && options.length > 0 && (
        <div className="when-options" ref={optRow} role="toolbar" aria-label="Reminder options" onKeyDown={onOptKey}>
          {options.map((o) => (
            <button
              key={o.id}
              type="button"
              className={`when-opt${o.pressed ? " is-on" : ""}`}
              aria-pressed={o.pressed}
              data-opt={o.id}
              data-tip={o.tip}
              data-cmd={o.cmd}
              onClick={() => o.onSelect()}
            >
              {o.label}
            </button>
          ))}
        </div>
      )}
      <div className="palette-foot picker-foot">
        <span>
          <kbd>↵</kbd> {verb}
        </span>
        <span>
          <kbd>⌘1</kbd>–<kbd>⌘{list.length}</kbd> or <kbd>↑</kbd><kbd>↓</kbd> Preset
        </span>
        {mode ? (
          <span>
            <kbd>Tab</kbd> if no reply / regardless
          </span>
        ) : options && options.length > 0 ? (
          <span>
            <kbd>Tab</kbd> Options
          </span>
        ) : null}
        {onRemove && (
          <span>
            <kbd>⌫</kbd> Remove
          </span>
        )}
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
