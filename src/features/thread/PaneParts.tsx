// Reading pane pieces (docs/reading-pane.md §3): the divider between the list and the pane, and
// what the pane shows when it shows no conversation (an empty view, a selection, a row that is
// only on the server).

import { useRef, type RefObject } from "react";
import type { ThreadRow } from "../../lib/api";
import { participantsLabel } from "../../lib/format";
import { keymap } from "../../lib/keys";
import { Mark } from "../../app/icons";
import { setSetting } from "../settings/store";
import { PANE_LIST_DEFAULT, PANE_LIST_MIN, PANE_MIN, clampListWidth } from "../settings/layout";

declare global {
  interface Window {
    /** Dev/bench: work per divider pointermove (ms, the CSS variable write; ui.pane_divider_frame). */
    __pgPaneDivider?: number[];
  }
}

/** Arrow keys on the focused divider: 16 px a press, 64 with ⇧. */
export const DIVIDER_STEP = 16;
export const DIVIDER_STEP_BIG = 64;

/** The divider's aria values follow the width written straight to the DOM (a drag, an arrow, the
 *  window resizing): no React render carries them there. */
export function syncDividerAria(main: HTMLElement, w: number) {
  const d = main.querySelector(":scope > .pane-divider");
  if (!d) return;
  d.setAttribute("aria-valuenow", String(Math.round(w)));
  d.setAttribute("aria-valuemax", String(Math.max(PANE_LIST_MIN, main.clientWidth - PANE_MIN)));
}

/**
 * The 1 px rule between the list and the pane, with an 8 px hit area. A drag writes only the
 * `--pane-list-w` CSS variable (in a rAF: no React render, no frame re-measure per move) and
 * saves `layout.paneListWidth` once on release. Focusable by Tab (never by J / K): ← / → move it,
 * double-click resets it.
 */
export function PaneDivider({ mainRef, width }: { mainRef: RefObject<HTMLElement | null>; width: number }) {
  const drag = useRef<{ x0: number; w0: number; w: number; raf: number } | null>(null);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mainW = () => mainRef.current?.clientWidth ?? 0;
  const current = () => {
    const v = parseFloat(mainRef.current?.style.getPropertyValue("--pane-list-w") ?? "");
    return Number.isFinite(v) ? v : clampListWidth(width, mainW());
  };
  /** `aria` false while dragging: the per-frame write stays one CSS variable (reading the main
   *  width for aria-valuemax would force a layout every frame); the release syncs it. */
  const write = (w: number, aria = true) => {
    const m = mainRef.current;
    if (!m) return;
    m.style.setProperty("--pane-list-w", `${w}px`);
    if (aria) syncDividerAria(m, w);
  };
  const save = (w: number) => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = null;
    if (w !== width) void setSetting("layout.paneListWidth", Math.round(w));
  };
  /** Arrow presses: the width moves on each, the setting is written once they stop. */
  const saveSoon = (w: number) => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => save(w), 300);
  };
  const max = Math.max(PANE_LIST_MIN, mainW() - PANE_MIN);
  const now = clampListWidth(width, mainW() || 1e6);
  return (
    <div
      className="pane-divider"
      role="separator"
      aria-orientation="vertical"
      aria-label="List width"
      aria-valuenow={now}
      aria-valuemin={PANE_LIST_MIN}
      aria-valuemax={max}
      tabIndex={0}
      data-tip="Drag to resize · double-click to reset"
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
        const w0 = current();
        drag.current = { x0: e.clientX, w0, w: w0, raf: 0 };
        document.documentElement.dataset.paneDrag = "1";
      }}
      onPointerMove={(e) => {
        const d = drag.current;
        if (!d) return;
        const x = e.clientX;
        if (d.raf) return;
        d.raf = requestAnimationFrame(() => {
          const t0 = performance.now();
          d.raf = 0;
          d.w = clampListWidth(d.w0 + (x - d.x0), mainW());
          write(d.w, false);
          if (import.meta.env.DEV) {
            const a = (window.__pgPaneDivider ??= []);
            a.push(performance.now() - t0);
            if (a.length > 500) a.shift();
          }
        });
      }}
      onPointerUp={(e) => {
        const d = drag.current;
        if (!d) return;
        drag.current = null;
        if (d.raf) cancelAnimationFrame(d.raf);
        d.w = clampListWidth(d.w0 + (e.clientX - d.x0), mainW());
        write(d.w);
        delete document.documentElement.dataset.paneDrag;
        save(d.w);
      }}
      onPointerCancel={() => {
        drag.current = null;
        delete document.documentElement.dataset.paneDrag;
      }}
      onDoubleClick={() => {
        const w = clampListWidth(PANE_LIST_DEFAULT, mainW());
        write(w);
        save(PANE_LIST_DEFAULT);
      }}
      onKeyDown={(e) => {
        // Esc lets go of the divider: the keyboard goes back to the list (its keys work again).
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          e.currentTarget.blur();
          return;
        }
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        e.preventDefault();
        e.stopPropagation();
        const step = (e.shiftKey ? DIVIDER_STEP_BIG : DIVIDER_STEP) * (e.key === "ArrowLeft" ? -1 : 1);
        const w = clampListWidth(current() + step, mainW());
        write(w);
        saveSoon(w);
      }}
      onBlur={() => {
        if (saveTimer.current) save(current());
      }}
    />
  );
}

