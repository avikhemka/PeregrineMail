import { describe, expect, it, vi } from "vitest";
import { presets } from "../../lib/when";
import { parseWhen } from "../../lib/when";
import { dueBucket, dueLabel, followUpText, nextFollowUp, nextSnoozed, pickerChoice, snoozedText, sortSnoozes, toUnix, whenPickerKey } from "./model";
import { SnoozeStore } from "./store";
import { installWorkflowMock, type MockThreadLike } from "./mockWorkflow";

// Tue 1 Dec 2026, 10:00 local
const NOW = new Date(2026, 11, 1, 10, 0, 0);

describe("When picker keys: the caret is in the field, so digits type", () => {
  it("plain digits are the field's (null): typing 2w never picks preset 2", () => {
    for (const key of ["1", "2", "3", "9", "w", "d", " "]) expect(whenPickerKey({ key, code: key === " " ? "Space" : `Digit${key}` })).toBeNull();
    expect(whenPickerKey({ key: "2", code: "Digit2", shiftKey: false, altKey: false, ctrlKey: false, metaKey: false })).toBeNull();
  });
  it("⌘1–⌘9 pick preset N (by key or physical position)", () => {
    expect(whenPickerKey({ key: "1", code: "Digit1", metaKey: true })).toEqual({ kind: "preset", index: 0 });
    expect(whenPickerKey({ key: "2", code: "Digit2", metaKey: true })).toEqual({ kind: "preset", index: 1 });
    expect(whenPickerKey({ key: "é", code: "Digit3", metaKey: true })).toEqual({ kind: "preset", index: 2 });
    expect(whenPickerKey({ key: "3", metaKey: true })).toEqual({ kind: "preset", index: 2 });
  });
  it("⌘ with other modifiers, ⌃digit, ⌥digit and ⌘0 are not presets", () => {
    expect(whenPickerKey({ key: "2", code: "Digit2", metaKey: true, shiftKey: true })).toBeNull();
    expect(whenPickerKey({ key: "2", code: "Digit2", ctrlKey: true })).toBeNull();
    expect(whenPickerKey({ key: "™", code: "Digit2", altKey: true })).toBeNull();
    expect(whenPickerKey({ key: "0", code: "Digit0", metaKey: true })).toBeNull();
    expect(whenPickerKey({ key: "a", code: "KeyA", metaKey: true })).toBeNull(); // ⌘A selects the field's text
  });
  it("↑/↓ (⌃P/⌃N) move, ↵ applies, Esc closes", () => {
    expect(whenPickerKey({ key: "ArrowDown" })).toEqual({ kind: "move", dir: 1 });
    expect(whenPickerKey({ key: "n", ctrlKey: true })).toEqual({ kind: "move", dir: 1 });
    expect(whenPickerKey({ key: "ArrowUp" })).toEqual({ kind: "move", dir: -1 });
    expect(whenPickerKey({ key: "p", ctrlKey: true })).toEqual({ kind: "move", dir: -1 });
    expect(whenPickerKey({ key: "Enter" })).toEqual({ kind: "enter" });
    expect(whenPickerKey({ key: "Escape" })).toEqual({ kind: "close" });
  });
  it("while an input method is composing, every key is the field's (arrows pick candidates, ↵ commits, Esc cancels)", () => {
    for (const key of ["ArrowDown", "ArrowUp", "Enter", "Escape"]) {
      expect(whenPickerKey({ key, isComposing: true })).toBeNull();
      expect(whenPickerKey({ key, keyCode: 229 })).toBeNull(); // WebKit's committing Enter
    }
    expect(whenPickerKey({ key: "n", ctrlKey: true, isComposing: true })).toBeNull();
    expect(whenPickerKey({ key: "Enter", isComposing: false, keyCode: 13 })).toEqual({ kind: "enter" });
  });
  it("typing 2, then w: \"2\" alone is not a time (↵ does nothing), \"2w\" is two weeks on", () => {
    const list = presets(NOW);
    expect(pickerChoice("2", parseWhen("2", NOW), list, 0)).toBeNull();
    const two = pickerChoice("2w", parseWhen("2w", NOW), list, 0);
    expect(two?.at.getTime()).toBe(new Date(2026, 11, 15, 10, 0).getTime());
  });
});

