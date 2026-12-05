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
import { thinkLaterStore } from "../focus/thinkLaterStore";

/** Rows this window took out of `view` before Rust's answer has them out: snoozed ones (SNZ-1,
 *  every list but Snoozed) and Think later's parked / un-parked ones. Null: none. */
function localHide(view: View): ((id: string) => boolean) | null {
  const snoozed = snoozeStore.hiddenCount() > 0 && !(view.kind === "role" && view.role === "snoozed");
  const pile = thinkLaterStore.hidesAnyIn(view);
  if (!snoozed && !pile) return null;
  return (id) => (snoozed && snoozeStore.isHidden(id)) || (pile && thinkLaterStore.hidesIn(view, id));
}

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
  /** Raw page index (loaded segments only). */
  page?: number;
}

export class ProjectedRows implements RowSource {
  readonly total: number | null;
  readonly error: unknown;
  private segs: Seg[] = [];
  /** Rows the overlay took off loaded pages (projected indexes run ahead of raw ones by this). */
  private removed = 0;
  /** A pending whole-view removal: unloaded pages are skipped and never counted in `removed`. */
  private cleared = false;

  constructor(
    private cache: PageCache<ThreadRow>,
    overlay: Overlay,
    view: View,
  ) {
    this.error = cache.error;
    const hide = localHide(view);
    const rawTotal = cache.total;
    if (rawTotal === null) {
      this.total = null;
      return;
    }
    const size = cache.pageSize;
    const pages = Math.max(1, Math.ceil(rawTotal / size));
    // ACT-4: a pending select-all removal empties the view, pages not loaded included.
    const cleared = (this.cleared = overlay.clearsView(view));
    // Pages can be read at different overlay versions; settled entries are collected only up
    // to the oldest, or a newer page would drop the patches an older page still relies on.
    let gcAsOf = Infinity;
    for (let p = 0; p < pages; p++) {
      const raw = cache.page(p);
      if (raw && raw.asOf < gcAsOf) gcAsOf = raw.asOf;
    }
    let at = 0;
    for (let p = 0; p < pages; p++) {
      const raw = cache.page(p);
      const rawLen = Math.max(0, Math.min(size, rawTotal - p * size));
      if (!raw) {
        // Not added to `removed`: ensure() must never reach for skipped pages (on a 31k-row
        // view that loaded and pinned every page, then overflowed threads_pages' batch limit).
        if (cleared) continue;
        this.push(at, rawLen, null);
        at += rawLen;
        continue;
      }
      let rows = overlay.project(raw.rows, view, raw.asOf, { offset: p * size, atEnd: p === pages - 1, gcAsOf });
      // M4: conversations snoozed from this window leave every list but Snoozed at once (SNZ-1);
      // Think later's parked ones leave the inbox views at once.
      if (hide) rows = rows.filter((r) => !hide(r.id));
      this.push(at, rows.length, rows, p);
      this.removed += raw.rows.length - rows.length;
      at += rows.length;
    }
    this.total = at;
  }

  /** `rows` (snapshots of rows that may sit on pages not loaded now) with every pending patch on
   *  them, by id; a row the view would no longer show is absent. Collects nothing (no gc). */
  static current(rows: readonly ThreadRow[], overlay: Overlay, view: View): Map<string, ThreadRow> {
    const hide = localHide(view);
    const out = new Map<string, ThreadRow>();
    for (const r of overlay.project(rows, view, -1, { gcAsOf: -1 })) {
      if (!hide || !hide(r.id)) out.set(r.id, r);
    }
    return out;
  }

  private push(start: number, len: number, rows: readonly ThreadRow[] | null, page?: number) {
    const last = this.segs[this.segs.length - 1];
    // Merge runs of unloaded pages so lookups stay short on huge views.
    if (!rows && last && !last.rows) last.len += len;
    else this.segs.push({ start, len, rows, page });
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
    if (this.cleared) {
      // Every projected row sits on a loaded page: keep the pages holding the requested rows
      // and load nothing past them (an unloaded page of a cleared view shows no rows).
      let lo = Infinity;
      let hi = -1;
      for (const s of this.segs) {
        if (!s.rows || s.page === undefined || s.len === 0) continue;
        if (s.start < end && s.start + s.len > start) {
          lo = Math.min(lo, s.page);
          hi = Math.max(hi, s.page);
        }
      }
      if (hi < 0) return this.cache.ensure(0, 1);
      const size = this.cache.pageSize;
      return this.cache.ensure(lo * size, (hi + 1) * size);
    }
    // Projected indexes run ahead of raw ones by the rows the overlay removed.
    return this.cache.ensure(start, end + this.removed);
  }
}
