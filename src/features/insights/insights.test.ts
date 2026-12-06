// Insights (docs/insights.md §9, Vitest): every figure from metrics.ts and traits.ts at, just
// under and just over its threshold; the share image's draw calls; the copy rules.

import { describe, expect, it } from "vitest";
import { insights as C, replyTime } from "../delight/copy";
import { saved, TIME_KINDS } from "../delight/timeModel";
import type { CountRow, DayRow } from "../delight/api";
import type { InsightsData, MailDay, People } from "./api";
import { tzArg } from "./api";
import {
  addDays,
  bestRun,
  chapterDay,
  chapterMilestone,
  chapterNumber,
  computeRecords,
  FASTEST_WEEK,
  doneCard,
  histMedian,
  inboxCard,
  keyShare,
  keptWords,
  mergeRecords,
  milestonesUpTo,
  nextChapter,
  nextMilestone,
  profile,
  quartiles,
  readOut,
  recap,
  recordRows,
  repliesCard,
  shade,
  timeCard,
  weekday,
  yearMap,
} from "./metrics";
import { traits, traitLine, TRAITS_MIN_DECISIONS, KEYBOARD_SHARE, type TraitInputs } from "./traits";
import { drawShare, shareLines, type Ctx2D } from "./shareImage";
import { chipCounts } from "../chips/chipDraft";

const TODAY = "2026-12-02";

function data(o: Partial<InsightsData> & { counts?: CountRow[]; days?: DayRow[]; start?: { day: string; inbox: number } | null } = {}): InsightsData {
  const counts = o.counts ?? [];
  return {
    today: TODAY,
    activity: { from: addDays(TODAY, -399), to: TODAY, counts, days: o.days ?? [], start: o.start === undefined ? { day: "2026-10-01", inbox: 2051 } : o.start, rollup: [] },
    mail: o.mail ?? [],
    records: o.records ?? {},
    chapters: o.chapters ?? [],
    tipsDismissed: o.tipsDismissed ?? [],
    offRanges: o.offRanges ?? [],
    recapWeek: o.recapWeek ?? null,
    mailDone: true,
    mailBackTo: null,
    mailReady: true,
    computedAt: 0,
  };
}
const row = (day: string, kind: string, n: number, via = "key", surface = "list"): CountRow => ({ day, kind, surface, via, n });
const dayRow = (day: string, o: Partial<DayRow> = {}): DayRow => ({ day, focusSessions: 0, focusMs: 0, caughtUp: false, zeros: 0, inboxOpen: null, inboxLow: null, inboxClose: null, backlogClose: null, ...o });
const mail = (day: string, o: Partial<MailDay> = {}): MailDay => ({ day, recv: 0, recvPerson: 0, recvAttach: 0, sent: 0, replies: 0, replyHist: new Array(16).fill(0), sentHours: new Array(24).fill(0), ...o });
const hist = (bucket: number, n: number) => {
  const h = new Array(16).fill(0);
  h[bucket] = n;
  return h;
};

