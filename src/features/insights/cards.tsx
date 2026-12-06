// Insights cards 1, 3, 4, 5 and 7 (docs/insights.md §3). Pure renders of what metrics.ts works
// out; the view owns focus, keys and data.

import { forwardRef, memo, type ReactNode } from "react";
import { insights as C, shortDay, weekdayDay } from "../delight/copy";
import { displayKeys, keymap } from "../../lib/keys";
import { FASTEST_WEEK, type DoneCard, type InboxCard, type RecordRow, type RepliesCard, type TimeCard } from "./metrics";

export interface CardProps {
  id: string;
  label: string;
  focused: boolean;
  className?: string;
  children: ReactNode;
  onFocusCard: () => void;
  how?: ReactNode;
  onHow?: () => void;
}

/** A card: region, focusable, labelled; its How we count one key (I) or one click away. */
export const Card = forwardRef<HTMLElement, CardProps>(function Card({ id, label, focused, className, children, onFocusCard, how, onHow }, ref) {
  return (
    <section
      ref={ref}
      className={`ins-card ins-card--${id}${focused ? " is-focused" : ""}${className ? ` ${className}` : ""}`}
      role="region"
      tabIndex={0}
      aria-labelledby={`ins-l-${id}`}
      data-insights-card={id}
      onFocus={onFocusCard}
    >
      <div className="ins-card-head">
        <h2 className="ins-label" id={`ins-l-${id}`}>
          {label}
        </h2>
        {onHow && (
          <button type="button" className="ins-how-btn" data-tip="How we count" aria-label={`How we count: ${label}`} onMouseDown={(e) => e.preventDefault()} onClick={onHow}>
            <span aria-hidden="true">i</span>
          </button>
        )}
      </div>
      {children}
      {how}
    </section>
  );
});

export function Kbd({ cmd, fallback }: { cmd: string; fallback?: string }) {
  const k = keymap.keysFor(cmd)[0] ?? fallback ?? null;
  if (!k) return null;
  return (
    <span className="ins-keys">
      {displayKeys(k).map((g, i) => (
        <kbd key={i}>{g}</kbd>
      ))}
    </span>
  );
}

export function HowPopover({ text, onClose }: { text: string | string[]; onClose: () => void }) {
  const lines = Array.isArray(text) ? text : [text];
  return (
    <div className="ins-how" role="dialog" aria-label="How we count" onMouseDown={(e) => e.stopPropagation()}>
      <div className="ins-how-head">
        <span>How we count</span>
        <button type="button" className="ins-how-x" data-tip="Close" aria-label="Close" onClick={onClose}>
          <kbd>Esc</kbd>
        </button>
      </div>
      {lines.map((l, i) => (
        <p key={i}>{l}</p>
      ))}
    </div>
  );
}

// ── card 1 ──
export const TimeBody = memo(function TimeBody({ t, onTipDismiss, onCopyImage }: { t: TimeCard; onTipDismiss: () => void; onCopyImage: () => void }) {
  if (t.empty)
    return (
      <div className="ins-empty">
        <p className="ins-empty-main">{C.emptyTime}</p>
        <p className="ins-support">{C.emptyTimeBody}</p>
      </div>
    );
  return (
    <>
      <p className="ins-hero" data-insights-figure="time">
        <span className="ins-num ins-num--hero">{t.main}</span>
        {!t.decisionsMode && <span className="ins-hero-tail"> {C.boughtBack}</span>}
      </p>
      {!t.decisionsMode && <p className="ins-support ins-numline">{t.line2}</p>}
      {t.keyShare !== null && <p className="ins-support ins-numline">{C.keyShare(t.keyShare * 100)}</p>}
      {t.months && <p className="ins-support ins-numline">{t.months}</p>}
      {t.equivalence && <p className="ins-support">{t.equivalence}</p>}
      {t.tip && (
        <p className="ins-tip" data-insights-tip={t.tip.kind}>
          <span>{t.tip.text} </span>
          <Kbd cmd={t.tip.cmd} /> <span>{C.tipKey}</span>
          <button type="button" className="ins-link" data-tip="Don’t show this tip again" onClick={onTipDismiss}>
            {C.tipGotIt}
          </button>
        </p>
      )}
      <div className="ins-card-actions">
        <button type="button" className="ins-link" data-tip="Copy an image of this card" onClick={onCopyImage}>
          {C.copyImage} <span className="ins-keys"><kbd>⌘</kbd><kbd>⇧</kbd><kbd>C</kbd></span>
        </button>
      </div>
    </>
  );
});

