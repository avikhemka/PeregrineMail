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
    expect(focusInComposer(inside, null)).toBe(true);
    expect(focusInComposer(outside, null)).toBe(false);
    expect(focusInComposer(null, null)).toBe(false);
  });

  it("focus on <body> after a click inside the composer (a non-focusable part, a WebKit button) counts as in it", () => {
    const body = { tagName: "BODY", closest: () => null } as unknown as Element;
    const other = { tagName: "DIV", closest: () => null } as unknown as Element;
    const clickedIn = { isConnected: true, closest: (s: string) => (s === ".composer" ? {} : null) } as unknown as Element;
    const clickedOut = { isConnected: true, closest: () => null } as unknown as Element;
    const gone = { isConnected: false, closest: (s: string) => (s === ".composer" ? {} : null) } as unknown as Element;
    expect(focusInComposer(body, clickedIn)).toBe(true);
    expect(focusInComposer(null, clickedIn)).toBe(true);
    // Focus somewhere real outside the composer wins over an older click in it.
    expect(focusInComposer(other, clickedIn)).toBe(false);
    expect(focusInComposer(body, clickedOut)).toBe(false);
    // The composer that was clicked has closed: the card's Esc again.
    expect(focusInComposer(body, gone)).toBe(false);
  });
});