describe("card 1: time bought back", () => {
  it("timeModel gives 0 to every kind outside the whitelist; keyboard share leaves bulk and auto out", () => {
    for (const k of ["words_sent", "chip_sent", "chip_words", "fix_fact", "summary_shown", "summary_msgs", "anything"]) {
      expect(TIME_KINDS.has(k)).toBe(false);
      expect(saved([{ kind: k, surface: "list", via: "key", n: 1000 }], "mouse")).toEqual({ secs: 0, clicks: 0 });
    }
    expect(keyShare([row(TODAY, "done", 9), row(TODAY, "done", 1, "click"), row(TODAY, "done", 50, "bulk"), row(TODAY, "words_sent", 500, "auto")])).toBe(0.9);
  });

  it("empty under 10 decisions ever, with its exact copy", () => {
    const t = timeCard(data({ counts: [row(TODAY, "done", 9)] }), "month", "mouse", []);
    expect(t.empty).toBe(true);
    expect(C.emptyTime).toBe("Nothing to count yet.");
    expect(timeCard(data({ counts: [row(TODAY, "done", 10)] }), "month", "mouse", []).empty).toBe(false);
  });

  it("the month line needs 5 active days last month and is never a percentage", () => {
    const four = [1, 2, 3, 4].map((d) => row(`2026-11-0${d}`, "done", 20));
    expect(timeCard(data({ counts: [...four, row(TODAY, "done", 40)] }), "month", "mouse", []).months).toBeNull();
    const five = [...four, row("2026-11-05", "done", 20)];
    const t = timeCard(data({ counts: [...five, row(TODAY, "done", 40)] }), "month", "mouse", []);
    expect(t.months).toMatch(/^This month .* · last month .*$/);
    expect(t.months).not.toMatch(/%/);
    expect(timeCard(data({ counts: [...five] }), "week", "mouse", []).months).toBeNull();
  });

  it("working days at exactly 8 h, none at 7 h 59 min", () => {
    // Focus decisions earn 3 s each: 9,600 = 8 h; 9,599 = 7 h 59 min 57 s.
    const t8 = timeCard(data({ counts: [row(TODAY, "done", 9600, "key", "focus")], start: null }), "month", "mouse", []);
    expect(t8.equivalence).toBe("About 1 working day");
    const t7 = timeCard(data({ counts: [row(TODAY, "done", 9599, "key", "focus")], start: { day: TODAY, inbox: 100000 } }), "month", "mouse", []);
    expect(t7.equivalence).toBeNull();
    // The inbox line once decisions since the start reach the start inbox (200+).
    const ti = timeCard(data({ counts: [row(TODAY, "done", 300)], start: { day: "2026-12-01", inbox: 250 } }), "month", "mouse", []);
    expect(ti.equivalence).toBe("Since 1 Dec you’ve made more decisions than your inbox held that day (250).");
  });

  it("tip at 10 mouse moves, gone after dismissal, names the rebound key's command", () => {
    const at9 = timeCard(data({ counts: [row(TODAY, "done", 20), row(TODAY, "moved", 9, "click")] }), "month", "mouse", []);
    expect(at9.tip).toBeNull();
    const at10 = timeCard(data({ counts: [row(TODAY, "done", 20), row(TODAY, "moved", 10, "click")] }), "month", "mouse", []);
    expect(at10.tip).toMatchObject({ kind: "moved", cmd: "triage.move", text: "You moved 10 conversations with the mouse." });
    expect(timeCard(data({ counts: [row(TODAY, "moved", 10, "click"), row(TODAY, "done", 20)] }), "month", "mouse", ["moved"]).tip).toBeNull();
  });

  it("baselines: none shows decisions; shortcuts has no clicks", () => {
    const d = data({ counts: [row(TODAY, "done", 30, "key", "focus")] });
    const none = timeCard(d, "month", "none", []);
    expect(none.decisionsMode).toBe(true);
    expect(none.main).toBe("30 decisions");
    expect(none.months).toBeNull();
    const sc = timeCard(d, "month", "shortcuts", []);
    expect(sc.clicks).toBeNull();
    expect(sc.line2).toBe("30 decisions");
  });
});

