// The cue (docs/delight-and-focus.md §11.2): "12 need you · G F" in the Inbox / split header.
// Counts come from focus_counts on idle (at least 300 ms after the list paints), cached per
// (view, data version); until it answers the chip is absent. Click starts Focus.

import { useEffect, useState } from "react";
import type { View } from "../../lib/api";
import { whenIdle } from "../../lib/idle";
import { displayKeys, keymap } from "../../lib/keys";
import { focusApi, type FocusCounts } from "../focus/api";
import { copy } from "./copy";
import { level } from "./momentum";

const cache = new Map<string, FocusCounts>();

export function InboxChip({ view, version }: { view: View; version: number | string }) {
  const key = `${JSON.stringify(view)}|${version}`;
  const [counts, setCounts] = useState<FocusCounts | null>(() => cache.get(key) ?? null);
  useEffect(() => {
    const hit = cache.get(key);
    if (hit) {
      setCounts(hit);
      return;
    }
    let live = true;
    const t = setTimeout(() => {
      const cancel = whenIdle(() => {
        void focusApi.counts(view, -new Date().getTimezoneOffset()).then(
          (c) => {
            cache.set(key, c);
            if (cache.size > 16) cache.delete(cache.keys().next().value as string);
            if (live) setCounts(c);
          },
          () => undefined,
        );
      });
      cleanup = cancel;
    }, 300);
    let cleanup: (() => void) | null = null;
    return () => {
      live = false;
      clearTimeout(t);
      cleanup?.();
    };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!counts || level() === "off") return null;
  const text = counts.needs > 0 ? copy.needYou(counts.needs) : counts.today > 0 ? copy.newToday(counts.today) : null;
  if (!text) return null;
  const k = keymap.keysFor("focus.toggle")[0];
  return (
    <button
      type="button"
      className="dl-chip"
      data-tip={copy.chipTip}
      data-cmd="focus.toggle"
      data-focus-chip={counts.needs > 0 ? "needs" : "today"}
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => keymap.run("focus.toggle")}
    >
      <strong>{text}</strong>
      {k && <kbd>{displayKeys(k).join(" ")}</kbd>}
    </button>
  );
}
