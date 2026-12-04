import { describe, expect, it } from "vitest";
import { expandedAfterUpdate, moveTarget, resolveCurrent, revealPlan, threadItems, toggleAllPlan, type MsgRect } from "./messageNav";

const ids = ["m0", "m1", "m2", "m3", "m4", "m5", "m6"];
const msgs = ids.map((id) => ({ id }));
const latestOnly = new Set(["m6"]);

describe("threadItems: the 'N earlier messages' divider", () => {
  it("a 7-message thread with only the latest open: first, a divider for 5, the latest", () => {
    const items = threadItems(msgs, latestOnly, false);
    expect(items.map((it) => (it.kind === "msg" ? it.m.id : `more:${it.count}`))).toEqual(["m0", "more:5", "m6"]);
    const more = items[1];
    expect(more.kind === "more" && more.ids).toEqual(["m1", "m2", "m3", "m4", "m5"]);
  });
  it("kept messages (the latest, the current one) stay drawn when collapsed", () => {
    const none = new Set<string>();
    const items = threadItems(msgs, none, false, new Set(["m6", "m3"]));
    expect(items.map((it) => (it.kind === "msg" ? it.m.id : `more:${it.count}`))).toEqual(["m0", "more:2", "m3", "m4", "m5", "m6"]);
  });
  it("short runs (under 3) and showAll draw every message", () => {
    expect(threadItems(msgs, new Set(["m2", "m5", "m6"]), false).every((it) => it.kind === "msg")).toBe(true);
    expect(threadItems(msgs, latestOnly, true)).toHaveLength(7);
  });
});

describe("resolveCurrent", () => {
  // Header boxes in pane coordinates; the pane is 0..600.
  const pane = { top: 0, bottom: 600 };
  const rects: MsgRect[] = [
    { id: "m0", top: 100, bottom: 150 },
    { id: "m6", top: 190, bottom: 900 },
  ];
  it("defaults to the latest message on a conversation still at its top", () => {
    expect(resolveCurrent({ current: null, rects, pane, atTop: true, latestId: "m6" })).toBe("m6");
  });
  it("at the top with the latest out of view: the message at the top of the pane", () => {
    const long: MsgRect[] = [
      { id: "m0", top: 100, bottom: 2000 },
      { id: "m6", top: 2000, bottom: 2400 },
    ];
    expect(resolveCurrent({ current: null, rects: long, pane, atTop: true, latestId: "m6" })).toBe("m0");
  });
  it("keeps the current message while any of it is on screen", () => {
    expect(resolveCurrent({ current: "m0", rects, pane, atTop: true, latestId: "m6" })).toBe("m0");
  });
  it("scrolled away from the current one: the message holding the top of the pane", () => {
    const scrolled: MsgRect[] = [
      { id: "m0", top: -900, bottom: -850 },
      { id: "m3", top: -850, bottom: 300 },
      { id: "m6", top: 300, bottom: 900 },
    ];
    expect(resolveCurrent({ current: "m0", rects: scrolled, pane, atTop: false, latestId: "m6" })).toBe("m3");
  });
  it("a header just below the top edge counts; nothing drawn: current, else latest", () => {
    const gap: MsgRect[] = [
      { id: "m0", top: -300, bottom: -10 },
      { id: "m6", top: 40, bottom: 900 },
    ];
    expect(resolveCurrent({ current: null, rects: gap, pane, atTop: false, latestId: "m6" })).toBe("m6");
    expect(resolveCurrent({ current: null, rects: [], pane, atTop: true, latestId: "m6" })).toBe("m6");
    expect(resolveCurrent({ current: "m2", rects: [], pane, atTop: true, latestId: "m6" })).toBe("m2");
  });
  it("at the top with several messages open (unread replies): the first open one on screen, and 'next' from it is the second", () => {
    const open = new Set(["m4", "m5", "m6"]);
    const r: MsgRect[] = [
      { id: "m0", top: 100, bottom: 140 },
      { id: "m4", top: 150, bottom: 300 },
      { id: "m5", top: 300, bottom: 450 },
      { id: "m6", top: 450, bottom: 590 },
    ];
    const from = resolveCurrent({ current: null, rects: r, pane, atTop: true, latestId: "m6", expanded: open });
    expect(from).toBe("m4");
    expect(moveTarget(ids, from, "next")).toBe("m5");
  });
  it("at the top with only the latest open: the latest", () => {
    expect(resolveCurrent({ current: null, rects, pane, atTop: true, latestId: "m6", expanded: latestOnly })).toBe("m6");
  });
});