describe("card 2: your year", () => {
  it("quartiles with 1, 2 and many active days; shade 0 for empty", () => {
    expect(quartiles([0, 0, 5])).toEqual([5, 5, 5]);
    expect(shade(5, [5, 5, 5])).toBe(1);
    expect(quartiles([2, 8])).toEqual([2, 8, 8]);
    const q = quartiles([1, 2, 3, 4, 5, 6, 7, 8]);
    expect([shade(0, q), shade(1, q), shade(4, q), shade(6, q), shade(8, q)]).toEqual([0, 1, 2, 3, 4]);
  });

  it("53 weeks ending today across a year boundary, in a Monday-first and a Sunday-first locale", () => {
    for (const fw of [0, 1]) {
      const m = yearMap(data({ start: { day: "2026-11-01", inbox: 10 } }), "handled", fw);
      expect(m.cells.length).toBe(371);
      expect(weekday(m.cells[0].day)).toBe(fw);
      expect(m.cells[m.todayIndex].day).toBe(TODAY);
      expect(m.cells.slice(m.todayIndex + 1).every((c) => c.level === -1)).toBe(true);
      expect(m.cells[0].day < "2025-12-08").toBe(true);
    }
  });

  it("Mail mode tells days the first read has not reached from days with no mail", () => {
    const d = { ...data({ mail: [mail(addDays(TODAY, -3), { recv: 2 })] }), mailDone: false, mailBackTo: addDays(TODAY, -10) };
    const m = yearMap(d, "mail", 1);
    const at = (day: string) => m.cells.find((c) => c.day === day)!;
    expect(at(addDays(TODAY, -20)).level).toBe(-3);
    expect(at(addDays(TODAY, -5)).level).toBe(0);
    expect(readOut(d, at(addDays(TODAY, -20)), "mail")).toMatch(/not read yet$/);
    expect(yearMap({ ...d, mailDone: true }, "mail", 1).cells.some((c) => c.level === -3)).toBe(false);
  });

  it("pre-start days blank in Handled, filled in Mail; the default mode needs 14 ledger days", () => {
    const d = data({ start: { day: "2026-11-01", inbox: 10 }, mail: [mail("2026-10-15", { recv: 4, sent: 1 })], counts: [row("2026-11-20", "done", 3)] });
    const h = yearMap(d, "handled", 1);
    expect(h.cells.find((c) => c.day === "2026-10-15")!.level).toBe(-2);
    expect(readOut(d, h.cells.find((c) => c.day === "2026-10-15")!, "handled")).toBe("Thu 15 Oct · before counting began");
    const m = yearMap(d, "mail", 1);
    expect(m.cells.find((c) => c.day === "2026-10-15")!.level).toBeGreaterThan(0);
    expect(readOut(d, m.cells.find((c) => c.day === "2026-10-15")!, "mail")).toBe("Thu 15 Oct · 4 received · 1 sent");
    expect(h.defaultMode).toBe("mail");
    const many = data({ counts: Array.from({ length: 14 }, (_, i) => row(addDays(TODAY, -i), "done", 1)) });
    expect(yearMap(many, null, 1).mode).toBe("handled");
  });

  it("empty under 3 active days; the line below leaves out parts at 0", () => {
    const d = data({ counts: [row(TODAY, "done", 1), row(addDays(TODAY, -1), "done", 1)] });
    const m = yearMap(d, "handled", 1);
    expect(m.empty).toBe(true);
    expect(m.below).toBe("Active 2 of the last 30 days");
    expect(C.emptyYear).toBe("Each day you use Peregrine fills a square.");
  });
});

describe("card 3: inbox", () => {
  it("under-200 start: inbox zero days; fewer than 2 samples: the sampled-only line", () => {
    const c = inboxCard(data({ start: { day: "2026-11-01", inbox: 120 }, days: [dayRow(TODAY, { inboxLow: 0, inboxClose: 3 })] }), "month", () => null);
    expect(c.zeroMode).toBe(true);
    expect(c.zeroDays).toBe(1);
    expect(c.sampledOnly).toBe(true);
  });

  it("in and out from 7 active days; 'ahead' only when true", () => {
    const days = Array.from({ length: 7 }, (_, i) => addDays(TODAY, -i));
    const mk = (dec: number, recv: number) =>
      inboxCard(data({ counts: days.map((d) => row(d, "done", dec)), mail: days.map((d) => mail(d, { recv, recvPerson: 9 })) }), "month", () => null);
    expect(mk(41, 36).inOut).toBe("36 arrive a day (9 from people) · 41 decided a day");
    expect(mk(41, 36).ahead).toBe(true);
    expect(mk(30, 36).ahead).toBe(false);
    const six = days.slice(0, 6);
    expect(inboxCard(data({ counts: six.map((d) => row(d, "done", 5)) }), "month", () => null).inOut).toBeNull();
  });

  it("mail on days without decisions still counts: 'ahead' compares the range's totals", () => {
    const all = Array.from({ length: 30 }, (_, i) => addDays(TODAY, -i));
    const active = all.filter((_, i) => i % 4 === 0).slice(0, 8);
    const c = inboxCard(data({ counts: active.map((d) => row(d, "done", 50)), mail: all.map((d) => mail(d, { recv: 40, recvPerson: 10 })) }), "month", () => null);
    expect(c.inOut).toBe("40 arrive a day (10 from people) · 13 decided a day");
    expect(c.ahead).toBe(false);
  });

  it("the line breaks where no sample exists (never interpolated)", () => {
    const c = inboxCard(data({ days: [dayRow(addDays(TODAY, -2), { inboxClose: 10 }), dayRow(TODAY, { inboxClose: 8 })] }), "week", () => null);
    expect(c.points.map((p) => p.inbox).slice(-3)).toEqual([10, null, 8]);
    expect(c.lowest).toEqual({ value: 8, day: TODAY });
  });
});