// ── card 3 ──
function InboxChart({ c }: { c: InboxCard }) {
  const W = 600;
  const H = 120;
  const pts = c.points;
  const vals = pts.flatMap((p) => [p.inbox, p.backlog]).filter((v): v is number => v !== null);
  if (vals.length < 2) return null;
  const max = Math.max(...vals);
  const min = Math.min(0, ...vals);
  const x = (i: number) => (pts.length <= 1 ? 0 : (i / (pts.length - 1)) * (W - 8) + 4);
  const y = (v: number) => H - 14 - ((v - min) / Math.max(1, max - min)) * (H - 28);
  const path = (key: "inbox" | "backlog") => {
    let d = "";
    let pen = false;
    pts.forEach((p, i) => {
      const v = p[key];
      if (v === null) {
        pen = false;
        return;
      }
      d += `${pen ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`;
      pen = true;
    });
    return d;
  };
  // Area under each unbroken run of the inbox line.
  let area = "";
  let run: number[] = [];
  const flush = () => {
    if (run.length > 1) area += `M${x(run[0]).toFixed(1)},${y(min)}` + run.map((i) => `L${x(i).toFixed(1)},${y(pts[i].inbox!).toFixed(1)}`).join("") + `L${x(run[run.length - 1]).toFixed(1)},${y(min)}Z`;
    run = [];
  };
  pts.forEach((p, i) => (p.inbox === null ? flush() : run.push(i)));
  flush();
  const lastI = pts.length - 1;
  const today = pts[lastI].inbox;
  const lowI = c.lowest ? pts.findIndex((p) => p.day === c.lowest!.day) : -1;
  const label = `Inbox from ${c.from ?? "–"} to ${c.to ?? "–"}${c.lowest ? `, lowest ${c.lowest.value} on ${shortDay(c.lowest.day)}` : ""}`;
  return (
    <svg className="ins-chart" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={label}>
      <path d={area} className="ins-chart-area" />
      <path d={path("backlog")} className="ins-chart-line ins-chart-line--soft" />
      <path d={path("inbox")} className="ins-chart-line" />
      {today !== null && <circle cx={x(lastI)} cy={y(today)} r={3} className="ins-chart-dot" />}
      {lowI >= 0 && <circle cx={x(lowI)} cy={y(c.lowest!.value)} r={2.5} className="ins-chart-low" />}
    </svg>
  );
}

export const InboxBody = memo(function InboxBody({ c, needs, onFocus }: { c: InboxCard; needs: number | null; onFocus: () => void }) {
  return (
    <>
      {c.zeroMode ? (
        !c.sampledOnly && (
        <p className="ins-main">
          <span className="ins-num">{C.zeroDaysMain(c.zeroDays)}</span>
        </p>
        )
      ) : (
        c.from !== null &&
        c.to !== null && (
          <p className="ins-main">
            <span className="ins-num">
              {c.from.toLocaleString("en-US")} → {c.to.toLocaleString("en-US")}
            </span>{" "}
            {c.sinceDay && <span className="ins-muted">{C.sinceDay(c.sinceDay)}</span>}
          </p>
        )
      )}
      {c.sampledOnly ? <p className="ins-support">{c.zeroMode ? C.sampledOnlyZero : C.sampledOnly}</p> : <InboxChart c={c} />}
      {c.lowest && !c.sampledOnly && <p className="ins-support ins-muted ins-numline">{C.lowest(c.lowest.value, c.lowest.day)}</p>}
      {c.inOut && <p className="ins-support ins-numline">{c.inOut}</p>}
      {c.ahead && <p className="ins-support">{C.ahead}</p>}
      {c.projection && <p className="ins-support">{c.projection}</p>}
      {c.backlogGone && <p className="ins-support">{c.backlogGone}</p>}
      {needs !== null &&
        (needs > 0 ? (
          <p className="ins-support ins-waiting">
            <strong>{C.waiting(needs)}</strong>{" "}
            <button type="button" className="ins-link" data-tip="Start Focus: people waiting on you first" data-cmd="focus.toggle" onClick={onFocus}>
              <kbd>↵</kbd> {C.startFocus}
            </button>
          </p>
        ) : (
          <p className="ins-support">{C.nobodyWaiting}</p>
        ))}
    </>
  );
});

