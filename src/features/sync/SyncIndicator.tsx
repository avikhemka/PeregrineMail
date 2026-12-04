// Background sync indicator, bottom right (store.ts has the rules). A fixed 28 px button:
// a slow spinner while changes are on their way, a hollow dot offline, red on failure. Hover
// or focus opens a small popover with one row per change and account; on failure it offers
// Retry (and Undo while the failed action is the one Z would undo). A click pins it open (a
// second click, Esc or a click elsewhere closes it). Hidden (and out of the tab order) when
// there is nothing to say.

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { api, type BodyProgress, type Provider, type SyncState } from "../../lib/api";
import { offlineStatus } from "../../lib/syncStatus";
import { accountColor } from "../../lib/format";
import { syncStore, type SyncTone } from "./store";
import "./sync.css";

export interface SyncIndicatorAccount {
  id: string;
  email: string;
  provider: Provider;
  color: string;
  progress?: { fraction: number } | null;
  bodies?: BodyProgress | null;
  state?: SyncState;
  detail?: string | null;
}

/** Subscribe the store to the bridge (engine states, outbox) once. */
function useFeeds(): void {
  useEffect(() => {
    let dead = false;
    const uns: (() => void)[] = [];
    const keep = (p: Promise<() => void>) => void p.then((u) => (dead ? u() : uns.push(u)), () => {});
    // Listen first, then read the snapshot: states set before the webview existed (launch, a
    // reload) are never re-sent. Newer events win over the snapshot (by `at`).
    keep(
      api.onEngineSyncState((e) => syncStore.engineState(e)).then((u) => {
        api.engineSyncStates().then(
          (list) => !dead && syncStore.engineStates(list),
          () => {},
        );
        return u;
      }),
    );
    keep(api.onOutboxUpdate((u) => syncStore.outboxUpdate(u)));
    api.outboxList().then(
      (items) => !dead && syncStore.outboxItems(items),
      () => {},
    );
    return () => {
      dead = true;
      uns.forEach((u) => u());
    };
  }, []);
}

/** `spin`: animate the busy glyph. Only while the indicator is shown: a hidden button keeps
 *  its children in the render tree (opacity/visibility), and an infinite animation there keeps
 *  WebKit's display link ticking at idle (app.idle_cpu_pct). */
