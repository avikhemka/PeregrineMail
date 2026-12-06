// Your week (docs/delight-and-focus.md §11.3): decisions per day, time bought back, how many of
// the last 7 days were caught up (a rolling window: no streak, nothing about a missed day), and
// the inbox over the week. One activity_summary read when it opens.

import { useEffect } from "react";
import { useCommand } from "../../app/keyboard";
import { useSettings } from "../settings/store";
import { insightsStore } from "../insights/store";
import { keymap, displayKeys } from "../../lib/keys";
import { copy, duration, insights as icopy, shortDay } from "./copy";
import { HowWeCountButton } from "./HowWeCount";
import { ledger } from "./ledger";
import { closePopover, openPopover } from "./popovers";
import { refreshSummary, useSummary } from "./summary";
import { handled, saved } from "./timeModel";

function lastDays(today: string, n: number): string[] {
  const t = new Date(`${today}T12:00:00`);
  const out: string[] = [];
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(t);
    d.setDate(t.getDate() - i);
    out.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`);
  }
  return out;
}

export function WeekPopover() {
  const s = useSummary();
  const { values } = useSettings();
  useEffect(() => {
    void refreshSummary();
  }, []);
  useCommand("nav.back", () => {
    closePopover();
    return true;
  });
  const baseline = values["delight.baseline"] ?? "mouse";
  const days = s ? lastDays(s.today, 7) : [];
  // Today: what is stored plus what has not been flushed yet (the ledger's view).
  const counts = s ? [...s.counts.filter((c) => c.day !== s.today), ...ledger.todayRows().map((r) => ({ ...r, day: s.today }))] : [];
  const per = days.map((d) => handled(counts.filter((c) => c.day === d)));
  const max = Math.max(1, ...per);
  const week = counts.filter((c) => days.length && c.day >= days[0]);
  const sv = saved(week, baseline);
  const first = s?.days.find((d) => d.day >= (days[0] ?? "") && d.inboxOpen !== null);
  const lastD = [...(s?.days ?? [])].reverse().find((d) => d.inboxClose !== null);
  return (
    <div className="dl-pop dl-pop--week" role="dialog" aria-label="Your week" onMouseDown={(e) => e.stopPropagation()}>
      <div className="dl-pop-head">
        <span className="dl-pop-title">Your week</span>
        <button type="button" className="dl-pop-x" data-tip="Close" data-cmd="nav.back" aria-label="Close" onClick={closePopover}>
          <kbd>Esc</kbd>
        </button>
      </div>
      {!s ? (
        <p className="dl-pop-text">Reading your week…</p>
      ) : (
        <>
          <div className="dl-bars" aria-label="Decisions per day">
            {days.map((d, i) => (
              <span key={d} className={`dl-bar${d === s.today ? " is-today" : ""}`} data-tip={`${shortDay(d)}: ${per[i].toLocaleString("en-US")}`}>
                <span style={{ transform: `scaleY(${per[i] / max})` }} />
              </span>
            ))}
          </div>
          {sv && (
            <p className="dl-pop-line">
              <strong>{copy.weekBought(duration(sv.secs))}</strong> this week{baseline === "mouse" ? ` · ${copy.clicksSaved(sv.clicks)}` : ""} <HowWeCountButton />
            </p>
          )}
          <p className="dl-pop-line">
            <strong>{copy.caughtUpDays(s.caughtUpDays7)}</strong>
            <span className="dl-dots" aria-hidden="true">
              {days.map((d) => (
                <span key={d} className={s.days.find((x) => x.day === d)?.caughtUp ? "is-on" : ""} />
              ))}
            </span>
          </p>
          {first?.inboxOpen != null && lastD?.inboxClose != null && (
            <p className="dl-pop-line dl-num">
              {copy.inboxDelta(first.inboxOpen, lastD.inboxClose)} this week{s.lowestSince ? ` · ${copy.lowestSince(shortDay(s.lowestSince))}` : ""}
            </p>
          )}
          <button type="button" className="dl-pop-link" data-tip="How the time is estimated" onClick={() => openPopover("how")}>
            How we count
          </button>
          {values["insights.enabled"] !== false && (
            <button
              type="button"
              className="dl-pop-link dl-pop-link--insights"
              data-tip="The long view: your year, reply times, records"
              data-cmd="go.insights"
              onClick={() => {
                closePopover();
                insightsStore.show();
              }}
            >
              {icopy.allInsights}{" "}
              {(keymap.keysFor("go.insights")[0] ? displayKeys(keymap.keysFor("go.insights")[0]) : []).map((g, i) => (
                <kbd key={i}>{g}</kbd>
              ))}
            </button>
          )}
        </>
      )}
    </div>
  );
}
