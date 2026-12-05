// NAV-1: windowed virtual list. Fixed row height; only visible rows plus a
// small overscan are in the DOM; rows are positioned with transforms inside a
// sized spacer, so scrolling never triggers layout of off-screen content.

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { RowSource } from "../triage/projected";
import { computeWindow, revealScrollTop, sameWindow, type RowWindow } from "../../lib/virtual";
import type { AccountLive } from "../../app/data";
import { ThreadRowView, type RowAction } from "./ThreadRow";
import { autoSummaryStore } from "../ai/autoSummary";
import { useSettings } from "../settings/store";
import "./threads.css";

/** Must match --row-h in tokens.css. */
export const ROW_H = 60;
/** Rows in the reading pane's list column: three lines (sender and time / subject / snippet).
 *  Shell sets it as --row-h on `<main>` (inline style) while the pane is on. */
export const ROW_H_PANE = 76;
const OVERSCAN = 8;
/** B2: a view with no rows yet shows nothing this long, then skeleton rows (most reads land
 *  well inside it, so the skeleton never flashes). */
export const SKELETON_DELAY_MS = 150;

declare global {
  interface Window {
    /** Dev/bench: view-switch keydown → the new view's real rows painted, ms (B2). */
    __pgViewRows?: number[];
    /** Dev/bench: when the last handled keydown happened (performance.now()). */
    __pgLastKeyAt?: number;
  }
}

interface Props {
  cache: RowSource;
  version: number;
  checked?: { has(id: string): boolean; readonly size?: number };
  onToggleCheck?: (index: number) => void;
  onAction?: (index: number, action: RowAction) => void;
  viewKey: string;
  active: boolean;
  selectedIndex: number;
  onOpen: (index: number) => void;
  /** Reading pane: a double-click on a row moves the keyboard into the pane. */
  onOpenFocus?: (index: number) => void;
  accounts: Map<string, AccountLive>;
  mine: Set<string>;
  now: Date;
  empty: ReactNode;
  onRetry: () => void;
  /** Row height in px (ROW_H, or ROW_H_PANE beside the reading pane). */
  rowHeight?: number;
}