// ── card 4 ──
function Spark({ v }: { v: (number | null)[] }) {
  const W = 240;
  const H = 32;
  const xs = v.filter((x): x is number => x !== null);
  if (xs.length < 2) return null;
  const max = Math.max(...xs);
  const min = Math.min(...xs);
  const x = (i: number) => (i / (v.length - 1)) * (W - 4) + 2;
  const y = (n: number) => H - 3 - ((n - min) / Math.max(1, max - min)) * (H - 6);
  let d = "";
  let pen = false;
  v.forEach((n, i) => {
    if (n === null) {
      pen = false;
      return;
    }
    d += `${pen ? "L" : "M"}${x(i).toFixed(1)},${y(n).toFixed(1)}`;
    pen = true;
  });
  return (
    <svg className="ins-spark" width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Typical reply time, week by week, last 12 weeks">
      <path d={d} className="ins-chart-line" />
    </svg>
  );
}

export const RepliesBody = memo(function RepliesBody({ r, showWords }: { r: RepliesCard; showWords: boolean }) {
  return (
    <>
      {r.empty || r.typicalText === null ? (
        <p className="ins-support">{C.emptyReplies}</p>
      ) : (
        <>
          <p className="ins-main">
            <span className="ins-num">{r.typicalText}</span> <span className="ins-muted">{C.typicalReply}</span>
          </p>
          {r.withinDay !== null && <p className="ins-support ins-numline">{C.withinDay(r.withinDay)}</p>}
          {r.beforeAfter && <p className="ins-support ins-numline">{r.beforeAfter}</p>}
          <Spark v={r.spark} />
        </>
      )}
      {showWords && (
        <div className="ins-words">
          {r.words > 0 ? (
            <p className="ins-support ins-numline">
              <strong>{C.wordsWritten(r.words)}</strong> {C.wordsTail}
              {r.wordsExtra ? ` · ${r.wordsExtra}` : ""}
            </p>
          ) : (
            <p className="ins-support">{C.emptyWords}</p>
          )}
        </div>
      )}
    </>
  );
});

// ── card 5 ──
export const DoneBody = memo(function DoneBody({ d }: { d: DoneCard }) {
  return (
    <>
      {d.chips && <p className="ins-support ins-numline">{d.chips}</p>}
      {d.caught && <p className="ins-support">{d.caught}</p>}
      {d.flagged && <p className="ins-support">{d.flagged}</p>}
      {d.summaries && <p className="ins-support ins-numline">{d.summaries}</p>}
    </>
  );
});

// ── card 7 ──
export const RecordsBody = memo(function RecordsBody({ rows, next }: { rows: RecordRow[]; next: string }) {
  return (
    <ul className="ins-records">
      {rows.map((r) => (
        <li key={r.id} data-record={r.id}>
          <span className="ins-rec-label">
            <strong>
              {r.label}
              {r.value ? `: ${r.value}` : ""}
            </strong>{" "}
            <span className="ins-muted">· {r.id === FASTEST_WEEK ? C.weekOf(shortDay(r.day)) : r.value ? weekdayDay(r.day) : shortDay(r.day)}</span>
          </span>
          {r.isNew && (
            <span className="ins-new" aria-label={C.newMark} data-tip="Set in this range">
              <span aria-hidden="true" />
            </span>
          )}
        </li>
      ))}
      <li className="ins-rec-next ins-muted">{next}</li>
    </ul>
  );
});
