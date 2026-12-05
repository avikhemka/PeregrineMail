// A view taken to zero by a user decision (docs/delight-and-focus.md §10): a large "0" with a
// hairline ring drawn once (150 ms), a line chosen by the local hour (never random), today's
// count and, when another split holds mail, where to go next. A view opened already empty keeps
// the plain empty state.

import { useSyncExternalStore } from "react";
import { copy, duration, zeroLine } from "./copy";
import { ledger } from "./ledger";
import { level } from "./momentum";

export interface ZeroProps {
  /** "inbox" | "split" | "account" | "pile" */
  kind: string;
  name?: string;
  hour: number;
  next?: { name: string; count: number; onGo: () => void } | null;
}

export function zeroHeadline(kind: string, name: string | undefined, hour: number): string {
  if (kind === "pile") return copy.zeroPile;
  if ((kind === "split" || kind === "account") && name) return copy.splitClear(name);
  return zeroLine(hour);
}

export function ZeroState({ kind, name, hour, next }: ZeroProps) {
  useSyncExternalStore(ledger.subscribe, ledger.getVersion, ledger.getVersion);
  const off = level() === "off";
  const n = ledger.handledToday();
  const s = off ? null : ledger.savedToday();
  return (
    <div className="dl-zero" role="status" data-zero={kind}>
      <svg className="dl-zero-art" viewBox="0 0 96 96" width="96" height="96" aria-hidden="true">
        {!off && <circle className="dl-zero-ring" cx="48" cy="48" r="44" pathLength="100" />}
        <text x="48" y="62" textAnchor="middle">
          0
        </text>
      </svg>
      <p className="dl-zero-line">{zeroHeadline(kind, name, hour)}</p>
      {!off && n > 0 && <p className="dl-zero-sub">{copy.todayHandled(n, s && s.secs >= 60 ? duration(s.secs) : null)}</p>}
      {next && (
        <button type="button" className="dl-zero-next" data-tip={`Open ${next.name}`} onClick={next.onGo}>
          {copy.nextSplit(next.name, next.count)}
        </button>
      )}
    </div>
  );
}
