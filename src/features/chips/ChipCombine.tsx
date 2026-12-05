// "Answer each" (docs/answer-chips.md §3.5): one row per open ask, the predicted option
// preselected; ↵ writes one email that answers every kept ask in thread order. ↑ / ↓ (or J / K)
// move between asks, ← / → or 1–4 choose in the current row, ⌫ leaves the ask out (again:
// back in), Esc returns to the chips. Focus is inside the sheet: global single keys are
// suspended, as in the pickers. A kept option that needs a typed value asks the one question
// after ↵.

import { useLayoutEffect, useRef, useState } from "react";
import { benchPush, chipOpenT0 } from "./bench";
import type { AiAsk, AiChipSet } from "../../lib/api";
import { isImeKey } from "../../lib/keys";
import { useCommand } from "../../app/keyboard";
import { pickChip } from "./pickChip";
import { backToRow } from "./ChipRow";

export interface CombineState {
  /** Option id per ask id. */
  chosen: Record<string, string>;
  skipped: string[];
  row: number;
}

/** The sheet's starting choices: the chip's answers, else each ask's predicted option. */
export function initialCombine(asks: AiAsk[], answers: { ask: string; option: string }[]): CombineState {
  const chosen: Record<string, string> = {};
  for (const a of asks) chosen[a.id] = answers.find((x) => x.ask === a.id)?.option ?? a.predicted;
  return { chosen, skipped: [], row: 0 };
}

export type CombineKey = "up" | "down" | "left" | "right" | "skip" | "write" | "back" | { pick: number } | null;

/** One key in the sheet → an action (null: swallowed, nothing happens). */
export function combineKey(e: { key: string; metaKey?: boolean; ctrlKey?: boolean; altKey?: boolean; shiftKey?: boolean }): CombineKey {
  if (e.metaKey || e.ctrlKey || e.altKey) return null;
  switch (e.key) {
    case "ArrowUp":
    case "k":
    case "K":
      return "up";
    case "ArrowDown":
    case "j":
    case "J":
      return "down";
    case "ArrowLeft":
      return "left";
    case "ArrowRight":
      return "right";
    case "Backspace":
      return "skip";
    case "Enter":
      return e.shiftKey ? null : "write";
    case "Escape":
      return "back";
  }
  if (/^[1-4]$/.test(e.key)) return { pick: Number(e.key) - 1 };
  return null;
}

/** Apply a key to the state (pure). */
export function reduceCombine(s: CombineState, asks: AiAsk[], k: CombineKey): CombineState {
  if (!k || !asks.length) return s;
  const ask = asks[s.row];
  if (k === "up") return { ...s, row: Math.max(0, s.row - 1) };
  if (k === "down") return { ...s, row: Math.min(asks.length - 1, s.row + 1) };
  if (k === "skip") return { ...s, skipped: s.skipped.includes(ask.id) ? s.skipped.filter((x) => x !== ask.id) : [...s.skipped, ask.id] };
  // Choosing an option on a left-out ask brings it back (as a click does).
  const back = s.skipped.filter((x) => x !== ask.id);
  if (k === "left" || k === "right") {
    const i = ask.options.findIndex((o) => o.id === s.chosen[ask.id]);
    const n = ask.options.length;
    const j = Math.max(0, Math.min(n - 1, i + (k === "right" ? 1 : -1)));
    return { ...s, chosen: { ...s.chosen, [ask.id]: ask.options[j].id }, skipped: back };
  }
  if (typeof k === "object") {
    const o = ask.options[k.pick];
    return o ? { ...s, chosen: { ...s.chosen, [ask.id]: o.id }, skipped: back } : s;
  }
  return s;
}

/** The request's payload: answers in thread order, and the asks left out. */
export function combinePayload(s: CombineState, asks: AiAsk[]): { answers: { ask: string; option: string }[]; skipAsks: string[] } {
  return { answers: asks.filter((a) => !s.skipped.includes(a.id)).map((a) => ({ ask: a.id, option: s.chosen[a.id] })), skipAsks: asks.filter((a) => s.skipped.includes(a.id)).map((a) => a.id) };
}

const clip = (s: string, n = 44) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

