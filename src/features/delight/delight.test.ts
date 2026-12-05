import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { copy, duration, reward, shortDay, zeroLine } from "./copy";
import { liveCount } from "./InboxChip";
import { monthName } from "../focus/routing";
import { Ledger } from "./ledger";
import { MessageSlot, Milestones, milestoneCrossed, paceGap, paceLine, SLOT_GAP_MS } from "./momentum";
import { handled, MODEL_ROWS, saved, SHORTCUT_WAIT, TIME_MODEL_V } from "./timeModel";
import { lastWeekRows } from "./Today";
import { zeroHeadline } from "./ZeroState";

const k = (kind: string, surface: string, via: string, n: number) => ({ kind, surface, via, n });

describe("time model (§7)", () => {
  it("credits each keyed event by the table, rounded down", () => {
    expect(TIME_MODEL_V).toBe(1);
    expect(saved([k("done", "focus", "key", 1)], "mouse")).toEqual({ secs: 3, clicks: 2 });
    expect(saved([k("trash", "list", "key", 1)], "mouse")).toEqual({ secs: 1, clicks: 1 });
    expect(saved([k("trash", "list", "key", 2)], "mouse")).toEqual({ secs: 3, clicks: 2 });
    expect(saved([k("snoozed", "focus", "key", 1)], "mouse")).toEqual({ secs: 4, clicks: 3 });
    expect(saved([k("snoozed", "thread", "key", 2)], "mouse")).toEqual({ secs: 5, clicks: 4 });
    expect(saved([k("replied", "thread", "key", 1)], "mouse")).toEqual({ secs: 2, clicks: 2 });
    expect(saved([k("skipped", "focus", "key", 2)], "mouse")).toEqual({ secs: 3, clicks: 2 });
    // J in the list earns nothing; mouse actions earn nothing; the bulk rest earns nothing.
    expect(saved([k("skipped", "list", "key", 9)], "mouse")).toEqual({ secs: 0, clicks: 0 });
    expect(saved([k("done", "focus", "click", 9)], "mouse")).toEqual({ secs: 0, clicks: 0 });
    expect(saved([k("done", "list", "bulk", 99)], "mouse")).toEqual({ secs: 0, clicks: 0 });
  });

  it("baselines: shortcuts count only the wait; none hides every figure", () => {
    const rows = [k("done", "focus", "key", 4), k("replied", "focus", "key", 2)];
    expect(saved(rows, "shortcuts")).toEqual({ secs: 4 * SHORTCUT_WAIT, clicks: 0 });
    expect(saved(rows, "none")).toBeNull();
  });

  it("the scale check: 2,051 Focus decisions ≈ 1 h 42 min and about 4,100 clicks", () => {
    const s = saved([k("done", "focus", "key", 2051)], "mouse")!;
    expect(duration(s.secs)).toBe("~1 h 42 min");
    expect(s.clicks).toBe(4102);
  });

  it("display: under a minute, minutes, hours; handled counts decisions however made", () => {
    expect(duration(59)).toBe("under a minute");
    expect(duration(119)).toBe("~1 min");
    expect(duration(3600)).toBe("~1 h");
    expect(handled([k("done", "list", "bulk", 10), k("done", "list", "key", 1), k("replied", "focus", "key", 3), k("skipped", "focus", "key", 4)])).toBe(11);
  });

  it("How we count renders the model's own rows", () => {
    expect(MODEL_ROWS.filter((r) => r.secs !== null).map((r) => r.secs)).toEqual([3, 1.5, 1, 2, 1.5, 0]);
    expect(MODEL_ROWS.map((r) => r.id)).toEqual(["focus", "list", "snooze", "reply", "skip", "mouse", "bulk", "writing"]);
  });
});

