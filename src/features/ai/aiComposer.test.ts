// The AI bar's instruction box: wraps and grows with its text, to 6 lines, then scrolls.
import { afterEach, describe, expect, it, vi } from "vitest";
import { fitPrompt, fitTextarea, PROMPT_MAX_LINES } from "./AiComposer";

function fakeBox(contentHeight: number, maxHeight = "none") {
  const style: Record<string, string> = {};
  vi.stubGlobal("getComputedStyle", () => ({ lineHeight: "20px", paddingTop: "4px", paddingBottom: "4px", maxHeight }));
  return { style, value: "", selectionEnd: 0, scrollTop: 0, get scrollHeight() { return contentHeight; } } as unknown as HTMLTextAreaElement & { style: Record<string, string> };
}

describe("fitTextarea", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("one line: as tall as its text, no scrollbar", () => {
    const t = fakeBox(28);
    fitTextarea(t);
    expect(t.style.height).toBe("28px");
    expect(t.style.overflowY).toBe("hidden");
  });

  it("three wrapped lines: grows to show them all", () => {
    const t = fakeBox(68);
    fitTextarea(t);
    expect(t.style.height).toBe("68px");
    expect(t.style.overflowY).toBe("hidden");
  });

  it(`past ${PROMPT_MAX_LINES} lines: stops growing and scrolls`, () => {
    const t = fakeBox(400);
    fitTextarea(t);
    expect(t.style.height).toBe(`${PROMPT_MAX_LINES * 20 + 8}px`);
    expect(t.style.overflowY).toBe("auto");
  });

  it("scrolling with the caret at the end: the caret's line stays in view", () => {
    const t = fakeBox(400) as HTMLTextAreaElement & { style: Record<string, string> };
    (t as { value: string }).value = "x";
    (t as { selectionEnd: number }).selectionEnd = 1;
    fitTextarea(t);
    expect(t.scrollTop).toBe(400);
  });

  it("a CSS max-height (short window) caps it sooner, at a whole number of lines", () => {
    const t = fakeBox(400, "90px");
    fitTextarea(t);
    expect(t.style.height).toBe("88px"); // 4 lines + padding, not 4.1 lines with one shaved
    expect(t.style.overflowY).toBe("auto");
  });

  it("the room the composer has left caps it, but never below one line", () => {
    const t = fakeBox(400);
    fitTextarea(t, PROMPT_MAX_LINES, 50);
    expect(t.style.height).toBe("48px");
    fitTextarea(t, PROMPT_MAX_LINES, -200);
    expect(t.style.height).toBe("28px");
    expect(t.style.overflowY).toBe("auto");
  });
});

describe("fitPrompt", () => {
  afterEach(() => vi.unstubAllGlobals());

  /** `overBy(box)`: how far the composer overflows; `bodyShortBy(box)`: how far the editor
   *  (toolbar + the body's min-height) is squeezed below what it needs. */
  function inComposer(contentHeight: number, overBy: (boxHeight: number) => number, bodyShortBy: (boxHeight: number) => number = () => 0) {
    const t = fakeBox(contentHeight) as HTMLTextAreaElement & { style: Record<string, string> };
    const h = () => parseFloat(t.style.height) || 0;
    Object.defineProperty(t, "offsetHeight", { get: h });
    const ed = { clientHeight: 100, get scrollHeight() { return 100 + Math.max(0, bodyShortBy(h())); } };
    const composer = { clientHeight: 400, get scrollHeight() { return 400 + Math.max(0, overBy(h())); }, querySelector: () => ed };
    (t as unknown as { closest: () => unknown }).closest = () => composer;
    return t;
  }

  it("with room to spare: grows with its text", () => {
    const t = inComposer(108, () => -50);
    fitPrompt(t);
    expect(t.style.height).toBe("108px");
  });

  it("when the composer overflows (short window, long Cc open): gives the overflow back, in whole lines", () => {
    // Any height above 48px pushes the composer past its max height.
    const t = inComposer(128, (box) => box - 48);
    fitPrompt(t);
    expect(t.style.height).toBe("48px");
    expect(t.style.overflowY).toBe("auto");
  });

  it("when the body is squeezed below its minimum (the composer itself fits): gives that back too", () => {
    const t = inComposer(128, () => 0, (box) => box - 68);
    fitPrompt(t);
    expect(t.style.height).toBe("68px");
  });
});
