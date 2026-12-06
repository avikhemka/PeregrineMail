// Reading pane (docs/reading-pane.md §11): follow rules, mark-as-read dwell, the window fit,
// settings and keys.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DwellTimer, HOLD_MS, PaneFollower, followMode, type Visibility } from "./paneFollow";
import { PANE_FIT_MIN, PANE_HYSTERESIS, PANE_LIST_MIN, PANE_MIN, clampListWidth, paneFits } from "../settings/layout";
import { DEFAULTS, validateSetting } from "../settings/schema";
import { keymap, M1_COMMANDS } from "../../lib/keys";
import { rowDef } from "../settings/registry";
import "../settings/sections/General";
import "../settings/sections/Reading";
import "./readingCommands";

describe("paneFollow: when the pane follows the cursor", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("a single press or a click switches at once (in the keypress render)", () => {
    const shown: (string | null)[] = [];
    const f = new PaneFollower((id) => shown.push(id));
    expect(followMode({ repeat: false, settling: false })).toBe("now");
    expect(f.request("a", "now")).toBe(true);
    expect(f.request("b", "now")).toBe(true);
    expect(shown).toEqual(["a", "b"]);
    expect(f.pending).toBe(false);
    // The same row again: nothing.
    expect(f.request("b", "now")).toBe(false);
    expect(shown).toEqual(["a", "b"]);
  });

  it("a held key lands once, HOLD_MS after the last move", () => {
    const shown: (string | null)[] = [];
    const f = new PaneFollower((id) => shown.push(id));
    f.request("r0", "now");
    expect(followMode({ repeat: true, settling: false })).toBe("hold");
    for (let i = 1; i <= 20; i++) {
      f.request(`r${i}`, "hold");
      vi.advanceTimersByTime(33);
    }
    expect(shown).toEqual(["r0"]);
    expect(f.pending).toBe(true);
    vi.advanceTimersByTime(HOLD_MS);
    expect(shown).toEqual(["r0", "r20"]);
    expect(f.switches).toBe(2);
  });

  it("search results that are still arriving: once they are quiet", () => {
    const shown: (string | null)[] = [];
    const f = new PaneFollower((id) => shown.push(id), 100);
    expect(followMode({ repeat: false, settling: true })).toBe("settle");
    f.request("a", "settle");
    vi.advanceTimersByTime(60);
    f.request("b", "settle");
    vi.advanceTimersByTime(99);
    expect(shown).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(shown).toEqual(["b"]);
  });

  it("flush applies a waiting switch at once (a key about to act on the pane)", () => {
    const shown: (string | null)[] = [];
    const f = new PaneFollower((id) => shown.push(id));
    f.request("a", "now");
    f.request("b", "hold");
    expect(f.flush()).toBe(true);
    expect(shown).toEqual(["a", "b"]);
    expect(f.pending).toBe(false);
    vi.advanceTimersByTime(HOLD_MS * 2);
    expect(shown).toEqual(["a", "b"]);
    expect(f.flush()).toBe(false);
  });

  it("reset (layout switch) drops a waiting switch; set takes over (↵, the pane region)", () => {
    const shown: (string | null)[] = [];
    const f = new PaneFollower((id) => shown.push(id));
    f.request("a", "hold");
    f.reset();
    vi.advanceTimersByTime(HOLD_MS * 2);
    expect(shown).toEqual([]);
    f.set("x");
    f.set("x");
    expect(shown).toEqual(["x"]);
  });

  it("back to the row on screen while a switch waits: the wait is dropped", () => {
    const shown: (string | null)[] = [];
    const f = new PaneFollower((id) => shown.push(id));
    f.request("a", "now");
    f.request("b", "hold");
    f.request("a", "hold");
    expect(f.pending).toBe(false);
    vi.advanceTimersByTime(HOLD_MS * 2);
    expect(shown).toEqual(["a"]);
  });
});

describe("paneFollow: mark as read after N seconds on screen", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const vis = () => {
    let on = true;
    const fns = new Set<() => void>();
    const v: Visibility = { visible: () => on, onChange: (fn) => (fns.add(fn), () => void fns.delete(fn)) };
    return { v, set: (x: boolean) => ((on = x), fns.forEach((f) => f())), listeners: () => fns.size };
  };
  const timer = (v: Visibility) => {
    const read: string[] = [];
    const d = new DwellTimer((id) => read.push(id), v, undefined, () => Date.now());
    return { d, read };
  };

  it("fires once the time is up, not before", () => {
    const { v } = vis();
    const { d, read } = timer(v);
    d.start("t1", 2);
    vi.advanceTimersByTime(1999);
    expect(read).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(read).toEqual(["t1"]);
    expect(d.current).toBe(null);
  });

  it("0 is at once; null never (only ↵ reads)", () => {
    const { v } = vis();
    const { d, read } = timer(v);
    d.start("now", 0);
    expect(read).toEqual(["now"]);
    d.start("never", null);
    vi.advanceTimersByTime(60_000);
    expect(read).toEqual(["now"]);
  });

  it("moving on (another start), U or a modal (cancel) leave it unread", () => {
    const { v, listeners } = vis();
    const { d, read } = timer(v);
    d.start("a", 1);
    vi.advanceTimersByTime(500);
    d.start("b", 1);
    vi.advanceTimersByTime(700);
    expect(read).toEqual([]);
    d.cancel("a"); // not its dwell: nothing
    expect(d.current).toBe("b");
    d.cancel();
    vi.advanceTimersByTime(5000);
    expect(read).toEqual([]);
    expect(listeners()).toBe(0);
  });

  it("the time pauses while the window is hidden and resumes where it was", () => {
    const { v, set } = vis();
    const { d, read } = timer(v);
    d.start("a", 2);
    vi.advanceTimersByTime(1500);
    set(false);
    vi.advanceTimersByTime(10_000);
    expect(read).toEqual([]);
    set(true);
    vi.advanceTimersByTime(499);
    expect(read).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(read).toEqual(["a"]);
  });

  it("a hidden window at the start waits for it to show", () => {
    const { v, set } = vis();
    set(false);
    const { d, read } = timer(v);
    d.start("a", 1);
    vi.advanceTimersByTime(5000);
    expect(read).toEqual([]);
    set(true);
    vi.advanceTimersByTime(1000);
    expect(read).toEqual(["a"]);
  });
});

