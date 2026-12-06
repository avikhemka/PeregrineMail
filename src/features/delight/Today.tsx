// The sidebar's Today line (docs/delight-and-focus.md §11.1): "Today 34 handled · ~1 min back",
// from the in-memory ledger (no bridge call). On the first days of a week with nothing decided
// yet it reads "Last week …" when last week had 20 or more decisions; otherwise it waits for the
// day's first decision. Click: Your week.

import { useSyncExternalStore } from "react";
import { keymap } from "../../lib/keys";
import { useSettings } from "../settings/store";
import { copy, duration } from "./copy";
import { ledger } from "./ledger";
import { Roll } from "./Roll";
import { useSummary } from "./summary";
import { handled, saved, type CountLike } from "./timeModel";

/** Last week's counts when this week has no decision yet (null otherwise). */
export function lastWeekRows(rows: (CountLike & { day: string })[], today: string, weekStart: number): CountLike[] | null {
  const t = new Date(`${today}T12:00:00`);
  const back = (t.getDay() - weekStart + 7) % 7;
  const start = new Date(t);
  start.setDate(t.getDate() - back);
  const prev = new Date(start);
  prev.setDate(start.getDate() - 7);
  const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const [s, p] = [iso(start), iso(prev)];
  if (handled(rows.filter((r) => r.day >= s)) > 0) return null;
  const last = rows.filter((r) => r.day >= p && r.day < s);
  return handled(last) >= 20 ? last : null;
}

export function TodayLine() {
  useSyncExternalStore(ledger.subscribe, ledger.getVersion, ledger.getVersion);
  const { values } = useSettings();
  const summary = useSummary();
  if (values["delight.level"] === "off" || values["delight.today"] === false) return null;
  const baseline = values["delight.baseline"] ?? "mouse";
  const today = ledger.todayRows();
  let label = "Today";
  let rows: CountLike[] = today;
  if (handled(today) === 0 && summary) {
    const lw = lastWeekRows(summary.counts, summary.today, values["when.weekStart"] ?? 1);
    if (lw) {
      label = "Last week";
      rows = lw;
    }
  }
  const n = handled(rows);
  // Nothing yet today (and no last week to show): no "Today 0 handled" every morning.
  if (n === 0) return null;
  const s = saved(rows, baseline);
  const back = s && s.secs >= 60 ? duration(s.secs) : null;
  return (
    <button
      type="button"
      className="dl-today"
      data-tip={copy.todayTip}
      data-cmd="progress.open"
      aria-label={`${label}: ${copy.todayLine(n, back)}`}
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => keymap.run("progress.open")}
    >
      <span className="dl-today-label">{label}</span>{" "}
      <Roll value={n} /> handled{back ? ` · ${back} back` : ""}
    </button>
  );
}
