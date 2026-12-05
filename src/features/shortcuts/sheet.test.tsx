// "?" shortcut sheet: opens on ?, never while typing, lists every keymap command with its
// effective keys (user overrides included), filters by title or key, closes on Esc / ?.
import { describe, expect, it, vi, beforeAll } from "vitest";
import { tipKeys } from "../../app/tooltip";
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
const { ShortcutSheet, ShortcutsHint, sheetKeyListener } = await import("./ShortcutSheet");
const { COMPOSER_GROUP, WHEN_GROUP, filterRows, groupRows, sheetKeyAction, sheetKeys, sheetRows } = await import("./sheet");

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

  it("closes on Esc and on its own key; ? in a non-empty filter types instead", () => {
    const keys = ["?"];
    const act = (key: string, inFilter: boolean, filter = "", extra: Record<string, unknown> = {}) =>
      sheetKeyAction({ key, shiftKey: key === "?", ...extra }, { inFilter, filter, closeKeys: keys }).kind;
    expect(act("Escape", true, "abc")).toBe("close");
    expect(act("Escape", false)).toBe("close");
    expect(act("?", false)).toBe("close");
    expect(act("?", false, "abc")).toBe("close");
    expect(act("?", true, "")).toBe("close");
    expect(act("?", true, "g")).toBe("native");
    expect(act("a", true, "")).toBe("native");
    expect(act("ArrowDown", true)).toBe("scroll");
    expect(act("PageUp", false)).toBe("scroll");
    // Focus off the box (a click in the sheet): typing still filters.
    expect(sheetKeyAction({ key: "g" }, { inFilter: false, filter: "", closeKeys: keys })).toEqual({ kind: "type", text: "g" });
    expect(act("Backspace", false, "ab")).toBe("erase");
    // ⌘K / ⌘, are not run from the sheet (the browser may still have them, the keymap does not).
    expect(act("k", false, "", { metaKey: true, code: "KeyK" })).toBe("native");
  });

  it("follows a rebound sheet key, and an unbound one", () => {
    const keys = sheetKeys(keymap.definitions(), { "help.shortcuts": ["mod+/"] });
    expect(keys).toEqual(["mod+/"]);
    const act = (e: Parameters<typeof sheetKeyAction>[0], inFilter: boolean, filter = "") => sheetKeyAction(e, { inFilter, filter, closeKeys: keys }).kind;
    // "?" no longer closes from the empty box: it filters.
    expect(act({ key: "?", shiftKey: true }, true)).toBe("native");
    expect(act({ key: "?", shiftKey: true }, false)).toBe("type");
    // The new key closes, even with text in the box.
    expect(act({ key: "/", metaKey: true, code: "Slash" }, true, "abc")).toBe("close");
    expect(sheetKeys(keymap.definitions(), { "help.shortcuts": [] })).toEqual([]);
    expect(sheetKeys(keymap.definitions(), {})).toEqual(["?"]);
  });

  it("owns the keyboard while open: no key reaches the keymap behind it, wherever focus is", () => {
    const fired = vi.fn(() => true);
    const offs = ["go.starred", "palette.open", "settings.open", "composer.send", "nav.back", "help.shortcuts", "triage.archive"].map((id) => keymap.on(id, fired));
    const close = vi.fn();
    let q = "";
    const focus = vi.fn();
    const input = { focus };
    const listener = sheetKeyListener(() => ({ q, closeKeys: ["?"], onClose: close, input, list: null, setQ: (f) => (q = f(q)) }));
    /** The window: capture listener first, then the keymap's bubble listener unless stopped. */
    const press = (key: string, target: unknown = { tagName: "BODY" }, extra: Record<string, unknown> = {}) => {
      let stopped = false;
      const e = keydown(key, target, { ...extra, stopPropagation: () => (stopped = true) });
      listener(e);
      if (!stopped) dispatchKey(e);
      return e;
    };
    // Focus on <body> after a click in the sheet: "g s", ⌘K, ⌘,, ⌘↵, e all stay out of the keymap.
    press("g");
    press("s");
    press("k", undefined, { metaKey: true, code: "KeyK" });
    press(",", undefined, { metaKey: true, code: "Comma" });
    press("Enter", undefined, { metaKey: true });
    expect(fired).not.toHaveBeenCalled();
    // ...and the letters went to the filter box, which got focus back.
    expect(q).toBe("gs");
    expect(focus).toHaveBeenCalled();
    // In the box with text, "?" types; Esc closes the sheet only (not Back behind it).
    const e = press("?", input);
    expect(e.defaultPrevented).toBe(false);
    expect(close).not.toHaveBeenCalled();
    press("Escape", input);
    expect(close).toHaveBeenCalledTimes(1);
    expect(fired).not.toHaveBeenCalled();
    offs.forEach((off) => off());
  });

  it("⌘, (the key its footer advertises) opens Settings from the sheet, still without reaching the keymap", () => {
    const fired = vi.fn(() => true);
    const off = keymap.on("settings.open", fired);
    const close = vi.fn();
    const open = vi.fn();
    const input = { focus: vi.fn() };
    const listener = sheetKeyListener(() => ({ q: "", closeKeys: ["?"], onClose: close, input, list: null, setQ: () => {}, settingsKeys: ["mod+,"], onOpenSettings: open }));
    let stopped = false;
    const e = keydown(",", { tagName: "BODY" }, { metaKey: true, code: "Comma", stopPropagation: () => (stopped = true) });
    listener(e);
    expect(stopped).toBe(true);
    expect(close).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledTimes(1);
    expect(fired).not.toHaveBeenCalled();
    // In the filter box too (a modified chord is never typed text).
    listener(keydown(",", input, { metaKey: true, code: "Comma", stopPropagation: () => {} }));
    expect(open).toHaveBeenCalledTimes(2);
    off();
  });

  it("hints follow the binding and disappear when it is unbound", async () => {
    expect(renderToStaticMarkup(<ShortcutsHint className="h" />)).toBe('<p class="h"><kbd>?</kbd> for shortcuts</p>');
    await setSetting("keys.bindings", { "help.shortcuts": ["mod+/"] });
    expect(renderToStaticMarkup(<ShortcutsHint />)).toContain("<kbd>⌘/</kbd>");
    const html = renderToStaticMarkup(<ShortcutSheet live={null} onClose={() => {}} onOpenSettings={() => {}} />);
    // The close button's tooltip: Esc and the sheet's own key, as bound now (app/tooltip.ts).
    expect(html).toContain('data-tip="Close" data-keys="escape" data-cmd="help.shortcuts"');
    const closeTip = { getAttribute: (a: string) => (a === "data-keys" ? "escape" : a === "data-cmd" ? "help.shortcuts" : null) };
    expect(tipKeys(closeTip)).toEqual(["escape", "mod+/"]);
    expect(html).not.toContain("<kbd>?</kbd>");
    await setSetting("keys.bindings", { "help.shortcuts": [] });
    expect(renderToStaticMarkup(<ShortcutsHint />)).toBe("");
    expect(tipKeys(closeTip)).toEqual(["escape"]);
    await setSetting("keys.bindings", {});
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

  it("lists the time picker's keys: ⌘1–⌘5 presets, not plain digits (they type, \"2w\")", () => {
    const rows = sheetRows(keymap.definitions(), {}, allLive).filter((r) => r.group === WHEN_GROUP);
    expect(rows.find((r) => r.id === "when:preset")?.keys).toEqual(["mod+1", "mod+2", "mod+3", "mod+4", "mod+5"]);
    expect(rows.flatMap((r) => r.keys).some((k) => /^[0-9]$/.test(k))).toBe(false);
    expect(filterRows(rows, "2").map((r) => r.id)).not.toContain("when:preset");
  });

  it("groups in sheet order, with the composer section, the time picker and search operators last", () => {
    const names = groupRows(sheetRows(keymap.definitions(), {}, allLive)).map((g) => g.name);
    expect(names.slice(0, 4)).toEqual(["Navigate", "Go to", "Triage", "Select"]);
    for (const g of ["Compose", "AI", "Search", "General"]) expect(names).toContain(g);
    expect(names.slice(-3)).toEqual([COMPOSER_GROUP, WHEN_GROUP, "Search operators"]);
    expect(names).not.toContain("Snippets");
  });

  it("has the composer-only keys (AI chips ⌘1–⌘4, ⌘J, ⌘↵)", () => {
    const rows = sheetRows(keymap.definitions(), {}, allLive).filter((r) => r.group === COMPOSER_GROUP);
    const by = (t: string) => rows.find((r) => r.title.startsWith(t));
    expect(by("Shorten")?.keys).toEqual(["mod+1"]);
    expect(by("Lengthen")?.keys).toEqual(["mod+2"]);
    expect(by("Fix grammar")?.keys).toEqual(["mod+3"]);
    expect(by("Change tone")?.keys).toEqual(["mod+4"]);
    expect(by("Undo one AI round")?.keys).toEqual(["mod+z", "mod+shift+z"]);
    // No bare key acts in the AI bar: every AI row needs ⌘, Enter or Esc.
    for (const r of rows.filter((x) => x.id.startsWith("composer:ai-"))) for (const k of r.keys) expect(k, r.id).toMatch(/^(mod\+|enter$|escape$)/);
    expect(by("Open the AI bar")?.keys).toEqual(["mod+j"]);
    expect(by("Send")?.keys).toEqual(["mod+enter"]);
  });

  it("lists the composer's text size and clear-formatting keys", () => {
    const rows = sheetRows(keymap.definitions(), {}, allLive).filter((r) => r.group === COMPOSER_GROUP);
    const by = (t: string) => rows.find((r) => r.title === t);
    expect(by("Larger text")?.keys).toEqual(["mod+shift+>"]);
    expect(by("Smaller text")?.keys).toEqual(["mod+shift+<"]);
    expect(by("Clear formatting")?.keys).toEqual(["mod+shift+x", "mod+backslash"]);
    expect(by("Clear formatting")?.note).toMatch(/in the body/);
    expect(displayKeys("mod+shift+>")).toEqual(["⌘", "⇧", ">"]);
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
    // ⌘↵'s resolved title ("Send and mark done", the default) matches too.
    expect(ids("mark done")).toEqual(["triage.archive", "composer.send", "composer:send"]);
    expect(filterRows(sheetRows(keymap.definitions(), {}, allLive, true, false), "mark done").map((r) => r.id)).toEqual(["triage.archive", "composer.sendAlt", "composer:send-alt"]);
    expect(ids("g i")).toContain("go.inbox");
    expect(ids("⌘k")).toContain("palette.open");
    expect(ids("mod+,")).toContain("settings.open");
    expect(ids("?")).toContain("help.shortcuts");
    expect(ids("from:")).toContain("op:from:");
    expect(ids("zzzz-nothing")).toEqual([]);
    // One letter is a key: "e" finds what E does, not every title or id with an "e".
    const boundTo = (k: string) => rows.filter((r) => r.keys.some((s) => s.split(" ").includes(k))).map((r) => r.id);
    expect(ids("e")).toEqual(boundTo("e"));
    expect(ids("e")).toContain("triage.archive");
    expect(ids("e")).not.toContain("nav.down");
    expect(ids("E")).toEqual(ids("e"));
    expect(ids("#")).toContain("triage.trash");
    expect(ids("#")).toContain("go.trash");
    // "g" finds the g-sequences.
    expect(ids("g")).toContain("go.inbox");
    expect(ids("g")).not.toContain("triage.archive");
    expect(filterRows(rows, "  ")).toHaveLength(rows.length);
    expect(displayKeys("?")).toEqual(["?"]);
  });

  it("dims commands that are not live in the current view", () => {
    const live = new Set(["nav.down", "help.shortcuts"]);
    const html = renderToStaticMarkup(<ShortcutSheet live={live} onClose={() => {}} onOpenSettings={() => {}} />);
    expect(html).toMatch(/class="sks-row" [^>]*data-cmd="nav.down"/);
    expect(html).toMatch(/class="sks-row is-dim" [^>]*data-cmd="triage.archive"/);
    // Composer-only rows are not dimmed by the view (they describe the composer).
    expect(html).toMatch(/class="sks-row" [^>]*data-cmd="composer:ai-shorten"/);
  });

  it("dims the composer's AI rows when no AI provider is set up", () => {
    const rows = sheetRows(keymap.definitions(), {}, allLive, false).filter((r) => r.group === COMPOSER_GROUP);
    for (const id of ["composer:ai", "composer:ai-shorten", "composer:ai-tone", "composer:ai-retry", "composer:ai-undo"]) expect(rows.find((r) => r.id === id)?.live, id).toBe(false);
    expect(rows.find((r) => r.id === "composer:send")?.live).toBe(true);
    expect(rows.find((r) => r.id === "composer:bold")?.live).toBe(true);
    expect(sheetRows(keymap.definitions(), {}, allLive).find((r) => r.id === "composer:ai")?.live).toBe(true);
  });
});
