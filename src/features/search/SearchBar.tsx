// The `/` search bar (SRC-1..3, SRC-5). Sits in the main bar over the list; results replace
// the list as you type. Operator terms are tinted in the input; a dropdown completes
// operators, people (from:/to:), folders and labels (in:) and dates (before:/after:).
//
// Keys in the input:  Tab / → accept a completion · ↓ ↑ move through completions (↓ with
// none open goes to the results) · ↵ accept the highlighted completion, else go to the
// results · ⌘↵ also asks every account's server (SRC-4; it starts by itself when the local
// results are few) · Esc closes the completions, then leaves search (the shell restores the view).
// In the results J/K/↵ and every triage key work as in any list; `/` comes back here.

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { api, type AccountSummary, type Mailbox, type Participant } from "../../lib/api";
import { plural } from "../../lib/format";
import { isImeKey } from "../../lib/keys";
import { RoleIcon } from "../../app/icons";
import { addRecentSearch, loadRecentSearches, onRecentSearches, recentSearches } from "./recent";
import { serverLine } from "./serverStatus";
import {
  applySuggestion,
  dateSuggestions,
  highlight,
  mailboxSuggestions,
  operatorSuggestions,
  wantAt,
  type Suggestion,
} from "./operators";
import type { SearchMode } from "./useSearchMode";
import "./search.css";

type Item = Suggestion | { kind: "recent"; query: string };

interface Props {
  mode: SearchMode;
  mailboxes: Mailbox[];
  accounts: AccountSummary[];
  /** Leave the input for the results (first row selected). */
  onSubmit: () => void;
}