describe("picker choice (SNZ-1 / SND-2)", () => {
  const list = presets(NOW);
  it("Enter with no text applies the highlighted preset", () => {
    expect(pickerChoice("", null, list, 1)?.at.getTime()).toBe(list[1].at.getTime());
    expect(pickerChoice("  ", null, list, 99)?.at.getTime()).toBe(list[0].at.getTime());
  });
  it("Enter with text applies the parsed time, or nothing when it doesn't parse", () => {
    const parsed = { at: new Date(2026, 11, 7, 9), label: "Mon 9:00 AM" };
    expect(pickerChoice("mon 9am", parsed, list, 0)).toBe(parsed);
    expect(pickerChoice("blah", null, list, 0)).toBeNull();
  });
  it("toUnix drops milliseconds", () => {
    expect(toUnix(new Date(1_700_000_000_999))).toBe(1_700_000_000);
  });
});

describe("snoozed view model (SNZ-6)", () => {
  const at = (d: number, h: number) => Math.floor(new Date(2026, 11, d, h).getTime() / 1000);
  it("labels and buckets due times", () => {
    expect(dueLabel(at(1, 15), NOW)).toBe("Today 3:00 PM");
    expect(dueLabel(at(1, 9), NOW)).toBe("Due now");
    expect(dueBucket(at(1, 15), NOW)).toBe("Today");
    expect(dueBucket(at(2, 8), NOW)).toBe("Tomorrow");
    expect(dueBucket(at(5, 8), NOW)).toBe("This week");
    expect(dueBucket(at(20, 8), NOW)).toBe("Later");
  });
  it("sorts soonest first, stable by thread", () => {
    const s = sortSnoozes([
      { id: "a", accountId: "x", threadId: "t2", until: 20 },
      { id: "b", accountId: "x", threadId: "t1", until: 20 },
      { id: "c", accountId: "x", threadId: "t3", until: 10 },
    ]);
    expect(s.map((x) => x.id)).toEqual(["c", "b", "a"]);
  });
  it("toast text", () => {
    expect(snoozedText(1, "Mon 9:00 AM")).toBe("Snoozed until Mon 9:00 AM");
    expect(snoozedText(3, "Mon 9:00 AM")).toBe("Snoozed 3 until Mon 9:00 AM");
  });
});

describe("follow-up (SNZ-5)", () => {
  it("cycles off → 1 → 2 → 3 → 5 → 7 → 14 → off", () => {
    const seen: (number | null)[] = [];
    let d: number | null = null;
    for (let i = 0; i < 8; i++) seen.push((d = nextFollowUp(d)));
    expect(seen).toEqual([1, 2, 3, 5, 7, 14, null, 1]);
    expect(nextFollowUp(null, -1)).toBe(14);
    expect(followUpText(3)).toBe("Remind me if no reply in 3 days");
    expect(followUpText(null)).toBe("No reminder");
  });
});

describe("SnoozeStore", () => {
  const mem = () => {
    const m = new Map<string, string>();
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
  };
  it("hides until unhidden or returned, and badges returns", () => {
    const st = new SnoozeStore(mem());
    const fn = vi.fn();
    st.subscribe(fn);
    st.hide(["a", "b"]);
    expect(st.isHidden("a")).toBe(true);
    expect(st.hiddenCount()).toBe(2);
    st.unhide(["a"]);
    expect(st.isHidden("a")).toBe(false);
    st.markReturned(["b"]);
    expect(st.isHidden("b")).toBe(false);
    expect(st.isReturned("b")).toBe(true);
    st.clearReturned("b");
    expect(st.isReturned("b")).toBe(false);
    expect(fn).toHaveBeenCalledTimes(4);
  });
  it("keeps the returned badge across a reload", () => {
    const storage = mem();
    new SnoozeStore(storage).markReturned(["t1"]);
    expect(new SnoozeStore(storage).isReturned("t1")).toBe(true);
  });
});

