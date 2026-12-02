// "?" shortcut sheet: opens on ?, never while typing, lists every keymap command with its
// effective keys (user overrides included), filters by title or key, closes on Esc / ?.
import { describe, expect, it, vi, beforeAll } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

const set = vi.fn(async (_k: string, v: unknown) => v);
vi.mock("../settings/api", async (orig) => ({
  ...(await orig<typeof import("../settings/api")>()),
  settingsApi: { set: (k: string, v: unknown) => set(k, v), getAll: vi.fn() },
}));

const { keymap, chordFromEvent, displayKeys } = await import("../../lib/keys");
await import("../thread/readingCommands");
const { dispatchKey } = await import("../../app/keyboard");
const { setSetting } = await import("../settings/store");
const { ShortcutSheet, attachSheetKeys } = await import("./ShortcutSheet");
const { COMPOSER_GROUP, filterKeyCloses, filterRows, groupRows, sheetRows } = await import("./sheet");

beforeAll(() => {
  // keyboard.ts records dev-only timings through rAF (and window); node has neither, and the
  // timing is not under test here.
  globalThis.requestAnimationFrame ??= (() => 0) as typeof requestAnimationFrame;
});

/** A keydown as the window listener sees it. */
function keydown(key: string, target: unknown = { tagName: "BODY" }, extra: Record<string, unknown> = {}) {
  const e = {
    key,
    shiftKey: key === "?",
    target,
    defaultPrevented: false,
    isComposing: false,
    preventDefault() {
      e.defaultPrevented = true;
    },
    stopPropagation() {},
    ...extra,
  };
  return e as unknown as KeyboardEvent;
}

const allLive = () => true;

describe("shortcut sheet: keys", () => {
  it("? is its own chord (shift is part of the symbol) and is bound to the sheet", () => {
    expect(chordFromEvent({ key: "?", shiftKey: true, code: "Slash" })).toBe("?");
    expect(chordFromEvent({ key: "/", code: "Slash" })).toBe("/");
    expect(keymap.keysFor("help.shortcuts")).toEqual(["?"]);
    expect(keymap.keysFor("search.open")).toEqual(["/"]);
    const def = keymap.definitions().find((d) => d.id === "help.shortcuts");
    expect(def).toMatchObject({ title: "Keyboard shortcuts", group: "General", keys: ["?"] });
    // In the palette and Settings → Keyboard shortcuts like any command.
    expect(keymap.commands().some((c) => c.id === "help.shortcuts")).toBe(true);
  });

  it("opens on ? outside a text field", () => {
    const open = vi.fn(() => true);
    const off = keymap.on("help.shortcuts", open);
    const e = keydown("?");
    dispatchKey(e);
    expect(open).toHaveBeenCalledTimes(1);
    expect(e.defaultPrevented).toBe(true);
    off();
  });

  it("does not open while typing in an input, a textarea or the composer body", () => {
    const open = vi.fn(() => true);
    const off = keymap.on("help.shortcuts", open);
    for (const target of [{ tagName: "INPUT" }, { tagName: "TEXTAREA" }, { tagName: "DIV", isContentEditable: true }]) {
      const e = keydown("?", target);
      dispatchKey(e);
      expect(e.defaultPrevented).toBe(false);
    }
    expect(open).not.toHaveBeenCalled();
    off();
  });

  it("closes on Esc and on ? while open, and takes no keys once closed", () => {
    const outer = vi.fn(() => true);
    const offOuter = keymap.on("nav.back", outer);
    const close = vi.fn();
    const detach = attachSheetKeys(keymap, close);
    // Esc from the filter box (an input) still reaches the keymap.
    dispatchKey(keydown("Escape", { tagName: "INPUT" }));
    expect(close).toHaveBeenCalledTimes(1);
    dispatchKey(keydown("?"));
    expect(close).toHaveBeenCalledTimes(2);
    expect(outer).not.toHaveBeenCalled();
    detach();
    dispatchKey(keydown("Escape"));
    expect(close).toHaveBeenCalledTimes(2);
    expect(outer).toHaveBeenCalledTimes(1);
    offOuter();
  });

  it("? typed in an empty filter closes; otherwise it filters", () => {
    expect(filterKeyCloses("?", "")).toBe(true);
    expect(filterKeyCloses("?", "g")).toBe(false);
    expect(filterKeyCloses("a", "")).toBe(false);
  });
});

