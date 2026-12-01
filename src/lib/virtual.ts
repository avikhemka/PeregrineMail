// Windowing math for the fixed-row-height virtual list. Pure functions only.

export interface RowWindow {
  /** First rendered index (inclusive). */
  start: number;
  /** Last rendered index (exclusive). */
  end: number;
}

/**
 * Which rows to put in the DOM: the visible ones plus `overscan` on each side.
 * Clamped to [0, total].
 */
export function computeWindow(
  scrollTop: number,
  viewportHeight: number,
  rowHeight: number,
  total: number,
  overscan = 6,
): RowWindow {
  if (total <= 0 || rowHeight <= 0 || viewportHeight <= 0) return { start: 0, end: 0 };
  const maxTop = Math.max(0, total * rowHeight - viewportHeight);
  const top = Math.min(Math.max(0, scrollTop), maxTop);
  const first = Math.floor(top / rowHeight);
  const lastVisible = Math.ceil((top + viewportHeight) / rowHeight); // exclusive
  return {
    start: Math.max(0, first - overscan),
    end: Math.min(total, lastVisible + overscan),
  };
}

export function sameWindow(a: RowWindow, b: RowWindow): boolean {
  return a.start === b.start && a.end === b.end;
}

/**
 * The scrollTop that brings row `index` fully into view with `margin` px of
 * breathing room, moving as little as possible. Returns `scrollTop` unchanged
 * when the row is already visible.
 */
export function revealScrollTop(
  index: number,
  scrollTop: number,
  viewportHeight: number,
  rowHeight: number,
  margin = 0,
): number {
  const top = index * rowHeight;
  const bottom = top + rowHeight;
  if (top - margin < scrollTop) return Math.max(0, top - margin);
  if (bottom + margin > scrollTop + viewportHeight) return bottom + margin - viewportHeight;
  return scrollTop;
}

/** Page numbers covering rows [start, end). */
export function pagesForRange(start: number, end: number, pageSize: number): number[] {
  if (end <= start) return [];
  const first = Math.floor(start / pageSize);
  const last = Math.floor((end - 1) / pageSize);
  const out: number[] = [];
  for (let p = first; p <= last; p++) out.push(p);
  return out;
}
