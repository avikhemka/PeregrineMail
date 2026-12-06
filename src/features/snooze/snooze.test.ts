import { describe, expect, it, vi } from "vitest";
import { presets } from "../../lib/when";
import { parseWhen } from "../../lib/when";
import { dueBucket, dueLabel, nextSnoozed, pickerChoice, reminderDueTip, reminderRemovedText, reminderSetText, remindPickerKey, remindTitle, toUnix, whenPickerKey } from "./model";
import { RemindStore } from "./remindStore";
import type { ReminderItem } from "./api";
import { agoText, autoRemind, isRelativeInput, MAX_REMIND_SECS, noReplyText, remindChipText, remindConflictReason, remindConflicts, remindDue, remindFrom, remindFromDraft, remindOptions, remindToastText, remindValidator } from "./remind";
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
  it("typing 2, then w: \"2\" alone is a bare hour (14:00, 0.2.11), \"2w\" is two weeks on", () => {
    const list = presets(NOW);
    expect(pickerChoice("2", parseWhen("2", NOW), list, 0)?.at.getHours()).toBe(14);
    expect(pickerChoice("2x", parseWhen("2x", NOW), list, 0)).toBeNull();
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
    const parsed = { at: new Date(2026, 11, 7, 9), label: "Mon 9:00 AM", home: "", flags: [], preview: "" };
    expect(pickerChoice("mon 9am", parsed, list, 0)).toEqual({ at: parsed.at, label: parsed.label });
    expect(pickerChoice("blah", null, list, 0)).toBeNull();
    expect(pickerChoice("blah", { error: "unknown word" }, list, 0)).toBeNull();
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
  it("Remind me copy (docs/remind-me.md §7)", () => {
    expect(remindTitle(1)).toBe("Remind me");
    expect(remindTitle(3)).toBe("Remind me about 3 conversations");
    expect(remindTitle(1200)).toBe("Remind me about 1,200 conversations");
    expect(remindTitle(1, true)).toBe("Change reminder");
    expect(reminderSetText(1, "Tue 8 Dec, 09:00", true)).toBe("Reminder Tue 8 Dec, 09:00 · if no reply");
    expect(reminderSetText(3, "Tue 8 Dec, 09:00", false)).toBe("3 reminders Tue 8 Dec, 09:00 · regardless");
    expect(reminderSetText(1, "Tue 8 Dec, 09:00", true, true)).toBe("Reminder Tue 8 Dec, 09:00 · off your Think later pile");
    expect(reminderRemovedText(1)).toBe("Reminder removed");
    expect(reminderRemovedText(3)).toBe("3 reminders removed");
    expect(reminderRemovedText(1, true)).toBe("Reminder removed · back in your Inbox");
    expect(reminderDueTip("Tue 8 Dec, 09:00", true)).toBe("Back in your Inbox Tue 8 Dec, 09:00, unless someone writes first");
    expect(reminderDueTip("Tue 8 Dec, 09:00", false)).toBe("Back in your Inbox Tue 8 Dec, 09:00, even if someone writes first");
  });
});

describe("Remind me picker keys (docs/remind-me.md §3)", () => {
  const toggles = ["mod+shift+h", "mod+alt+r"];
  it("Tab switches the mode, ⇧Tab goes to the options row", () => {
    expect(remindPickerKey({ key: "Tab" }, "tab", toggles)).toBe("toggle");
    expect(remindPickerKey({ key: "Tab", shiftKey: true }, "shift+tab", toggles)).toBe("options");
  });
  it("⌘⇧H and ⌥⌘R (composer.remind's keys) switch it too; other keys are the field's", () => {
    expect(remindPickerKey({ key: "h", metaKey: true, shiftKey: true }, "mod+shift+h", toggles)).toBe("toggle");
    expect(remindPickerKey({ key: "r", metaKey: true, altKey: true }, "mod+alt+r", toggles)).toBe("toggle");
    expect(remindPickerKey({ key: "h" }, "h", toggles)).toBeNull();
    expect(remindPickerKey({ key: "Tab", metaKey: true }, "mod+tab", toggles)).toBeNull();
  });
  it("nothing during an IME composition (Tab may pick a candidate)", () => {
    expect(remindPickerKey({ key: "Tab", isComposing: true }, "tab", toggles)).toBeNull();
    expect(remindPickerKey({ key: "Process", keyCode: 229 }, null, toggles)).toBeNull();
  });
});

