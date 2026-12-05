// Answer chips, UI side (docs/answer-chips.md §15.2): the store and its states, the pick
// routing, the question and the sheet, the chip draft's pure parts, the row's rendering, the
// settings inputs, and the contract types against the mock's sets.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { AiChip, AiChipSet, AiStatus, ThreadDetail } from "../../lib/api";

const status: AiStatus = { configured: true, defaultModel: "m", perAccountEnabled: { a1: true }, provider: "anthropic", chips: { enabled: true, prepare: true, auto: false, autoPerDay: 10, learn: true } };
vi.mock("../ai/store", async (orig) => {
  const real = await orig<typeof import("../ai/store")>();
  return { ...real, useAiStatus: () => status, peekAiStatus: () => status };
});
const sent: { cmd: string; args: unknown }[] = [];
vi.mock("../../lib/api", async (orig) => {
  const real = await orig<typeof import("../../lib/api")>();
  const rec = (cmd: string) => (...args: unknown[]) => {
    sent.push({ cmd, args });
    return Promise.resolve(cmd === "draftGet" ? { draftId: "d1", kind: "reply" } : cmd === "aiReplyLocal" ? null : undefined);
  };
  return {
    ...real,
    api: {
      ...real.api,
      aiReplyFeedback: rec("aiReplyFeedback"),
      aiReplyWarm: rec("aiReplyWarm"),
      aiReplyKeep: rec("aiReplyKeep"),
      aiReplyLocal: rec("aiReplyLocal"),
      draftGet: rec("draftGet"),
      draftDiscard: rec("draftDiscard"),
      aiChipsRequest: (a: unknown) => {
        sent.push({ cmd: "aiChipsRequest", args: [a] });
        return Promise.resolve({ requestId: "r1", model: "m", provider: "anthropic" });
      },
    },
  };
});

const store = await import("./chipsStore");
const pick = await import("./pickChip");
const draft = await import("./chipDraft");
const question = await import("./ChipQuestion");
const combine = await import("./ChipCombine");
const row = await import("./ChipRow");
const settings = await import("./chipsSettings");
const chipsGroup = await import("../ai/settings/chips");
const registry = await import("../settings/registry");
const settingsStore = await import("../settings/store");
const { DEFAULTS } = await import("../settings/schema");
const { cleanBody } = await import("../ai/insert");
const { installChipsMock, chipFixtures, mockDraftText, placeholderFlags } = await import("./mockChips");

const person = (email: string, name = email.split("@")[0]) => ({ email, name, external: false });
function chip(id: string, p: Partial<AiChip> = {}): AiChip {
  return { id, label: `Do ${id}`, intent: "approve", p: 0.5, mode: "reply", to: [person("ravi@x.example")], cc: [], gist: `Gist ${id}`, why: null, answers: [], needs: null, combine: false, risk: "low", prepared: null, draftId: null, ...p };
}
function set(chips: AiChip[], p: Partial<AiChipSet> = {}): AiChipSet {
  return { threadId: "t1", accountId: "a1", version: "v1", source: "full", current: true, newerMessages: 0, quiet: null, language: "en", asks: [], chips, riskNote: null, provider: "anthropic", model: "m", createdAt: 1, costUsd: 0.01, ...p };
}
const verify = { state: "checked" as const, factsChecked: 2, flags: [], fixed: 0, sources: [], costUsd: 0.012 };
const prepared = (body: string, answer: string | null = null) => ({ body, verify, answer, model: "m", provider: "anthropic" as const, createdAt: 1 });
const detail: ThreadDetail = { id: "t1", accountId: "a1", subject: "S", messages: [{ id: "m1", accountId: "a1", from: [{ name: "Ravi", email: "ravi@x.example" }], to: [], cc: [], date: 1, unread: false, starred: false, draft: false, snippet: "", bodyHtml: "", hasRemoteContent: false, files: [] }] };

let opened: { kind: string; threadId: string; chip: import("./chipDraft").ChipComposeInit }[] = [];
let reopened: unknown[] = [];
beforeEach(() => {
  store.resetChips();
  sent.length = 0;
  opened = [];
  reopened = [];
  pick.composeBus.open = (d) => void opened.push(d);
  pick.composeBus.reopen = (d) => void reopened.push(d);
});
afterEach(() => vi.useRealTimers());

