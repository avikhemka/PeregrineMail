// ⌘F: the DOM-free parts of findDom.ts (hidden-style heuristic, the per-conversation index
// cache, sliced indexing, picking the current match from the viewport). The DOM parts run in
// the e2e suite (find-in-conversation.mjs) in Chromium and WebKit.
import { describe, expect, it } from "vitest";
import { firstFrom, inlineHidden, sliced, StoredIndexCache } from "./findDom";

describe("inlineHidden", () => {
  it("hides what browsers hide", () => {
    expect(inlineHidden("display:none")).toBe(true);
    expect(inlineHidden("display: none !important")).toBe(true);
    expect(inlineHidden("visibility:hidden")).toBe(true);
    expect(inlineHidden("max-height:0;overflow:hidden")).toBe(true);
    expect(inlineHidden("max-height: 0px")).toBe(true);
    expect(inlineHidden("opacity:0")).toBe(true);
  });
  it("keeps what browsers show: mso-hide only hides in Outlook", () => {
    expect(inlineHidden("mso-hide:all")).toBe(false);
    expect(inlineHidden("mso-hide: all; color: #333")).toBe(false);
    expect(inlineHidden("max-height:0.5em")).toBe(false);
    expect(inlineHidden("opacity:0.8")).toBe(false);
    expect(inlineHidden(null)).toBe(false);
  });
});

describe("StoredIndexCache", () => {
  it("parses each body once and holds a whole conversation, however long", () => {
    const c = new StoredIndexCache();
    const first = c.get(null, "snippet 0");
    for (let i = 0; i < 600; i++) c.get(null, `snippet ${i}`);
    expect(c.size).toBe(600);
    // The first entry survives a 600-message pass: the next keystroke re-parses nothing.
    expect(c.get(null, "snippet 0")).toBe(first);
    expect(c.has(null, "snippet 599")).toBe(true);
    expect(c.has(null, "snippet 600")).toBe(false);
  });
});

describe("sliced", () => {
  /** A fake clock (each item costs `cost` ms) and a manual scheduler. */
  function harness(cost: number) {
    let t = 0;
    const queue: (() => void)[] = [];
    return {
      now: () => t,
      schedule: (f: () => void) => queue.push(f),
      work: () => (t += cost),
      tick: () => queue.shift()?.(),
      get queued() {
        return queue.length;
      },
    };
  }

  it("yields between slices of about the budget, and finishes", () => {
    const h = harness(3);
    const seen: number[] = [];
    const slices: number[] = [];
    let done = false;
    sliced([1, 2, 3, 4, 5, 6, 7], (n) => (seen.push(n), h.work()), {
      budgetMs: 8,
      now: h.now,
      schedule: h.schedule,
      onSlice: () => slices.push(seen.length),
      onDone: () => (done = true),
    });
    expect(seen).toEqual([]); // nothing runs in the caller's task
    h.tick();
    expect(seen).toEqual([1, 2, 3]); // 9 ms ≥ 8: yields
    expect(done).toBe(false);
    h.tick();
    h.tick();
    expect(seen).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(slices).toEqual([3, 6, 7]);
    expect(done).toBe(true);
    expect(h.queued).toBe(0);
  });

  it("stops when cancelled, without finishing", () => {
    const h = harness(5);
    let stop = false;
    let done = false;
    const seen: number[] = [];
    sliced([1, 2, 3, 4], (n) => (seen.push(n), h.work()), { budgetMs: 8, now: h.now, schedule: h.schedule, cancelled: () => stop, onDone: () => (done = true) });
    h.tick();
    expect(seen).toEqual([1, 2]);
    stop = true;
    h.tick();
    expect(seen).toEqual([1, 2]);
    expect(done).toBe(false);
  });

  it("an empty list still reports done", () => {
    const h = harness(1);
    let done = false;
    sliced([], () => {}, { budgetMs: 8, now: h.now, schedule: h.schedule, onDone: () => (done = true) });
    h.tick();
    expect(done).toBe(true);
  });
});

describe("firstFrom (the current match while typing)", () => {
  // Boxes in page coordinates; the owner reads from y = 500.
  const boxes = [
    { top: 100, bottom: 120 }, // above the viewport
    null, // no box (a hidden copy)
    { top: 480, bottom: 498 }, // just above
    { top: 520, bottom: 540 }, // first at or below: this one
    { top: 900, bottom: 920 },
  ];
  const pick = (top: number, candidate = (_: number) => true, skip = (_: number) => false) =>
    firstFrom(boxes.length, candidate, skip, (i) => boxes[i], top);

  it("is the first match at or below where the owner is reading, not the first in the conversation", () => {
    expect(pick(500)).toEqual({ i: 3, box: boxes[3] });
  });
  it("counts a match straddling the top as on screen", () => {
    expect(pick(490).i).toBe(2);
  });
  it("wraps to the first match with a box when every one is above", () => {
    expect(pick(2000)).toEqual({ i: 0, box: null });
  });
  it("skips non-candidates (collapsed, folded) and whole messages above the viewport cheaply", () => {
    const asked: number[] = [];
    const r = firstFrom(boxes.length, (i) => i !== 3, (i) => i < 2, (i) => (asked.push(i), boxes[i]), 500);
    expect(r.i).toBe(4);
    expect(asked).toEqual([2, 4]); // 0 and 1 skipped without measuring
  });
  it("is -1 with no candidate", () => {
    expect(pick(500, () => false).i).toBe(-1);
  });
});