export function Glyph({ tone, spin }: { tone: SyncTone; spin: boolean }) {
  if (tone === "error") {
    return (
      <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
        <circle cx="8" cy="8" r="6.2" fill="none" stroke="currentColor" strokeWidth="1.5" />
        <path d="M8 4.6v4.2" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        <circle cx="8" cy="11.3" r="0.95" fill="currentColor" />
      </svg>
    );
  }
  if (tone === "offline") {
    return (
      <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
        <circle cx="8" cy="8" r="4.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeDasharray="2.2 2.2" />
      </svg>
    );
  }
  return (
    <svg className={spin ? "sync-ind-spin" : undefined} width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" strokeOpacity="0.22" strokeWidth="1.6" />
      <path d="M8 2.5a5.5 5.5 0 0 1 5.5 5.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  );
}

export function SyncIndicator({ accounts }: { accounts: readonly SyncIndicatorAccount[] }) {
  const v = useSyncExternalStore(syncStore.subscribe, syncStore.snapshot);
  useFeeds();
  useEffect(() => {
    syncStore.setAccounts(
      accounts.map((a) => ({
        id: a.id,
        email: a.email,
        provider: a.provider,
        color: a.color,
        progress: a.progress?.fraction ?? null,
        bodies: a.state && offlineStatus(a.state, a.bodies) ? a.bodies!.fraction : null,
        state: a.state,
        detail: a.detail,
      })),
    );
  }, [accounts]);
  const [open, setOpen] = useState(false);
  /** Opened by a click: hover-out and blur leave it open. */
  const [pinned, setPinned] = useState(false);
  const pinnedRef = useRef(false);
  pinnedRef.current = pinned;
  const root = useRef<HTMLDivElement>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const show = () => {
    if (closeTimer.current) clearTimeout(closeTimer.current);
    setOpen(true);
  };
  const hideSoon = () => {
    if (closeTimer.current) clearTimeout(closeTimer.current);
    if (pinnedRef.current) return;
    closeTimer.current = setTimeout(() => !pinnedRef.current && setOpen(false), 160);
  };
  const close = () => {
    setPinned(false);
    setOpen(false);
  };
  useEffect(() => () => void (closeTimer.current && clearTimeout(closeTimer.current)), []);
  // Nothing to show any more: close (the popover never outlives the indicator).
  useEffect(() => {
    if (!v.visible) close();
  }, [v.visible]);
  // Pinned: a click anywhere else closes it.
  useEffect(() => {
    if (!pinned) return;
    const down = (e: MouseEvent) => {
      if (!root.current?.contains(e.target as Node | null)) close();
    };
    document.addEventListener("mousedown", down, true);
    return () => document.removeEventListener("mousedown", down, true);
  }, [pinned]);

  const color = (id: string | null) => accountColor(accounts.find((a) => a.id === id)?.color);
  const hasFailures = v.failures.length > 0;
  return (
    <div
      ref={root}
      className={`sync-ind is-${v.tone}${v.visible ? " is-visible" : ""}`}
      onMouseEnter={v.visible ? show : undefined}
      onMouseLeave={hideSoon}
      onFocus={show}
      onBlur={(e) => {
        if (!root.current?.contains(e.relatedTarget as Node | null)) hideSoon();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape" && open) {
          e.stopPropagation();
          close();
          (document.activeElement as HTMLElement | null)?.blur();
        }
      }}
    >
      <span className="visually-hidden" role="status" aria-live="polite">
        {v.visible && v.tone === "error" ? v.headline : ""}
      </span>
      {open && v.visible && (
        <div className="sync-pop" id="sync-pop" role="dialog" aria-label="Sync status">
          <p className="sync-pop-head">{v.headline}</p>
          {hasFailures && (
            <ul className="sync-pop-list">
              {v.failures.map((f) => (
                <li key={f.id} className="sync-pop-row is-error">
                  <span className="sync-pop-dot" style={{ ["--acc" as string]: color(f.accountId) }} />
                  <span className="sync-pop-text">
                    {f.text}
                    {f.detail && <span className="sync-pop-detail">{f.detail}</span>}
                  </span>
                  <button className="sync-pop-x" onClick={() => syncStore.dismiss(f.id)} aria-label="Dismiss" data-tip="Dismiss">
                    ×
                  </button>
                </li>
              ))}
            </ul>
          )}
          {v.rows.length > 0 && (
            <ul className="sync-pop-list">
              {v.rows.map((r) => (
                <li key={r.key} className={`sync-pop-row is-${r.tone}`}>
                  <span className="sync-pop-dot" style={{ ["--acc" as string]: color(r.accountId) }} />
                  <span className="sync-pop-text">{r.text}</span>
                </li>
              ))}
            </ul>
          )}
          {hasFailures && (
            <div className="sync-pop-actions">
              <button className="sync-pop-btn is-primary" onClick={() => syncStore.retryAll()}>
                Retry
              </button>
              {v.canUndo && (
                <button className="sync-pop-btn" onClick={() => syncStore.undo()} data-tip="Undo the last change" data-cmd="triage.undo">
                  Undo <kbd>Z</kbd>
                </button>
              )}
            </div>
          )}
        </div>
      )}
      <button
        className="sync-ind-btn"
        tabIndex={v.visible ? 0 : -1}
        aria-hidden={!v.visible}
        aria-label={v.headline}
        aria-expanded={open && v.visible}
        aria-controls={open ? "sync-pop" : undefined}
        aria-haspopup="dialog"
        data-tip={open ? undefined : v.headline}
        onClick={() => {
          // Hover already opened it: a click pins it (so Retry can be reached); a click on a
          // pinned popover closes it.
          if (pinned) close();
          else {
            setPinned(true);
            show();
          }
        }}
      >
        <Glyph tone={v.tone} spin={v.visible} />
      </button>
    </div>
  );
}
