// The DOM side (<div> lines, size steps, clear formatting) runs in the e2e suite (compose.mjs)
// in WebKit and Chromium; this covers the size ladder (vitest has no DOM here).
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
  it("skips a rung that renders at the body size (Settings → Text size)", () => {
    // 13 px body: size 2 is 13 px too, so ⌘⇧< goes straight to size 1.
    expect(nextSize(0, -1, 13)).toBe(1);
    expect(nextSize(1, 1, 13)).toBe(0);
    expect(nextSize(2, -1, 13)).toBe(1);
    expect(nextSize(2, 1, 13)).toBe(4);
    // 16 px body: size 3 (16 px) is the marker for normal, size 2 stays the first step down.
    expect(nextSize(0, -1, 16)).toBe(2);
    expect(nextSize(0, 1, 16)).toBe(4);
    expect(nextSize(3, -1, 16)).toBe(2);
    // Every press changes the rendered size at every body size.
    const px = (s: number, body: number) => (s === 0 ? body : ({ 1: 10, 2: 13, 4: 18, 5: 24, 6: 32 } as Record<number, number>)[s]);
    for (const body of [13, 14, 15, 16])
      for (const dir of [1, -1] as const) {
        let cur = 0;
        for (let n = nextSize(cur, dir, body); n !== null; cur = n, n = nextSize(cur, dir, body))
          expect(px(n, body), `${body}px ${cur}→${n}`).not.toBe(px(cur, body));
      }
  });
  it("font stacks match compose::format::font_stack", () => {
    expect(FONT_STACKS.sans).toBe("Arial,Helvetica,sans-serif");
    expect(FONT_STACKS.serif).toBe("Georgia,'Times New Roman',serif");
    expect(FONT_STACKS.mono).toBe("Menlo,Consolas,'Courier New',monospace");
  });
});
