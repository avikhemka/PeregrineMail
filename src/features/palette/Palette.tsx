// ⌘K command palette (NAV-3, SRC-5). Keyboard-only: type, ↑↓ (or ⌃N/⌃P), ↵, Esc.
// Lists every registered command with its shortcut, folders/labels per account, splits,
// people (↵ writes to them) and recent searches; the last row always searches mail for what
// was typed. Ranking: fuzzy match × kind weight + a recency boost from what you pick.
// Everything it needs is in memory when it opens (recent searches and splits are cached by
// their modules), so the first frame is complete; contacts arrive per keystroke.

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { api, type AccountSummary, type Mailbox, type Participant, type View } from "../../lib/api";
import { displayKeys, keymap } from "../../lib/keys";
import { accountColor } from "../../lib/format";
import { RoleIcon } from "../../app/icons";
import { useCommand } from "../../app/keyboard";
import { peekSplits, refreshSplits } from "../splits/useSplits";
import { loadRecentSearches, recentSearches } from "../search/recent";
import { recordUse, type Ranked, type UsageMap } from "./fuzzy";
import { commandItems, contactItems, looksLikeQuery, mailboxItems, reauthItems, recentItems, splitItems, type PaletteAction, type PaletteItem } from "./items";
import { emptyQueryRows, queryRows, type Row } from "./rows";
import "./palette.css";

const USAGE_KEY = "pg.palette.usage";

function loadUsage(): UsageMap {
  try {
    const raw = localStorage.getItem(USAGE_KEY);
    return raw ? (JSON.parse(raw) as UsageMap) : {};
  } catch {
    return {};
  }
}

function saveUsage(u: UsageMap) {
  try {
    localStorage.setItem(USAGE_KEY, JSON.stringify(u));
  } catch {
    /* storage unavailable: no recency boost */
  }
}

export interface PaletteActions {
  navigate: (view: View) => void;
  composeTo: (to: Participant) => void;
  search: (query: string) => void;
  /** ACC-5: start the browser sign-in for an account that needs it. */
  reauth?: (accountId: string) => void;
}

interface Props {
  mailboxes: Mailbox[];
  accounts: AccountSummary[];
  actions: PaletteActions;
  onClose: () => void;
}

