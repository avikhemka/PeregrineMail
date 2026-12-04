// ⌘F: find in the open conversation.
//
// ⌘F opens a compact bar at the top of the conversation (typed text selected when it opens
// again). Every keystroke searches the whole conversation at once, no debounce: the bodies on
// screen (inside their sandboxed frames, walked from out here, see findDom.ts), the stored body
// of each collapsed message (or its snippet, before the engine has downloaded it), folded quoted
// text, and the translation where one is showing. All matches are highlighted, the current one
// stronger; "3 of 12". ↵ / ⌘G next, ⇧↵ / ⇧⌘G previous (wrapping): stepping onto a collapsed
// message expands it, onto folded quoted text unfolds that message's quote, and scrolls the
// match into view. Esc closes, clears the highlights and gives the keys back to the
// conversation (J / K work at once).
//
// The field is a text field: no list shortcut fires while typing in it (dispatchKey leaves
// fields alone; this bar also stops every key it handles), an input method's ↵ / Esc only
// confirm or cancel its candidate (isImeKey), and a held ↵ only keeps stepping.

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { api, type ThreadDetail } from "../../lib/api";
import { chordFromEvent, isEditableTarget, isImeKey, keymap } from "../../lib/keys";
import { useCommand } from "../../app/keyboard";
import { IconChevron, IconClose } from "../../app/icons";
import { useTranslateVersion } from "../ai/translate";
import { foldQuery } from "./findText";
import { clearHighlights, collectSources, paintHighlights, pickCurrent, quoteFolded, scrollToMatch, search, sliced, StoredIndexCache, type FindMessage, type Match } from "./findDom";

declare global {
  interface Window {
    /** Dev builds (bench): ⌘F keydown → bar committed, field focused (ms). */
    __pgFindOpen?: number[];
    /** Dev builds (bench): find-field input → matches found, highlights painted, count committed (ms). */
    __pgFindKeystroke?: number[];
  }
}

function benchPush(name: "__pgFindOpen" | "__pgFindKeystroke", t0: number) {
  if (!import.meta.env.DEV || typeof window === "undefined") return;
  const arr = (window[name] ??= []);
  arr.push(performance.now() - t0);
  if (arr.length > 500) arr.shift();
}
/** When the event being handled happened (keydown / input), else now. */
const eventTime = () => {
  const e = typeof window !== "undefined" ? (window as unknown as { event?: Event }).event : undefined;
  return e && e.timeStamp > 0 && performance.now() - e.timeStamp < 1000 ? e.timeStamp : performance.now();
};

interface View {
  matches: Match[];
  cur: number;
  /** The current match has been brought on screen (typing never expands or unfolds: the first
   *  ↵ reveals a current match that is still collapsed or folded, later ones step). */
  revealed: boolean;
}
const EMPTY: View = { matches: [], cur: 0, revealed: false };

interface Args {
  tid: string;
  detail: ThreadDetail | undefined;
  expanded: Set<string>;
  setExpanded: (f: (prev: Set<string>) => Set<string>) => void;
  scroller: RefObject<HTMLElement | null>;
  keysActive: boolean;
  /** A dialog over the conversation (unsubscribe confirm): ⌘F does nothing. */
  blocked?: boolean;
}

export interface ThreadFind {
  open: boolean;
  /** Call when a message body (frame or translation) has loaded: the search covers it then. */
  onBodyLoaded: () => void;
  bar: React.ReactNode;
  /** A message key moved the pane: stop holding the last revealed match in view. */
  cancelSettle: () => void;
}

