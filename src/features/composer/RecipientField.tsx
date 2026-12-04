// CMP-5: recipient tokens with local-contact autocomplete.
// Every keystroke queries contactsSearch (latest wins; at most one request in
// flight plus the newest pending), and results render in the same frame they
// arrive. ↑/↓ choose, Enter/Tab take the highlighted contact, comma/semicolon
// or paste of a list make tokens, Backspace on an empty field removes the last.
//
// A long list never takes the composer over: unfocused, a field is one line of chips plus
// "+N more" (N exact); focusing it (Tab in, a click on a chip, the +N chip or a gap) shows them
// all in a box of at most ~5 lines that scrolls; Tab / a click away folds it back to one line,
// unless half-typed text is still in it.
//
// Chips move between To, Cc and Bcc (recipientMoves.ts): drag one (a caret shows where it lands;
// Cc / Bcc show while dragging), or select it (← from the start of the field, a click) and press
// ⌥⌘T / ⌥⌘C / ⌥⌘B, or open its menu (↵ / Space / a click on the selected chip / right-click).
// On a selected chip ←/→ walk the chips, ⌫ removes it, ⌘C copies its address, ⌘Z undoes a move,
// Esc goes back to typing. Suggestions carry how you use each address (recency.ts).

import type React from "react";
import { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Participant } from "../../lib/api";
import type { ContactSuggestion } from "../../lib/contacts";
import { chordFromEvent, isImeKey } from "../../lib/keys";
import { ChipMenu, chipChordAction, type ChipAction } from "./ChipMenu";
import { recentBadges } from "./recency";
import { SuggestionRow } from "./SuggestionRow";
import { useMoves, type DropAt, type Field } from "./recipientMoves";
import "./recipients.css";
import { composeApi } from "./api-compose";
import { addRecipients, chipsThatFit, COLLAPSED_MEASURE_MAX, formatRecipient, isValidEmail, looksLikeList, moreLabel, parseRecipients, splitRecipientList } from "./recipients";
import { IconClose } from "../../app/icons";

declare global {
  interface Window {
    /** Dev: contactsSearch result arrival → suggestions painted (ms). */
    __pgAutocompleteTimings?: { resultToCommit: number; keyToCommit: number }[];
  }
}

export interface RecipientFieldHandle {
  focus(): void;
  /** Turn whatever is typed into tokens; returns the resulting list. */
  commit(): Participant[];
}

interface Props {
  label: string;
  /** Which list this is (moves between fields); omitted, chips do not move. */
  field?: Field;
  value: Participant[];
  onChange: (next: Participant[]) => void;
  /** Addresses already used in the other fields (hidden from suggestions). */
  exclude?: Participant[];
  placeholder?: string;
  onEscape?: () => void;
  /** Rendered at the end of the row (e.g. the Cc/Bcc toggle). */
  trailing?: React.ReactNode;
}