describe("workflow mock", () => {
  function setup() {
    const cmds = new Map<string, (a: Record<string, unknown>) => unknown>();
    const events: [string, unknown][] = [];
    const threads: MockThreadLike[] = [
      { row: { id: "t1", accountId: "a1", subject: "Hi", snippet: "", participants: [{ name: "Ana", email: "ana@larkhill.co" }], messageCount: 1, unread: true, starred: false, hasAttachments: false, lastMessageAt: 1 }, role: "inbox", kind: "personal", seed: 1, labels: [], senders: [{ name: "Ana", email: "ana@larkhill.co" }] },
      { row: { id: "t2", accountId: "a1", subject: "News", snippet: "", participants: [{ name: "N", email: "digest@news.example" }], messageCount: 1, unread: false, starred: false, hasAttachments: true, lastMessageAt: 2 }, role: "inbox", kind: "newsletter", seed: 9, labels: [], senders: [{ name: "N", email: "digest@news.example" }] },
    ];
    let splitOf: (t: MockThreadLike) => string = () => "other";
    let snoozed: (t: MockThreadLike) => boolean = () => false;
    const wf = installWorkflowMock({
      register: (c, h) => void cmds.set(c, h),
      emit: (e, p) => void events.push([e, p]),
      emitChanged: (e) => void events.push(["mail:changed", e]),
      threads: () => threads,
      byId: (id) => threads.find((t) => t.row.id === id),
      moveToTop: () => {},
      invalidate: () => {},
      accounts: () => [{ id: "a1", email: "me@northwind.dev" }],
      mailboxes: () => [],
      setSplitOf: (f) => void (splitOf = f),
      setSnoozed: (f) => void (snoozed = f),
      latency: async () => {},
      params: new URLSearchParams(),
    });
    const call = (c: string, a: Record<string, unknown> = {}) => Promise.resolve(cmds.get(c)!(a));
    return { call, events, threads, wf, splitOf: (t: MockThreadLike) => splitOf(t), snoozed: (t: MockThreadLike) => snoozed(t) };
  }

  it("snoozes, lists, and returns with snooze:returned", async () => {
    const m = setup();
    const until = Math.floor(Date.now() / 1000) + 3600;
    await m.call("snooze_set", { items: [{ accountId: "a1", threadId: "t1" }], until });
    expect(m.snoozed(m.threads[0])).toBe(true);
    expect(m.threads[0].role).not.toBe("inbox");
    const list = (await m.call("snoozes_list")) as { threadId: string; until: number; subject: string }[];
    expect(list).toEqual([expect.objectContaining({ threadId: "t1", until, subject: "Hi" })]);
    m.wf.wakeSnoozes();
    expect(m.threads[0].role).toBe("inbox");
    expect(m.events.find(([e]) => e === "snooze:returned")?.[1]).toMatchObject({ threadIds: ["t1"] });
  });

  it("refuses a past time", async () => {
    const m = setup();
    await expect(m.call("snooze_set", { items: [{ accountId: "a1", threadId: "t1" }], until: 10 })).rejects.toMatchObject({ code: "invalid" });
  });

  it("places threads in the first matching split and previews rules", async () => {
    const m = setup();
    expect(m.splitOf(m.threads[0])).toBe("spl-important");
    expect(m.splitOf(m.threads[1])).toBe("spl-news");
    const list = (await m.call("splits_list")) as { id: string; unread: number; total: number }[];
    expect(list.map((s) => s.id)).toEqual(["spl-important", "spl-team", "spl-news", "other"]);
    expect(list[0]).toMatchObject({ unread: 1, total: 1 });
    const p = (await m.call("split_preview", { rules: { hasAttachment: true } })) as { count: number };
    expect(p.count).toBe(1);
    await m.call("split_reorder", { ids: ["spl-team", "spl-important", "spl-news"] });
    // Ana is at an internal domain and Team now comes first.
    expect(m.splitOf(m.threads[0])).toBe("spl-team");
  });
});

describe("nextSnoozed: E / # in a conversation opened from Snoozed", () => {
  const order = ["a", "b", "c", "d"];
  it("opens the next snoozed conversation, in Snoozed's order", () => {
    expect(nextSnoozed(order, "a", new Set(["a"]))).toBe("b");
    expect(nextSnoozed(order, "b", new Set(["b"]))).toBe("c");
  });
  it("skips conversations removed with it", () => {
    expect(nextSnoozed(order, "a", new Set(["a", "b"]))).toBe("c");
  });
  it("the last one falls back to the previous; none left closes back to Snoozed", () => {
    expect(nextSnoozed(order, "d", new Set(["d"]))).toBe("c");
    expect(nextSnoozed(["a"], "a", new Set(["a"]))).toBeNull();
  });
  it("an id no longer in Snoozed opens nothing", () => {
    expect(nextSnoozed(order, "z", new Set(["z"]))).toBeNull();
  });
});