describe("reading pane: window fit", () => {
  it("fits at 780 px of main area, falls back below 764 (16 px hysteresis)", () => {
    expect(PANE_FIT_MIN).toBe(PANE_LIST_MIN + PANE_MIN);
    expect(PANE_FIT_MIN).toBe(780);
    expect(paneFits(779, false)).toBe(false);
    expect(paneFits(780, false)).toBe(true);
    expect(paneFits(770, true)).toBe(true);
    expect(paneFits(780 - PANE_HYSTERESIS, true)).toBe(true);
    expect(paneFits(763, true)).toBe(false);
    // Not measured yet: no change.
    expect(paneFits(0, true)).toBe(true);
    expect(paneFits(0, false)).toBe(false);
  });

  it("the list width is clamped so the pane keeps its minimum; the list never under 300", () => {
    expect(clampListWidth(380, 1400)).toBe(380);
    expect(clampListWidth(1100, 1400)).toBe(920);
    expect(clampListWidth(200, 1400)).toBe(300);
    expect(clampListWidth(380, 800)).toBe(320);
    expect(clampListWidth(380, 700)).toBe(300);
  });
});

describe("reading pane: settings", () => {
  it("three keys with their defaults, validated", () => {
    expect(DEFAULTS["layout.readingPane"]).toBe("off");
    expect(DEFAULTS["layout.paneListWidth"]).toBe(380);
    expect(DEFAULTS["reading.paneMarkReadAfter"]).toBe(2);
    expect(validateSetting("layout.readingPane", "right")).toEqual({ ok: true, value: "right" });
    expect(validateSetting("layout.readingPane", "below").ok).toBe(false);
    expect(validateSetting("layout.paneListWidth", 299).ok).toBe(false);
    expect(validateSetting("layout.paneListWidth", 1200)).toEqual({ ok: true, value: 1200 });
    for (const v of [0, 1, 2, 5, null]) expect(validateSetting("reading.paneMarkReadAfter", v)).toEqual({ ok: true, value: v });
    for (const v of [3, -1, 1.5, "2", undefined]) expect(validateSetting("reading.paneMarkReadAfter", v).ok).toBe(false);
  });

  it("rows: General › Reading pane (next to Collapse sidebar), Reading › In the reading pane", () => {
    expect(rowDef("general.readingPane")).toMatchObject({ section: "general", keys: ["layout.readingPane", "layout.paneListWidth"] });
    expect(rowDef("reading.paneMarkRead")).toMatchObject({ section: "reading", parent: "reading.markRead", keys: ["reading.paneMarkReadAfter"] });
  });
});

describe("reading pane: keys", () => {
  it("⌘⇧\\ toggles the reading pane; nothing else has it; its title follows the setting", () => {
    expect(keymap.keysFor("layout.toggleReadingPane")).toEqual(["mod+shift+backslash"]);
    expect(keymap.commandsFor("mod+shift+backslash")).toEqual(["layout.toggleReadingPane"]);
    const title = () => keymap.commands().find((c) => c.id === "layout.toggleReadingPane")?.title;
    expect(title()).toBe("Turn reading pane on");
    keymap.retitle("layout.toggleReadingPane", "Turn reading pane off");
    expect(title()).toBe("Turn reading pane off");
    keymap.retitle("layout.toggleReadingPane", "Turn reading pane on");
  });

  it("O is thread.open's third key, tried before message toggle; ⌘B is the sidebar's first key", () => {
    expect(M1_COMMANDS.find((c) => c.id === "thread.open")?.keys).toEqual(["enter", "space", "o"]);
    expect(keymap.commandsFor("o")).toEqual(["thread.open", "thread.toggleMessage"]);
    expect(keymap.keysFor("layout.toggleSidebar")[0]).toBe("mod+b");
  });

  it("currentRepeat says whether the key running a handler is an auto-repeat", () => {
    const seen: boolean[] = [];
    const off = keymap.on("nav.down", () => void seen.push(keymap.currentRepeat));
    try {
      keymap.handle({ key: "j" });
      keymap.handle({ key: "j", repeat: true });
    } finally {
      off();
    }
    expect(seen).toEqual([false, true]);
    expect(keymap.currentRepeat).toBe(false);
  });
});