export function ChipCombine({ set, index }: { set: AiChipSet; index: number }) {
  const chip = set.chips[index];
  const asks = set.asks;
  const [st, setSt] = useState(() => initialCombine(asks, chip.answers));
  const root = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    root.current?.focus({ preventScroll: true });
    benchPush("__pgChipCombineOpen", chipOpenT0.at);
    chipOpenT0.at = null;
  }, []);

  /** ↵ with every ask left out: nothing to write, and it says so. */
  const [empty, setEmpty] = useState(false);
  const write = (s: CombineState) => {
    const p = combinePayload(s, asks);
    if (!p.answers.length) {
      setEmpty(true);
      return;
    }
    pickChip(set, index, p, false);
  };
  // Esc with focus outside the sheet (a click elsewhere): the sheet closes first.
  useCommand("nav.back", () => {
    backToRow(set.threadId);
    return true;
  });

  const onKey = (e: React.KeyboardEvent) => {
    if (isImeKey(e.nativeEvent)) return;
    const k = combineKey(e);
    if (k === null) {
      // Single keys are the sheet's (nothing behind it acts); ⌘ chords pass.
      if (!e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        e.stopPropagation();
      }
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    if (e.repeat && (k === "write" || k === "skip" || k === "back")) return;
    if (k === "back") return backToRow(set.threadId);
    if (k === "write") return write(st);
    setEmpty(false);
    setSt((s) => reduceCombine(s, asks, k));
  };

  const kept = asks.length - st.skipped.length;
  return (
    <div
      ref={root}
      className="chip-row chip-row--combine chip-sheet"
      data-pg-chiprow=""
      data-pg-chip-state="combine"
      tabIndex={-1}
      role="grid"
      aria-label="Answer each"
      aria-activedescendant={`chip-ask-${set.threadId}-${st.row}`}
      onKeyDown={onKey}
    >
      <div className="chip-sheet-head">
        <span className="chip-q-title">Answer each</span>
        <span className="ai-spacer" />
        {kept === 0 ? (
          <span className={`chip-muted${empty ? " chip-sheet-empty" : ""}`} role={empty ? "status" : undefined}>
            Nothing left to answer · <kbd>⌫</kbd> to put one back
          </span>
        ) : (
          <span className="chip-muted">
            <kbd>↵</kbd> write {kept < asks.length ? `${kept} of ${asks.length}` : ""}
          </span>
        )}
      </div>
      {asks.map((a, r) => {
        const out = st.skipped.includes(a.id);
        return (
          <div
            key={a.id}
            id={`chip-ask-${set.threadId}-${r}`}
            role="row"
            aria-selected={r === st.row}
            aria-label={`${a.from} asks: ${a.quote}${out ? " (left out)" : ""}`}
            className={`chip-ask${r === st.row ? " is-hi" : ""}${out ? " is-out" : ""}`}
            data-tip={`${a.from} asks: “${a.quote}”`}
            data-tip-slow=""
            onMouseDown={(e) => {
              e.preventDefault();
              root.current?.focus({ preventScroll: true });
              setSt((s) => ({ ...s, row: r }));
            }}
          >
            <span className="chip-ask-mark" aria-hidden="true">{r === st.row ? "▸" : ""}</span>
            <span className="chip-ask-text">{clip(a.quote.replace(/^\w/, (c) => c.toUpperCase()))}</span>
            <span className="chip-ask-opts" role="gridcell">
              {a.options.map((o, i) => (
                <button
                  key={o.id}
                  tabIndex={-1}
                  className={`chip-opt${st.chosen[a.id] === o.id ? " is-on" : ""}`}
                  aria-pressed={st.chosen[a.id] === o.id}
                  data-pg-opt={`${r + 1}.${i + 1}`}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => setSt((s) => ({ ...s, row: r, chosen: { ...s.chosen, [a.id]: o.id }, skipped: s.skipped.filter((x) => x !== a.id) }))}
                >
                  {o.label}
                  {o.stance === "value" ? " ?" : ""}
                </button>
              ))}
            </span>
          </div>
        );
      })}
      <div className="chip-q-hint">
        <kbd>↑</kbd>
        <kbd>↓</kbd> ask · <kbd>←</kbd>
        <kbd>→</kbd> or <kbd>1</kbd>–<kbd>4</kbd> choose · <kbd>⌫</kbd> leave out · <kbd>esc</kbd> back
      </div>
    </div>
  );
}