describe("chipsStore", () => {
  it("seeds from the extras and derives every §3.2 state", () => {
    expect(store.rowState("t1")).toBe("hidden");
    store.seedChips("t1", set([chip("a"), chip("b")]), 1);
    expect(store.rowState("t1")).toBe("ready");
    store.seedChips("t1", set([chip("a")], { version: "v2", source: "lite" }), 1);
    expect(store.rowState("t1")).toBe("lite");
    store.seedChips("t1", set([chip("a")], { version: "v3", source: "local" }), 1);
    expect(store.rowState("t1")).toBe("local");
    store.seedChips("t1", set([], { version: "v4", quiet: { why: "Cc only", repliedAt: null } }), 1);
    expect(store.rowState("t1")).toBe("quiet");
    store.seedChips("t1", set([chip("a")], { version: "v5", current: false, newerMessages: 1 }), 2);
    expect(store.rowState("t1")).toBe("stale");
    store.startLoading("t1", null);
    expect(store.rowState("t1")).toBe("loading");
    store.failLoading("t1", { title: "x", detail: "", next: "retry" });
    expect(store.rowState("t1")).toBe("error");
  });

  it("a newer message makes the shown set stale and closes an open question", () => {
    store.seedChips("t1", set([chip("a", { needs: { question: "Q?", kind: "text", slot: "s", options: [] } })]), 3);
    store.setView("t1", { kind: "question", chipId: "a" });
    expect(store.rowState("t1")).toBe("question");
    store.noteCount("t1", 3);
    expect(store.rowState("t1")).toBe("question");
    store.noteCount("t1", 4);
    expect(store.rowState("t1")).toBe("stale");
    expect(store.chipEntry("t1").set?.newerMessages).toBe(1);
  });

  it("ai:chips for the same version keeps the order, the highlight and a kept draft", () => {
    store.seedChips("t1", set([chip("a"), chip("b"), chip("c")]), 1);
    store.setHighlight("t1", 2);
    store.keepDraft("t1", "b", "draft-9");
    expect(store.rowState("t1")).toBe("kept");
    store.landChips({ requestId: null, threadId: "t1", chips: set([chip("a", { prepared: prepared("x") }), chip("b"), chip("c")]) });
    const e = store.chipEntry("t1");
    expect(e.set!.chips.map((c) => c.id)).toEqual(["a", "b", "c"]);
    expect(e.highlight).toBe(2);
    expect(e.set!.chips[1].draftId).toBe("draft-9");
    expect(e.set!.chips[0].prepared?.body).toBe("x");
    // A new plan resets the highlight.
    store.landChips({ requestId: null, threadId: "t1", chips: set([chip("z")], { version: "v2" }) });
    expect(store.chipEntry("t1").highlight).toBe(0);
  });

  it("a digit queued while loading is kept, then cleared", () => {
    store.startLoading("t1", "r1");
    store.queueDigit("t1", 2);
    expect(store.chipEntry("t1").pending?.digit).toBe(2);
    store.clearPending("t1");
    expect(store.chipEntry("t1").pending).toBeNull();
    expect(store.QUEUE_MS).toBe(3000);
  });

  it("an open composer marks the row drafting for its chip, and is inert for every key", () => {
    store.seedChips("t1", set([chip("a")]), 1);
    const done = store.markComposer("t1", "a");
    expect(store.composerOpen()).toBe(true);
    expect(store.draftingChip("t1")).toBe("a");
    expect(store.rowState("t1")).toBe("drafting");
    done();
    expect(store.composerOpen()).toBe(false);
    expect(store.rowState("t1")).toBe("ready");
  });

  it("'You replied' after a send makes the row quiet", () => {
    store.seedChips("t1", set([chip("a")]), 1);
    store.markReplied("t1");
    expect(store.rowState("t1")).toBe("quiet");
  });

  it("markers: • ready, ? question, → hand-off, ▸ answer each; never • for lite or a flagged draft", () => {
    expect(store.chipMarker(chip("a", { prepared: prepared("x") }), "full")).toBe("•");
    expect(store.chipMarker(chip("a", { prepared: prepared("x") }), "lite")).toBe("");
    const flagged = { ...prepared("x"), verify: { ...verify, flags: [{ id: "f", kind: "contradicted" as const, severity: "high" as const, text: "x", start: 0, fix: null, note: "", source: null }] } };
    expect(store.chipMarker(chip("a", { prepared: flagged }), "full")).toBe("");
    expect(store.chipMarker(chip("a", { needs: { question: "Q", kind: "text", slot: "s", options: [] } }), "full")).toBe("?");
    expect(store.chipMarker(chip("a", { mode: "forward" }), "full")).toBe("→");
    expect(store.chipMarker(chip("a", { combine: true }), "full")).toBe("▸");
  });

  it("audience: Reply / Reply all +N / Forward, amber over 10 recipients", () => {
    expect(store.audience(chip("a")).text).toBe("Reply · ravi");
    expect(store.audience(chip("a", { mode: "replyAll", cc: [person("s@x"), person("t@x")] })).text).toBe("Reply all · ravi +2");
    expect(store.audience(chip("a", { mode: "forward", to: [person("sita@x", "Sita Rai")] })).text).toBe("Forward · Sita");
    const many = Array.from({ length: 11 }, (_, i) => ({ ...person(`p${i}@o.example`), external: true }));
    expect(store.audience(chip("a", { mode: "replyAll", cc: many })).wide).toBe(true);
  });

  it("requestChips: only when chips are on, once while loading", async () => {
    store.requestChips("t1", "a1", "summary", false);
    expect(sent.filter((x) => x.cmd === "aiChipsRequest")).toHaveLength(0);
    store.requestChips("t1", "a1", "summary", true);
    store.requestChips("t1", "a1", "summary", true);
    expect(sent.filter((x) => x.cmd === "aiChipsRequest")).toHaveLength(1);
    expect(store.rowState("t1")).toBe("loading");
  });

  it("⇧S with a current full set on screen sends nothing; ↻ still asks", () => {
    store.seedChips("t1", set([chip("a"), chip("b")]), 1);
    store.requestChips("t1", "a1", "summary", true);
    expect(sent.filter((x) => x.cmd === "aiChipsRequest")).toHaveLength(0);
    expect(store.rowState("t1")).toBe("ready");
    store.requestChips("t1", "a1", "manual", true);
    expect(sent.filter((x) => x.cmd === "aiChipsRequest")).toHaveLength(1);
  });

  it("ai:chip paints heads as they stream; digits and highlight stay; the final set takes over", () => {
    store.startLoading("t1", "r1");
    expect(store.rowState("t1")).toBe("loading");
    // Another call's heads are not ours.
    store.landHeads({ requestId: "other", threadId: "t1", index: 0, chips: set([chip("x")]) });
    expect(store.rowState("t1")).toBe("loading");
    store.landHeads({ requestId: "r1", threadId: "t1", index: 0, chips: set([chip("a")]) });
    expect(store.rowState("t1")).toBe("ready");
    expect(store.chipEntry("t1").streaming?.requestId).toBe("r1");
    store.setHighlight("t1", 0);
    store.landHeads({ requestId: "r1", threadId: "t1", index: 1, chips: set([chip("a"), chip("b")]) });
    const e = store.chipEntry("t1");
    expect(e.set!.chips.map((c) => c.id)).toEqual(["a", "b"]);
    expect(e.loading).not.toBeNull();
    store.landChips({ requestId: "r1", threadId: "t1", chips: set([chip("a"), chip("b"), chip("c")]) });
    const f = store.chipEntry("t1");
    expect(f.loading).toBeNull();
    expect(f.streaming).toBeNull();
    expect(f.set!.chips.map((c) => c.id)).toEqual(["a", "b", "c"]);
  });

  it("a streamed call that fails puts the set from before back", () => {
    const before = set([chip("old")], { version: "v0", current: false, newerMessages: 1 });
    store.seedChips("t1", before, 2);
    store.startLoading("t1", "r1");
    store.landHeads({ requestId: "r1", threadId: "t1", index: 0, chips: set([chip("a")]) });
    expect(store.chipEntry("t1").set!.chips[0].id).toBe("a");
    store.failLoading("t1", store.chipsError("network"));
    const e = store.chipEntry("t1");
    expect(e.set!.version).toBe("v0");
    expect(e.streaming).toBeNull();
  });
});

