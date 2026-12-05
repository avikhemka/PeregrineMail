// The one question (docs/answer-chips.md §3.4), in place of the chip row: no modal, focus in the
// field. ↵ with an empty field takes the highlighted row, with text takes the text; ↑ / ↓ move
// the highlight (the last row is always "Leave blank": the draft then carries a [slot]
// placeholder); ⌘1–⌘3 take a suggestion at once; everything typed, digits included, goes into
// the field; Esc returns to the chips. An input method's ↵ / Esc only confirm or cancel its
// candidate. `date` / `time` show the parsed value beside the field; `person` completes from
// contacts; `choice` has no field, only rows.

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { benchPush, chipOpenT0 } from "./bench";
import { api, type AiChipSet } from "../../lib/api";
import type { ContactSuggestion as ContactSuggestionLike } from "../../lib/contacts";
import { isImeKey } from "../../lib/keys";
import { useCommand } from "../../app/keyboard";
import { parseWhen, isWhenOk } from "../../lib/when";
import type { ChipEntry } from "./chipsStore";
import { pickChip } from "./pickChip";
import { backToRow } from "./ChipRow";

export interface QuestionRow {
  value: string;
  note: string;
  /** "Leave blank". */
  blank?: boolean;
  /** Suggestion index (⌘1–⌘3), null for typed / contacts / blank. */
  option: number | null;
}

/** The rows under the field: the suggestions, contacts (person), then "Leave blank". */
export function questionRows(options: { value: string; note: string }[], contacts: ContactSuggestionLike[] = []): QuestionRow[] {
  const rows: QuestionRow[] = options.slice(0, 3).map((o, i) => ({ value: o.value, note: o.note, option: i }));
  for (const c of contacts) if (!rows.some((r) => r.value === (c.name || c.email))) rows.push({ value: c.name || c.email, note: c.email, option: null });
  rows.push({ value: "", note: "Leave blank, I'll fill it in", blank: true, option: null });
  return rows;
}

/** What ↵ submits: the highlighted row when he moved to it after his last keystroke (or the field
 *  is empty), else the typed text. `hi` −1: no row highlighted. */
export function questionAnswer(typed: string, rows: QuestionRow[], hi: number, navigated = false): { value: string; option: number | null } {
  const t = typed.trim();
  if (t && !(navigated && hi >= 0)) {
    const same = rows.find((r) => !r.blank && r.value.toLowerCase() === t.toLowerCase());
    return { value: same ? same.value : t, option: same ? same.option : null };
  }
  const r = rows[Math.max(0, Math.min(hi, rows.length - 1))];
  return { value: r.blank ? "" : r.value, option: r.option };
}

/** The parsed preview for date / time answers ("Tue 8 Dec, 15:00"), or null. */
export function whenPreview(kind: string, text: string, now = new Date()): string | null {
  if ((kind !== "date" && kind !== "time") || !text.trim()) return null;
  const r = parseWhen(text, now);
  return isWhenOk(r) ? r.label : null;
}

