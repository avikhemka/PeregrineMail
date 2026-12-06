// Card 2's map (docs/insights.md §3): 53 weeks × 7 days, one SVG of 371 rects, built once per
// data change and memoised. Hover and the day cursor move one read-out node (event delegation
// by data-i, no layout reads, no re-render of the grid).

import { memo, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import type { YearMap as Map } from "./metrics";
import { MAP_WEEKS } from "./metrics";

export const CELL = 11;
export const GAP = 3;
const STEP = CELL + GAP;
const TOP = 16;

interface Props {
  map: Map;
  /** The day cursor (index into cells), or null outside the map. */
  cursor: number | null;
  readOut: (i: number) => string;
  label: string;
}

const Grid = memo(function Grid({ map }: { map: Map }) {
  return (
    <>
      {map.months.map((m, w) =>
        m ? (
          <text key={`m${w}`} x={w * STEP} y={10} className="ins-map-month">
            {m}
          </text>
        ) : null,
      )}
      {map.cells.map((c, i) => {
        const w = Math.floor(i / 7);
        const d = i % 7;
        const cls = c.level === -1 ? "ins-c ins-c--future" : c.level === -2 ? "ins-c ins-c--before" : c.level === -3 ? "ins-c ins-c--notread" : `ins-c ins-c--${c.level}`;
        return (
          <rect key={i} data-i={i} x={w * STEP} y={TOP + d * STEP} width={CELL} height={CELL} rx={2} className={`${cls}${c.caughtUp ? " ins-c--caught" : ""}`} />
        );
      })}
      {map.cells.map((c, i) =>
        c.zero ? <circle key={`z${i}`} cx={Math.floor(i / 7) * STEP + CELL / 2} cy={TOP + (i % 7) * STEP + CELL / 2} r={1.5} className="ins-c-dot" pointerEvents="none" /> : null,
      )}
      {map.todayIndex >= 0 && (
        <rect x={Math.floor(map.todayIndex / 7) * STEP - 0.75} y={TOP + (map.todayIndex % 7) * STEP - 0.75} width={CELL + 1.5} height={CELL + 1.5} rx={2.5} className="ins-c-today" pointerEvents="none" />
      )}
    </>
  );
});

export function YearMap({ map, cursor, readOut, label }: Props) {
  const out = useRef<HTMLParagraphElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const hover = useRef<number | null>(null);
  const width = MAP_WEEKS * STEP;
  const height = TOP + 7 * STEP;
  const aria = useMemo(() => `${label}. ${map.above}${map.below ? `. ${map.below}` : ""}`, [label, map.above, map.below]);
  useEffect(() => {
    if (out.current) out.current.textContent = cursor !== null ? readOut(cursor) : "";
  }, [cursor, readOut]);
  // A narrow window scrolls the map: it opens on today (the right end), and the day cursor
  // stays in view. Only on mount and on a cursor move, never on hover.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el) el.scrollLeft = el.scrollWidth;
  }, []);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || cursor === null) return;
    const x = Math.floor(cursor / 7) * STEP;
    if (x < el.scrollLeft) el.scrollLeft = Math.max(0, x - STEP);
    else if (x + CELL > el.scrollLeft + el.clientWidth) el.scrollLeft = x + CELL + STEP - el.clientWidth;
  }, [cursor]);
  const show = (i: number | null) => {
    if (hover.current === i || !out.current) return;
    hover.current = i;
    out.current.textContent = i !== null ? readOut(i) : cursor !== null ? readOut(cursor) : "";
  };
  return (
    <div className="ins-map-wrap">
      <div className="ins-map-scroll" ref={scroller}>
        <svg
          className="ins-map"
          width={width}
          height={height}
          viewBox={`0 0 ${width} ${height}`}
          role="img"
          aria-label={aria}
          onMouseMove={(e) => {
            const i = (e.target as Element).getAttribute?.("data-i");
            if (i !== null && i !== undefined) {
              const n = Number(i);
              show(map.cells[n] && map.cells[n].level !== -1 ? n : null);
            }
          }}
          onMouseLeave={() => show(null)}
        >
          <Grid map={map} />
          {cursor !== null && (
            <rect x={Math.floor(cursor / 7) * STEP - 1.5} y={TOP + (cursor % 7) * STEP - 1.5} width={CELL + 3} height={CELL + 3} rx={3} className="ins-c-cursor" pointerEvents="none" />
          )}
        </svg>
      </div>
      <p className="ins-readout" ref={out} aria-live="polite" data-insights-readout="" />
    </div>
  );
}