describe("card 4: replies and words", () => {
  it("interpolated median on even and odd counts", () => {
    expect(histMedian(hist(3, 2))).toBe(3600 + 0.5 * 3600);
    expect(histMedian(hist(0, 1))).toBe(450);
    expect(histMedian(new Array(16).fill(0))).toBeNull();
  });

  it("rounding steps, always down: 5 min under an hour, hours under a day, half days after", () => {
    expect(replyTime(22 * 60)).toBe("~20 min");
    expect(replyTime(24.9 * 60)).toBe("~20 min");
    expect(replyTime(3 * 60)).toBe("~5 min");
    expect(replyTime(19.9 * 3600)).toBe("~19 h");
    expect(replyTime(58 * 3600)).toBe("~2 days");
    expect(replyTime(60 * 3600)).toBe("~2.5 days");
    expect(replyTime(24 * 3600)).toBe("~1 day");
  });

  it("28-day window, falling back to 12 weeks under 10 replies; empty under 5 in 12 weeks", () => {
    const recent = [mail(addDays(TODAY, -2), { replies: 9, replyHist: hist(1, 9) })];
    const older = [mail(addDays(TODAY, -50), { replies: 9, replyHist: hist(9, 9) })];
    const r = repliesCard(data({ mail: [...older, ...recent] }), "month");
    expect(r.typical).toBe(histMedian(hist(9, 9).map((v, i) => v + hist(1, 9)[i])));
    expect(repliesCard(data({ mail: [mail(TODAY, { replies: 4, replyHist: hist(1, 4) })] }), "month").empty).toBe(true);
    const ten = repliesCard(data({ mail: [mail(TODAY, { replies: 10, replyHist: hist(1, 10) })] }), "month");
    expect(ten.typicalText).toBe("~20 min");
    expect(ten.withinDay).toBe(100);
  });

  it("before and after need 10 replies in each window", () => {
    const before = mail("2026-09-01", { replies: 10, replyHist: hist(10, 10) });
    const after = mail(addDays(TODAY, -3), { replies: 10, replyHist: hist(4, 10) });
    expect(repliesCard(data({ mail: [before, after] }), "month").beforeAfter).toBe("Before 1 Oct ~2.5 days · last 4 weeks ~3 h");
    const nine = mail(addDays(TODAY, -3), { replies: 9, replyHist: hist(4, 9) });
    expect(repliesCard(data({ mail: [before, nine] }), "month").beforeAfter).toBeNull();
  });

  it("pages and books floors", () => {
    const w = (n: number) => repliesCard(data({ counts: [row(TODAY, "words_sent", n, "auto", "compose")] }), "month").wordsExtra;
    expect(w(499)).toBeNull();
    expect(w(500)).toBe("about 2 pages");
    expect(w(18420)).toBe("about 73 pages");
    expect(w(89999)).toBe("about 359 pages");
    expect(w(90000)).toBe("about 1 book");
  });
});