export function ChipQuestion({ set, index, view }: { set: AiChipSet; index: number; view: Extract<ChipEntry["view"], { kind: "question" }> }) {
  const chip = set.chips[index];
  const need = view.need ?? chip.needs!;
  const [typed, setTyped] = useState("");
  const [hi, setHi] = useState(0);
  /** He moved the highlight (↑ / ↓) since his last keystroke: ↵ takes the row, not the text. */
  const [navigated, setNavigated] = useState(false);
  const [contacts, setContacts] = useState<ContactSuggestionLike[]>([]);
  const field = useRef<HTMLInputElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const rows = questionRows(need.options, contacts);
  const choice = need.kind === "choice";
  /** With text typed and no move since, no row is highlighted (the screen shows what ↵ does),
   *  except a person's first contact match, which ↵ takes (Tab keeps the literal text). */
  const firstContact = need.kind === "person" && typed.trim() ? rows.findIndex((r) => !r.blank && r.option === null) : -1;
  const shownHi = !typed.trim() || navigated ? hi : firstContact;

  useLayoutEffect(() => {
    (choice ? root.current : field.current)?.focus({ preventScroll: true });
    benchPush("__pgChipQuestionOpen", chipOpenT0.at);
    chipOpenT0.at = null;
  }, [choice]);

  // person: complete from contacts as he types (local index).
  useEffect(() => {
    if (need.kind !== "person" || !typed.trim()) return setContacts([]);
    let live = true;
    void api.contactsSearch(typed.trim(), 4).then(
      (r) => live && setContacts(r as ContactSuggestionLike[]),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [need.kind, typed]);

  const submit = (a: { value: string; option: number | null }) => {
    pickChip(set, index, { answer: a, ...(view.answers ? { answers: view.answers, skipAsks: view.skipAsks ?? [] } : {}) }, false);
  };

  const onKey = (e: React.KeyboardEvent) => {
    if (isImeKey(e.nativeEvent)) return; // a candidate's ↵ / Esc
    const mod = e.metaKey || e.ctrlKey;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      backToRow(set.threadId);
      return;
    }
    if (e.key === "Enter" && !mod && !e.altKey && !e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
      if (e.repeat) return;
      submit(questionAnswer(choice ? "" : typed, rows, shownHi, navigated || shownHi >= 0));
      return;
    }
    if (e.key === "Tab" && !mod && firstContact >= 0 && !navigated) {
      // Keep the literal text: no contact highlighted.
      e.preventDefault();
      e.stopPropagation();
      setNavigated(true);
      setHi(-1);
      return;
    }
    if ((e.key === "ArrowDown" || e.key === "ArrowUp") && !mod) {
      e.preventDefault();
      e.stopPropagation();
      const from = shownHi < 0 ? (e.key === "ArrowDown" ? -1 : 0) : shownHi;
      setHi((from + (e.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length);
      setNavigated(true);
      return;
    }
    const d = mod && !e.altKey && !e.shiftKey ? /^Digit([1-3])$/.exec(e.code ?? "") : null;
    if (d) {
      e.preventDefault();
      e.stopPropagation();
      const n = Number(d[1]) - 1;
      const o = need.options[n];
      if (o && !e.repeat) submit({ value: o.value, option: n });
      return;
    }
    // Everything else is the field's (digits included); never a list shortcut.
    if (!mod) e.stopPropagation();
  };

  // Esc with focus outside the field (a click elsewhere): the question closes first (escOrder).
  useCommand("nav.back", () => {
    backToRow(set.threadId);
    return true;
  });

  const preview = whenPreview(need.kind, typed);
  return (
    <div ref={root} className="chip-row chip-row--question chip-q" data-pg-chiprow="" data-pg-chip-state="question" tabIndex={choice ? -1 : undefined} onKeyDown={choice ? onKey : undefined} role="group" aria-label={`${chip.label}: ${need.question}`}>
      <div className="chip-q-title">{chip.label}</div>
      <label className="chip-q-ask" htmlFor={choice ? undefined : `chip-q-${set.threadId}`}>
        {need.question}
      </label>
      {!choice && (
        <div className="chip-q-field">
          <input
            id={`chip-q-${set.threadId}`}
            ref={field}
            className="chip-q-input"
            value={typed}
            onChange={(e) => {
              setTyped(e.target.value);
              setNavigated(false);
            }}
            onKeyDown={onKey}
            autoComplete="off"
            spellCheck={false}
            role="combobox"
            aria-expanded="true"
            aria-controls={`chip-q-rows-${set.threadId}`}
            aria-activedescendant={shownHi >= 0 ? `chip-q-${set.threadId}-${shownHi}` : undefined}
            placeholder={need.kind === "amount" ? "Amount" : need.kind === "date" ? "A date, e.g. Friday" : need.kind === "time" ? "A time, e.g. Wed 11 am" : need.kind === "person" ? "A name" : "Your answer"}
          />
          {preview && <span className="chip-q-preview">→ {preview}</span>}
        </div>
      )}
      <ul className="chip-q-rows" id={`chip-q-rows-${set.threadId}`} role="listbox">
        {rows.map((r, i) => (
          <li
            key={`${r.value}-${i}`}
            id={`chip-q-${set.threadId}-${i}`}
            role="option"
            aria-selected={i === shownHi}
            className={`chip-q-row${i === shownHi ? " is-hi" : ""}${r.blank ? " chip-q-row--blank" : ""}`}
            onMouseDown={(e) => e.preventDefault()}
            onMouseEnter={() => {
              setHi(i);
              setNavigated(true);
            }}
            onClick={() => submit(r.blank ? { value: "", option: null } : { value: r.value, option: r.option })}
          >
            {r.option !== null ? <kbd className="chip-q-key">⌘{r.option + 1}</kbd> : <span className="chip-q-key" />}
            {!r.blank && <span className="chip-q-value">{r.value}</span>}
            <span className="chip-q-note">{r.note}</span>
          </li>
        ))}
      </ul>
      <div className="chip-q-hint">
        <kbd>↵</kbd> write · <kbd>↑</kbd>
        <kbd>↓</kbd> choose · <kbd>esc</kbd> back
      </div>
    </div>
  );
}
