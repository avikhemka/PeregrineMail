// The DOM side (<div> lines, size steps, clear formatting) runs in the e2e suite (compose.mjs)
// in WebKit and Chromium; this covers the size ladder.
import { describe, expect, it } from "vitest";
import { FONT_STACKS, nextSize } from "./bodyFormat";

describe("text size ladder (⌘⇧> / ⌘⇧<)", () => {
  it("steps 1 · 2 · normal · 4 · 5 · 6 and stops at either end", () => {
    expect(nextSize(0, 1)).toBe(4);
    expect(nextSize(4, 1)).toBe(5);
    expect(nextSize(6, 1)).toBeNull();
    expect(nextSize(4, -1)).toBe(0);
    expect(nextSize(0, -1)).toBe(2);
    expect(nextSize(1, -1)).toBeNull();
  });
  it("sizes from elsewhere (3, 7) join the nearest rung", () => {
    expect(nextSize(3, 1)).toBe(4);
    expect(nextSize(3, -1)).toBe(0);
    expect(nextSize(7, -1)).toBe(6);
  });
  it("font stacks match compose::format::font_stack", () => {
    expect(FONT_STACKS.sans).toBe("Arial,Helvetica,sans-serif");
    expect(FONT_STACKS.serif).toBe("Georgia,'Times New Roman',serif");
    expect(FONT_STACKS.mono).toBe("Menlo,Consolas,'Courier New',monospace");
  });
});