export function ThreadList({
  cache,
  version,
  viewKey,
  active,
  selectedIndex,
  onOpen,
  onOpenFocus,
  accounts,
  mine,
  now,
  empty,
  onRetry,
  checked,
  onToggleCheck,
  onAction,
  rowHeight: rowH = ROW_H,
}: Props) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [vh, setVh] = useState(0);
  const [win, setWin] = useState<RowWindow>({ start: 0, end: 0 });

  const loading = cache.total === null;
  const count = loading ? Math.max(1, Math.ceil(vh / rowH)) : cache.total!;

  // Skeleton rows only once a read has taken longer than SKELETON_DELAY_MS.
  const [skeleton, setSkeleton] = useState(false);
  useEffect(() => {
    if (!loading) {
      setSkeleton(false);
      return;
    }
    const t = setTimeout(() => setSkeleton(true), SKELETON_DELAY_MS);
    return () => clearTimeout(t);
  }, [loading, viewKey]);

  // Dev/bench (ui.view_switch_to_rows): from the keydown that switched views to the first paint
  // with the new view's rows.
  const switchPending = useRef(false);
  const firstKey = useRef(viewKey);
  useLayoutEffect(() => {
    if (!import.meta.env.DEV) return;
    if (firstKey.current !== viewKey) {
      firstKey.current = viewKey;
      switchPending.current = true;
    }
    if (!switchPending.current || loading || !cache.get(0)) return;
    switchPending.current = false;
    const t0 = window.__pgLastKeyAt;
    if (t0 === undefined) return;
    requestAnimationFrame(() => {
      const ch = new MessageChannel();
      ch.port1.onmessage = () => {
        const arr = (window.__pgViewRows ??= []);
        arr.push(performance.now() - t0);
        if (arr.length > 500) arr.shift();
      };
      ch.port2.postMessage(0);
    });
  }, [viewKey, loading, version, cache]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setVh(el.clientHeight));
    ro.observe(el);
    setVh(el.clientHeight);
    return () => ro.disconnect();
  }, []);

  const update = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const w = computeWindow(el.scrollTop, el.clientHeight, rowH, count, OVERSCAN);
    setWin((prev) => (sameWindow(prev, w) ? prev : w));
  }, [count, rowH]);

  useLayoutEffect(update, [update, vh]);

  // New view: back to the top.
  useLayoutEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
    update();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewKey]);

  // Keep the selection in view (synchronously, before paint).
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !active || el.clientHeight === 0) return;
    const next = revealScrollTop(selectedIndex, el.scrollTop, el.clientHeight, rowH, rowH);
    if (next !== el.scrollTop) {
      el.scrollTop = next;
      update();
    }
  }, [selectedIndex, active, update, rowH]);

  // Load whatever the window needs.
  useEffect(() => {
    if (!loading && win.end > win.start) void cache.ensure(win.start, win.end);
  }, [cache, loading, win.start, win.end, version]);

  // AI-8: one-line summaries for the rows on screen (local cache only, batched, off by default).
  const autoSummaries = useSettings().values["ai.auto.summaries"];
  useEffect(() => {
    autoSummaryStore.listen();
    autoSummaryStore.setEnabled(autoSummaries);
  }, [autoSummaries]);
  useEffect(() => {
    if (loading || !autoSummaries) return;
    const ids: string[] = [];
    for (let i = win.start; i < win.end; i++) {
      const r = cache.get(i);
      if (r && !r.server) ids.push(r.id);
    }
    autoSummaryStore.request(ids);
  }, [cache, loading, autoSummaries, win.start, win.end, version]);

  const rows: ReactNode[] = [];
  const seen = new Set<string>();
  for (let i = win.start; i < (loading && !skeleton ? win.start : win.end); i++) {
    const row = loading ? undefined : cache.get(i);
    let key = row ? row.id : `slot-${i}`;
    if (seen.has(key)) key = `${key}@${i}`; // transient duplicate across pages
    seen.add(key);
    const acc = row ? accounts.get(row.accountId) : undefined;
    rows.push(
      <ThreadRowView
        key={key}
        row={row}
        index={i}
        top={i * rowH}
        selected={i === selectedIndex}
        color={acc?.color}
        accountLabel={acc?.email}
        mine={mine}
        now={now}
        onOpen={onOpen}
        onOpenFocus={onOpenFocus}
        checked={!!row && !!checked?.has(row.id)}
        onToggleCheck={onToggleCheck}
        onAction={onAction}
        serverFirst={!!row?.server && (i === 0 || !cache.get(i - 1)?.server)}
        keysHere={i === selectedIndex && !checked?.size}
      />,
    );
  }

  const showError = loading && cache.error != null;
  const showEmpty = !loading && cache.total === 0;

  return (
    <div
      ref={scrollRef}
      className="tl scroll"
      onScroll={update}
      role="listbox"
      aria-label="Conversations"
      aria-activedescendant={!loading && cache.total ? `row-${selectedIndex}` : undefined}
      aria-busy={loading}
    >
      {showError ? (
        <div className="tl-state">
          <p className="tl-state-title">Couldn’t load this view.</p>
          <p className="tl-state-body">{errorText(cache.error)}</p>
          <button className="btn" onClick={onRetry}>
            Try again
          </button>
        </div>
      ) : showEmpty ? (
        empty
      ) : (
        <div className="tl-spacer" style={{ height: count * rowH }}>
          {rows}
        </div>
      )}
    </div>
  );
}

function errorText(e: unknown): string {
  if (e && typeof e === "object" && "message" in e) return String((e as { message: unknown }).message);
  return String(e);
}
