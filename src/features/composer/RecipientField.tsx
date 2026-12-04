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

import type React from "react";
import { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import type { Participant } from "../../lib/api";
import { isImeKey } from "../../lib/keys";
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
  { label, value, onChange, exclude = [], placeholder, onEscape, trailing },
  ref,
) {
  const inputRef = useRef<HTMLInputElement>(null);
  const tokensRef = useRef<HTMLDivElement>(null);
  const [text, setText] = useState("");
  const [sugs, setSugs] = useState<Participant[]>([]);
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
      .catch(() => [] as Participant[])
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

  useImperativeHandle(ref, () => ({ focus: () => inputRef.current?.focus(), commit: commitText }));

  useEffect(() => {
    if (!text.trim()) setSugs([]);
  }, [text]);

  return (
    <div className={`cf-row cf-rcpt${focused ? " is-focused" : ""}${collapsed ? " is-collapsed" : ""}${collapsed && !measured ? " is-measuring" : ""}`} onMouseDown={(e) => {
      if (e.target === e.currentTarget) {
        e.preventDefault();
        inputRef.current?.focus();
      }
    }}>
      <label className="cf-label" onClick={() => inputRef.current?.focus()}>{label}</label>
      <div ref={tokensRef} className="cf-tokens" onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          e.preventDefault();
          inputRef.current?.focus();
        }
      }}>
        {(shownCount < value.length ? value.slice(0, shownCount) : value).map((p) => {
          const valid = isValidEmail(p.email);
          return (
            <span
              key={p.email}
              className={`token${valid ? "" : " token--bad"}`}
              title={valid ? formatRecipient(p) : `“${p.email}” doesn’t look like an email address`}
              // Clicking a chip keeps the field open (no blur → collapse under the pointer); on a
              // folded field it opens it, with the cursor in the field, like the +N chip.
              onMouseDown={(e) => {
                if (focused) e.preventDefault();
                else if (!(e.target as Element).closest(".token-x")) {
                  e.preventDefault();
                  inputRef.current?.focus();
                }
              }}
              onDoubleClick={() => {
                onChange(value.filter((x) => x !== p));
                setText(formatRecipient(p));
                inputRef.current?.focus();
              }}
            >
              <span className="token-text">{p.name || p.email}</span>
              <button
                className="token-x"
                tabIndex={-1}
                title="Remove"
                aria-label={`Remove ${p.email}`}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => onChange(value.filter((x) => x !== p))}
              >
                <IconClose size={10} />
              </button>
            </span>
          );
        })}
        {collapsed && (more || !measured) && (
          <button
            type="button"
            className="token token--more"
            tabIndex={-1}
            aria-label={more?.aria}
            title={more?.title}
            onMouseDown={(e) => {
              e.preventDefault();
              inputRef.current?.focus();
            }}
          >
            {more?.text ?? `+${value.length} more`}
          </button>
        )}
        {resolving.map((q) => (
          <span key={`r-${q}`} className="token token--pending" title={`Looking up “${q}”…`}>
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
          onFocus={() => setFocused(true)}
          onBlur={() => {
            setFocused(false);
            if (text.trim() && isValidEmail(parseRecipients(text)[0]?.email ?? "")) commitText();
          }}
          onChange={(e) => {
            const v = e.target.value;
            setChosen(false);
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
      {trailing}
      {open && (
        <ul className="sugs" id={`sug-${label}`} role="listbox" aria-label="Contacts">
          {shown.map((s, i) => (
            <li
              key={s.email}
              id={`sug-${label}-${i}`}
              role="option"
              aria-selected={i === active && highlight}
              className={`sug${i === active && highlight ? " is-active" : ""}`}
              onMouseMove={() => {
                setActive(i);
                setChosen(true);
              }}
              onMouseDown={(e) => {
                e.preventDefault();
                take(s);
              }}
            >
              <span className="sug-name">{s.name || s.email}</span>
              {s.name && <span className="sug-email">{s.email}</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
});