describe("ledger (§6)", () => {
  let l: Ledger;
  let sent: { day: string; counts: { kind: string; surface: string; via: string; n: number }[]; daily: unknown }[];
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-02T10:00:00"));
    l = new Ledger();
    sent = [];
    l.sink = (b) => void sent.push(b);
    l.enabled = () => true;
    l.now = () => new Date();
  });
  afterEach(() => vi.useRealTimers());

  it("counts in memory and flushes every 5 s, batched", () => {
    l.record("done", "focus", "key", ["a"]);
    l.record("done", "focus", "key", ["b"]);
    expect(l.handledToday()).toBe(2);
    expect(sent).toEqual([]);
    vi.advanceTimersByTime(5000);
    expect(sent).toEqual([{ day: "2026-12-02", counts: [{ kind: "done", surface: "focus", via: "key", n: 2 }], daily: { focusSessions: 0, focusMs: 0, caughtUp: false, zeros: 0 } }]);
  });

  it("knows what was decided (the chip's decrement); a seed reports what it added", () => {
    l.record("done", "focus", "key", ["a"]);
    l.record("replied", "focus", "key", ["b"]);
    expect(l.isDecided("a")).toBe(true);
    expect(l.isDecided("b")).toBe(false);
    l.reverse(["a"], ["done"]);
    expect(l.isDecided("a")).toBe(false);
    let added: Map<string, number> | null = null;
    l.onSeed = (m) => (added = m);
    l.seed({ today: "2026-12-02", counts: [{ day: "2026-12-02", kind: "done", surface: "focus", via: "key", n: 40 }] } as never);
    expect(added!.get("done|focus|key")).toBe(40);
  });

  it("flush settles when the write did (a summary read waits for it)", async () => {
    let done = false;
    l.sink = () => new Promise<void>((r) => setTimeout(() => ((done = true), r()), 10));
    l.record("done", "list", "key", ["a"]);
    const p = l.flush();
    expect(l.flushes).toBe(1);
    vi.advanceTimersByTime(10);
    await p;
    expect(done).toBe(true);
  });

  it("Z takes the credit back; a redo is never counted twice", () => {
    l.record("done", "list", "key", ["a"]);
    expect(l.record("done", "list", "key", ["a"])).toEqual([]);
    expect(l.reverse(["a"], ["done"])).toBe(true);
    expect(l.handledToday()).toBe(0);
    l.record("done", "list", "key", ["a"]);
    expect(l.handledToday()).toBe(1);
    l.flush();
    expect(sent[0].counts).toEqual([{ kind: "done", surface: "list", via: "key", n: 1 }]);
  });

  it("a bulk action counts every conversation and earns time once", () => {
    l.record("done", "list", "bulk", ["a", "b", "c"], 40);
    const rows = l.todayRows();
    expect(handled(rows)).toBe(40);
    expect(saved(rows, "mouse")).toEqual({ secs: 1, clicks: 1 });
  });

  it("a reply is counted only when recorded at the send (an undone send never is)", () => {
    // The shell records "replied" in the send's release hook; nothing before it.
    expect(l.todayRows()).toEqual([]);
    l.record("replied", "thread", "key", ["r"]);
    expect(saved(l.todayRows(), "mouse")).toEqual({ secs: 2, clicks: 2 });
  });

  it("level Off records nothing", () => {
    l.enabled = () => false;
    l.record("done", "focus", "key", ["a"]);
    l.addDaily({ focusSessions: 1 });
    l.flush();
    expect(l.handledToday()).toBe(0);
    expect(sent).toEqual([]);
  });

  it("a new local day starts from zero (the old day is flushed)", () => {
    l.record("done", "focus", "key", ["a"]);
    vi.setSystemTime(new Date("2026-12-03T00:00:01"));
    l.record("done", "focus", "key", ["b"]);
    expect(sent[0].day).toBe("2026-12-02");
    expect(l.handledToday()).toBe(1);
    expect(l.day).toBe("2026-12-03");
  });
});

describe("pace (§8.5)", () => {
  it("median gap of the last 20 decisions, gaps over 2 min removed", () => {
    const t = [0, 5000, 10_000, 15_000, 500_000, 506_000];
    expect(paceGap(t)).toBe(5000);
  });
  it("hidden under 10 decisions, 2 active minutes or after 2 idle minutes", () => {
    const times = Array.from({ length: 12 }, (_, i) => i * 12_000);
    const last = times[times.length - 1];
    expect(paceLine({ decisions: 9, activeMs: 200_000, times, sectionLeft: 5, now: last })).toBeNull();
    expect(paceLine({ decisions: 12, activeMs: 60_000, times, sectionLeft: 5, now: last })).toBeNull();
    expect(paceLine({ decisions: 12, activeMs: 200_000, times, sectionLeft: 5, now: last + 130_000 })).toBeNull();
    expect(paceLine({ decisions: 12, activeMs: 200_000, times, sectionLeft: 5, now: last })).toEqual({ kind: "clear", mins: 1 });
    expect(paceLine({ decisions: 12, activeMs: 200_000, times, sectionLeft: 900, now: last })).toEqual({ kind: "hour", perHour: 300 });
  });
});

