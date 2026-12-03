// The AI bar's instruction box: wraps and grows with its text, to 6 lines, then scrolls.
import { afterEach, describe, expect, it, vi } from "vitest";
import { fitTextarea, PROMPT_MAX_LINES } from "./AiComposer";

function fakeBox(contentHeight: number, maxHeight = "none") {
  const style: Record<string, string> = {};
  vi.stubGlobal("getComputedStyle", () => ({ lineHeight: "20px", paddingTop: "4px", paddingBottom: "4px", maxHeight }));
  return { style, get scrollHeight() { return contentHeight; } } as unknown as HTMLTextAreaElement & { style: Record<string, string> };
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

  it("a CSS max-height (short window) caps it sooner", () => {
    const t = fakeBox(400, "90px");
    fitTextarea(t);
    expect(t.style.height).toBe("90px");
    expect(t.style.overflowY).toBe("auto");
  });
});
