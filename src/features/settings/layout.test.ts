// Reading pane layout cache (docs/reading-pane.md §9): the first paint has the right layout. The
// fit and clamp rules are covered in src/features/thread/paneFollow.test.ts.
import { afterEach, describe, expect, it, vi } from "vitest";

function fakeStorage(init: Record<string, string> = {}) {
  const m = new Map(Object.entries(init));
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
    m,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("reading pane: the localStorage cache", () => {
  it("reads 'right' as on, anything else as off, once", async () => {
    const s = fakeStorage({ "pg.pane": "right" });
    vi.stubGlobal("localStorage", s);
    const { cachedReadingPane } = await import("./layout");
    expect(cachedReadingPane()).toBe(true);
    s.setItem("pg.pane", "off");
    expect(cachedReadingPane()).toBe(true); // read once: settings take over after that
  });

  it("no cache, or storage that throws (private mode): off", async () => {
    vi.stubGlobal("localStorage", fakeStorage());
    expect((await import("./layout")).cachedReadingPane()).toBe(false);
    vi.resetModules();
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
    });
    const { cachedReadingPane, applyReadingPane } = await import("./layout");
    expect(cachedReadingPane()).toBe(false);
    expect(() => applyReadingPane("right")).not.toThrow();
    expect(cachedReadingPane()).toBe(true);
  });

  it("applyReadingPane writes the cache and the value read next", async () => {
    const s = fakeStorage();
    vi.stubGlobal("localStorage", s);
    const { cachedReadingPane, applyReadingPane } = await import("./layout");
    applyReadingPane("right");
    expect(s.m.get("pg.pane")).toBe("right");
    expect(cachedReadingPane()).toBe(true);
    applyReadingPane("off");
    expect(s.m.get("pg.pane")).toBe("off");
    expect(cachedReadingPane()).toBe(false);
  });
});