describe("message slot (§8.4)", () => {
  let m: MessageSlot;
  let now = 0;
  beforeEach(() => {
    vi.useFakeTimers();
    m = new MessageSlot();
    now = 1_000_000;
    m.now = () => now;
    m.enabled = () => true;
    m.day = () => "d1";
  });
  afterEach(() => vi.useRealTimers());

  it("one at a time; section lines always show; other facts at most one per 20 s, dropped not queued", () => {
    expect(m.offer({ text: "Inbox under 1,900.", pri: 3 })).toBe(true);
    now += 1000;
    expect(m.offer({ text: "100 decided today.", pri: 3 })).toBe(false);
    expect(m.offer({ text: "Nobody is waiting on you.", pri: 1, section: true })).toBe(true);
    expect(m.current?.text).toBe("Nobody is waiting on you.");
    now += SLOT_GAP_MS;
    vi.advanceTimersByTime(3000);
    expect(m.current).toBeNull();
    expect(m.offer({ text: "All 12 from GitHub decided.", pri: 4 })).toBe(true);
  });

  it("Z retracts the line it triggered; a threshold fires once a day", () => {
    m.offer({ text: "August: cleared. 214 conversations.", pri: 2, section: true, ids: ["x"] });
    m.retract(["y"]);
    expect(m.current).not.toBeNull();
    m.retract(["x"]);
    expect(m.current).toBeNull();
    expect(m.offer({ text: copy.decidedToday(100), pri: 3, once: "day:100" })).toBe(true);
    now += SLOT_GAP_MS * 2;
    expect(m.offer({ text: copy.decidedToday(100), pri: 3, once: "day:100" })).toBe(false);
    vi.advanceTimersByTime(3000);
    m.day = () => "d2";
    expect(m.offer({ text: copy.decidedToday(100), pri: 3, once: "day:100" })).toBe(true);
  });

  it("is silent below level full", () => {
    m.enabled = () => false;
    expect(m.offer({ text: "x", pri: 1, section: true })).toBe(false);
  });
});

describe("milestones (§10)", () => {
  it("multiples of 100, of 500 at 2,000 or more; the lowest crossed", () => {
    expect(milestoneCrossed(2001, 1999)).toBe(2000);
    expect(milestoneCrossed(2600, 1850)).toBe(1900);
    expect(milestoneCrossed(2450, 2150)).toBeNull();
    expect(milestoneCrossed(2550, 2450)).toBe(2500);
    expect(milestoneCrossed(101, 99)).toBe(100);
    expect(milestoneCrossed(99, 101)).toBeNull();
  });

  it("only when the day opened at 200 or more, once per threshold a day, one per 10 min, never while composing", () => {
    const ms = new Milestones();
    const o = (t: number, now: number, extra: Partial<{ userAction: boolean; composing: boolean; day: string }> = {}) => ms.observe(t, { day: "d", now, userAction: true, composing: false, ...extra });
    expect(o(2001, 0)).toBeNull();
    expect(o(1999, 1)).toBe(2000);
    expect(o(2001, 2)).toBeNull();
    expect(o(1999, 3)).toBeNull();
    expect(o(1899, 4)).toBeNull(); // within 10 minutes
    expect(o(1799, 700_000, { composing: true })).toBeNull();
    expect(o(1699, 1_400_000)).toBe(1700);
    const small = new Milestones();
    small.observe(150, { day: "d", now: 0, userAction: true, composing: false });
    expect(small.observe(99, { day: "d", now: 1, userAction: true, composing: false })).toBeNull();
  });
});

