// The cue (docs/delight-and-focus.md §11.2): "12 need you · G F" in the Inbox / split header.
// Counts come from focus_counts on idle (at least 300 ms after the list paints), cached per
// (view, data version); until it answers the chip is absent. Click starts Focus.
//
// While the engine syncs, every delta burst bumps the version: a view is re-read at most once
// per REFRESH_GAP_MS (the capture shares the DB connection with interaction reads). Between
// reads, the user's own decisions come off at once (the ids come with the counts; the ledger
// knows what was decided), so E never leaves the chip a count behind.

import { useEffect, useState, useSyncExternalStore } from "react";
import type { View } from "../../lib/api";
import { whenIdle } from "../../lib/idle";
import { displayKeys, keymap } from "../../lib/keys";
import { focusApi, type FocusCounts } from "../focus/api";
import { copy } from "./copy";
import { ledger } from "./ledger";
import { level } from "./momentum";

/** At most one capture per view this often while versions keep moving. */
export const REFRESH_GAP_MS = 10_000;
const FIRST_DELAY_MS = 300;

const cache = new Map<string, FocusCounts>();
/** Per view: when it was last read, and the last answer (shown while a newer one waits). */
const lastRead = new Map<string, { at: number; counts: FocusCounts }>();

/** What is left of a count once the user's own decisions are taken off. */
export function liveCount(total: number, ids: readonly string[], decided: (id: string) => boolean): number {
  let gone = 0;
  for (const id of ids) if (decided(id)) gone++;
  return Math.max(0, total - gone);
}

export function InboxChip({ view, version }: { view: View; version: number | string }) {
  const vk = JSON.stringify(view);
  const key = `${vk}|${version}`;
  const [counts, setCounts] = useState<FocusCounts | null>(() => cache.get(key) ?? lastRead.get(vk)?.counts ?? null);
  useSyncExternalStore(ledger.subscribe, ledger.getVersion, ledger.getVersion);
  useEffect(() => {
    const hit = cache.get(key);
    if (hit) {
      setCounts(hit);
      return;
    }
    const prev = lastRead.get(vk);
    if (prev) setCounts(prev.counts);
    let live = true;
    let cleanup: (() => void) | null = null;
    const wait = prev ? Math.max(FIRST_DELAY_MS, REFRESH_GAP_MS - (Date.now() - prev.at)) : FIRST_DELAY_MS;
    const t = setTimeout(() => {
      cleanup = whenIdle(() => {
        lastRead.set(vk, { at: Date.now(), counts: prev?.counts ?? { needs: 0, today: 0, needsIds: [], todayIds: [] } });
        void focusApi.counts(view, -new Date().getTimezoneOffset()).then(
          (c) => {
            cache.set(key, c);
            if (cache.size > 16) cache.delete(cache.keys().next().value as string);
            lastRead.set(vk, { at: Date.now(), counts: c });
            if (live) setCounts(c);
          },
          () => undefined,
        );
      });
    }, wait);
    return () => {
      live = false;
      clearTimeout(t);
      cleanup?.();
    };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!counts || level() === "off") return null;
  const decided = (id: string) => ledger.isDecided(id);
  const needs = liveCount(counts.needs, counts.needsIds ?? [], decided);
  const today = liveCount(counts.today, counts.todayIds ?? [], decided);
  const text = needs > 0 ? copy.needYou(needs) : today > 0 ? copy.newToday(today) : null;
  if (!text) return null;
  const k = keymap.keysFor("focus.toggle")[0];
  return (
    <button
      type="button"
      className="dl-chip"
      data-tip={copy.chipTip}
      data-cmd="focus.toggle"
      data-focus-chip={needs > 0 ? "needs" : "today"}
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => keymap.run("focus.toggle")}
    >
      <strong>{text}</strong>
      {k && <kbd>{displayKeys(k).join(" ")}</kbd>}
    </button>
  );
}