describe("shortcut sheet: contents", () => {
  it("lists every keymap command (snippet entries aside) with its keys", () => {
    const defs = keymap.definitions().filter((d) => d.group !== "Snippets");
    const rows = sheetRows(keymap.definitions(), {}, allLive);
    for (const d of defs) {
      const r = rows.find((x) => x.id === d.id);
      expect(r, d.id).toBeDefined();
      expect(r!.keys).toEqual(d.keys);
    }
    // Commands defined outside keys.ts are there too.
    for (const id of ["thread.mute", "thread.unsubscribe", "attachment.quicklook", "snooze.open", "composer.sendLater"]) expect(rows.some((r) => r.id === id), id).toBe(true);
    const html = renderToStaticMarkup(<ShortcutSheet live={null} onClose={() => {}} onOpenSettings={() => {}} />);
    for (const d of defs) expect(html, d.id).toContain(`data-cmd="${d.id}"`);
  });

  it("groups in sheet order, with the composer section and search operators last", () => {
    const names = groupRows(sheetRows(keymap.definitions(), {}, allLive)).map((g) => g.name);
    expect(names.slice(0, 4)).toEqual(["Navigate", "Go to", "Triage", "Select"]);
    for (const g of ["Compose", "AI", "Search", "General"]) expect(names).toContain(g);
    expect(names.slice(-2)).toEqual([COMPOSER_GROUP, "Search operators"]);
    expect(names).not.toContain("Snippets");
  });

  it("has the composer-only keys (AI edit menu 1–4, ⌘J, ⌘↵)", () => {
    const rows = sheetRows(keymap.definitions(), {}, allLive).filter((r) => r.group === COMPOSER_GROUP);
    const by = (t: string) => rows.find((r) => r.title.startsWith(t));
    expect(by("Shorten")?.keys).toEqual(["1"]);
    expect(by("Lengthen")?.keys).toEqual(["2"]);
    expect(by("Fix grammar")?.keys).toEqual(["3"]);
    expect(by("Change tone")?.keys).toEqual(["4"]);
    expect(by("Open the AI bar")?.keys).toEqual(["mod+j"]);
    expect(by("Send")?.keys).toEqual(["mod+enter"]);
  });

  it("reflects the user's overrides, in the command list and the composer section", () => {
    const rows = sheetRows(keymap.definitions(), { "triage.archive": ["y"], "ai.compose": ["mod+shift+j"], "go.inbox": [], "no.such": ["q"] }, allLive);
    expect(rows.find((r) => r.id === "triage.archive")?.keys).toEqual(["y"]);
    expect(rows.find((r) => r.id === "go.inbox")?.keys).toEqual([]);
    expect(rows.find((r) => r.title.startsWith("Open the AI bar"))?.keys).toEqual(["mod+shift+j"]);
    expect(rows.some((r) => r.id === "no.such")).toBe(false);
  });

  it("renders overrides from the settings store", async () => {
    expect(await setSetting("keys.bindings", { "triage.archive": ["y"] })).toEqual({ ok: true });
    const html = renderToStaticMarkup(<ShortcutSheet live={null} onClose={() => {}} onOpenSettings={() => {}} />);
    const row = html.slice(html.indexOf('data-cmd="triage.archive"'));
    const end = row.indexOf("</li>");
    expect(row.slice(0, end)).toContain("<kbd>Y</kbd>");
    expect(row.slice(0, end)).not.toContain("<kbd>E</kbd>");
    expect(html).toContain("Change shortcuts in Settings (⌘,)");
    await setSetting("keys.bindings", {});
  });

  it("filters by title or by key", () => {
    const rows = sheetRows(keymap.definitions(), {}, allLive);
    const ids = (q: string) => filterRows(rows, q).map((r) => r.id);
    expect(ids("mark done")).toEqual(["triage.archive"]);
    expect(ids("g i")).toContain("go.inbox");
    expect(ids("⌘k")).toContain("palette.open");
    expect(ids("mod+,")).toContain("settings.open");
    expect(ids("?")).toContain("help.shortcuts");
    expect(ids("from:")).toContain("op:from:");
    expect(ids("zzzz-nothing")).toEqual([]);
    expect(filterRows(rows, "  ")).toHaveLength(rows.length);
    expect(displayKeys("?")).toEqual(["?"]);
  });

  it("dims commands that are not live in the current view", () => {
    const live = new Set(["nav.down", "help.shortcuts"]);
    const html = renderToStaticMarkup(<ShortcutSheet live={live} onClose={() => {}} onOpenSettings={() => {}} />);
    expect(html).toMatch(/class="sks-row" [^>]*data-cmd="nav.down"/);
    expect(html).toMatch(/class="sks-row is-dim" [^>]*data-cmd="triage.archive"/);
    // Composer-only rows are never dimmed (they describe the composer, not this view).
    expect(html).toMatch(/class="sks-row" [^>]*data-cmd="composer:ai-shorten"/);
  });
});