export function SearchBar({ mode, mailboxes, accounts, onSubmit }: Props) {
  const s = mode.session!;
  const inputRef = useRef<HTMLInputElement>(null);
  const mirrorRef = useRef<HTMLDivElement>(null);
  const [caret, setCaret] = useState(s.text.length);
  const [focused, setFocused] = useState(() => s.focusedTick !== mode.focusTick);
  const [dismissed, setDismissed] = useState(false);
  const [active, setActive] = useState(-1);
  const [people, setPeople] = useState<{ q: string; list: Participant[] } | null>(null);
  const [recent, setRecent] = useState(recentSearches);
  const text = s.text;

  useEffect(() => {
    void loadRecentSearches().then(setRecent);
    return onRecentSearches(setRecent);
  }, []);

  // `/` (again) or the palette focuses the input and selects the query. Coming back from a
  // result remounts the bar with the same tick: the cursor stays in the results, so the next
  // J or E acts on them instead of typing over the query.
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el || s.focusedTick === mode.focusTick) return;
    s.focusedTick = mode.focusTick;
    el.focus();
    el.select();
  }, [mode.focusTick, s]);

  const want = useMemo(() => wantAt(text, caret), [text, caret]);
  const accountEmail = (id: string) => accounts.find((a) => a.id === id)?.email ?? "";

  // People for from:/to:, latest wins.
  const contactPrefix = want.kind === "contacts" ? want.prefix : "";
  useEffect(() => {
    if (!contactPrefix) {
      setPeople(null);
      return;
    }
    let live = true;
    api.contactsSearch(contactPrefix, 6).then(
      (list) => live && setPeople({ q: contactPrefix, list }),
      () => live && setPeople({ q: contactPrefix, list: [] }),
    );
    return () => {
      live = false;
    };
  }, [contactPrefix]);

  const items: Item[] = useMemo(() => {
    switch (want.kind) {
      case "operators": {
        const ops = operatorSuggestions(want.prefix);
        if (!text.trim()) return [...recent.slice(0, 4).map((query) => ({ kind: "recent" as const, query })), ...ops];
        return want.prefix ? ops : [];
      }
      case "contacts":
        return (people?.list ?? []).map((person) => ({ kind: "contact" as const, field: want.field, person }));
      case "mailboxes":
        return mailboxSuggestions(want.prefix, mailboxes, accountEmail);
      case "dates":
        return dateSuggestions(want.field, want.prefix, new Date());
      default:
        return [];
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [want, people, mailboxes, recent, text]);

  const open = focused && !dismissed && items.length > 0;
  const hint =
    focused && !dismissed && items.length === 0
      ? want.kind === "contacts" && !want.prefix
        ? "Type a name or address"
        : want.kind === "mailboxes" && !want.prefix
          ? "Type a folder or label"
          : null
      : null;

  useEffect(() => setActive(want.kind === "contacts" || want.kind === "mailboxes" ? 0 : -1), [want.kind, items.length]);

  const setText = (t: string, c: number) => {
    s.input(t);
    setCaret(c);
    setDismissed(false);
    requestAnimationFrame(() => {
      const el = inputRef.current;
      if (el && document.activeElement === el) el.setSelectionRange(c, c);
    });
  };

  const accept = (it: Item) => {
    if (it.kind === "recent") {
      setText(it.query, it.query.length);
      void s.flush();
      return;
    }
    const token = want.kind === "none" ? null : want.token;
    const r = applySuggestion(text, caret, token, it);
    setText(r.text, r.caret);
  };

  const submit = () => {
    void s.flush();
    if (text.trim()) addRecentSearch(text);
    inputRef.current?.blur();
    onSubmit();
  };

  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    // An IME's Enter / Esc / arrows belong to its candidate window.
    if (isImeKey(e.nativeEvent)) return;
    const n = items.length;
    switch (e.key) {
      case "ArrowDown":
        if (e.shiftKey) return; // ⇧↓ extends the text selection, as in any field
        e.preventDefault();
        if (open) setActive((a) => Math.min(n - 1, a + 1));
        else submit();
        return;
      case "ArrowUp":
        if (open && !e.shiftKey) {
          e.preventDefault();
          setActive((a) => Math.max(-1, a - 1));
        }
        return;
      case "Tab":
        e.preventDefault();
        if (open) accept(items[Math.max(0, active)]);
        return;
      case "ArrowRight": {
        const el = e.currentTarget;
        if (open && active >= 0 && el.selectionStart === text.length) {
          e.preventDefault();
          accept(items[active]);
        }
        return;
      }
      case "Enter":
        e.preventDefault();
        if (e.metaKey || e.ctrlKey) {
          void s.searchServer();
          submit();
        } else if (open && active >= 0) accept(items[active]);
        else submit();
        return;
      case "Escape":
        if (open || hint) {
          e.preventDefault(); // stays in the input; the next Esc leaves search
          setDismissed(true);
        }
        return;
    }
  };

  const syncScroll = () => {
    if (mirrorRef.current && inputRef.current) mirrorRef.current.scrollLeft = inputRef.current.scrollLeft;
  };
  useLayoutEffect(syncScroll, [text]);

  const spans = useMemo(() => highlight(text), [text]);

  let status: string;
  if (!text.trim()) status = "";
  else if (s.status === "error") status = "Search failed";
  else if (s.applied === null || s.status === "loading") status = s.total === null ? "Searching…" : `${plural(s.total, "conversation")}`;
  else status = plural(s.total ?? 0, "conversation");
  const emails = useMemo(() => new Map(accounts.map((a) => [a.id, a.email])), [accounts]);
  const server = text.trim() && s.status !== "error" && s.applied !== null ? serverLine(s.remote, s.serverAsked, s.serverTotal, emails) : null;

  return (
    <div className="sb" role="search">
      <div className={`sb-field${focused ? " is-focused" : ""}`}>
        <svg className="sb-icon" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden>
          <circle cx="7" cy="7" r="4.6" />
          <path d="m10.6 10.6 3.2 3.2" />
        </svg>
        <div className="sb-box">
          <div className="sb-mirror" ref={mirrorRef} aria-hidden>
            {spans.map((sp, i) => (
              <span key={i} className={`sb-tok sb-tok--${sp.kind}`}>
                {sp.text}
              </span>
            ))}
          </div>
          <input
            ref={inputRef}
            className="sb-input"
            value={text}
            placeholder="Search all mail"
            spellCheck={false}
            autoComplete="off"
            autoCorrect="off"
            aria-label="Search mail"
            role="combobox"
            aria-expanded={open}
            aria-controls="sb-list"
            aria-activedescendant={open && active >= 0 ? `sb-opt-${active}` : undefined}
            onChange={(e) => setText(e.target.value, e.target.selectionStart ?? e.target.value.length)}
            onSelect={(e) => setCaret(e.currentTarget.selectionStart ?? 0)}
            onScroll={syncScroll}
            onKeyDown={onKey}
            onFocus={() => {
              setFocused(true);
              setDismissed(false);
            }}
            onBlur={() => setFocused(false)}
          />
        </div>
        <span className={`sb-status${s.status === "error" ? " is-error" : ""}`} role="status" data-tip={s.error ?? (s.lastMs !== null ? `Results in ${Math.round(s.lastMs)} ms` : undefined)}>
          {s.status === "loading" && <span className="sb-spin" aria-hidden />}
          {status}
        </span>
        {server &&
          (server.offer ? (
            <button
              className="sb-server sb-server--offer"
              data-tip={server.title}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => void s.searchServer()}
            >
              <span className="sb-server-word">Search server</span> <kbd>⌘↵</kbd>
            </button>
          ) : server.retry ? (
            <button
              className="sb-server sb-server--offer"
              data-tip={server.title}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => void s.searchServer()}
            >
              {server.text} · retry <kbd>⌘↵</kbd>
            </button>
          ) : (
            <span className="sb-server" role="status" data-tip={server.title || undefined}>
              {server.busy && <span className="sb-spin sb-spin--now" aria-hidden />}
              {server.text}
              {server.title && !server.busy && <span className="sb-server-note" aria-hidden>ⓘ</span>}
            </span>
          ))}
        <kbd className="sb-esc" data-tip="Leave search and return to the previous view">
          Esc
        </kbd>
      </div>

      {open && (
        <div className="sb-pop" id="sb-list" role="listbox" onMouseDown={(e) => e.preventDefault()}>
          {!text.trim() && recent.length > 0 && <div className="sb-pop-head">Recent searches</div>}
          {items.map((it, i) => (
            <SuggestionRow
              key={i}
              id={`sb-opt-${i}`}
              item={it}
              active={i === active}
              header={!text.trim() && it.kind === "operator" && (i === 0 || items[i - 1].kind !== "operator") ? "Filters" : null}
              onHover={() => setActive(i)}
              onPick={() => accept(it)}
            />
          ))}
          <div className="sb-pop-foot">
            <span>
              <kbd>Tab</kbd> complete
            </span>
            <span>
              <kbd>↵</kbd> {active >= 0 ? "choose" : "results"}
            </span>
            <span>
              <kbd>⌘↵</kbd> search server
            </span>
            <span>
              <kbd>-</kbd> excludes · <kbd>OR</kbd> either
            </span>
          </div>
        </div>
      )}
      {!open && hint && (
        <div className="sb-pop sb-pop--hint" role="status">
          {hint}
        </div>
      )}
    </div>
  );
}