describe("moveTarget", () => {
  it("next / previous, and nothing at the ends (no wrap)", () => {
    expect(moveTarget(ids, "m3", "next")).toBe("m4");
    expect(moveTarget(ids, "m3", "prev")).toBe("m2");
    expect(moveTarget(ids, "m6", "next")).toBeNull();
    expect(moveTarget(ids, "m0", "prev")).toBeNull();
  });
  it("first / latest; an unknown current starts from the matching end", () => {
    expect(moveTarget(ids, "m3", "first")).toBe("m0");
    expect(moveTarget(ids, "m3", "last")).toBe("m6");
    expect(moveTarget(ids, "gone", "next")).toBe("m0");
    expect(moveTarget(ids, null, "prev")).toBe("m6");
    expect(moveTarget([], "m0", "first")).toBeNull();
  });
});

describe("revealPlan", () => {
  const items = threadItems(msgs, latestOnly, false);
  it("from the latest up into the divider: opens it and expands the message landed on", () => {
    expect(moveTarget(ids, "m6", "prev")).toBe("m5");
    expect(revealPlan("m5", latestOnly, items)).toEqual({ showAll: true, expand: true });
  });
  it("from the first down into the divider: opens it and lands on the first hidden message", () => {
    const m0open = new Set(["m0", "m6"]);
    const after = threadItems(msgs, m0open, false); // m0, m1 (run's first), divider m2…m5, m6
    expect(moveTarget(ids, "m0", "next")).toBe("m1");
    expect(revealPlan("m1", m0open, after)).toEqual({ showAll: true, expand: true });
  });
  it("a step onto the run's first message (just above the divider) opens the divider; a jump (⌘↑) only expands", () => {
    expect(revealPlan("m0", latestOnly, items)).toEqual({ showAll: true, expand: true });
    expect(revealPlan("m0", latestOnly, items, false)).toEqual({ showAll: false, expand: true });
    expect(revealPlan("m6", latestOnly, items)).toEqual({ showAll: false, expand: false });
  });
  it("short run (no divider): a step only expands", () => {
    const short = threadItems(msgs, new Set(["m2", "m5", "m6"]), false);
    expect(revealPlan("m3", new Set(["m2", "m5", "m6"]), short)).toEqual({ showAll: false, expand: true });
  });
});

describe("toggleAllPlan", () => {
  it("anything collapsed: everything opens; all open: back to the opening layout", () => {
    const all = toggleAllPlan(ids, latestOnly, latestOnly);
    expect(all.showAll).toBe(true);
    expect([...all.expanded].sort()).toEqual(ids);
    const back = toggleAllPlan(ids, all.expanded, latestOnly);
    expect(back).toEqual({ expanded: latestOnly, showAll: false });
  });
});

describe("expandedAfterUpdate (a live update of the open conversation)", () => {
  const read = ids.map((id) => ({ id, unread: false }));
  it("keeps what O collapsed, the latest included, and an all-collapsed conversation", () => {
    const collapsed = new Set<string>();
    expect(expandedAfterUpdate(read, collapsed, read)).toBe(collapsed);
    const some = new Set(["m3"]);
    // m4 still flagged unread (the mark-read not landed yet) but already known: stays as the owner left it.
    const withUnread = read.map((m) => (m.id === "m4" ? { ...m, unread: true } : m));
    expect(expandedAfterUpdate(withUnread, some, withUnread)).toBe(some);
  });
  it("opens a newly arrived unread message, and a new latest", () => {
    const next = [...read, { id: "m7", unread: true }, { id: "m8", unread: false }];
    expect([...expandedAfterUpdate(read, new Set(), next)].sort()).toEqual(["m7", "m8"]);
  });
});
