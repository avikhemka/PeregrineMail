// Esc between a composer and a summary card (src/features/ai/escOrder.ts): the rule, not the
// order the two handlers registered in, decides which closes.
import { describe, expect, it } from "vitest";
import { composerTakesEsc, escOwner, focusInComposer, markSummaryCard, summaryCardShown, summaryTakesEsc } from "./escOrder";

describe("Esc order: composer vs summary card", () => {
  it("focus in the composer: the composer takes Esc, the card declines", () => {
    expect(escOwner(true)).toBe("composer");
    expect(composerTakesEsc(true, true)).toBe(true);
    expect(summaryTakesEsc(true)).toBe(false);
  });

  it("focus elsewhere with a card shown: the card first, the composer declines", () => {
    expect(escOwner(false)).toBe("summary");
    expect(composerTakesEsc(false, true)).toBe(false);
    expect(summaryTakesEsc(false)).toBe(true);
  });

  it("no card: the composer takes Esc wherever focus is", () => {
    expect(composerTakesEsc(false, false)).toBe(true);
    expect(composerTakesEsc(true, false)).toBe(true);
  });

  it("cards are counted while shown; a release runs once", () => {
    expect(summaryCardShown()).toBe(false);
    const a = markSummaryCard();
    const b = markSummaryCard();
    expect(summaryCardShown()).toBe(true);
    a();
    a();
    expect(summaryCardShown()).toBe(true);
    b();
    expect(summaryCardShown()).toBe(false);
  });

  it("focusInComposer looks for a .composer ancestor", () => {
    const inside = { closest: (s: string) => (s === ".composer" ? {} : null) } as unknown as Element;
    const outside = { closest: () => null } as unknown as Element;
    expect(focusInComposer(inside)).toBe(true);
    expect(focusInComposer(outside)).toBe(false);
    expect(focusInComposer(null)).toBe(false);
  });
});