function SuggestionRow({ id, item, active, header, onHover, onPick }: { id: string; item: Item; active: boolean; header: string | null; onHover: () => void; onPick: () => void }) {
  let glyph: ReactNode = null;
  let main: ReactNode;
  let side: ReactNode = null;
  switch (item.kind) {
    case "recent":
      glyph = (
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden>
          <path d="M8 4.5V8l2.2 1.6" />
          <circle cx="8" cy="8" r="5.5" />
        </svg>
      );
      main = <span className="sb-q">{item.query}</span>;
      break;
    case "operator":
      main = <code className="sb-op">{item.op.label}</code>;
      side = item.op.hint;
      break;
    case "contact": {
      const name = item.person.name?.trim();
      glyph = <span className="sb-avatar">{(name || item.person.email)[0]?.toUpperCase()}</span>;
      main = (
        <>
          <code className="sb-op">{item.field}:</code> {name || item.person.email}
        </>
      );
      side = name ? item.person.email : null;
      break;
    }
    case "mailbox":
      glyph = <RoleIcon role={item.role ?? "label"} size={13} />;
      main = (
        <>
          <code className="sb-op">in:</code> {item.label}
        </>
      );
      side = item.detail;
      break;
    case "date":
      main = (
        <>
          <code className="sb-op">{item.field}:</code>
          {item.value}
        </>
      );
      side = item.label !== item.value ? item.label : null;
      break;
  }
  return (
    <>
      {header && <div className="sb-pop-head">{header}</div>}
      <div id={id} role="option" aria-selected={active} className={`sb-opt${active ? " is-active" : ""}`} onMouseMove={active ? undefined : onHover} onClick={onPick}>
        <span className="sb-opt-glyph">{glyph}</span>
        <span className="sb-opt-main">{main}</span>
        {side && <span className="sb-opt-side">{side}</span>}
      </div>
    </>
  );
}
