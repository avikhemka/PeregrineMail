// B4 boot hand-over, P8 preloadable panels, B10 timing labels.
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { BootData, ThreadRow } from "./api";
import { bootData, resetBootForTests, takeBootPage } from "./boot";
import { lazyPreload } from "./lazy";
import { keyLabel } from "./timings";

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
