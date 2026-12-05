// Focus mode's chrome (docs/focus-mode.md §4): the top bar (what is left, why this one is
// here, the order), the key strip, and the loading / end cards. Every button runs the keymap
// command its key runs, so a click and the key never drift apart; tooltips come from
// data-tip + data-cmd (app/tooltip.ts) and follow remaps.

import type { MouseEvent } from "react";
import "./focus.css";
import { displayKeys, keymap } from "../../lib/keys";
import { plural } from "../../lib/format";
import type { FocusOrder } from "./api";
import { signalChips, type FocusSession } from "./session";

function run(e: MouseEvent<HTMLElement>, id: string): void {
  e.stopPropagation();
  if (e.detail > 0) e.currentTarget.blur();
  keymap.run(id);
}

function Key({ id }: { id: string }) {
  const k = keymap.keysFor(id)[0];
  return k ? <kbd>{displayKeys(k).join(" ")}</kbd> : null;
}

const ORDERS: { id: FocusOrder; label: string; tip: string }[] = [
  { id: "smart", label: "Smart", tip: "People writing to you and waiting on you first, then the rest" },
  { id: "newest", label: "Newest", tip: "Newest first, as in the list" },
  { id: "oldest", label: "Oldest", tip: "Oldest first" },
];

export function FocusBar({ s, title, order, onOrder }: { s: FocusSession; title: string; order: FocusOrder; onOrder: (o: FocusOrder) => void }) {
  const left = s.left();
  const whole = Math.max(s.startTotal, s.decided.size + left, 1);
  const done = Math.min(1, s.decided.size / whole);
  const chips = s.current ? signalChips(s.current.signals) : [];
  return (
    <div className="fx-bar" data-tauri-drag-region>
      <div className="fx-title" data-tauri-drag-region>
        <span className="fx-mode">Focus</span>
        <span className="fx-view">{title}</span>
      </div>
      <span className="fx-left" data-focus-left={s.phase === "loading" ? undefined : left} aria-live="polite">
        {s.phase === "loading" ? "Lining up…" : left === 0 ? "Nothing left" : `${left.toLocaleString()} left`}
        {s.skipped.size > 0 && <span className="fx-skipped"> · {s.skipped.size.toLocaleString()} skipped</span>}
      </span>
      {chips.length > 0 && (
        <span className="fx-why" data-tip="Why this one is here: what Peregrine knows from your own mail">
          {chips.map((c) => (
            <span key={c} className="fx-chip">
              {c}
            </span>
          ))}
        </span>
      )}
      <span className="main-bar-spacer" data-tauri-drag-region />
      <span className="fx-order" role="radiogroup" aria-label="Order">
        {ORDERS.map((o) => (
          <button
            key={o.id}
            type="button"
            role="radio"
            aria-checked={order === o.id}
            className={`fx-order-btn${order === o.id ? " is-on" : ""}`}
            data-tip={o.tip}
            onClick={(e) => {
              if (e.detail > 0) e.currentTarget.blur();
              onOrder(o.id);
            }}
          >
            {o.label}
          </button>
        ))}
      </span>
      <button type="button" className="fx-exit" data-tip="Leave focus" data-cmd="focus.toggle" aria-label="Leave focus" onClick={(e) => run(e, "focus.toggle")}>
        <kbd>Esc</kbd>
      </button>
      <span className="fx-progress" aria-hidden="true">
        <span style={{ transform: `scaleX(${done})` }} />
      </span>
    </div>
  );
}

const DECISIONS: { id: string; label: string; tip: string }[] = [
  { id: "compose.reply", label: "Reply", tip: "Reply; the next one opens when it is sent" },
  { id: "triage.archive", label: "Done", tip: "Mark done and go to the next" },
  { id: "snooze.open", label: "Snooze", tip: "Snooze and go to the next" },
  { id: "thinkLater.toggle", label: "Think later", tip: "Put it on the Think later pile and go to the next" },
  { id: "nav.down", label: "Skip", tip: "Leave it for now and go to the next" },
];

export function FocusKeys({ inPile }: { inPile: boolean }) {
  return (
    <div className="fx-keys" role="toolbar" aria-label="Decisions">
      {DECISIONS.map((d) => {
        const label = d.id === "thinkLater.toggle" && inPile ? "Back to Inbox" : d.label;
        const tip = d.id === "thinkLater.toggle" && inPile ? "Take it off the pile, back to the Inbox" : d.tip;
        return (
          <button key={d.id} type="button" className="fx-key" data-tip={tip} data-cmd={d.id} data-command={d.id} onClick={(e) => run(e, d.id)}>
            <Key id={d.id} />
            <span>{label}</span>
          </button>
        );
      })}
    </div>
  );
}

export function FocusLoading() {
  return (
    <div className="fx-card fx-card--loading" role="status">
      <p className="fx-card-title">Lining up your conversations…</p>
    </div>
  );
}

/** Nothing undecided ahead: what was done, and what's next. */
export function FocusEnd({ s, pileCount, inPile }: { s: FocusSession; pileCount: number; inPile: boolean }) {
  const st = s.stats();
  const parts = [
    st.done && `${st.done.toLocaleString()} done`,
    st.replied && `${st.replied.toLocaleString()} replied`,
    st.snoozed && `${st.snoozed.toLocaleString()} snoozed`,
    st.thinking && `${st.thinking.toLocaleString()} to think about`,
    st.inbox && `${st.inbox.toLocaleString()} back in the Inbox`,
  ].filter(Boolean) as string[];
  const skipped = s.skipped.size;
  const enter = keymap.keysFor("thread.open")[0];
  return (
    <div className="fx-card fx-card--end" role="status" aria-label="Focus finished">
      {s.error ? (
        <>
          <p className="fx-card-title">Focus can’t walk this view.</p>
          <p className="fx-card-body">{s.error}</p>
        </>
      ) : (
        <>
          <p className="fx-card-title">{skipped ? "That’s everything but the ones you skipped." : s.decided.size ? "All decided." : "Nothing to decide here."}</p>
          {parts.length > 0 && <p className="fx-card-body">{parts.join(" · ")}</p>}
          {skipped > 0 && (
            <button type="button" className="fx-cta" data-tip="Go through the skipped conversations again" data-cmd="thread.open" onClick={(e) => run(e, "thread.open")}>
              {enter && <kbd>{displayKeys(enter).join(" ")}</kbd>}
              <span>Go through the {plural(skipped, "one", "ones")} you skipped</span>
            </button>
          )}
          {!inPile && pileCount > 0 && (
            <button type="button" className="fx-link" data-tip="Open the Think later pile" data-cmd="go.thinkLater" onClick={(e) => run(e, "go.thinkLater")}>
              <Key id="go.thinkLater" />
              <span>Think later · {pileCount.toLocaleString()}</span>
            </button>
          )}
        </>
      )}
      <p className="fx-card-hint">
        <kbd>Esc</kbd> leaves focus
      </p>
    </div>
  );
}