describe("card 5: done for you", () => {
  it("kept words by LCS (deleted words not counted)", () => {
    expect(keptWords("Approved, thanks Priya. Go ahead with PO-4471.", "Approved, thanks Priya. Go ahead.")).toBe(4);
    expect(keptWords("a b c", "")).toBe(0);
  });

  it("a reverted fix counts nothing; a kept one counts by kind; a promise still flagged counts", () => {
    const applied = [
      { kind: "contradicted" as const, text: "₹4,00,000", fix: "₹4,20,000" },
      { kind: "phrase" as const, text: "ASAP", fix: "by Friday" },
    ];
    const c = chipCounts("Total ₹4,20,000 by Friday", "Total ₹4,20,000 ASAP. I will call tomorrow.", applied, [
      { id: "f", kind: "commitment", severity: "info", text: "I will call tomorrow", start: 0, fix: null, note: "", source: null },
    ]);
    expect(c).toMatchObject({ chip_sent: 1, fix_fact: 1, fix_style: 0, fix_promise: 1 });
  });

  it("a silent rewrite counts only if what went out is closer to it than to the draft", () => {
    const draft = "Thanks Priya, I can do Friday at three if that still works for the team.";
    const rewrite = "Thanks Priya. Friday at 3 pm works for me; I will confirm the room by noon.";
    const applied = [{ kind: "phrase" as const, text: draft, fix: rewrite, rewrite: true }];
    expect(chipCounts(draft, rewrite, applied, []).fix_style).toBe(1);
    // Reverted with ⌘Z, or retyped from scratch: nothing.
    expect(chipCounts(draft, draft, applied, []).fix_style).toBe(0);
    expect(chipCounts(draft, "Sorry, can't make it this week.", applied, []).fix_style).toBe(0);
  });

  it("a flagged promise is told apart from what was caught", () => {
    const d = doneCard(data({ counts: [row(TODAY, "fix_fact", 1, "auto", "compose"), row(TODAY, "fix_promise", 2, "auto", "compose")] }), "month");
    expect(d.caught).toBe("Peregrine caught 1 thing before it went out: 1 fact corrected to match the thread.");
    expect(d.flagged).toBe("It flagged 2 new promises in what you sent.");
  });

  it("hidden at all zeros; lines left out at 0", () => {
    expect(doneCard(data(), "month").hidden).toBe(true);
    const d = doneCard(data({ counts: [row(TODAY, "summary_shown", 2, "auto", "thread"), row(TODAY, "summary_msgs", 9, "auto", "thread")] }), "month");
    expect(d.hidden).toBe(false);
    expect(d.chips).toBeNull();
    expect(d.summaries).toBe("2 summaries shown, covering 9 messages");
  });
});

describe("card 6: profile and traits", () => {
  const base: TraitInputs = { decisions: 300, keyShare: 0.5, focusShare: 0, doneTrashShare: 0.5, thinkShare: 0.01, wordsPerReply: null, replySecs: null, activeOf30: 0 };
  it("each trait at, just under and just over its threshold", () => {
    const ids = (t: Partial<TraitInputs>) => traits({ ...base, ...t }).map((x) => x.id);
    expect(ids({ decisions: TRAITS_MIN_DECISIONS - 1, keyShare: 1 })).toEqual([]);
    expect(ids({ keyShare: KEYBOARD_SHARE })).toEqual(["keyboard"]);
    expect(ids({ keyShare: 0.899 })).toEqual([]);
    expect(ids({ focusShare: 0.6 })).toEqual(["focus"]);
    expect(ids({ focusShare: 0.59 })).toEqual([]);
    expect(ids({ doneTrashShare: 0.8 })).toEqual(["decider"]);
    expect(ids({ doneTrashShare: 0.8, thinkShare: 0.05 })).toEqual([]);
    expect(ids({ thinkShare: 0.08 })).toEqual(["thinker"]);
    expect(ids({ thinkShare: 0.079 })).toEqual([]);
    expect(ids({ wordsPerReply: 40 })).toEqual(["brief"]);
    expect(ids({ wordsPerReply: 41 })).toEqual([]);
    expect(ids({ wordsPerReply: 120 })).toEqual(["thorough"]);
    expect(ids({ replySecs: 7200 })).toEqual(["quick"]);
    expect(ids({ replySecs: 7201 })).toEqual([]);
    expect(ids({ activeOf30: 24 })).toEqual(["steady"]);
    expect(ids({ activeOf30: 23 })).toEqual([]);
  });

  it("strongest three, deterministic order, numbers not labels", () => {
    const t = traits({ ...base, keyShare: 0.97, focusShare: 0.64, thinkShare: 0.09, activeOf30: 26 });
    // Margins past the threshold, normalised: thinker 0.125, steady 0.083, keyboard 0.078, focus 0.067.
    expect(t.map((x) => x.id)).toEqual(["thinker", "steady", "keyboard"]);
    expect(traitLine(t[0], replyTime)).toBe("You put 9% of what you decide on Think later.");
    expect(traitLine({ id: "keyboard", value: 97, strength: 0 }, replyTime)).toBe("97% of your decisions are from the keyboard.");
  });

  it("sentences at their gates", () => {
    const days = Array.from({ length: 14 }, (_, i) => mail(addDays(TODAY, -i), { recv: 36, sent: 3, recvAttach: 20, sentHours: (() => { const h = new Array(24).fill(0); h[10] = 3; return h; })() }));
    const people: People = { received: 100, capped: false, senders: [], halfSenders: 20, halfShare: 0.54, replied: [], splits: [] };
    const p = profile(data({ mail: days }), people, null);
    expect(p.sentences).toEqual([
      "You receive about 36 messages a day and send 3.",
      "20 senders bring 54% of it.",
      "56% comes with attachments.",
      "You write most between 10 am and 11 am.",
    ]);
    const thin = profile(data({ mail: days.slice(0, 13) }), { ...people, halfShare: 0.29 }, null);
    expect(thin.sentences.some((s) => s.startsWith("You receive"))).toBe(false);
    expect(thin.sentences.some((s) => s.includes("senders bring"))).toBe(false);
  });

  it("words per reply count replies' words only, over the days that record them", () => {
    const days = Array.from({ length: 30 }, (_, i) => addDays(TODAY, -i));
    const counts = days.flatMap((d, i) => [
      row(d, "done", 12),
      row(d, "replied", 1),
      // New mail and forwards add to words_sent, never to words per reply.
      row(d, "words_sent", 400, "auto", "compose"),
      ...(i < 25 ? [row(d, "words_replied", 30, "auto", "compose")] : []),
    ]);
    const p = profile(data({ counts }), null, null);
    expect(p.traits.find((t) => t.id === "brief")?.value).toBe(30);
  });

  it("chapters are numbered by milestone and dated the day it was reached", () => {
    expect([chapterNumber(500), chapterNumber(3000), chapterNumber(5500)]).toEqual([1, 2, 3]);
    const d = data({ counts: [row("2026-11-10", "done", 300), row("2026-11-12", "done", 250), row(TODAY, "done", 10)] });
    expect(chapterDay(d, 500)).toBe("2026-11-12");
  });

  it("chapters at 500 and then every 2,500", () => {
    expect([chapterMilestone(499), chapterMilestone(500), chapterMilestone(2999), chapterMilestone(3000), chapterMilestone(5600)]).toEqual([0, 500, 500, 3000, 5500]);
    expect([nextChapter(10), nextChapter(500), nextChapter(3001)]).toEqual([500, 3000, 5500]);
  });
});