/** Nothing to show: the Peregrine mark, faint, no text (the list's empty state speaks). */
export function PaneEmpty({ loading }: { loading: boolean }) {
  return (
    <div className="pane-empty" data-pane-state={loading ? "loading" : "empty"} aria-hidden="true">
      {!loading && <Mark size={56} color="currentColor" />}
    </div>
  );
}

/** The keys that act on checked rows, each a button (the tooltip shows the key from data-cmd). */
const SELECTION_KEYS: { cmd: string; label: string }[] = [
  { cmd: "triage.archive", label: "Mark done" },
  { cmd: "snooze.open", label: "Remind me" },
  { cmd: "thinkLater.toggle", label: "Think later" },
  { cmd: "triage.star", label: "Star" },
  { cmd: "triage.unread", label: "Read / unread" },
  { cmd: "triage.move", label: "Move or label" },
  { cmd: "thread.mute", label: "Mute" },
  { cmd: "triage.trash", label: "Trash" },
  { cmd: "nav.back", label: "Clear selection" },
];

/** Rows checked (X, ⇧J / ⇧K, ⌘A): how many, and what the keys do to them. */
export function PaneSelection({ count, all, title }: { count: number; all: boolean; title: string }) {
  const n = count.toLocaleString();
  return (
    <div className="pane-card pane-selection" data-pane-state="selection">
      <p className="pane-card-title">{all ? `All ${n} in ${title}` : count === 1 ? "1 conversation selected" : `${n} conversations selected`}</p>
      <ul className="pane-keys">
        {SELECTION_KEYS.map((k) => (
          <li key={k.cmd}>
            <button type="button" className="pane-key" data-cmd={k.cmd} data-tip={k.label} onMouseDown={(e) => e.preventDefault()} onClick={() => keymap.run(k.cmd)}>
              <span className="pane-key-label">{k.label}</span>
              <kbd>{keyCap(k.cmd)}</kbd>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

function keyCap(cmd: string): string {
  const k = keymap.keysFor(cmd)[0];
  if (!k) return "";
  if (k === "escape") return "Esc";
  return k.replace("shift+", "⇧").replace("alt+", "⌥").replace("mod+", "⌘").toUpperCase();
}

/** A search result only the server has: never downloaded on a cursor move (no network on the
 *  interaction path, no remote images by accident); ↵ downloads and opens it. */
export function PaneServerRow({ row, mine }: { row: ThreadRow; mine: Set<string> }) {
  return (
    <div className="pane-card pane-server" data-pane-state="server">
      <p className="pane-server-from">{participantsLabel(row.participants, mine)}</p>
      <p className="pane-card-title">{row.subject || "(no subject)"}</p>
      <p className="pane-card-body">
        Not downloaded yet · <kbd>↵</kbd> downloads and opens it
      </p>
    </div>
  );
}
