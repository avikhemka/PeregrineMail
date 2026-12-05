// Focus mode's chrome (docs/delight-and-focus.md §4, §8, §9): the bar (the section you are in
// and what is left in it, the total, why this one is here, the message slot, the session
// counter, the order), the section rail, the key strip, and the loading / checkpoint / end
// cards. Every button runs the keymap command its key runs, so a click and the key never drift
// apart; tooltips come from data-tip + data-cmd (app/tooltip.ts) and follow remaps.

import { useEffect, useState, useSyncExternalStore, type MouseEvent } from "react";
import "./focus.css";
import "../delight/delight.css";
import { displayKeys, keymap } from "../../lib/keys";
import { plural } from "../../lib/format";
import type { FocusOrder, FocusSection } from "./api";
import { batchChip, signalChips, type FocusSession } from "./session";
import { focusStore } from "./focusStore";
import { monthName, sessionYear } from "./routing";
import { copy, duration, reward, shortDay } from "../delight/copy";
import { MessageSlot } from "../delight/MessageSlot";
import { Roll } from "../delight/Roll";
import { HowWeCountButton } from "../delight/HowWeCount";
import { level, paceLine } from "../delight/momentum";
import { ledger } from "../delight/ledger";
import { sessionRows } from "../delight/focusDelight";
import { refreshSummary, useSummary, weekCounts } from "../delight/summary";
import { saved } from "../delight/timeModel";
import { useSettings } from "../settings/store";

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
  { id: "smart", label: "Smart", tip: copy.smartTip },
  { id: "newest", label: "Newest", tip: "Newest first, as in the list" },
  { id: "oldest", label: "Oldest", tip: "Oldest first" },
];

/** Section rail segments: one per section; backlog months more than six months older than the
 *  newest month merge into "Older". */
export interface RailSeg {
  id: string;
  label: string;
  ids: string[];
  total: number;
  left: number;
}

export function railSegments(sections: FocusSection[], left: (id: string) => number): RailSeg[] {
  const out: RailSeg[] = [];
  const months = sections.filter((s) => s.id.startsWith("m:"));
  const newest = months[0]?.id;
  const ym = (id: string) => Number(id.slice(2, 6)) * 12 + Number(id.slice(7)) - 1;
  for (const s of sections) {
    const old = s.id.startsWith("m:") && newest && ym(newest) - ym(s.id) >= 6 && sections[0]?.id !== s.id && months.length > 7;
    const last = out[out.length - 1];
    if (old && last?.id === "older") {
      last.ids.push(s.id);
      last.total += s.total;
      last.left += left(s.id);
      continue;
    }
    out.push({ id: old ? "older" : s.id, label: old ? "Older" : s.label, ids: [s.id], total: s.total, left: left(s.id) });
  }
  return out;
}

function Rail({ s }: { s: FocusSession }) {
  const w = s.walk;
  const cur = s.currentSection()?.id ?? null;
  const segs = railSegments(w.sections, (id) => s.sectionLeft(id));
  const curIdx = segs.findIndex((x) => cur !== null && x.ids.includes(cur));
  return (
    <span className="fx-rail" aria-hidden="true">
      {segs.map((g, i) => {
        const done = g.total ? (g.total - g.left) / g.total : 0;
        const state = g.left === 0 ? "done" : i === curIdx ? "current" : i < curIdx ? "past" : "future";
        return (
          <span
            key={g.id}
            className={`fx-seg fx-seg--${state}`}
            style={{ flexGrow: g.total }}
            data-tip={copy.railTip(g.label, g.left, g.total)}
            data-rail={g.id}
            onMouseDown={(e) => e.preventDefault()}
            onClick={(e) => {
              e.stopPropagation();
              focusStore.jumpTo(g.ids[0]);
            }}
          >
            <span className="fx-seg-fill" style={{ transform: `scaleX(${done})` }} />
          </span>
        );
      })}
    </span>
  );
}

/** Re-render every 30 s (the pace line hides after 2 idle minutes). */
function useTick(ms: number): number {
  const [t, setT] = useState(() => Date.now());
  useEffect(() => {
    const h = setInterval(() => setT(Date.now()), ms);
    return () => clearInterval(h);
  }, [ms]);
  return t;
}

function Pace({ s, sectionLeft }: { s: FocusSession; sectionLeft: number }) {
  const now = useTick(30_000);
  const lvl = level();
  if (lvl === "off") return null;
  // Recomputed every 5 decisions, not every key.
  const n = s.decided.size;
  const times = s.decisionTimes.slice(0, s.decisionTimes.length - (s.decisionTimes.length % 5));
  const p = paceLine({ decisions: n - (n % 5), activeMs: s.activeMs, times, sectionLeft, now: Math.max(now, Date.now()) });
  if (!p) return null;
  return <span className="fx-pace">{p.kind === "clear" ? copy.paceClear(p.mins) : copy.paceHour(p.perHour)}</span>;
}