describe("card 7: records", () => {
  it("each rule, the new mark and the next row", () => {
    const d = data({
      counts: [row("2026-11-14", "done", 412), row("2026-11-15", "done", 3), row(TODAY, "done", 5)],
      days: [dayRow("2026-11-14", { focusMs: 22 * 60_000, inboxLow: 0, backlogClose: 0 }), dayRow(TODAY, { inboxLow: 4 })],
    });
    const r = computeRecords(d);
    expect(r.mostHandled).toEqual({ value: 412, day: "2026-11-14" });
    expect(r.longestFocus).toEqual({ value: 22, day: "2026-11-14" });
    expect(r.lowestInbox).toEqual({ value: 0, day: "2026-11-14" });
    expect(r.firstZero?.day).toBe("2026-11-14");
    expect(r.backlogGone?.day).toBe("2026-11-14");
    expect(r.bestRun).toEqual({ value: 2, day: "2026-11-15", extra: "2026-11-14" });
    expect(r.d100?.day).toBe("2026-11-14");
    const rows = recordRows(r, "week", TODAY);
    expect(rows.find((x) => x.id === "mostHandled")!.isNew).toBe(false);
    expect(recordRows(r, "month", TODAY).find((x) => x.id === "mostHandled")!.isNew).toBe(true);
    expect(C.next(nextMilestone(2051), nextMilestone(2051) - 2051)).toBe("Next: 2,500 decisions · 449 to go");
    expect(milestonesUpTo(31000)).toEqual([100, 500, 1000, 2500, 5000, 10000, 20000, 30000]);
    expect(C.recMilestone(1000)).toBe("1,000th decision");
  });

  it("fastest reply week: whole calendar weeks after counting began, never the week under way", () => {
    const start = { day: "2026-11-04", inbox: 50 };
    const fast = (day: string) => mail(day, { replies: 5, replyHist: hist(1, 5) });
    const slow = (day: string) => mail(day, { replies: 5, replyHist: hist(9, 5) });
    // Before counting began, and this week (Mon 30 Nov - today), are faster but never count.
    const d = data({ start, mail: [fast("2026-10-20"), slow("2026-11-02"), slow("2026-11-10"), fast("2026-11-01"), fast("2026-12-01")] });
    const r = computeRecords(d, 1);
    expect(r[FASTEST_WEEK]).toEqual({ value: Math.round(histMedian(hist(9, 5))!), day: "2026-11-09" });
    expect(recordRows(r, "all", TODAY).find((x) => x.id === FASTEST_WEEK)).toBeTruthy();
    // The old rolling-block record is never shown.
    expect(recordRows({ fastestReplyWeek: { value: 1, day: TODAY } }, "all", TODAY)).toEqual([]);
  });

  it("an off stretch does not break the best run; records only improve", () => {
    expect(bestRun(["2026-11-01", "2026-11-02", "2026-11-05"], [["2026-11-03", "2026-11-05"]])?.len).toBe(3);
    expect(bestRun(["2026-11-01", "2026-11-02", "2026-11-05"], [])?.len).toBe(2);
    const stored = { mostHandled: { value: 412, day: "2026-11-14" } };
    expect(mergeRecords(stored, { mostHandled: { value: 300, day: TODAY } }, TODAY).mostHandled.value).toBe(412);
    expect(mergeRecords({ mostHandled: { value: 50, day: TODAY } }, { mostHandled: { value: 47, day: TODAY } }, TODAY).mostHandled.value).toBe(47);
  });
});

