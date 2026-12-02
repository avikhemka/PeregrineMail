// B4 boot hand-over, P8 preloadable panels, B10 timing labels.
import { afterEach, describe, expect, it, vi } from "vitest";
import { StrictMode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { api, type BootData, type ThreadRow } from "./api";
import { bootData, lateReplyForTests, onLateBootPage, PAGE_TTL_MS, resetBootForTests, seedSafely, takeBootPage } from "./boot";
import { lazyPreload } from "./lazy";
import { launchLine, NO_FRAME_MS, ROWS_PAINTED, watchFirstRows, type FirstRows } from "./launchMark";
import { installTimings, keyLabel } from "./timings";
import { useThreadPages } from "../features/threads/useThreadPages";

const row = (id: string) => ({ id }) as unknown as ThreadRow;

function boot(over: Partial<BootData> = {}): BootData {
  return {
    accounts: [],
    mailboxes: [],
    settings: null,
    splits: [{ id: "vip", name: "VIP", unread: 1, total: 2, rules: null, error: null }, { id: "other", name: "Other", unread: 0, total: 5, rules: null, error: null }],
    startView: { kind: "split", id: "vip" },
    page: { version: "v7", total: 2, totalExact: false, pages: [{ total: 2, offset: 0, rows: [row("a"), row("b")], serverTotal: 0 }] },
    limit: 100,
    debugTimings: false,
    preparedMs: 1,
    ...over,
  } as BootData;
}

describe("boot hand-over (B4)", () => {
  it("hands page 0 to the start view once, and to no other view", async () => {
    resetBootForTests(boot());
    expect(bootData()?.startView).toEqual({ kind: "split", id: "vip" });
    expect(takeBootPage("role:inbox")).toBeNull();
    const p = takeBootPage("split:vip");
    expect(p).toMatchObject({ total: 2, totalExact: false, version: "v7" });
    expect(p?.rows.map((r) => r.id)).toEqual(["a", "b"]);
    // StrictMode's second initializer call in the same render still gets it.
    expect(takeBootPage("split:vip")).not.toBeNull();
    await Promise.resolve();
    expect(takeBootPage("split:vip")).toBeNull();
  });

  it("seeds the list's first render with real rows and no fetch (StrictMode)", () => {
    resetBootForTests(boot());
    const spy = vi.spyOn(api, "threadsPages");
    function List() {
      const { cache } = useThreadPages({ kind: "split", id: "vip" }, "split:vip", () => 0);
      return <ul>{[0, 1].map((i) => <li key={i}>{cache.get(i)?.id ?? "skeleton"}</li>)}</ul>;
    }
    expect(renderToStaticMarkup(<StrictMode><List /></StrictMode>)).toBe("<ul><li>a</li><li>b</li></ul>");
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("offers a late reply's page 0, but only for a while", () => {
    resetBootForTests(null);
    const seen = vi.fn();
    const un = onLateBootPage(seen);
    lateReplyForTests(boot());
    expect(seen).toHaveBeenCalledTimes(1);
    expect(bootData()).toBeNull(); // the mounted app's consumers fetch for themselves
    expect(takeBootPage("split:vip")?.rows.map((r) => r.id)).toEqual(["a", "b"]);
    un();

    const t = performance.now();
    const clock = vi.spyOn(performance, "now").mockReturnValue(t);
    lateReplyForTests(boot());
    clock.mockReturnValue(t + PAGE_TTL_MS + 1);
    expect(takeBootPage("split:vip")).toBeNull();
    clock.mockRestore();
  });

  it("a seed step that throws falls back instead of stopping the mount", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fallback = vi.fn();
    expect(() =>
      seedSafely("settings", () => {
        throw new Error("bad snapshot");
      }, fallback),
    ).not.toThrow();
    expect(fallback).toHaveBeenCalledTimes(1);
    seedSafely("ok", () => {}, fallback);
    expect(fallback).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("has nothing to hand over without a page or a reply", () => {
    resetBootForTests(boot({ page: null }));
    expect(takeBootPage("split:vip")).toBeNull();
    resetBootForTests(null);
    expect(bootData()).toBeNull();
    expect(takeBootPage("role:inbox")).toBeNull();
  });
});

describe("lazyPreload (P8)", () => {
  it("renders nothing while the chunk loads, then renders directly once preloaded", async () => {
    let loads = 0;
    const Panel = lazyPreload(async () => {
      loads++;
      return ({ name }: { name: string }) => <p>hello {name}</p>;
    });
    expect(renderToStaticMarkup(<Panel name="x" />)).toBe("");
    await Panel.preload();
    await Panel.preload();
    expect(loads).toBe(1);
    expect(renderToStaticMarkup(<Panel name="x" />)).toBe("<p>hello x</p>");
  });

  it("can retry a chunk that failed to load", async () => {
    let n = 0;
    const Panel = lazyPreload(async () => {
      if (n++ === 0) throw new Error("offline");
      return () => <i>ok</i>;
    });
    await expect(Panel.preload()).rejects.toThrow("offline");
    await Panel.preload();
    expect(renderToStaticMarkup(<Panel />)).toBe("<i>ok</i>");
  });
});

describe("timing labels (B10)", () => {
  const k = (key: string, m: Partial<KeyboardEvent> = {}) => ({ key, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...m });
  it("never logs what is typed into a field", () => {
    expect(keyLabel(k("a"), true)).toBe("(typing)");
    expect(keyLabel(k("Backspace"), true)).toBe("(typing)");
    expect(keyLabel(k("k", { metaKey: true }), true)).toBe("Meta+(char)");
    expect(keyLabel(k("Enter", { metaKey: true }), true)).toBe("Meta+Enter");
  });
  it("names shortcut keys outside fields", () => {
    expect(keyLabel(k("j"), false)).toBe("j");
    expect(keyLabel(k(" "), false)).toBe("Space");
    expect(keyLabel(k("k", { metaKey: true }), false)).toBe("Meta+k");
  });
});

// A minimal DOM: a selector → present map, a frame queue, and one MutationObserver.
function fakeDom() {
  const g = globalThis as unknown as Record<string, unknown>;
  const saved = { document: g.document, requestAnimationFrame: g.requestAnimationFrame, MutationObserver: g.MutationObserver, window: g.window };
  const present = new Set<string>();
  let frames: (() => void)[] = [];
  let mutated: (() => void) | null = null;
  g.document = {
    querySelector: (sel: string) => (sel.split(",").some((s) => present.has(s.trim())) ? {} : null),
    visibilityState: "visible",
    body: {},
  };
  g.requestAnimationFrame = (cb: () => void) => frames.push(cb);
  g.MutationObserver = class {
    constructor(cb: () => void) {
      mutated = cb;
    }
    observe() {}
    disconnect() {
      mutated = null;
    }
  };
  return {
    show(sel: string) {
      present.add(sel);
      mutated?.();
    },
    frame() {
      const f = frames;
      frames = [];
      for (const cb of f) cb();
    },
    restore() {
      Object.assign(g, saved);
    },
  };
}

const ROW = ".row:not(.row--skeleton)";

describe("first rows watcher (B4 bench line, P8 trigger)", () => {
  let dom: ReturnType<typeof fakeDom> | null = null;
  afterEach(() => {
    dom?.restore();
    dom = null;
    vi.useRealTimers();
  });

  it("reports a paint for rows that reached the DOM before the first frame", async () => {
    dom = fakeDom();
    const got = new Promise<FirstRows>((r) => watchFirstRows(r));
    dom.show(ROW); // React committed before any frame
    dom.frame(); // the frame that paints them
    expect((await got).kind).toBe("painted");
  });

  it("reports DOM time, not a paint, when no frame follows", () => {
    vi.useFakeTimers();
    dom = fakeDom();
    let got: FirstRows | null = null;
    watchFirstRows((r) => (got = r));
    dom.show(ROW);
    vi.advanceTimersByTime(NO_FRAME_MS - 1);
    expect(got).toBeNull();
    vi.advanceTimersByTime(1);
    expect(got!.kind).toBe("noFrame");
  });

  it("stops on the empty state (inbox zero)", () => {
    dom = fakeDom();
    let got: FirstRows | null = null;
    watchFirstRows((r) => (got = r));
    dom.frame();
    expect(got).toBeNull();
    dom.show(".empty");
    dom.frame();
    expect(got!.kind).toBe("empty");
  });

  it("only a real paint logs the bench line", () => {
    const none = () => "";
    expect(launchLine({ kind: "painted", at: 5 }, none).startsWith(ROWS_PAINTED)).toBe(true);
    for (const r of [
      { kind: "noFrame", at: 5, visibility: "visible" },
      { kind: "empty", at: 5 },
      { kind: "gaveUp", frames: 0, visibility: "hidden" },
    ] as FirstRows[]) {
      expect(launchLine(r, none)).not.toContain(ROWS_PAINTED);
    }
  });
});

describe("installTimings (B10)", () => {
  it("logs keypress → paint, hiding what is typed into a field", async () => {
    const dom = fakeDom();
    const g = globalThis as unknown as Record<string, unknown>;
    const handlers: Record<string, (e: unknown) => void> = {};
    g.window = { addEventListener: (t: string, fn: (e: unknown) => void) => (handlers[t] = fn) };
    try {
      const lines: string[] = [];
      installTimings((l) => lines.push(l));
      expect(lines).toEqual(["timing: installed (keypress → paint and thread open, ms)"]);
      const key = (k: string, target: unknown) => ({ key: k, repeat: false, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, target });
      handlers.keydown(key("s", { tagName: "INPUT" }));
      handlers.keydown(key("j", { tagName: "DIV" }));
      dom.frame();
      await new Promise((r) => setTimeout(r, 10)); // the post-paint messages
      const keys = lines.filter((l) => l.startsWith("timing: key="));
      expect(keys.map((l) => l.split(" paint_ms=")[0])).toEqual(["timing: key=(typing)", "timing: key=j"]);
      expect(keys.every((l) => /paint_ms=\d/.test(l))).toBe(true);
      expect(lines.join("\n")).not.toContain("key=s");
    } finally {
      dom.restore();
    }
  });
});