describe("RemindStore: one row per conversation", () => {
  const r = (threadId: string, due: number, kind: "away" | "watch" = "away"): ReminderItem => ({ kind, id: `${kind}-${threadId}-${due}`, accountId: "a", threadId, due, ifNoReply: true, createdAt: 0 });
  const fake = (rows: ReminderItem[]) => ({ remindersList: async () => rows, onSnoozeChanged: async () => () => {}, onSnoozeReturned: async () => () => {} });
  it("keeps the sooner of two for one thread, soonest first", async () => {
    const st = new RemindStore(fake([r("t2", 20), r("t1", 30, "away"), r("t1", 10, "watch"), r("t3", 5)]) as never);
    await st.refresh();
    expect(st.list().map((x) => `${x.threadId}:${x.due}`)).toEqual(["t3:5", "t1:10", "t2:20"]);
    expect(st.get("t1")?.kind).toBe("watch");
  });
  it("an optimistic change wins over a list asked for before it", async () => {
    let release!: (v: ReminderItem[]) => void;
    const st = new RemindStore({ remindersList: () => new Promise<ReminderItem[]>((res) => (release = res)), onSnoozeChanged: async () => () => {}, onSnoozeReturned: async () => () => {} } as never);
    const p = st.refresh();
    st.put(r("t9", 99));
    release([]);
    await p;
    expect(st.get("t9")?.due).toBe(99);
  });
});