export function Palette({ mailboxes, accounts, actions, onClose }: Props) {
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0);
  const [people, setPeople] = useState<Participant[]>([]);
  const [recent, setRecent] = useState<string[]>(recentSearches);
  const [splits, setSplits] = useState(peekSplits);
  const [usage] = useState(loadUsage);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useCommand("nav.back", () => onClose());

  // Refresh the cached lists in the background; the first frame uses what's cached.
  useEffect(() => {
    let live = true;
    void loadRecentSearches(true).then((l) => live && setRecent(l));
    if (!peekSplits()) void refreshSplits().then(() => live && setSplits(peekSplits()));
    return () => {
      live = false;
    };
  }, []);

  // People: per keystroke, latest wins.
  useEffect(() => {
    const term = q.trim();
    if (term.length < 2 || looksLikeQuery(term)) {
      setPeople([]);
      return;
    }
    let live = true;
    const t = setTimeout(() => {
      api.contactsSearch(term, 5).then(
        (ps) => live && setPeople(ps),
        () => live && setPeople([]),
      );
    }, 40);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [q]);

  const canReauth = !!actions.reauth;
  const base = useMemo(() => {
    const colorOf = (a: AccountSummary) => accountColor(a.color);
    return [
      ...(canReauth ? reauthItems(accounts, colorOf) : []),
      ...commandItems(keymap.commands()),
      ...splitItems(splits),
      ...mailboxItems(mailboxes, accounts, colorOf),
    ];
  }, [mailboxes, accounts, splits, canReauth]);
  const recentList = useMemo(() => recentItems(recent), [recent]);

  const rows = useMemo<Row[]>(() => {
    const now = Date.now();
    if (!q.trim()) return emptyQueryRows(base, usage, recentList);
    return queryRows([...base, ...recentList, ...contactItems(people)], q, usage, now);
  }, [q, base, recentList, people, usage]);

  const selectable = useMemo(() => rows.flatMap((r, i) => ("r" in r ? [i] : [])), [rows]);
  const activeRow = selectable[Math.min(active, selectable.length - 1)];

  useLayoutEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-row="${activeRow}"]`);
    el?.scrollIntoView({ block: "nearest" });
  }, [activeRow]);

  const run = (item: PaletteItem) => {
    saveUsage(recordUse(usage, item.key, Date.now()));
    onClose();
    const a: PaletteAction = item.action;
    // after the palette unmounts, so its own handlers (Esc) are gone
    requestAnimationFrame(() => {
      if (a.kind === "command") keymap.run(a.id);
      else if (a.kind === "view") actions.navigate(a.view);
      else if (a.kind === "compose") actions.composeTo(a.to);
      else if (a.kind === "reauth") actions.reauth?.(a.accountId);
      else actions.search(a.query);
    });
  };

  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    const down = e.key === "ArrowDown" || (e.ctrlKey && e.key === "n");
    const up = e.key === "ArrowUp" || (e.ctrlKey && e.key === "p");
    if (down || up) {
      e.preventDefault();
      const n = selectable.length;
      if (n) setActive((a) => (Math.min(a, n - 1) + (down ? 1 : -1) + n) % n);
    } else if (e.key === "PageDown" || e.key === "PageUp") {
      e.preventDefault();
      const n = selectable.length;
      setActive((a) => Math.max(0, Math.min(n - 1, a + (e.key === "PageDown" ? 8 : -8))));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const row = rows[activeRow];
      if (row && "r" in row) run(row.r.item);
    }
  };

  const count = selectable.length;
  return (
    <div className="modal-scrim palette-scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="pal" role="dialog" aria-label="Command palette">
        <div className="pal-field">
          <span className="pal-prompt" aria-hidden>
            ›
          </span>
          <input
            ref={inputRef}
            className="pal-input"
            autoFocus
            spellCheck={false}
            autoComplete="off"
            placeholder="Run a command, go to a folder, write to someone, search…"
            value={q}
            onChange={(e) => {
              setQ(e.target.value);
              setActive(0);
            }}
            onKeyDown={onKey}
            role="combobox"
            aria-expanded
            aria-controls="pal-list"
            aria-activedescendant={activeRow !== undefined ? `pal-${activeRow}` : undefined}
          />
          <kbd className="pal-esc" title="Close (Esc)">
            Esc
          </kbd>
        </div>
        <div className="pal-list scroll" id="pal-list" role="listbox" ref={listRef}>
          {rows.map((row, i) =>
            "header" in row ? (
              <div key={`h-${row.header}`} className="pal-section" role="presentation">
                {row.header}
              </div>
            ) : (
              <PaletteRow
                key={row.r.item.key}
                index={i}
                r={row.r}
                active={i === activeRow}
                onHover={() => setActive(selectable.indexOf(i))}
                onRun={() => run(row.r.item)}
              />
            ),
          )}
        </div>
        <div className="pal-foot">
          <span>
            <kbd>↑</kbd>
            <kbd>↓</kbd> move
          </span>
          <span>
            <kbd>↵</kbd> run
          </span>
          <span>
            <kbd>/</kbd> search mail
          </span>
          <span title="Outside a text field">
            <kbd>?</kbd> for shortcuts
          </span>
          <span className="pal-foot-count">{q.trim() ? `${count} ${count === 1 ? "match" : "matches"}` : ""}</span>
        </div>
      </div>
    </div>
  );
}

function Highlight({ text, hits }: { text: string; hits: number[] }) {
  if (!hits.length) return <>{text}</>;
  const set = new Set(hits);
  const out: ReactNode[] = [];
  let i = 0;
  while (i < text.length) {
    const on = set.has(i);
    let j = i;
    while (j < text.length && set.has(j) === on) j++;
    out.push(on ? <mark key={i}>{text.slice(i, j)}</mark> : text.slice(i, j));
    i = j;
  }
  return <>{out}</>;
}

function Glyph({ item }: { item: PaletteItem }) {
  switch (item.kind) {
    case "mailbox":
      return <RoleIcon role={item.role ?? null} size={14} />;
    case "split":
      return <RoleIcon role="inbox" size={14} />;
    case "contact": {
      const initial = (item.title.match(/[\p{L}\p{N}]/u)?.[0] ?? "@").toUpperCase();
      return <span className="pal-avatar">{initial}</span>;
    }
    case "recent":
    case "search":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden>
          <circle cx="7" cy="7" r="4.5" />
          <path d="m10.5 10.5 3 3" />
        </svg>
      );
    default:
      return <span className="pal-dotmark" aria-hidden />;
  }
}

function PaletteRow({ index, r, active, onHover, onRun }: { index: number; r: Ranked<PaletteItem>; active: boolean; onHover: () => void; onRun: () => void }) {
  const it = r.item;
  const keys = it.keys?.[0];
  return (
    <div
      id={`pal-${index}`}
      data-row={index}
      role="option"
      aria-selected={active}
      className={`pal-row pal-row--${it.kind}${active ? " is-active" : ""}`}
      onMouseMove={active ? undefined : onHover}
      onClick={onRun}
      title={it.detail ? `${it.title} — ${it.detail}` : undefined}
    >
      <span className="pal-glyph">
        <Glyph item={it} />
      </span>
      <span className="pal-title">
        <Highlight text={it.title} hits={r.hits} />
      </span>
      <span className="pal-meta">
        {it.detail && (
          <span className="pal-detail">
            {it.color && <span className="acc-dot" style={{ ["--acc" as string]: it.color }} />}
            {it.detail}
          </span>
        )}
        <span className="pal-tag">{it.tag}</span>
        {keys && (
          <span className="pal-keys" title={`Shortcut: ${displayKeys(keys).join(" ")}`}>
            {displayKeys(keys).map((k, j) => (
              <kbd key={j}>{k}</kbd>
            ))}
          </span>
        )}
      </span>
    </div>
  );
}