export function useThreadFind({ tid, detail, expanded, setExpanded, scroller, keysActive, blocked = false }: Args): ThreadFind {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [view, setView] = useState<View>(EMPTY);
  const viewRef = useRef(view);
  viewRef.current = view;
  const openRef = useRef(open);
  openRef.current = open;
  const queryRef = useRef(query);
  queryRef.current = query;
  const detailRef = useRef(detail);
  detailRef.current = detail;
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  const inputRef = useRef<HTMLInputElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const prevFocus = useRef<Element | null>(null);
  /** A match being revealed in a message that is expanding / loading: found again by (message, ordinal). */
  const pending = useRef<{ mid: string; ord: number } | null>(null);
  const openT0 = useRef<number | null>(null);
  /** Every message's stored body, read once when the bar opens: the view only fetches the
   *  bodies it shows expanded (B5), and a collapsed message must be searchable whole, not by
   *  its snippet. Read in the background; until it lands the search uses what the view has. */
  const stored = useRef<{ tid: string; n: number; bodies: Map<string, string> } | null>(null);
  /** This conversation's parsed stored bodies: dropped with the conversation (never a global
   *  cap: a search touches every message, every keystroke). */
  const indexes = useRef<{ tid: string; cache: StoredIndexCache } | null>(null);
  const cacheFor = (t: string) => {
    if (indexes.current?.tid !== t) indexes.current = { tid: t, cache: new StoredIndexCache() };
    return indexes.current.cache;
  };
  const messagesOf = (d: ThreadDetail): FindMessage[] => {
    const b = stored.current?.tid === d.id ? stored.current.bodies : null;
    return b ? d.messages.map((m) => (m.bodyHtml === null && b.has(m.id) ? { ...m, bodyHtml: b.get(m.id)! } : m)) : d.messages;
  };
  const typeT0 = useRef<number | null>(null);

  const inset = () => (barRef.current?.offsetHeight ?? 0) + 8;

  /** A match just revealed by ↵: kept in view for a moment while the conversation settles under
   *  it (an unfolded quote growing its frame, a body loading above it). By (message, ordinal):
   *  every search builds new match objects. */
  const settling = useRef<{ mid: string; ord: number; until: number } | null>(null);
  const isCurrent = (k: { mid: string; ord: number }) => {
    const c = viewRef.current.matches[viewRef.current.cur];
    return c && c.mid === k.mid && c.ord === k.ord ? c : null;
  };
  const settle = (m: Match) => {
    settling.current = { mid: m.mid, ord: m.ord, until: performance.now() + 1500 };
  };

  /** Scroll to a live match now, and again once a layout change it caused has landed (an
   *  unfolded quote grows its frame a frame later). Finds it again by (message, ordinal), so a
   *  search in between (a body loaded) does not drop the scroll. */
  const scrollSoon = useCallback((m: Match) => {
    const key = { mid: m.mid, ord: m.ord };
    const go = () => {
      const el = scroller.current;
      const c = isCurrent(key);
      if (el && openRef.current && c) scrollToMatch(el, c, inset());
    };
    requestAnimationFrame(go);
    setTimeout(go, 140);
  }, [scroller]);

  /** Bring match `i` on screen: expand its message, unfold its quote, scroll to it. */
  const reveal = useCallback((v: View, i: number) => {
    const m = v.matches[i];
    const el = scroller.current;
    if (!m || !el) return;
    if (m.src.kind === "virtual") {
      pending.current = { mid: m.mid, ord: m.ord };
      if (!expandedRef.current.has(m.mid)) setExpanded((p) => new Set(p).add(m.mid));
      return; // the body's load (onBodyLoaded) finds it again and scrolls
    }
    pending.current = null;
    settle(m);
    if (quoteFolded(m)) {
      m.src.li?.querySelector<HTMLButtonElement>(".quoted-toggle")?.click();
      scrollSoon(m);
      return;
    }
    if (!scrollToMatch(el, m, inset())) scrollSoon(m);
  }, [scroller, setExpanded, scrollSoon]);

  /** Search again. `typed`: the query changed (the current match becomes the first one on
   *  screen at or below where the owner is reading); else the conversation changed under the
   *  same query (a body loaded, a message expanded, a translation): keep the current match
   *  where it was. `scroll` (typed only): bring that match into view; not when the bar opens
   *  again with the last query (nothing moves until the owner types or presses ↵). */
  const run = useCallback((q: string, typed: boolean, scroll = true) => {
    const el = scroller.current;
    const d = detailRef.current;
    const needle = foldQuery(q);
    if (!el || !d || !needle) {
      clearHighlights();
      pending.current = null;
      settling.current = null;
      setView(EMPTY);
      return;
    }
    const matches = search(collectSources(el, messagesOf(d), cacheFor(d.id)), needle);
    let next: View;
    if (typed) {
      pending.current = null;
      settling.current = null;
      const p = pickCurrent(el, matches, inset());
      next = { matches, cur: p.i >= 0 ? p.i : 0, revealed: p.i >= 0 && (scroll || p.inView) };
    } else {
      const prev = viewRef.current;
      const was = prev.matches[prev.cur];
      const want = pending.current ?? (was ? { mid: was.mid, ord: was.ord } : null);
      const i = want ? matches.findIndex((m) => m.mid === want.mid && m.ord === want.ord) : -1;
      next = { matches, cur: i >= 0 ? i : Math.min(prev.cur, Math.max(0, matches.length - 1)), revealed: prev.revealed };
    }
    paintHighlights(matches, next.cur);
    viewRef.current = next;
    setView(next);
    const m = matches[next.cur];
    if (!m) return;
    if (typed) {
      if (scroll && next.revealed) scrollToMatch(el, m, inset());
    } else if (pending.current && m.mid === pending.current.mid && m.ord === pending.current.ord && m.src.kind === "live") {
      reveal(next, next.cur);
    } else if (!pending.current && settling.current && m.src.kind === "live" && m.mid === settling.current.mid && m.ord === settling.current.ord) {
      // Just revealed, and the conversation moved under it (a body loaded above, a quote
      // grew): keep it in view (a no-op when it still is).
      if (performance.now() < settling.current.until) scrollToMatch(el, m, inset());
      else settling.current = null;
    }
  }, [scroller, reveal]);

  const step = useCallback((dir: 1 | -1) => {
    const v = viewRef.current;
    const n = v.matches.length;
    if (!n) return;
    if (!v.revealed && dir > 0) {
      const next = { ...v, revealed: true };
      viewRef.current = next;
      setView(next);
      reveal(next, v.cur);
      return;
    }
    const cur = (v.cur + dir + n) % n;
    const next = { matches: v.matches, cur, revealed: true };
    paintHighlights(next.matches, cur);
    viewRef.current = next;
    setView(next);
    reveal(next, cur);
  }, [reveal]);

  const close = useCallback(() => {
    clearHighlights();
    // Closed now, not at the next render: a refresh queued in the same effect flush (another
    // conversation) must see the bar closed and paint nothing.
    openRef.current = false;
    pending.current = null;
    settling.current = null;
    const input = inputRef.current;
    const hadFocus = !!input && document.activeElement === input;
    setOpen(false);
    setView(EMPTY);
    if (hadFocus) {
      // Keys go back to where focus was before ⌘F: a message's wrapper, or (Edit › Find… from
      // the menu while writing) the field the owner was typing in, else the page itself. Never
      // <body> while a composer is open: the next letters typed would run list shortcuts.
      const p = prevFocus.current as HTMLElement | null;
      const composer = document.querySelector("section.composer");
      const live = !!p && p.isConnected && p !== document.body && typeof p.focus === "function";
      if (live && !isEditableTarget(p)) p!.focus({ preventScroll: true });
      else if (composer) {
        // The composer's own refocus puts the caret back where it was in the body (or the field).
        window.dispatchEvent(new Event("pg:composer-refocus"));
        if (!composer.contains(document.activeElement)) {
          if (live && composer.contains(p)) p!.focus({ preventScroll: true });
          else if (document.activeElement === input) input!.blur();
        }
      } else input!.blur();
    }
    prevFocus.current = null;
  }, []);

  const openBar = useCallback(() => {
    if (openRef.current) {
      inputRef.current?.focus();
      inputRef.current?.select();
      return;
    }
    openT0.current = eventTime();
    prevFocus.current = document.activeElement;
    setOpen(true);
  }, []);

  // Opened: focus the field with what was typed last time selected, and find it again.
  useLayoutEffect(() => {
    if (!open) return;
    const input = inputRef.current;
    input?.focus({ preventScroll: true });
    input?.select();
    // Count and highlights only: the view stays where the owner is reading.
    if (queryRef.current) run(queryRef.current, true, false);
    if (openT0.current !== null) benchPush("__pgFindOpen", openT0.current);
    openT0.current = null;
  }, [open, run]);

  useLayoutEffect(() => {
    if (typeT0.current !== null) benchPush("__pgFindKeystroke", typeT0.current);
    typeT0.current = null;
  }, [view]);

  // Another conversation (J / K, an action that opens the next one): the bar closes.
  const tidRef = useRef(tid);
  useEffect(() => {
    if (tidRef.current === tid) return;
    tidRef.current = tid;
    if (openRef.current) close();
  }, [tid, close]);
  useEffect(() => () => clearHighlights(), []);

  // The conversation changed under an open search: messages expanded, a new detail, a translation.
  const trVersion = useTranslateVersion();
  const refreshQueued = useRef(false);
  const refresh = useCallback(() => {
    if (!openRef.current || !queryRef.current || refreshQueued.current) return;
    refreshQueued.current = true;
    requestAnimationFrame(() => {
      refreshQueued.current = false;
      if (openRef.current && queryRef.current) run(queryRef.current, false);
    });
  }, [run]);
  useEffect(refresh, [expanded, detail, trVersion, refresh]);

  // The bar is open: read the bodies the view doesn't hold (once per conversation and message
  // count) and index them in slices while the owner types, newest first (a long conversation of
  // heavy HTML must not freeze typing). A body joins the search once it is indexed; until then
  // its snippet stands in. Each slice searches again.
  const msgCount = detail?.messages.length ?? 0;
  useEffect(() => {
    if (!open || !msgCount) return;
    const d = detailRef.current;
    if (!d || d.id !== tid) return;
    if (!d.messages.some((m) => m.bodyHtml === null)) return;
    if (stored.current?.tid === tid && stored.current.n === msgCount) return;
    const st = { tid, n: msgCount, bodies: stored.current?.tid === tid ? stored.current.bodies : new Map<string, string>() };
    stored.current = st;
    let live = true;
    let done = false;
    const cancelled = () => !live || stored.current !== st;
    api.threadGet(tid).then(
      (full) => {
        if (cancelled()) return;
        const cache = cacheFor(tid);
        const todo = full.messages.filter((m) => m.bodyHtml !== null && !st.bodies.has(m.id)).reverse();
        sliced(todo, (m) => {
          cache.get(m.bodyHtml, m.snippet);
          st.bodies.set(m.id, m.bodyHtml!);
        }, { budgetMs: 8, cancelled, onSlice: refresh, onDone: () => (done = true) });
      },
      () => {
        done = true;
        if (stored.current === st) st.n = -1; // try again on the next open
      },
    );
    return () => {
      live = false;
      // Closed (or another conversation) before every body was indexed: the rest next time.
      if (!done && stored.current === st) st.n = -1;
    };
  }, [open, tid, msgCount, refresh]);

  // ── keys ──
  useCommand("thread.find", () => {
    // Still loading, or a dialog over the conversation: nothing to find (and not mail search).
    if (!detailRef.current || blocked) return true;
    openBar();
    return true;
  }, keysActive);
  useCommand("find.next", () => {
    if (!openRef.current) return false;
    step(1);
    return true;
  }, open && keysActive && !blocked);
  useCommand("find.prev", () => {
    if (!openRef.current) return false;
    step(-1);
    return true;
  }, open && keysActive && !blocked);
  // Esc with focus outside the field (after a click into a message): the bar closes first.
  useCommand("nav.back", () => {
    close();
    return true;
  }, open && keysActive && !blocked);

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (isImeKey(e.nativeEvent)) return; // the input method's own ↵ / Esc
    const handled = () => {
      e.preventDefault();
      e.stopPropagation();
    };
    if (e.key === "Escape") {
      handled();
      close();
      return;
    }
    if (e.key === "Enter" && !e.metaKey && !e.ctrlKey && !e.altKey) {
      handled();
      step(e.shiftKey ? -1 : 1);
      return;
    }
    // ⌘G / ⇧⌘G / ⌘F as bound (Settings → Shortcuts remaps them too).
    const chord = chordFromEvent(e.nativeEvent);
    const ids = chord ? keymap.commandsFor(chord) : [];
    if (ids.includes("find.next") || ids.includes("find.prev")) {
      handled();
      step(ids.includes("find.next") ? 1 : -1);
      return;
    }
    if (ids.includes("thread.find")) {
      handled();
      e.currentTarget.select();
      return;
    }
    // Everything else is the field's (typing, ⌘A, ⌘Z, arrows): never a list shortcut.
    e.stopPropagation();
  };

  const n = view.matches.length;
  // Out of flow (a zero-height sticky dock): opening and closing never moves the conversation.
  const bar = open ? (
    <div className="tv-find-dock">
      <div className="tv-find" role="search" aria-label="Find in conversation" ref={barRef}>
        <input
          ref={inputRef}
          className="tv-find-input"
          type="text"
          aria-label="Find in conversation"
          placeholder="Find in conversation"
          spellCheck={false}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          value={query}
          onChange={(e) => {
            typeT0.current = eventTime();
            const q = e.target.value;
            queryRef.current = q;
            setQuery(q);
            run(q, true);
          }}
          onKeyDown={onKeyDown}
        />
        <span className="tv-find-count" aria-live="polite" data-none={query && foldQuery(query) && !n ? "" : undefined}>
          {!foldQuery(query) ? "" : n ? `${view.cur + 1} of ${n}` : "No matches"}
        </span>
        {/* Buttons keep focus in the field (mousedown), so typing goes on after a click. */}
        <button type="button" className="tv-find-btn tv-find-prev" data-tip="Previous match" data-keys="shift+enter" data-cmd="find.prev" aria-label="Previous match" disabled={!n} onMouseDown={(e) => e.preventDefault()} onClick={() => step(-1)}>
          <IconChevron open size={14} />
        </button>
        <button type="button" className="tv-find-btn" data-tip="Next match" data-keys="enter" data-cmd="find.next" aria-label="Next match" disabled={!n} onMouseDown={(e) => e.preventDefault()} onClick={() => step(1)}>
          <IconChevron open size={14} />
        </button>
        <button type="button" className="tv-find-btn" data-tip="Close" data-keys="escape" aria-label="Close find" onMouseDown={(e) => e.preventDefault()} onClick={close}>
          <IconClose size={13} />
        </button>
      </div>
    </div>
  ) : null;

  /** A message key took over the scroll (ThreadView's anchor): stop keeping the last revealed
   *  match in view, so the two never pull the pane different ways. */
  const cancelSettle = useCallback(() => {
    settling.current = null;
    pending.current = null;
  }, []);

  return { open, onBodyLoaded: refresh, bar, cancelSettle };
}