describe("copy (§13)", () => {
  it("zero states by hour, never random", () => {
    expect(zeroLine(9)).toBe("Inbox zero. The rest of the morning is yours.");
    expect(zeroLine(13)).toBe("Inbox zero. The afternoon is yours.");
    expect(zeroLine(19)).toBe("Inbox zero. That’s the day handled.");
    expect(zeroHeadline("split", "Team", 9)).toBe("Team: clear.");
    expect(zeroHeadline("pile", undefined, 9)).toBe("Nothing left to think about.");
  });

  it("states, never praises; no exclamation marks", () => {
    const all = [copy.nobodyWaiting, copy.monthCleared("August", 214), copy.caughtUp, copy.inboxZero, copy.boughtBack(180), copy.clicksSaved(62), copy.milestone(1900, "3 Sep"), copy.projection(25, "2 weeks"), copy.backlogGone(2051, "2 Dec", "~1 h 42 min", 4102)];
    for (const s of all) expect(s).not.toMatch(/!|Great|Awesome|Good stretch/);
    expect(copy.monthCleared("August", 214)).toBe("August: cleared. 214 conversations.");
    expect(copy.milestone(1900, null)).toBe("Inbox under 1,900. Lowest since you started using Peregrine.");
    expect(copy.backlogGone(2051, "2 Dec", "~1 h 42 min", 4102)).toBe("Backlog gone. 2,051 conversations since 2 Dec, one decision at a time. ~1 h 42 min and 4,102 clicks you didn’t spend.");
    expect(shortDay("2026-09-03")).toBe("3 Sep");
  });

  it("grammar: one conversation, one person, a month of another year", () => {
    expect(copy.monthCleared("October", 1)).toBe("October: cleared. 1 conversation.");
    expect(copy.needYou(1)).toBe("1 needs you");
    expect(copy.needYou(12)).toBe("12 need you");
    expect(copy.peopleAnswered(1)).toBe("1 person no longer waiting on you");
    expect(monthName("m:2025-08", 2026)).toBe("August 2025");
    expect(monthName("m:2026-08", 2026)).toBe("August");
  });

  it("the reward leads with what is large (§7): time from a minute up, else clicks; no '0 min'", () => {
    expect(reward({ secs: 42, clicks: 28 })).toBe("28 clicks you didn’t make");
    expect(reward({ secs: 180, clicks: 120 })).toBe("~3 min bought back");
    expect(reward({ secs: 7, clicks: 0 })).toBeNull();
    expect(reward(null)).toBeNull();
    expect(copy.counter(14, 0)).toBe("14 cleared");
    expect(copy.counter(47, 12)).toBe("47 cleared · 12 min");
    expect(copy.escToast(9, "18 clicks you didn’t make", 16, 7)).toBe("9 decided · 18 clicks you didn’t make · 7 left");
    expect(copy.escToast(9, null, 16, 7)).toBe("9 decided · 16 → 7 left");
  });

  it("the inbox chip takes the user's own decisions off before the engine confirms", () => {
    const decided = new Set(["a"]);
    expect(liveCount(3, ["a", "b", "c"], (id) => decided.has(id))).toBe(2);
    expect(liveCount(1, ["a"], (id) => decided.has(id))).toBe(0);
  });
});

describe("Today line (§11.1)", () => {
  it("reads last week's count only while this week has no decision and last week had 20 or more", () => {
    const rows = [{ day: "2026-11-25", kind: "done", surface: "focus", via: "key", n: 25 }];
    expect(lastWeekRows(rows, "2026-11-30", 1)?.length).toBe(1); // Monday: a new week
    expect(lastWeekRows([...rows, { day: "2026-11-30", kind: "done", surface: "list", via: "key", n: 1 }], "2026-11-30", 1)).toBeNull();
    expect(lastWeekRows([{ ...rows[0], n: 19 }], "2026-11-30", 1)).toBeNull();
  });
});

describe("motion (§12)", () => {
  it("reduced motion or a level below full sets data-delight-motion=off", async () => {
    const { applyMotion } = await import("./momentum");
    const mq = { matches: true, addEventListener: () => undefined };
    const root = { dataset: {} as Record<string, string> };
    vi.stubGlobal("document", { documentElement: root });
    vi.stubGlobal("matchMedia", () => mq);
    applyMotion();
    expect(root.dataset.delightMotion).toBe("off");
    mq.matches = false;
    applyMotion();
    expect(root.dataset.delightMotion).toBe("on");
    vi.unstubAllGlobals();
  });
});