export const RecipientField = forwardRef<RecipientFieldHandle, Props>(function RecipientField(
  { label, field, value, onChange, exclude = [], placeholder, onEscape, trailing },
  ref,
) {
  const inputRef = useRef<HTMLInputElement>(null);
  const tokensRef = useRef<HTMLDivElement>(null);
  const rowRef = useRef<HTMLDivElement>(null);
  const [text, setText] = useState("");
  const [sugs, setSugs] = useState<ContactSuggestion[]>([]);
  // The text the suggestions on screen answer (they lag the typing by one search).
  const [sugsFor, setSugsFor] = useState("");
  const [active, setActive] = useState(0);
  // The owner moved the highlight (arrows, pointer): Enter / Tab take it whatever was typed.
  const [chosen, setChosen] = useState(false);
  const [focused, setFocused] = useState(false);
  const valueRef = useRef(value);
  valueRef.current = value;
  const timing = useRef<{ key: number; result: number } | null>(null);

  // Latest-wins search pump.
  const [resolving, setResolving] = useState<string[]>([]);
  const textRef = useRef("");
  const pump = useRef({ inflight: false, next: null as string | null, seq: 0 });
  const search = (q: string, keyAt: number) => {
    const p = pump.current;
    const my = ++p.seq;
    if (!q.trim()) {
      setSugs([]);
      return;
    }
    if (p.inflight) {
      p.next = q;
      return;
    }
    p.inflight = true;
    composeApi.contactsSearch(q, 8).then(
      (res) => {
        p.inflight = false;
        const pend = p.next;
        p.next = null;
        if (pend !== null && pend !== q) search(pend, keyAt);
        else if (my === p.seq || pend === q) {
          timing.current = { key: keyAt, result: performance.now() };
          setSugs(res);
          setSugsFor(q);
          setActive(0);
          setChosen(false);
        }
      },
      () => {
        p.inflight = false;
        p.next = null;
      },
    );
  };

  useLayoutEffect(() => {
    const t = timing.current;
    if (!t || !import.meta.env.DEV) return;
    timing.current = null;
    const now = performance.now();
    const arr = (window.__pgAutocompleteTimings ??= []);
    arr.push({ resultToCommit: now - t.result, keyToCommit: now - t.key });
    if (arr.length > 200) arr.shift();
  }, [sugs]);

  textRef.current = text;
  const excluded = new Set([...value, ...exclude].map((p) => p.email.toLowerCase()));
  const shown = sugs.filter((s) => !excluded.has(s.email.toLowerCase()));
  const open = focused && text.trim().length > 0 && shown.length > 0;
  // Enter / Tab take the highlighted suggestion only when it answers what is typed now, and the
  // typed text is not itself a complete address the suggestion would replace (x@acme.co is not
  // the contact x@acme.com): then the typed address wins, unless the owner moved the highlight.
  const typed = text.trim();
  const fresh = sugsFor.trim() === typed;
  const typedIsAddress = isValidEmail(typed) && shown[active]?.email.toLowerCase() !== typed.toLowerCase();
  const takesSuggestion = open && !!shown[active] && (chosen || (fresh && !typedIsAddress));
  // What the list shows as highlighted (no flicker while a newer search is on its way).
  const highlight = open && (chosen || !typedIsAddress);

  // ── one line when unfocused: measure the first chips, keep those that fit, "+N more" ──
  // Uncommitted text keeps the field open: folded, it would be squeezed behind "+N more".
  const collapsed = !focused && value.length > 0 && !text.trim();
  const [width, setWidth] = useState(0);
  const [fit, setFit] = useState<{ key: string; n: number } | null>(null);
  const fitKey = collapsed ? `${width}|${value.map((p) => p.email).join(",")}` : "";
  const measured = collapsed && fit?.key === fitKey;
  const shownCount = !collapsed ? value.length : measured ? fit!.n : Math.min(value.length, COLLAPSED_MEASURE_MAX);
  useEffect(() => {
    const el = tokensRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(([e]) => setWidth(Math.round(e.contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  useLayoutEffect(() => {
    if (!collapsed || measured) return;
    const box = tokensRef.current;
    if (!box) return;
    // Fractional widths, rounded up, and a little slack: a chip that "just fits" must not get
    // squeezed into an ellipsis by sub-pixel rounding.
    const w = (el: Element) => Math.ceil(el.getBoundingClientRect().width);
    const chips = [...box.querySelectorAll(":scope > .token:not(.token--more)")].map(w);
    const moreEl = box.querySelector(":scope > .token--more");
    const more = moreEl ? w(moreEl) : 80;
    const gap = parseFloat(getComputedStyle(box).columnGap) || 4;
    const avail = box.clientWidth - 2;
    const n = avail > 0 ? chipsThatFit(chips, value.length, gap, avail, more, 24) : Math.min(value.length, 3);
    setFit({ key: fitKey, n });
  });
  // Expanded: on focus, or when a chip is added, show the end, where the input (and the caret)
  // is. Removing a chip (its x, a double-click edit) leaves the scroll where it was.
  const prevLen = useRef(value.length);
  const prevFocused = useRef(focused);
  useLayoutEffect(() => {
    const box = tokensRef.current;
    const grew = value.length > prevLen.current;
    const gained = focused && !prevFocused.current;
    prevLen.current = value.length;
    prevFocused.current = focused;
    if (focused && box && (grew || gained)) box.scrollTop = box.scrollHeight;
  }, [focused, value.length]);
  const hidden = collapsed ? value.slice(shownCount) : [];
  const more = hidden.length ? moreLabel(hidden) : null;

  const add = (ps: Participant[]) => {
    if (!ps.length) return valueRef.current;
    const next = addRecipients(valueRef.current, ps);
    onChange(next);
    return next;
  };
  const commitText = (): Participant[] => {
    const parsed = parseRecipients(textRef.current);
    setText("");
    setSugs([]);
    return add(parsed.map(({ name, email }) => ({ name, email })));
  };
  /** Enter on a partial name before (or without) suggestions: look it up, keep typing meanwhile. */
  const resolve = (q: string) => {
    setText("");
    setSugs([]);
    setResolving((r) => [...r, q]);
    composeApi
      .contactsSearch(q, 8)
      .catch(() => [] as ContactSuggestion[])
      .then((res) => {
        const best = res.find((r) => !valueRef.current.some((v) => v.email.toLowerCase() === r.email.toLowerCase()));
        add(best ? [best] : parseRecipients(q).map(({ name, email }) => ({ name, email })));
        setResolving((r) => r.filter((x) => x !== q));
      });
  };
  const take = (p: Participant) => {
    add([p]);
    setText("");
    setSugs([]);
  };

  // ── chips: selection, moves, menu, drag ──
  const moves = useMoves();
  const movable = !!(moves && field);
  const movesRef = useRef(moves);
  movesRef.current = moves;
  const chipEls = useRef(new Map<string, HTMLElement>());
  const chipEl = (email: string) => chipEls.current.get(email.toLowerCase());
  const [menu, setMenu] = useState<{ email: string; left: number; top: number } | null>(null);
  const downFocused = useRef(false);
  const suppressClick = useRef(false);

  const focusChipAt = (i: number) => {
    const p = valueRef.current[Math.max(0, Math.min(valueRef.current.length - 1, i))];
    if (p) chipEl(p.email)?.focus({ preventScroll: false });
  };
  const removeChip = (p: Participant, i: number, back: boolean) => {
    const next = valueRef.current.filter((x) => x !== p);
    onChange(next);
    valueRef.current = next;
    // ⌫ selects the chip before, Delete the one after; past either end, typing again.
    const j = back ? i - 1 : i;
    if (next.length && j >= 0 && j < next.length) setTimeout(() => focusChipAt(j));
    else inputRef.current?.focus();
  };
  const editChip = (p: Participant) => {
    onChange(valueRef.current.filter((x) => x !== p));
    setText(formatRecipient(p));
    inputRef.current?.focus();
  };
  const openMenu = (p: Participant) => {
    const chip = chipEl(p.email);
    const row = rowRef.current;
    if (!chip || !row) return;
    const c = chip.getBoundingClientRect();
    const r = row.getBoundingClientRect();
    setMenu({ email: p.email, left: Math.max(0, c.left - r.left), top: c.bottom - r.top + 4 });
  };
  const act = (p: Participant, i: number, a: ChipAction) => {
    setMenu(null);
    if (a.kind === "move" && field) movesRef.current?.move(p.email, field, a.to);
    else if (a.kind === "copy") {
      copyText(p.email);
      chipEl(p.email)?.focus();
    } else if (a.kind === "edit") editChip(p);
    else if (a.kind === "remove") removeChip(p, i, true);
  };

  /** Focus left this row for `to` (null: nowhere). */
  const leave = (to: Node | null) => {
    // The window lost focus (⌘Tab away): keep the field open. Folding it would unmount a
    // selected chip beyond the one-line cut, and on return focus would land on <body>, where
    // keys run mail shortcuts behind the composer.
    if (!to && !document.hasFocus()) return;
    setFocused(false);
    // ⌘Z undoes a move only while the owner stays in the recipient fields.
    const mine = rowRef.current?.closest("section.composer");
    if (!(to instanceof Element && mine && to.closest(".cf-rcpt[data-field]") && to.closest("section.composer") === mine)) movesRef.current?.forget();
  };

  // A focused chip that moves away is removed from the DOM without a blur: notice focus
  // landing anywhere else.
  useEffect(() => {
    if (!focused) return;
    const on = (e: FocusEvent) => {
      if (!rowRef.current?.contains(e.target as Node)) leave(e.target as Node);
    };
    document.addEventListener("focusin", on);
    return () => document.removeEventListener("focusin", on);
  }, [focused]);

  // After a move (or its undo), the moved chip is selected in its new field. A folded field
  // opens first (its chip may be behind "+N more").
  const doneReq = useRef(0);
  const req = moves?.focusReq;
  useLayoutEffect(() => {
    if (!req || req.field !== field || req.n === doneReq.current) return;
    const el = chipEl(req.email);
    if (el && !collapsed) {
      doneReq.current = req.n;
      el.focus({ preventScroll: true });
      el.scrollIntoView?.({ block: "nearest" });
    } else if (!focused) inputRef.current?.focus();
  });

  /** Where a chip dropped at (x, y) lands: a field of this composer and the index in it. */
  const dropAt = (x: number, y: number): DropAt | null => {
    const under = document.elementFromPoint(x, y);
    const mine = rowRef.current?.closest("section.composer");
    if (!under || !mine || under.closest("section.composer") !== mine) return null;
    // Cc / Bcc hidden: their drop targets in the To row (the end of that list).
    const pill = under.closest<HTMLElement>("[data-drop-field]");
    if (pill) {
      const f = pill.dataset.dropField as Field;
      return { field: f, index: movesRef.current?.lists[f].length ?? 0 };
    }
    const hit = under.closest<HTMLElement>(".cf-rcpt[data-field]");
    if (!hit) return null;
    const f = hit.dataset.field as Field;
    const chips = [...hit.querySelectorAll<HTMLElement>(".cf-tokens > .token[data-index]")];
    let index = movesRef.current?.lists[f].length ?? chips.length;
    for (const c of chips) {
      const r = c.getBoundingClientRect();
      if (y < r.top || (y <= r.bottom && x < r.left + r.width / 2)) {
        index = Number(c.dataset.index);
        break;
      }
    }
    return { field: f, index };
  };

  const startDrag = (e: React.PointerEvent, p: Participant) => {
    suppressClick.current = false;
    if (!movable || e.button !== 0 || e.pointerType === "touch" || (e.target as Element).closest(".token-x")) return;
    const x0 = e.clientX;
    const y0 = e.clientY;
    let started = false;
    const label = p.name || p.email;
    const move = (ev: PointerEvent) => {
      const m = movesRef.current;
      if (!m) return;
      if (!started) {
        if (Math.hypot(ev.clientX - x0, ev.clientY - y0) < 4) return;
        started = true;
        setMenu(null);
        document.documentElement.classList.add("is-rcpt-dragging");
      }
      m.setDrag({ email: p.email, from: field!, label, x: ev.clientX, y: ev.clientY, over: dropAt(ev.clientX, ev.clientY) });
    };
    const end = (ev: PointerEvent | null) => {
      window.removeEventListener("pointermove", move, true);
      window.removeEventListener("pointerup", up, true);
      window.removeEventListener("pointercancel", cancel, true);
      window.removeEventListener("keydown", esc, true);
      if (!started) return;
      suppressClick.current = true;
      document.documentElement.classList.remove("is-rcpt-dragging");
      const m = movesRef.current;
      const at = ev ? dropAt(ev.clientX, ev.clientY) : null;
      m?.setDrag(null);
      const moved = !!(at && m?.move(p.email, field!, at.field, at.index));
      if (!moved && at) chipEl(p.email)?.focus({ preventScroll: true });
    };
    const up = (ev: PointerEvent) => end(ev);
    const cancel = () => end(null);
    const esc = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape" || !started) return;
      ev.preventDefault();
      ev.stopPropagation();
      end(null);
    };
    window.addEventListener("pointermove", move, true);
    window.addEventListener("pointerup", up, true);
    window.addEventListener("pointercancel", cancel, true);
    window.addEventListener("keydown", esc, true);
  };

  const chipKey = (e: React.KeyboardEvent, p: Participant, i: number) => {
    if (isImeKey(e.nativeEvent)) return;
    if (menu) return; // the menu has the keys
    const chord = chordFromEvent(e.nativeEvent);
    const stop = () => {
      e.preventDefault();
      e.stopPropagation();
    };
    const direct = chipChordAction(chord, field ?? "to");
    if (direct && (direct.kind !== "move" || movable)) {
      stop();
      if (direct.kind === "remove") removeChip(p, i, chord === "backspace");
      else act(p, i, direct);
      return;
    }
    switch (chord) {
      case "left":
      case "home":
        stop();
        focusChipAt(chord === "home" ? 0 : i - 1);
        return;
      case "right":
        stop();
        if (i + 1 < value.length) focusChipAt(i + 1);
        else inputRef.current?.focus();
        return;
      case "end":
        stop();
        inputRef.current?.focus();
        return;
      case "enter":
      case "space":
      case "contextmenu":
      case "shift+f10":
        stop();
        openMenu(p);
        return;
      case "mod+z":
        stop();
        movesRef.current?.undo();
        return;
      case "escape":
        stop();
        inputRef.current?.focus();
        return;
      case "tab":
      case "shift+tab":
        // Like Tab from the field: its input first, then the browser's Tab moves on from there
        // (chips are not in the Tab order, so from a chip it would land on this field's input).
        inputRef.current?.focus();
        return;
    }
    // A typed character goes to the field (the chip is not editable).
    if (chord && chord.length === 1 && !e.metaKey && !e.ctrlKey) inputRef.current?.focus();
  };

  useImperativeHandle(ref, () => ({ focus: () => inputRef.current?.focus(), commit: commitText }));

  useEffect(() => {
    if (!text.trim()) setSugs([]);
  }, [text]);

  const drag = moves?.drag ?? null;
  const dropHere = drag?.over && drag.over.field === field ? drag.over.index : null;
  // No caret where the chip would not move (its own place).
  const fromHere = drag && drag.from === field ? value.findIndex((p) => p.email.toLowerCase() === drag.email.toLowerCase()) : -1;
  const caretAt = dropHere !== null && !(fromHere >= 0 && (dropHere === fromHere || dropHere === fromHere + 1)) ? dropHere : null;
  const alreadyHere = drag && drag.from !== field && dropHere !== null && value.some((p) => p.email.toLowerCase() === drag.email.toLowerCase());
  const visible = shownCount < value.length ? value.slice(0, shownCount) : value;
  const caret = <span key="drop-caret" className="rcpt-caret" aria-hidden="true" />;
  const now = Date.now() / 1000;
  const badges = open ? recentBadges(shown, now) : null;

  return (
    <div
      ref={rowRef}
      data-field={field}
      className={`cf-row cf-rcpt${focused ? " is-focused" : ""}${collapsed ? " is-collapsed" : ""}${collapsed && !measured ? " is-measuring" : ""}${dropHere !== null ? " is-drop" : ""}${alreadyHere ? " is-drop-has" : ""}`}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          e.preventDefault();
          inputRef.current?.focus();
        }
      }}
      onFocus={() => setFocused(true)}
      onBlur={(e) => {
        if (!rowRef.current?.contains(e.relatedTarget as Node | null)) leave(e.relatedTarget as Node | null);
      }}
    >
      <label className="cf-label" onClick={() => inputRef.current?.focus()}>{label}</label>
      <div ref={tokensRef} className="cf-tokens" onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          e.preventDefault();
          inputRef.current?.focus();
        }
      }}>
        {visible.flatMap((p, i) => {
          const valid = isValidEmail(p.email);
          const dragged = !!drag && drag.from === field && drag.email.toLowerCase() === p.email.toLowerCase();
          return [
            caretAt === i ? caret : null,
            <span
              key={p.email}
              ref={(el) => {
                if (el) chipEls.current.set(p.email.toLowerCase(), el);
                else chipEls.current.delete(p.email.toLowerCase());
              }}
              className={`token${valid ? "" : " token--bad"}${dragged ? " is-dragged" : ""}`}
              data-email={p.email}
              data-index={i}
              tabIndex={-1}
              role="button"
              aria-haspopup="menu"
              aria-expanded={menu?.email === p.email}
              data-tip={valid ? formatRecipient(p) : `“${p.email}” doesn’t look like an email address`}
              // Clicking a chip keeps the field open (no blur → collapse under the pointer); on a
              // folded field it opens it, with the cursor in the field, like the +N chip.
              onMouseDown={(e) => {
                downFocused.current = focused;
                if (focused) e.preventDefault();
                else if (!(e.target as Element).closest(".token-x")) {
                  e.preventDefault();
                  inputRef.current?.focus();
                }
              }}
              onPointerDown={(e) => startDrag(e, p)}
              onClick={(e) => {
                if (suppressClick.current || e.detail > 1 || !downFocused.current || (e.target as Element).closest(".token-x")) return;
                // A click selects the chip; a click on the selected chip opens its menu.
                const el = chipEl(p.email);
                if (el && document.activeElement === el) openMenu(p);
                else el?.focus({ preventScroll: true });
              }}
              onContextMenu={(e) => {
                e.preventDefault();
                chipEl(p.email)?.focus({ preventScroll: true });
                openMenu(p);
              }}
              onKeyDown={(e) => chipKey(e, p, i)}
              onDoubleClick={() => {
                setMenu(null);
                editChip(p);
              }}
            >
              <span className="token-text">{p.name || p.email}</span>
              <button
                className="token-x"
                tabIndex={-1}
                data-tip="Remove"
                aria-label={`Remove ${p.email}`}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => onChange(value.filter((x) => x !== p))}
              >
                <IconClose size={10} />
              </button>
            </span>,
          ];
        })}
        {caretAt !== null && caretAt >= visible.length && caret}
        {collapsed && (more || !measured) && (
          <button
            type="button"
            className="token token--more"
            tabIndex={-1}
            aria-label={more?.aria}
            data-tip={more?.title}
            onMouseDown={(e) => {
              e.preventDefault();
              inputRef.current?.focus();
            }}
          >
            {more?.text ?? `+${value.length} more`}
          </button>
        )}
        {resolving.map((q) => (
          <span key={`r-${q}`} className="token token--pending" data-tip={`Looking up “${q}”…`}>
            <span className="token-text">{q}…</span>
          </span>
        ))}
        <input
          ref={inputRef}
          className={`cf-input${!text && value.length ? " is-empty" : ""}`}
          value={text}
          placeholder={value.length ? "" : placeholder}
          aria-label={label}
          aria-autocomplete="list"
          aria-expanded={open}
          aria-controls={open ? `sug-${label}` : undefined}
          aria-activedescendant={highlight && shown[active] ? `sug-${label}-${active}` : undefined}
          spellCheck={false}
          autoComplete="off"
          onBlur={() => {
            if (text.trim() && isValidEmail(parseRecipients(text)[0]?.email ?? "")) commitText();
          }}
          onChange={(e) => {
            const v = e.target.value;
            setChosen(false);
            moves?.forget(); // typed: ⌘Z is the text's again
            const keyAt = performance.now();
            if (looksLikeList(v)) {
              // A separator was typed: everything before the last one becomes tokens.
              const parts = splitRecipientList(v);
              const endsWithSep = /[,;\n]\s*$/.test(v);
              const done = endsWithSep ? parts : parts.slice(0, -1);
              const rest = endsWithSep ? "" : (parts[parts.length - 1] ?? "");
              if (done.length === 1 && shown[active] && !done[0].includes("@")) {
                // "ana," with a suggestion up: take the suggestion (looked up again when the list
                // on screen answers an earlier prefix).
                if (chosen || sugsFor.trim() === done[0].trim()) take(shown[active]);
                else resolve(done[0].trim());
                setText(rest);
                search(rest, keyAt);
                return;
              }
              add(parseRecipients(done.join(",")).map(({ name, email }) => ({ name, email })));
              setText(rest);
              search(rest, keyAt);
              return;
            }
            setText(v);
            search(v, keyAt);
          }}
          onPaste={(e) => {
            const t = e.clipboardData.getData("text/plain");
            if (!t || !looksLikeList(t)) return;
            e.preventDefault();
            add(parseRecipients(text + t).map(({ name, email }) => ({ name, email })));
            setText("");
            setSugs([]);
          }}
          onKeyDown={(e) => {
            // An IME's Enter / Tab / Esc confirm or cancel its candidate: no chip, no suggestion,
            // and no composer shortcut (its Esc would close the composer).
            if (isImeKey(e.nativeEvent)) return e.stopPropagation();
            const inp = e.currentTarget;
            if (e.key === "ArrowLeft" && !e.metaKey && !e.altKey && !e.shiftKey && !e.ctrlKey && value.length && inp.selectionStart === 0 && inp.selectionEnd === 0) {
              // ← at the start of the field selects the last chip (then ←/→ walk the chips).
              e.preventDefault();
              setSugs([]);
              focusChipAt(value.length - 1);
              return;
            }
            if (!text && chordFromEvent(e.nativeEvent) === "mod+z" && moves?.canUndo()) {
              // ⌘Z in an empty field right after a move: the move comes back.
              e.preventDefault();
              e.stopPropagation();
              moves.undo();
              return;
            }
            if (open && e.key === "ArrowDown") {
              e.preventDefault();
              setChosen(true);
              setActive((a) => (chosen || !typedIsAddress ? (a + 1) % shown.length : a));
            } else if (open && e.key === "ArrowUp") {
              e.preventDefault();
              setChosen(true);
              setActive((a) => (chosen || !typedIsAddress ? (a - 1 + shown.length) % shown.length : a));
            } else if ((e.key === "Enter" || e.key === "Tab") && !e.metaKey && !e.shiftKey && takesSuggestion) {
              e.preventDefault();
              take(shown[active]);
            } else if (e.key === "Enter" && !e.metaKey && text.trim()) {
              e.preventDefault();
              if (!isValidEmail(text.trim()) && !text.includes(",")) resolve(text.trim());
              else commitText();
            } else if (e.key === "Tab" && !e.shiftKey && text.trim()) {
              // and let Tab move on
              if (!isValidEmail(text.trim()) && !text.includes(",") && open) resolve(text.trim());
              else commitText();
            } else if (e.key === "Backspace" && !text && value.length) {
              e.preventDefault();
              onChange(value.slice(0, -1));
            } else if (e.key === "Escape" && (open || text)) {
              e.preventDefault(); // close suggestions, not the composer
              e.stopPropagation();
              setSugs([]);
              if (!open) setText("");
            } else if (e.key === "Escape") {
              onEscape?.();
            }
          }}
        />
      </div>
      {drag && field === "to" && moves && !moves.copies ? (
        <span className="rcpt-drop-pills" aria-hidden="true">
          {(["cc", "bcc"] as const).map((f) => (
            <span key={f} data-drop-field={f} className={`rcpt-drop-pill${drag.over?.field === f ? " is-over" : ""}`}>
              {f === "cc" ? "Cc" : "Bcc"}
            </span>
          ))}
        </span>
      ) : (
        trailing
      )}
      {menu && field && value.some((p) => p.email === menu.email) && (
        <ChipMenu
          field={field}
          email={menu.email}
          left={menu.left}
          top={menu.top}
          onAction={(a) => {
            const i = value.findIndex((p) => p.email === menu.email);
            if (i >= 0) act(value[i], i, a);
          }}
          onClose={(refocus) => {
            const email = menu.email;
            setMenu(null);
            if (refocus) chipEl(email)?.focus({ preventScroll: true });
          }}
        />
      )}
      {drag && drag.from === field && typeof document !== "undefined" &&
        createPortal(
          <div className="rcpt-ghost" style={{ left: drag.x + 10, top: drag.y + 12 }} aria-hidden="true">
            {drag.label}
          </div>,
          document.body,
        )}
      {open && (
        <ul className="sugs" id={`sug-${label}`} role="listbox" aria-label="Contacts">
          {shown.map((s, i) => (
            <SuggestionRow
              key={s.email}
              id={`sug-${label}-${i}`}
              s={s}
              active={i === active && highlight}
              recent={!!badges?.has(s.email.toLowerCase())}
              now={now}
              onHover={() => {
                setActive(i);
                setChosen(true);
              }}
              onPick={() => take(s)}
            />
          ))}
        </ul>
      )}
    </div>
  );
});

/** Copy text to the clipboard from a key press or click (a copy event, so WKWebView needs no permission). */
function copyText(t: string) {
  let done = false;
  const onCopy = (e: ClipboardEvent) => {
    e.clipboardData?.setData("text/plain", t);
    e.preventDefault();
    done = true;
  };
  document.addEventListener("copy", onCopy, true);
  try {
    document.execCommand("copy");
  } catch {
    /* not supported */
  } finally {
    document.removeEventListener("copy", onCopy, true);
  }
  if (!done) void navigator.clipboard?.writeText(t).catch(() => {});
}