describe("recap and copy", () => {
  it("the Last week line from 20 decisions, once per week", () => {
    const counts = [row("2026-11-24", "done", 19)];
    expect(recap(data({ counts }), "mouse", 1)).toBeNull();
    const r = recap(data({ counts: [row("2026-11-24", "done", 20)] }), "mouse", 1);
    expect(r).toEqual({ week: "2026-11-30", text: "20 handled" });
    expect(recap(data({ counts: [row("2026-11-24", "done", 20)], recapWeek: "2026-11-30" }), "mouse", 1)).toBeNull();
  });

  it("every empty state's exact copy; no '!' or emoji in the insights block", () => {
    expect(C.emptyReplies).toBe("Reply times appear after you’ve answered a few people.");
    expect(C.emptyWords).toBe("Every word you send from Peregrine counts here.");
    expect(C.emptyProfile).toBe("Your profile needs two weeks of mail.");
    expect(C.emptyTraits(112)).toBe("How you handle mail appears after 300 decisions (you’re at 112).");
    expect(C.sampledOnly).toBe("Your inbox count is sampled while Peregrine is open. The line starts tomorrow.");
    const all: string[] = [];
    const walk = (v: unknown) => {
      if (typeof v === "string") all.push(v);
      else if (Array.isArray(v)) v.forEach(walk);
      else if (typeof v === "function") {
        try {
          walk((v as (...a: unknown[]) => unknown)(3, 4, 5, 6));
        } catch {
          /* needs other args */
        }
      } else if (v && typeof v === "object") Object.values(v).forEach(walk);
    };
    walk(C);
    expect(all.length).toBeGreaterThan(60);
    for (const s of all) {
      expect(s).not.toMatch(/!/);
      expect(s).not.toMatch(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u);
    }
  });
});

describe("share image and the time zone", () => {
  it("the canvas receives card 1's fields only", () => {
    const calls: string[] = [];
    const ctx: Ctx2D = { fillStyle: "", font: "", textBaseline: "alphabetic", fillRect: () => {}, fillText: (t) => void calls.push(t) };
    drawShare(ctx, { main: "~3 h 40 min", label: "Time bought back", line: "4,102 clicks you didn’t make · 2,051 decisions" });
    expect([...calls].sort()).toEqual([...shareLines({ main: "~3 h 40 min", label: "Time bought back", line: "4,102 clicks you didn’t make · 2,051 decisions" })].sort());
    expect(calls.join(" ")).not.toMatch(/@|Priya/);
  });

  it("offsets: one entry per change, found to the minute", () => {
    const change = 1_000_000;
    const tz = tzArg(0, 3_000_000, (s) => (s >= change ? 60 : 0));
    expect(tz.offsets.length).toBe(2);
    expect(Math.abs(tz.offsets[1][0] - change)).toBeLessThanOrEqual(60);
    expect(tz.offsets[1][1]).toBe(60);
  });
});