describe("Remind (SNZ-5, 0.2.11)", () => {
  const sec = (d: Date) => Math.floor(d.getTime() / 1000);
  it("durations count from the send; anything else keeps its time", () => {
    for (const t of ["2d", "1w", "in 3 days", "3d", "an hour", "1h30m", "2 weeks from now"]) expect(isRelativeInput(t), t).toBe(true);
    for (const t of ["tom", "mon 9am", "2d3pm", "2d morn", "dec 24", "later"]) expect(isRelativeInput(t), t).toBe(false);
    const p = parseWhen("2d", NOW);
    if (!("at" in p)) throw new Error(p.error);
    const r = remindFrom("2d", p, NOW, true);
    expect(r.afterSendSecs).toBe(2 * 86400);
    expect(remindDue(r, 1000)).toBe(1000 + 2 * 86400);
    expect(remindOptions(r)).toEqual({ afterSendSecs: 2 * 86400, ifNoReply: true });
    const q = parseWhen("mon 9am", NOW);
    if (!("at" in q)) throw new Error(q.error);
    const a = remindFrom("mon 9am", q, NOW, false);
    expect(a.at).toBe(sec(new Date(2026, 11, 7, 9)));
    expect(remindOptions(a)).toEqual({ at: a.at, ifNoReply: false });
  });
  it("an absolute reminder not after the send time conflicts", () => {
    const r = { at: 2000, ifNoReply: true };
    expect(remindConflicts(r, 1000)).toBe(false);
    expect(remindConflicts(r, 2000)).toBe(true);
    expect(remindConflicts({ afterSendSecs: 60, ifNoReply: true }, 99999)).toBe(false);
  });
  it("the year limit is the backend's, checked before the composer closes (review fix)", () => {
    expect(remindConflictReason({ at: 1000 + MAX_REMIND_SECS + 60, ifNoReply: true }, 1000)).toMatch(/more than a year/);
    expect(remindConflictReason({ afterSendSecs: MAX_REMIND_SECS + 1, ifNoReply: true }, 1000)).toMatch(/more than a year/);
    expect(remindConflictReason({ at: 1000 + MAX_REMIND_SECS, ifNoReply: true }, 1000)).toBeNull();
  });
  it("the Remind picker refuses a time before the send or over a year out (review fix)", () => {
    const send = sec(new Date(2026, 11, 11, 9, 0));
    const v = remindValidator(send);
    const ok = (s: string, base = NOW) => {
      const r = parseWhen(s, base);
      if (!("at" in r)) throw new Error(r.error);
      return r;
    };
    expect(v(ok("10 dec"))).toMatch(/^before it sends/);
    expect(v(ok("12 dec"))).toBeNull();
    expect(v(ok("12 dec 2028"))).toBe("reminders go up to a year after it sends");
    expect(remindValidator()(ok("1 jan 2028"))).toBe("reminders go up to a year ahead");
    expect(remindValidator()(ok("tom"))).toBeNull();
  });
  it("comes back from a reopened draft (R14), old followUpDays too", () => {
    expect(remindFromDraft({ remind: { afterSendSecs: 60, ifNoReply: false } })).toEqual({ at: undefined, afterSendSecs: 60, ifNoReply: false });
    expect(remindFromDraft({ followUpDays: 3 })).toEqual({ afterSendSecs: 3 * 86400, ifNoReply: true });
    expect(remindFromDraft(undefined)).toBeNull();
  });
  it("texts", () => {
    const send = sec(new Date(2026, 11, 4, 15, 30));
    const r = { afterSendSecs: 3 * 86400 - 6.5 * 3600, ifNoReply: true };
    expect(remindChipText(r, send, NOW)).toBe("Mon 7 Dec, 09:00 · if no reply");
    expect(remindToastText(r, send, NOW)).toBe("Reminder Mon 7 Dec, 09:00 if no reply.");
    expect(agoText(sec(new Date(2026, 10, 28, 12)), NOW)).toBe("3 days ago");
    expect(noReplyText(sec(new Date(2026, 10, 28, 12)), false, NOW)).toBe("No reply · sent 3 days ago");
    expect(noReplyText(undefined, true, NOW)).toBe("No reply · couldn’t check for replies");
  });
  it("default reminders: only to someone outside my domains; weekend dues move to Monday", () => {
    const o = { auto: "external" as const, days: 3, weekdaysOnly: true, ifNoReply: true };
    const fri = sec(new Date(2026, 11, 4, 10)); // +3 d = Monday
    const wed = sec(new Date(2026, 11, 2, 10)); // +3 d = Saturday → Monday
    const mine = ["me@acme.test"];
    expect(autoRemind(o, [{ name: null, email: "a@acme.test" }], [], mine, fri)).toBeNull();
    expect(autoRemind(o, [{ name: null, email: "a@inside.test" }], ["inside.test"], mine, fri)).toBeNull();
    expect(autoRemind({ ...o, auto: "off" }, [{ name: null, email: "x@ext.test" }], [], mine, fri)).toBeNull();
    expect(autoRemind(o, [{ name: null, email: "x@ext.test" }], [], mine, fri)?.afterSendSecs).toBe(3 * 86400);
    expect(autoRemind(o, [{ name: null, email: "x@ext.test" }], [], mine, wed)?.afterSendSecs).toBe(5 * 86400);
    expect(autoRemind({ ...o, weekdaysOnly: false }, [{ name: null, email: "x@ext.test" }], [], mine, wed)?.afterSendSecs).toBe(3 * 86400);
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

  it("remind_set: an inbox conversation goes away, the rest are watched; one per thread; restore", async () => {
    const m = setup();
    m.threads[1].role = "archive";
    const due = Math.floor(Date.now() / 1000) + 3600;
    const r = (await m.call("remind_set", { items: [{ accountId: "a1", threadId: "t1" }, { accountId: "a1", threadId: "t2" }], due, ifNoReply: true })) as { reminders: ReminderItem[]; replaced: ReminderItem[] };
    expect(r.reminders.map((x) => x.kind)).toEqual(["away", "watch"]);
    expect(m.threads[0].role).not.toBe("inbox");
    expect(m.threads[1].role).toBe("archive");
    // Again on the away one: in place, replaced = how it was.
    const again = (await m.call("remind_set", { items: [{ accountId: "a1", threadId: "t1" }], due: due + 60, ifNoReply: false })) as { reminders: ReminderItem[]; replaced: ReminderItem[] };
    expect(again.reminders[0]).toMatchObject({ kind: "away", id: r.reminders[0].id, due: due + 60, ifNoReply: false });
    expect(again.replaced[0]).toMatchObject({ due, ifNoReply: true });
    await m.call("remind_restore", { threadIds: ["t1"], previous: again.replaced });
    const list = (await m.call("reminders_list")) as ReminderItem[];
    expect(list.map((x) => `${x.threadId}:${x.kind}:${x.due}`)).toEqual([`t1:away:${due}`, `t2:watch:${due}`]);
    // Remove: the away one is back in the inbox.
    const gone = (await m.call("remind_cancel", { threadIds: ["t1", "t2"] })) as ReminderItem[];
    expect(gone).toHaveLength(2);
    expect(m.threads[0].role).toBe("inbox");
    expect(await m.call("reminders_list")).toEqual([]);
  });

  it("a reminder on mail I only received fires as 'Reminder', not 'No reply · sent …'", async () => {
    const m = setup();
    m.threads[1].role = "archive";
    m.threads[0].role = "archive";
    m.threads[0].senders.push({ name: "Me", email: "me@northwind.dev" });
    const due = Math.floor(Date.now() / 1000) + 3600;
    const r = (await m.call("remind_set", { items: [{ accountId: "a1", threadId: "t1" }, { accountId: "a1", threadId: "t2" }], due, ifNoReply: true })) as { reminders: ReminderItem[] };
    expect(r.reminders.map((x) => x.sentAt ?? null)).toEqual([1, null]);
    m.wf.fireFollowUps();
    const items = m.events.filter(([e]) => e === "snooze:returned").flatMap(([, p]) => (p as { items: { threadId: string; sentByMe: boolean }[] }).items);
    expect(Object.fromEntries(items.map((i) => [i.threadId, i.sentByMe]))).toEqual({ t1: true, t2: false });
  });

  it("remind_restore after Remove puts an away reminder back (out of the inbox again) and a watched one at its time", async () => {
    const m = setup();
    m.threads[1].role = "archive";
    const due = Math.floor(Date.now() / 1000) + 3600;
    await m.call("remind_set", { items: [{ accountId: "a1", threadId: "t1" }, { accountId: "a1", threadId: "t2" }], due, ifNoReply: false });
    const gone = (await m.call("remind_cancel", { threadIds: ["t1", "t2"] })) as ReminderItem[];
    expect(m.threads[0].role).toBe("inbox");
    await m.call("remind_restore", { threadIds: ["t1", "t2"], previous: gone });
    expect(m.threads[0].role).not.toBe("inbox");
    const list = (await m.call("reminders_list")) as ReminderItem[];
    expect(list.map((x) => `${x.threadId}:${x.kind}:${x.due}:${x.ifNoReply}`)).toEqual([`t1:away:${due}:false`, `t2:watch:${due}:false`]);
  });

  it("remind_set returns the markers it cleared; remind_restore puts them back", async () => {
    const m = setup();
    const due = Math.floor(Date.now() / 1000) + 3600;
    await m.call("remind_set", { items: [{ accountId: "a1", threadId: "t1" }], due, ifNoReply: true });
    m.wf.wakeSnoozes();
    expect(await m.call("snooze_returned_list")).toHaveLength(1);
    const r = (await m.call("remind_set", { items: [{ accountId: "a1", threadId: "t1" }], due, ifNoReply: true })) as { replaced: ReminderItem[]; returned: unknown[] };
    expect(r.returned).toHaveLength(1);
    expect(await m.call("snooze_returned_list")).toHaveLength(0);
    await m.call("remind_restore", { threadIds: ["t1"], previous: r.replaced, returned: r.returned });
    expect(await m.call("snooze_returned_list")).toHaveLength(1);
  });

  it("refuses a past time", async () => {
    const m = setup();
    await expect(m.call("remind_set", { items: [{ accountId: "a1", threadId: "t1" }], due: 10 })).rejects.toMatchObject({ code: "invalid" });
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