export function FocusBar({ s, title, order, onOrder }: { s: FocusSession; title: string; order: FocusOrder; onOrder: (o: FocusOrder) => void }) {
  const loading = s.phase === "loading";
  const left = s.left();
  const sec = s.currentSection();
  const secLeft = sec ? s.sectionLeft(sec.id) : 0;
  const cur = s.current;
  const chips = cur ? signalChips(cur.signals, cur.section) : [];
  const batch = batchChip(cur);
  const skipped = loading ? 0 : s.skippedCount();
  const mins = Math.floor(s.activeMs / 60_000);
  const decided = s.decided.size;
  const lvl = level();
  return (
    <div className="fx-bar" data-tauri-drag-region>
      <div className="fx-title" data-tauri-drag-region>
        <span className="fx-mode">Focus</span>
        <span className="fx-view">{title}</span>
      </div>
      {sec && !loading && (
        <span
          className="fx-sec"
          data-focus-section={sec.id}
          data-tip={order === "smart" ? copy.sectionTip(sec.id, sec.label, monthName(sec.id, sessionYear(s.arg.t0, s.arg.tzOffsetMin))) + (s.walk.partial ? ` ${copy.partialTip}` : "") : copy.plainSectionTip(order)}
          aria-live="polite"
        >
          <span className="fx-sec-label">{sec.label}</span>
          <span className="fx-sec-sep"> · </span>
          <Roll value={secLeft} /> left
        </span>
      )}
      <span className="fx-left" data-focus-left={loading ? undefined : left}>
        {loading ? "Lining up…" : left === 0 ? "Nothing left" : <><Roll value={left} /> left</>}
        {skipped > 0 && <span className="fx-skipped"> · {skipped.toLocaleString("en-US")} skipped</span>}
      </span>
      {!loading && cur && <Pace s={s} sectionLeft={secLeft} />}
      {(chips.length > 0 || batch) && (
        <span className="fx-why" data-tip="Why this one is here: what Peregrine knows from your own mail">
          {chips.map((c) => (
            <span key={c} className="fx-chip">
              {c}
            </span>
          ))}
          {batch && <span className="fx-chip fx-chip--batch">{batch}</span>}
        </span>
      )}
      {lvl === "full" && <MessageSlot />}
      <span className="main-bar-spacer" data-tauri-drag-region />
      {lvl !== "off" && decided > 0 && <span className="fx-counter">{copy.counter(decided, mins)}</span>}
      <span className="fx-order" role="radiogroup" aria-label="Order">
        {ORDERS.map((o) => (
          <button
            key={o.id}
            type="button"
            role="radio"
            aria-checked={order === o.id}
            className={`fx-order-btn${order === o.id ? " is-on" : ""}`}
            data-tip={o.id === "smart" && s.walk.partial ? `${o.tip} ${copy.partialTip}` : o.tip}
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
      {!loading && <Rail s={s} />}
    </div>
  );
}

const DECISIONS: { id: string; label: string; tip: string }[] = [
  { id: "compose.reply", label: "Reply", tip: "Reply; the next one opens when it is sent" },
  { id: "triage.archive", label: "Done", tip: "Mark done and go to the next" },
  { id: "snooze.open", label: "Snooze", tip: "Snooze and go to the next" },
  { id: "thinkLater.toggle", label: "Think later", tip: "Put it on the Think later pile and go to the next" },
  { id: "nav.down", label: "Skip", tip: "Leave it for now and go to the next" },
  { id: "focus.nextSection", label: "Next section", tip: "Skip the rest of this section" },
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

/** The comparison baseline setting. */
function useBaseline(): "mouse" | "shortcuts" | "none" {
  return useSettings().values["delight.baseline"] ?? "mouse";
}

/** What this session did, in time bought back (null at baseline "none" or level off). */
function useSessionSaved(): { secs: number; clicks: number } | null {
  useSyncExternalStore(ledger.subscribe, ledger.getVersion, ledger.getVersion);
  const { values } = useSettings();
  if (values["delight.level"] === "off") return null;
  return saved(sessionRows(), values["delight.baseline"] ?? "mouse");
}

/** §9.1: sections 1-3 are done in Smart; a natural place to stop. Decision keys are inert. */
export function FocusCheckpoint({ s }: { s: FocusSession }) {
  const sv = useSessionSaved();
  const st = s.stats();
  const next = s.checkpointNext();
  const skippedEarly = s.earlySkipped();
  const enter = keymap.keysFor("thread.open")[0];
  const answered = s.decidedIn("needs");
  // What is true and large leads (§7): decided, people no longer waiting, then time from a
  // minute up or else the clicks not made.
  const parts = [`${s.decided.size.toLocaleString("en-US")} decided`, st.replied ? `${st.replied.toLocaleString("en-US")} replied` : null, answered ? copy.peopleAnswered(answered) : null, reward(sv)].filter(Boolean);
  return (
    <div className="fx-card fx-card--checkpoint" role="status" aria-label="Focus checkpoint">
      <p className="fx-card-title">{copy.caughtUp}</p>
      <p className="fx-card-body">
        {parts.join(" · ")} {sv && <HowWeCountButton />}
      </p>
      {skippedEarly > 0 && (
        <button type="button" className="fx-cta" data-tip="Go through the skipped conversations of this week" data-cmd="thread.open" onClick={(e) => run(e, "thread.open")}>
          {enter && <kbd>{displayKeys(enter).join(" ")}</kbd>}
          <span>{copy.goSkipped(skippedEarly)}</span>
        </button>
      )}
      {next && (
        <button
          type="button"
          className={skippedEarly > 0 ? "fx-link" : "fx-cta"}
          data-tip="Carry on into the backlog"
          data-cmd={skippedEarly > 0 ? "nav.down" : "thread.open"}
          onClick={(e) => {
            e.stopPropagation();
            focusStore.continueAfterCheckpoint();
          }}
        >
          {skippedEarly === 0 && enter && <kbd>{displayKeys(enter).join(" ")}</kbd>}
          <span>{copy.keepGoing(next.label, s.sectionLeft(next.id))}</span>
        </button>
      )}
      <button type="button" className="fx-link" data-tip="Leave focus here" data-cmd="nav.back" onClick={(e) => run(e, "nav.back")}>
        <kbd>Esc</kbd>
        <span>{copy.stopHere}</span>
      </button>
    </div>
  );
}

/** The 14-day inbox line (120×24, today's point filled). */
function Sparkline({ values }: { values: number[] }) {
  if (values.length < 2) return null;
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  const x = (i: number) => (i / (values.length - 1)) * 116 + 2;
  const y = (v: number) => (hi === lo ? 12 : 22 - ((v - lo) / (hi - lo)) * 20);
  const d = values.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)} ${y(v).toFixed(1)}`).join(" ");
  const last = values.length - 1;
  return (
    <svg className="fx-spark" width="120" height="24" viewBox="0 0 120 24" aria-hidden="true">
      <path d={d} />
      <circle cx={x(last)} cy={y(values[last])} r="2.5" />
    </svg>
  );
}

const BACKLOG_GONE_KEY = "pg.delight.backlogGone";

/** Nothing undecided ahead: what was done, what it bought, where you are, what's next. */
export function FocusEnd({ s, pileCount, inPile, viewTotal, title }: { s: FocusSession; pileCount: number; inPile: boolean; viewTotal?: number | null; title?: string }) {
  const summary = useSummary();
  useEffect(() => {
    void refreshSummary();
  }, []);
  const sv = useSessionSaved();
  const baseline = useBaseline();
  const st = s.stats();
  const lvl = level();
  const parts = [
    st.done && `${st.done.toLocaleString("en-US")} done`,
    st.replied && `${st.replied.toLocaleString("en-US")} replied`,
    st.snoozed && `${st.snoozed.toLocaleString("en-US")} snoozed`,
    st.thinking && `${st.thinking.toLocaleString("en-US")} to think about`,
    st.inbox && `${st.inbox.toLocaleString("en-US")} back in the Inbox`,
  ].filter(Boolean) as string[];
  const left = s.left();
  const skipped = s.skippedCount();
  const enter = keymap.keysFor("thread.open")[0];
  const isInbox = s.view.kind === "role" && s.view.role === "inbox";
  const zero = left === 0;
  const needsDone = s.walk.sections.some((x) => x.id === "needs") && s.sectionLeft("needs") === 0;
  // Never "All decided." / "Inbox zero." while something is left: with nothing skipped and
  // conversations still left, the card says how many and ↵ walks them.
  const unreached = !zero && !skipped ? left : 0;
  const headline = s.error
    ? "Focus can’t walk this view."
    : zero && s.decided.size
      ? inPile
        ? copy.pileEmpty
        : isInbox
          ? copy.inboxZero
          : copy.splitClear(title ?? "This view")
      : skipped && needsDone && s.order === "smart"
        ? copy.nobodyWaiting
        : skipped
          ? copy.everythingButSkipped
          : unreached
            ? copy.stillLeft(unreached)
            : s.decided.size
              ? copy.allDecided
              : copy.nothingHere;
  const answered = s.decidedIn("needs");
  // The reward at the scale it reads well (§7): time from a minute up, else the clicks not made;
  // when the session's own time is under a minute, the week's is the time line.
  const sessionReward = reward(sv);
  const weekSv = sv && sv.secs < 60 ? saved(weekCounts(summary), baseline) : null;
  const weekLine = weekSv && weekSv.secs >= 60 ? copy.weekSoFar(duration(weekSv.secs)) : null;
  const full = lvl !== "off" && (s.decided.size >= 5 || zero);
  // Where you are: the inbox over the session and the last 14 days.
  const days = summary?.days ?? [];
  const spark = days.map((d) => d.inboxClose).filter((v): v is number => v !== null);
  const today = days.find((d) => d.day === summary?.today);
  const start = summary?.start ?? null;
  const backlog = today?.backlogClose ?? null;
  const pace = summary?.pace7;
  let projection: string | null = null;
  if (pace && pace.activeDays >= 3 && backlog && backlog > 0 && pace.decisionsPerDay > 0) {
    const daysNeeded = Math.ceil(backlog / pace.decisionsPerDay);
    const weeks = Math.ceil(daysNeeded / 7);
    if (weeks <= 12) projection = copy.projection(Math.max(1, Math.round(pace.focusMinPerDay)), daysNeeded < 7 ? plural(daysNeeded, "day") : plural(weeks, "week"));
  }
  let gone: string | null = null;
  if (backlog === 0 && start && start.inbox >= 200) {
    let seen = false;
    try {
      seen = localStorage.getItem(BACKLOG_GONE_KEY) === "1";
    } catch {
      seen = false;
    }
    if (!seen && summary) {
      const all = saved(summary.counts, "mouse");
      gone = copy.backlogGone(start.inbox, shortDay(start.day), all ? duration(all.secs) : "", all?.clicks ?? 0);
    }
  }
  useEffect(() => {
    if (!gone) return;
    try {
      localStorage.setItem(BACKLOG_GONE_KEY, "1");
    } catch {
      /* a viewer convenience */
    }
  }, [gone]);
  const from = s.startTotal;
  const to = viewTotal ?? left;
  return (
    <div className="fx-card fx-card--end" role="status" aria-label="Focus finished">
      <p className="fx-card-title">{headline}</p>
      {s.error ? (
        <p className="fx-card-body">{s.error}</p>
      ) : (
        <>
          {parts.length > 0 && <p className="fx-card-body">{parts.join(" · ")}</p>}
          {full && sv && (sessionReward || weekLine || answered > 0) && (
            <p className="fx-card-body fx-bought">
              {sessionReward && <strong>{sessionReward}</strong>}
              {sv.secs >= 60 && sv.clicks > 0 && ` · ${copy.clicksSaved(sv.clicks)}`}
              {answered > 0 && `${sessionReward ? " · " : ""}${copy.peopleAnswered(answered)}`}
              {weekLine && `${sessionReward || answered ? " · " : ""}${weekLine}`} <HowWeCountButton />
            </p>
          )}
          {full && from > 0 && (
            <p className="fx-card-body fx-where">
              {start && isInbox ? copy.sinceStart(start.inbox, shortDay(start.day), to) : `${isInbox ? "Inbox" : (title ?? "View")} ${from.toLocaleString("en-US")} → ${to.toLocaleString("en-US")}`}
              {isInbox && summary?.lowestSince && ` · ${copy.lowestSince(shortDay(summary.lowestSince))}`}
              {isInbox && <Sparkline values={spark} />}
            </p>
          )}
          {full && projection && <p className="fx-card-body fx-proj">{projection}</p>}
          {full && gone && <p className="fx-card-body fx-gone">{gone}</p>}
          {(skipped > 0 || unreached > 0) && (
            <button type="button" className="fx-cta" data-tip={skipped > 0 ? "Go through the skipped conversations again" : "Go through the ones still left"} data-cmd="thread.open" onClick={(e) => run(e, "thread.open")}>
              {enter && <kbd>{displayKeys(enter).join(" ")}</kbd>}
              <span>{skipped > 0 ? copy.goSkipped(skipped) : copy.goLeft(unreached)}</span>
            </button>
          )}
          {!inPile && pileCount > 0 && (
            <button type="button" className="fx-link" data-tip="Open the Think later pile" data-cmd="go.thinkLater" onClick={(e) => run(e, "go.thinkLater")}>
              <Key id="go.thinkLater" />
              <span>Think later · {pileCount.toLocaleString("en-US")}</span>
            </button>
          )}
          {lvl !== "off" && (
            <button type="button" className="fx-link" data-tip="Decisions and time bought back over the last 7 days" data-cmd="progress.open" onClick={(e) => run(e, "progress.open")}>
              <span>Your week</span>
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

