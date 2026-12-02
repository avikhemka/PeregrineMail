// The thread list as the user should see it: PageCache pages with the overlay's
// pending patches folded in (PRD §7.3). Each page is projected with the overlay
// version it was queried at (`asOf`, the no-flicker rule), so a confirmation
// that lands before the requery never flashes the old state back.
//
// Removals shift later indexes; unloaded pages are assumed to keep their raw
// size (the overlay can only patch rows we have).

import type { ThreadRow, View } from "../../lib/api";
import type { Overlay } from "../../lib/overlay";
import type { PageCache } from "../../lib/pageCache";
import { snoozeStore } from "../snooze/store";

/** What the list and the shell read rows through. */
export interface RowSource {
  readonly total: number | null;
  readonly error: unknown;
  get(index: number): ThreadRow | undefined;
  isLoaded(index: number): boolean;
  findIndex(pred: (row: ThreadRow) => boolean): number;
  ensure(start: number, end: number): Promise<void>;
}

interface Seg {
  /** Projected index of the segment's first row. */
  start: number;
  len: number;
  rows: readonly ThreadRow[] | null;
}

export class ProjectedRows implements RowSource {
  readonly total: number | null;
  readonly error: unknown;
  private segs: Seg[] = [];
  private removed = 0;

  constructor(
    private cache: PageCache<ThreadRow>,
    overlay: Overlay,
    view: View,
  ) {
    this.error = cache.error;
    const hideSnoozed = snoozeStore.hiddenCount() > 0 && !(view.kind === "role" && view.role === "snoozed");
    const rawTotal = cache.total;
    if (rawTotal === null) {
      this.total = null;
      return;
    }
    const size = cache.pageSize;
    const pages = Math.max(1, Math.ceil(rawTotal / size));
    // ACT-4: a pending select-all removal empties the view, pages not loaded included.
    const cleared = overlay.clearsView(view);
    let at = 0;
    for (let p = 0; p < pages; p++) {
      const raw = cache.page(p);
      const rawLen = Math.max(0, Math.min(size, rawTotal - p * size));
      if (!raw) {
        if (cleared) {
          this.removed += rawLen;
          continue;
        }
        this.push(at, rawLen, null);
        at += rawLen;
        continue;
      }
      let rows = overlay.project(raw.rows, view, raw.asOf, { offset: p * size, atEnd: p === pages - 1 });
      // M4: conversations snoozed from this window leave every list but Snoozed at once (SNZ-1).
      if (hideSnoozed) rows = rows.filter((r) => !snoozeStore.isHidden(r.id));
      this.push(at, rows.length, rows);
      this.removed += raw.rows.length - rows.length;
      at += rows.length;
    }
    this.total = at;
  }

  private push(start: number, len: number, rows: readonly ThreadRow[] | null) {
    const last = this.segs[this.segs.length - 1];
    // Merge runs of unloaded pages so lookups stay short on huge views.
    if (!rows && last && !last.rows) last.len += len;
    else this.segs.push({ start, len, rows });
  }

  private seg(index: number): Seg | undefined {
    let lo = 0;
    let hi = this.segs.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const s = this.segs[mid];
      if (index < s.start) hi = mid - 1;
      else if (index >= s.start + s.len) lo = mid + 1;
      else return s;
    }
    return undefined;
  }

  get(index: number): ThreadRow | undefined {
    const s = this.seg(index);
    return s?.rows ? s.rows[index - s.start] : undefined;
  }

  isLoaded(index: number): boolean {
    return !!this.seg(index)?.rows;
  }

  findIndex(pred: (row: ThreadRow) => boolean): number {
    for (const s of this.segs) {
      if (!s.rows) continue;
      for (let i = 0; i < s.rows.length; i++) if (pred(s.rows[i])) return s.start + i;
    }
    return -1;
  }

  indexOf(id: string): number {
    return this.findIndex((r) => r.id === id);
  }

  /** Every loaded row in list order. */
  loadedRows(): ThreadRow[] {
    const out: ThreadRow[] = [];
    for (const s of this.segs) if (s.rows) out.push(...s.rows);
    return out;
  }

  ensure(start: number, end: number): Promise<void> {
    // Projected indexes run ahead of raw ones by the rows the overlay removed.
    return this.cache.ensure(start, end + this.removed);
  }
}
