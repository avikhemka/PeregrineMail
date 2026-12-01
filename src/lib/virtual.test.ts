import { describe, expect, it } from "vitest";
import { computeWindow, pagesForRange, revealScrollTop, sameWindow } from "./virtual";

describe("computeWindow", () => {
  it("renders visible rows plus overscan at the top", () => {
    // 600px viewport, 60px rows → rows 0..9 visible; overscan 5 below
    expect(computeWindow(0, 600, 60, 10_000, 5)).toEqual({ start: 0, end: 15 });
  });

  it("handles a partially visible first row mid-list", () => {
    // scrollTop 6030 → first row 100 (partially), last visible row 110 (partially)
    expect(computeWindow(6030, 600, 60, 10_000, 4)).toEqual({ start: 96, end: 115 });
  });

  it("clamps at the end of the list and past it (overscroll)", () => {
    const total = 50;
    const maxTop = total * 60 - 600;
    expect(computeWindow(maxTop, 600, 60, total, 6)).toEqual({ start: 34, end: 50 });
    expect(computeWindow(maxTop + 5000, 600, 60, total, 6)).toEqual({ start: 34, end: 50 });
  });

  it("clamps negative scroll (rubber band)", () => {
    expect(computeWindow(-200, 600, 60, 1000, 2)).toEqual({ start: 0, end: 12 });
  });

  it("short lists render everything", () => {
    expect(computeWindow(0, 600, 60, 3, 8)).toEqual({ start: 0, end: 3 });
  });

  it("is empty for degenerate inputs", () => {
    expect(computeWindow(0, 600, 60, 0)).toEqual({ start: 0, end: 0 });
    expect(computeWindow(0, 0, 60, 100)).toEqual({ start: 0, end: 0 });
  });

  it("keeps DOM size bounded regardless of list size", () => {
    const w = computeWindow(60 * 77_777, 900, 60, 100_000, 8);
    expect(w.end - w.start).toBeLessThanOrEqual(Math.ceil(900 / 60) + 1 + 16);
  });

  it("sameWindow compares bounds", () => {
    expect(sameWindow({ start: 1, end: 2 }, { start: 1, end: 2 })).toBe(true);
    expect(sameWindow({ start: 1, end: 2 }, { start: 1, end: 3 })).toBe(false);
  });
});

describe("revealScrollTop", () => {
  it("leaves a visible row alone", () => {
    expect(revealScrollTop(5, 0, 600, 60)).toBe(0);
  });
  it("scrolls up just enough (with margin)", () => {
    expect(revealScrollTop(10, 900, 600, 60, 60)).toBe(540);
  });
  it("scrolls down just enough (with margin)", () => {
    // row 20 bottom = 1260, + margin 60 → scrollTop 1320 - 600 = 720
    expect(revealScrollTop(20, 0, 600, 60, 60)).toBe(720);
  });
  it("never goes negative", () => {
    expect(revealScrollTop(0, 100, 600, 60, 60)).toBe(0);
  });
});

describe("pagesForRange", () => {
  it("covers ranges across page boundaries", () => {
    expect(pagesForRange(0, 1, 200)).toEqual([0]);
    expect(pagesForRange(190, 215, 200)).toEqual([0, 1]);
    expect(pagesForRange(200, 400, 200)).toEqual([1]);
    expect(pagesForRange(5, 5, 200)).toEqual([]);
  });
});