describe("pickChip", () => {
  it("a prepared chip opens the composer with its body at once; recipients and kind from the chip; one 'picked'", () => {
    const s = set([chip("a", { mode: "replyAll", cc: [person("sita@x")], prepared: prepared("Ravi ji,\n\nApproved.") })]);
    expect(pick.pickChip(s, 0, { at: 5 })).toBe(true);
    expect(opened).toHaveLength(1);
    expect(opened[0].kind).toBe("replyAll");
    expect(opened[0].chip.body).toBe("Ravi ji,\n\nApproved.");
    expect(opened[0].chip.cc).toEqual([{ email: "sita@x", name: "sita" }]);
    expect(opened[0].chip.digit).toBe(1);
    const fb = sent.filter((x) => x.cmd === "aiReplyFeedback").map((x) => (x.args as [{ kind: string; preparedHit: boolean }])[0]);
    expect(fb).toEqual([expect.objectContaining({ kind: "picked", rank: 1, preparedHit: true })]);
  });

  it("no prepared draft: the composer streams (body null), forward for a hand-off", () => {
    pick.pickChip(set([chip("a", { mode: "forward" })]), 0);
    expect(opened[0].kind).toBe("forward");
    expect(opened[0].chip.body).toBeNull();
  });

  it("a chip with a question opens the question (and warms), then the answer streams or takes the prepared draft for it", () => {
    const needs = { question: "Cap?", kind: "amount" as const, slot: "cap", options: [{ value: "₹4.5L", note: "Oct", preparedFor: true }, { value: "₹4.2L", note: "Sita", preparedFor: false }] };
    const s = set([chip("a", { needs, prepared: prepared("capped at ₹4.5L", "₹4.5L") })]);
    store.seedChips("t1", s, 1);
    pick.pickChip(s, 0);
    expect(store.rowState("t1")).toBe("question");
    expect(sent.some((x) => x.cmd === "aiReplyWarm")).toBe(true);
    expect(opened).toHaveLength(0);
    pick.pickChip(s, 0, { answer: { value: "₹4.5L", option: 0 } }, false);
    expect(opened[0].chip.body).toBe("capped at ₹4.5L");
    pick.pickChip(s, 0, { answer: { value: "₹4.2L", option: 1 } }, false);
    expect(opened[1].chip.body).toBeNull();
    expect(opened[1].chip.answer).toEqual({ value: "₹4.2L", option: 1 });
    expect(sent.filter((x) => x.cmd === "aiReplyFeedback").map((x) => (x.args as [{ kind: string }])[0].kind)).toEqual(["picked", "answered", "answered"]);
    expect(store.rowState("t1")).toBe("ready");
  });

  it("answer each: the sheet first; a kept value option asks the question; answers and skipAsks go with the draft", () => {
    const asks = [
      { id: "a1", from: "P", quote: "approve?", kind: "approval" as const, messageId: "t1", due: null, predicted: "o1", options: [{ id: "o1", label: "Approve", stance: "yes" as const }] },
      { id: "a2", from: "A", quote: "how many?", kind: "info" as const, messageId: "t2", due: null, predicted: "o1", options: [{ id: "o1", label: "Give a number", stance: "value" as const }, { id: "o2", label: "Skip", stance: "no" as const }] },
    ];
    const s = set([chip("all", { combine: true, needs: { question: "How many?", kind: "text", slot: "n", options: [] } })], { asks });
    store.seedChips("t1", s, 1);
    pick.pickChip(s, 0);
    expect(store.rowState("t1")).toBe("combine");
    pick.pickChip(s, 0, { answers: [{ ask: "a1", option: "o1" }, { ask: "a2", option: "o1" }], skipAsks: [] }, false);
    expect(store.rowState("t1")).toBe("question");
    expect(opened).toHaveLength(0);
    pick.pickChip(s, 0, { answers: [{ ask: "a1", option: "o1" }], skipAsks: ["a2"] }, false);
    expect(opened[0].chip.answers).toEqual([{ ask: "a1", option: "o1" }]);
    expect(opened[0].chip.skipAsks).toEqual(["a2"]);
  });

  it("a kept draft: the same digit reopens it (no request); another chip's composer replaces it, undoably", async () => {
    const s = set([chip("a", { draftId: "d1" }), chip("b", { needs: { question: "Which?", kind: "text", slot: "x", options: [] } }), chip("c")]);
    store.seedChips("t1", s, 1);
    pick.pickChip(s, 0);
    await Promise.resolve();
    await Promise.resolve();
    expect(reopened).toHaveLength(1);
    expect(opened).toHaveLength(0);
    // Opening another chip's question (and backing out) keeps the kept draft.
    pick.pickChip(s, 1);
    expect(store.rowState("t1")).toBe("question");
    expect(store.chipEntry("t1").set!.chips[0].draftId).toBe("d1");
    store.setView("t1", { kind: "row" });
    // A composer for another chip: the link goes at once, the draft only after the undo window.
    vi.useFakeTimers();
    try {
      pick.pickChip(s, 2);
      expect(opened).toHaveLength(1);
      expect(store.chipEntry("t1").set!.chips[0].draftId).toBeNull();
      expect(sent.some((x) => x.cmd === "draftDiscard")).toBe(false);
      vi.advanceTimersByTime(pick.REPLACED_UNDO_MS + 10);
      expect(sent.some((x) => x.cmd === "draftDiscard" && (x.args as string[])[0] === "d1")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("nothing picks while a composer is open (click, digit, queued digit alike)", () => {
    const s = set([chip("a"), chip("b", { needs: { question: "Which?", kind: "text", slot: "x", options: [] } })]);
    store.seedChips("t1", s, 1);
    const done = store.markComposer("t1", null);
    expect(pick.pickChip(s, 1)).toBe(false);
    expect(pick.pickOther(s, "t1", "a1")).toBe(false);
    expect(store.rowState("t1")).toBe("ready");
    expect(sent.some((x) => x.cmd === "aiReplyFeedback")).toBe(false);
    done();
    // A digit queued while loading is dropped as soon as any composer opens.
    store.startLoading("t1", null);
    store.queueDigit("t1", 1);
    const d2 = store.markComposer("t1", null);
    expect(store.chipEntry("t1").pending).toBeNull();
    d2();
  });

  it("answer each: the question follows the kept value option, not the chip's", () => {
    const asks = [
      { id: "a1", from: "P", quote: "share the head count", kind: "info" as const, messageId: "t1", due: null, predicted: "v", options: [{ id: "v", label: "Give a number", stance: "value" as const }, { id: "s", label: "Skip", stance: "no" as const }] },
      { id: "a2", from: "A", quote: "Tuesday 3 pm review", kind: "meeting" as const, messageId: "t1", due: null, predicted: "y", options: [{ id: "y", label: "Join", stance: "yes" as const }, { id: "t", label: "Propose another time", stance: "value" as const }] },
    ];
    const c = chip("all", { combine: true, answers: [{ ask: "a1", option: "v" }, { ask: "a2", option: "y" }], needs: { question: "How many people?", kind: "amount", slot: "people", options: [] } });
    const s = set([c], { asks });
    expect(pick.questionFor(s, c, [{ ask: "a1", option: "v" }, { ask: "a2", option: "y" }], [])?.question).toBe("How many people?");
    const other = pick.questionFor(s, c, [{ ask: "a1", option: "v" }, { ask: "a2", option: "t" }], ["a1"]);
    expect(other).toMatchObject({ question: "Tuesday 3 pm review?", kind: "time" });
    expect(pick.questionFor(s, c, [{ ask: "a1", option: "s" }, { ask: "a2", option: "y" }], [])).toBeNull();
    // The sheet sent back unchanged uses the prepared draft.
    const pc = { ...c, needs: null, prepared: prepared("Both answered.") };
    const ps = set([pc], { asks });
    expect(pick.preparedFor(ps, pc, { answers: [{ ask: "a2", option: "y" }, { ask: "a1", option: "v" }], skipAsks: [] })?.body).toBe("Both answered.");
    expect(pick.preparedFor(ps, pc, { answers: [{ ask: "a1", option: "v" }, { ask: "a2", option: "y" }], skipAsks: ["a2"] })).toBeNull();
  });

  it("quiet never outranks stale; a newer message from the others ends 'You replied'; undo clears it", () => {
    store.seedChips("t1", set([], { quiet: { why: "FYI", repliedAt: null } }), 1);
    expect(store.rowState("t1")).toBe("quiet");
    store.noteCount("t1", 1);
    store.noteCount("t1", 2, false);
    expect(store.rowState("t1")).toBe("stale");
    // He replied from here: quiet while his own message lands; ends when Ravi answers.
    store.resetChips();
    store.seedChips("t1", set([chip("a")]), 1);
    store.noteCount("t1", 1);
    store.markReplied("t1");
    store.noteCount("t1", 2, true);
    expect(store.rowState("t1")).toBe("quiet");
    store.noteCount("t1", 3, false);
    expect(store.rowState("t1")).toBe("stale");
    // An undone send: live again.
    store.markReplied("t1");
    store.clearReplied("t1");
    expect(store.chipEntry("t1").replied).toBeNull();
    // A late ai:chips of the same version keeps a stale set stale.
    store.resetChips();
    const v = set([chip("a")]);
    store.seedChips("t1", v, 1);
    store.noteCount("t1", 1);
    store.noteCount("t1", 2, false);
    store.landChips({ requestId: null, threadId: "t1", chips: { ...v, current: true } });
    expect(store.rowState("t1")).toBe("stale");
  });

  it("local chips insert his own past reply", () => {
    pick.pickChip(set([chip("a", { prepared: { ...prepared("Approved, please process."), verify: { ...verify, state: "unchecked" } } })], { source: "local" }), 0);
    expect(opened[0].chip.body).toBe("Approved, please process.");
    expect(opened[0].chip.source).toBe("local");
  });

  it("0: Reply all with the AI bar, logged as 'other'", () => {
    pick.pickOther(set([chip("a")]), "t1", "a1");
    expect(opened[0]).toMatchObject({ kind: "replyAll", chip: { aiBar: true } });
    expect((sent.find((x) => x.cmd === "aiReplyFeedback")!.args as [{ kind: string }])[0].kind).toBe("other");
  });
});

describe("the one question", () => {
  const rows = question.questionRows([{ value: "₹4.5L", note: "Oct" }, { value: "₹4.2L", note: "Sita" }]);
  it("rows: the suggestions, then Leave blank", () => {
    expect(rows.map((r) => r.value)).toEqual(["₹4.5L", "₹4.2L", ""]);
    expect(rows[2].blank).toBe(true);
  });
  it("empty ↵ takes the highlight; typed text wins; Leave blank gives an empty value", () => {
    expect(question.questionAnswer("", rows, 0)).toEqual({ value: "₹4.5L", option: 0 });
    expect(question.questionAnswer("", rows, 1)).toEqual({ value: "₹4.2L", option: 1 });
    expect(question.questionAnswer("  ₹4L ", rows, 0)).toEqual({ value: "₹4L", option: null });
    expect(question.questionAnswer("₹4.2l", rows, 0)).toEqual({ value: "₹4.2L", option: 1 });
    expect(question.questionAnswer("", rows, 2)).toEqual({ value: "", option: null });
  });
  it("a row he moved to after typing wins; with nothing moved to, the text does", () => {
    const people = question.questionRows([], [{ name: "Sita Rai", email: "sita@x.example" } as never]);
    expect(question.questionAnswer("sit", people, 0, true)).toEqual({ value: "Sita Rai", option: null });
    expect(question.questionAnswer("sit", people, -1, false)).toEqual({ value: "sit", option: null });
    expect(question.questionAnswer("sit", people, 0, false)).toEqual({ value: "sit", option: null });
  });
  it("date / time answers show the parsed value", () => {
    const now = new Date("2026-12-02T10:00:00Z");
    expect(question.whenPreview("time", "tomorrow 3pm", now)).toMatch(/3:00|15:00/);
    expect(question.whenPreview("text", "tomorrow", now)).toBeNull();
    expect(question.whenPreview("date", "", now)).toBeNull();
  });
});

describe("answer each", () => {
  const asks = [
    { id: "a1", from: "P", quote: "q1", kind: "approval" as const, messageId: "t1", due: null, predicted: "o1", options: [{ id: "o1", label: "Approve", stance: "yes" as const }, { id: "o2", label: "Hold", stance: "defer" as const }, { id: "o3", label: "Query", stance: "partial" as const }] },
    { id: "a2", from: "M", quote: "q2", kind: "meeting" as const, messageId: "t2", due: null, predicted: "o1", options: [{ id: "o1", label: "Join", stance: "yes" as const }, { id: "o2", label: "Decline", stance: "no" as const }] },
  ];
  it("keys: arrows, J/K, 1–4, ⌫, ↵, Esc; modified keys are not the sheet's", () => {
    expect(combine.combineKey({ key: "ArrowDown" })).toBe("down");
    expect(combine.combineKey({ key: "k" })).toBe("up");
    expect(combine.combineKey({ key: "3" })).toEqual({ pick: 2 });
    expect(combine.combineKey({ key: "Backspace" })).toBe("skip");
    expect(combine.combineKey({ key: "Enter" })).toBe("write");
    expect(combine.combineKey({ key: "Escape" })).toBe("back");
    expect(combine.combineKey({ key: "e" })).toBeNull();
    expect(combine.combineKey({ key: "1", metaKey: true })).toBeNull();
  });
  it("navigation, option pick, leave out / restore, payload in thread order", () => {
    let s = combine.initialCombine(asks, []);
    expect(s.chosen).toEqual({ a1: "o1", a2: "o1" });
    s = combine.reduceCombine(s, asks, "right");
    expect(s.chosen.a1).toBe("o2");
    s = combine.reduceCombine(s, asks, "right");
    s = combine.reduceCombine(s, asks, "right");
    expect(s.chosen.a1).toBe("o3");
    s = combine.reduceCombine(s, asks, "down");
    s = combine.reduceCombine(s, asks, { pick: 1 });
    expect(s.chosen.a2).toBe("o2");
    s = combine.reduceCombine(s, asks, { pick: 3 });
    expect(s.chosen.a2).toBe("o2");
    s = combine.reduceCombine(s, asks, "skip");
    expect(combine.combinePayload(s, asks)).toEqual({ answers: [{ ask: "a1", option: "o3" }], skipAsks: ["a2"] });
    s = combine.reduceCombine(s, asks, "skip");
    expect(combine.combinePayload(s, asks).skipAsks).toEqual([]);
    s = combine.reduceCombine(s, asks, "down");
    expect(s.row).toBe(1);
  });
  it("choosing an option by key on a left-out ask brings it back (as a click does)", () => {
    let s = combine.initialCombine(asks, []);
    s = combine.reduceCombine(s, asks, "skip");
    expect(s.skipped).toEqual(["a1"]);
    s = combine.reduceCombine(s, asks, "right");
    expect(s.skipped).toEqual([]);
    s = combine.reduceCombine(s, asks, "skip");
    s = combine.reduceCombine(s, asks, { pick: 0 });
    expect(combine.combinePayload(s, asks).answers.map((a) => a.ask)).toEqual(["a1", "a2"]);
  });
});

describe("the chip draft", () => {
  it("finds placeholders and flags by text, nearest the offset hint (Devanagari and emoji before it)", () => {
    const text = "नमस्ते 🙏 Ravi ji, ₹1,84,000 now; ₹1,84,000 later: [delivery date].";
    const second = text.lastIndexOf("₹1,84,000");
    const spots = draft.locateSpots(text, [{ id: "f", kind: "contradicted", severity: "high", text: "₹1,84,000", start: second - 1, fix: "₹1,48,000", note: "Thread says ₹1,48,000", source: "t1" }]);
    expect(spots.map((s) => [s.kind, s.start])).toEqual([
      ["flag", second],
      ["placeholder", text.indexOf("[delivery date]")],
    ]);
    expect(draft.blanksLeft(spots)).toBe(2);
  });
  it("⌘' goes to the next spot after the caret and wraps", () => {
    const spots = draft.locateSpots("a [x] b [y] c", []);
    expect(draft.nextSpot(spots, 0, null)!.text).toBe("[x]");
    expect(draft.nextSpot(spots, 0, spots[0])!.text).toBe("[y]");
    expect(draft.nextSpot(spots, 0, spots[1])!.text).toBe("[x]");
    expect(draft.nextSpot([], 0, null)).toBeNull();
  });
  it("edits apply find → replace once each", () => {
    expect(draft.applyEditsText("pay ₹1,84,000 today", [{ flagId: "f", find: "₹1,84,000", replace: "₹1,48,000" }, { flagId: "g", find: "absent", replace: "x" }])).toEqual({ text: "pay ₹1,48,000 today", applied: [{ flagId: "f", find: "₹1,84,000", replace: "₹1,48,000" }] });
  });
  it("the status line for each phase (§3.6)", () => {
    const base = { digit: 1, label: "Approve PO-4471", spots: 0, facts: 6, cost: 0.012, source: "full" as const, error: null };
    expect(draft.statusText({ ...base, phase: "streaming" })).toBe("From 1 Approve PO-4471 · Writing in your voice…");
    expect(draft.statusText({ ...base, phase: "checking" })).toBe("From 1 Approve PO-4471 · Checking facts…");
    expect(draft.statusText({ ...base, phase: "checked" })).toBe("From 1 Approve PO-4471 · Checked · 6 facts · ≈ 1.2¢");
    expect(draft.statusText({ ...base, phase: "flags", spots: 2 })).toBe("From 1 Approve PO-4471 · 2 to look at · ⌘' next");
    expect(draft.statusText({ ...base, phase: "unchecked" })).toBe("From 1 Approve PO-4471 · Not checked");
    expect(draft.statusText({ ...base, phase: "local" })).toMatch(/From your earlier reply · not checked/);
    expect(draft.statusText({ ...base, phase: "flags", spots: 2, kept: true })).toBe("From 1 Approve PO-4471 · Draft kept · 2 to look at · ⌘' next");
    expect(draft.statusText({ ...base, phase: "removed" })).toBe("From 1 Approve PO-4471 · Draft removed · ⌘⇧Z put it back");
  });
  it("a rewrite that came after he typed keeps the flags of the text on screen", () => {
    const hi = { id: "f1", kind: "unsupported" as const, severity: "high" as const, text: "₹9,99,000", start: 0, fix: "[amount]", note: "", source: null };
    const local = { state: "flags" as const, factsChecked: 3, flags: [hi], fixed: 0, sources: [], costUsd: 0.01 };
    const fin = { state: "checked" as const, factsChecked: 4, flags: [], fixed: 0, sources: [], costUsd: 0.02 };
    const v = draft.verifyForTouched(local, fin, "Ravi ji, approved for ₹9,99,000.x");
    expect(v.flags).toEqual([hi]);
    expect(v.state).toBe("flags");
    expect(v.costUsd).toBe(0.02);
    expect(draft.blanksLeft(draft.locateSpots("Ravi ji, approved for ₹9,99,000.x", v.flags))).toBe(1);
  });
  it("the two-step send line says what is left", () => {
    const blank = draft.locateSpots("a [cap] b", []);
    expect(draft.confirmText(blank)).toBe("1 blank left · ⌘↵ again to send");
    const red = draft.locateSpots("pay ₹9 now", [{ id: "f", kind: "contradicted", severity: "high", text: "₹9", start: 4, fix: "₹8", note: "", source: null }]);
    expect(draft.confirmText(red)).toBe("1 flagged spot left · ⌘↵ again to send");
    expect(draft.confirmText([...blank, ...red], true)).toBe("2 to check · choose the time again to schedule");
  });
  it("the ghost line is never saved", () => {
    const html = draft.chipRegionHtml(draft.ghostHtml("Ravi ji,", "Approves <it>")) + "<div>sig</div>";
    expect(html).toContain("Approves &lt;it&gt;");
    const clean = cleanBody(html);
    expect(clean).not.toContain("Approves");
    expect(clean).toContain("Ravi ji,");
    expect(clean).not.toContain("data-pg-ai-region");
  });
});

describe("ChipRow", () => {
  const render = (st: Parameters<typeof store.seedChips>[1], extra?: () => void) => {
    store.resetChips();
    if (st) store.seedChips("t1", st, 1);
    extra?.();
    return renderToStaticMarkup(<row.ChipRow threadId="t1" detail={detail} keysActive />);
  };
  it("ready: the chips with digits, markers, 0 Other…, the preview line for the highlight", () => {
    const html = render(set([chip("a", { label: "Approve PO-4471", prepared: prepared("x"), why: "you approved 6 of 7", mode: "replyAll", cc: [person("sita@x")] }), chip("b", { label: "Hold" })]));
    expect(html).toContain('data-pg-chip-state="ready"');
    expect(html).toContain('data-pg-chip="1"');
    expect(html).toContain('data-pg-chip="0"');
    expect(html).toContain("Approve PO-4471");
    expect(html).toContain("•");
    expect(html).toContain("Gist a");
    expect(html).toContain("Reply all · ravi +1");
    expect(html).toContain("you approved 6 of 7");
    expect(html).toContain('data-cmd="chips.pick1"');
    expect(html).not.toContain("title=");
  });
  it("hidden: no row at all", () => {
    expect(render(null)).toBe("");
  });
  it("no layout shift as heads arrive: loading keeps the preview line's place; each painted state has the same two lines", () => {
    const lines = (html: string) => [(html.match(/class="chip-line"/g) ?? []).length, (html.match(/class="chip-preview[^"]*"/g) ?? []).length];
    store.resetChips();
    store.startLoading("t1", "r1");
    const loading = renderToStaticMarkup(<row.ChipRow threadId="t1" detail={detail} keysActive />);
    expect(loading).toContain('data-pg-chip-state="loading"');
    const shapes = [lines(loading)];
    for (let n = 1; n <= 3; n++) {
      store.landHeads({ requestId: "r1", threadId: "t1", index: n - 1, chips: set(["a", "b", "c"].slice(0, n).map((id) => chip(id, { gist: "" }))) });
      const html = renderToStaticMarkup(<row.ChipRow threadId="t1" detail={detail} keysActive />);
      expect(html).toContain("data-pg-chip-streaming");
      shapes.push(lines(html));
    }
    store.landChips({ requestId: "r1", threadId: "t1", chips: set([chip("a"), chip("b"), chip("c"), chip("d")]) });
    shapes.push(lines(renderToStaticMarkup(<row.ChipRow threadId="t1" detail={detail} keysActive />)));
    expect(new Set(shapes.map((x) => x.join("/")))).toEqual(new Set(["1/1"]));
  });
  it("a re-sent set (the preparation finished) keeps the painted digits", () => {
    store.resetChips();
    store.startLoading("t1", "r1");
    store.landHeads({ requestId: "r1", threadId: "t1", index: 1, chips: set([chip("b"), chip("a")]) });
    store.landChips({ requestId: "r1", threadId: "t1", chips: set([chip("b"), chip("a"), chip("c")]) });
    // The preparation re-sends the stored set in its ranked order: what is on screen stays put.
    store.landChips({ requestId: null, threadId: "t1", chips: set([chip("a"), chip("c"), chip("b")]) });
    expect(store.chipEntry("t1").set!.chips.map((c) => c.id)).toEqual(["b", "a", "c"]);
    expect(store.keepSlots([chip("x")], [chip("y")]).map((c) => c.id)).toEqual(["y"]);
  });
  it("quiet, stale, loading, error, risk line, kept", () => {
    expect(render(set([], { quiet: { why: "Cc only", repliedAt: null } }))).toContain("No reply needed");
    expect(render(set([chip("a")], { current: false, newerMessages: 1 }))).toContain("New message since these");
    expect(render(null, () => store.startLoading("t1", null))).toContain("Finding answers…");
    expect(render(null, () => store.failLoading("t1", { title: "x", detail: "Provider down", next: "retry" }))).toContain("Couldn’t suggest answers");
    expect(render(set([chip("a")], { riskNote: "Bank details differ" }))).toContain("Bank details differ");
    expect(render(set([chip("a", { draftId: "d" })]))).toContain("Draft kept ✓");
  });
  it("the preview line follows the highlight", () => {
    const html = render(set([chip("a"), chip("b")]), () => store.setHighlight("t1", 1));
    expect(html).toContain("Gist b");
    expect(html).not.toContain("Gist a");
  });
  it("'You replied' with the time", () => {
    expect(row.agoText(1000, 1030)).toBe("just now");
    expect(row.agoText(1000, 1000 + 120)).toBe("2 min ago");
  });
});

describe("settings", () => {
  it("each switch maps to AiSettingsInput.chips", () => {
    expect(settings.chipsInput({ prepare: false })).toEqual({ chips: { prepare: false } });
    expect(settings.CHIPS_DEFAULTS).toEqual({ enabled: true, prepare: true, auto: false, autoPerDay: 10, learn: true });
  });
  it("the learned numbers", () => {
    const m = { state: "ready" as const, pairs: 4210, contacts: 318, facts: 1, events: 164, builtAt: 1, top1PickRate: 0.58, sentUnedited: 0.71, costPerSentUsd: 0.021, preparedUsed: 14, preparedUnused: 5, avoided: [], proposedNotes: [] };
    const stats = settings.memoryStats(m);
    expect(stats.map((s) => `${s.label} ${s.value} ${s.tip}`).join(" ")).toMatch(/4,210 replies.*164 picks.*58%.*71%.*14 used · 5 unused/);
    expect(settings.memorySummary(m)).toBe("4,210 replies");
    const off = { ...m, state: "off" as const };
    expect(settings.memoryStats(off)).toEqual([]);
    expect(settings.memorySummary(off)).toBe("Off");
    for (const s of stats) expect(registry.rowDef(s.id), s.id).toBeDefined();
  });
  it("Settings › AI › Answer chips: shown with a key and a backend that knows chips, else it lands on the key", () => {
    const ctx = (configured: boolean, chips: boolean) => ({ accounts: [], values: DEFAULTS, ai: { configured, provider: "anthropic" as const, chips } });
    expect(registry.groupsFor("ai", ctx(true, true)).map((g) => g.id)).toContain("ai.chips");
    expect(registry.groupsFor("ai", ctx(true, false)).map((g) => g.id)).not.toContain("ai.chips");
    expect(registry.groupsFor("ai", ctx(false, true)).map((g) => g.id)).not.toContain("ai.chips");
    expect(registry.fallbackRow("ai.chipsPrepare")).toBe("ai.key");
    expect(registry.fallbackRow("ai.chipsAutoPerDay")).toBe("ai.chipsAuto");
    expect(registry.rowDef("ai.chipsPrepare")?.tip).toMatch(/1–3¢ each, shown in Usage/);
  });
  it("the auto switch needs automatic summaries (says so, stays reachable); Prepare is on by default", () => {
    settingsStore.seedSettings({ values: { ...DEFAULTS }, defaults: { ...DEFAULTS }, path: "", warnings: [] });
    // A backend that has never stored `prepare`: the default decides.
    const saved = status.chips;
    status.chips = { enabled: true, auto: false, autoPerDay: 10, learn: true } as unknown as typeof saved;
    try {
      const html = renderToStaticMarkup(<chipsGroup.ChipsRows />);
      expect(html).toContain("Needs automatic summaries");
      expect(html).not.toMatch(/aria-label="Prepare answers for mail that needs me"[^>]*disabled/);
      expect(html).toMatch(/aria-label="Prepare the likely reply"[^>]*checked/);
      expect(html).not.toContain("Background replies a day");
      expect(html).toContain("Learned on this Mac");
      expect(html).not.toMatch(/<p[\s>]|\stitle="/);
    } finally {
      status.chips = saved;
    }
  });
  it("rows inside the fold land on its header when they are not shown", () => {
    for (const id of ["ai.chipsIndexed", "ai.chipsPickRate", "ai.chipsCost", "ai.chipsPrepared", "ai.chipsAvoided", "ai.chipsNotes"]) expect(registry.fallbackRow(id), id).toBe("ai.chipsLearned");
  });
});

describe("the mock keeps the contract", () => {
  it("fixture sets and drafts have the shapes of §12.1", async () => {
    const handlers = new Map<string, (a: Record<string, unknown>) => unknown>();
    const fx = chipFixtures("northwind.dev");
    const det = (id: string): ThreadDetail => {
      const f = fx.find((x) => id.split("-")[1] === x.key)!;
      return { id, accountId: "a1", subject: f.subject, messages: f.messages.map((m, i) => ({ id: `${id}:m${i}`, accountId: "a1", from: [m.from === "me" ? { name: "Sam", email: "sam@northwind.dev" } : m.from], to: [], cc: [], date: i, unread: false, starred: false, draft: false, snippet: "", bodyHtml: m.html, hasRemoteContent: false, files: [] })) };
    };
    const mock = installChipsMock(
      { register: (c, h) => handlers.set(c, h), emit: () => {}, threadDetail: det, reply: () => {}, mine: () => ["sam@northwind.dev"], ownerFirst: () => "Sam", fixtureOf: (id) => fx.find((f) => id.split("-")[1] === f.key)?.key ?? null, fixturesOn: true, params: new URLSearchParams("chips=1") },
      [],
    );
    const po = mock.setFor("chips-po-a1")!;
    expect(po.chips.map((c) => c.id)).toEqual(["po-appr", "po-cap", "po-sita", "po-hold"]);
    expect(po.current).toBe(true);
    for (const c of po.chips) {
      expect(c.label.length).toBeLessThanOrEqual(32);
      expect(["reply", "replyAll", "forward"]).toContain(c.mode);
      if (c.needs) expect(c.needs.question.length).toBeLessThanOrEqual(60);
    }
    expect(mock.setFor("chips-report-a1")!.quiet).not.toBeNull();
    const grp = mock.setFor("chips-group-a1")!;
    expect(grp.asks).toHaveLength(3);
    expect(grp.chips[0].combine).toBe(true);
    const inv = mockDraftText("invoice", "inv-verify", {}, null, "Sam");
    expect(inv.flags[0]).toMatchObject({ kind: "contradicted", fix: "₹1,48,000" });
    expect(inv.text.slice(inv.flags[0].start, inv.flags[0].start + inv.flags[0].text.length)).toBe(inv.flags[0].text);
    expect(placeholderFlags(mockDraftText("po", "po-cap", { answer: { value: "", option: null } }, po, "Sam").text).map((f) => f.text)).toEqual(["[cap]", "[delivery date]"]);
    expect(handlers.has("ai_reply_draft") && handlers.has("ai_chips_request") && handlers.has("ai_reply_local") && handlers.has("ai_reply_memory_status")).toBe(true);
  });
});
