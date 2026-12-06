import { describe, expect, it } from "vitest";
import type { ThreadRow, View } from "../../lib/api";
import type { FocusItem, FocusQueue, FocusSignals, ThinkLaterEntry } from "./api";
import { FocusSession, batchChip, signalChips } from "./session";
import { ThinkLaterStore } from "./thinkLaterStore";
import { railSegments } from "./FocusChrome";
import { route, sectionLabel, smartSection, type RouteRow } from "./routing";

const INBOX: View = { kind: "role", role: "inbox" };
const PILE: View = { kind: "role", role: "thinklater" };
const ARG = { id: "1", t0: 1_000_000, tzOffsetMin: 0 };
const sig = (p: Partial<FocusSignals> = {}): FocusSignals => ({ person: true, direct: true, waiting: true, waitingSecs: 3 * 86400, ask: false, known: false, unread: false, ...p });
const row = (id: string): ThreadRow => ({ id, accountId: "a", subject: id, snippet: "", participants: [], messageCount: 1, unread: true, starred: false, hasAttachments: false, lastMessageAt: 1 });

/** A walk's order: sections of ids, e.g. [["needs", ["a", "b"]], ["today", ["c"]]]. */
type Layout = [string, string[]][];

/** A page of `layout` for positions [from, from + limit), skipping `skip` (as Rust serves it). */
function page(layout: Layout, opts: { from?: string; limit?: number; skip?: string[]; decided?: string[]; include?: string[] } = {}): FocusQueue {
  const flat: { id: string; section: string; pos: number }[] = [];
  const sections = layout.map(([id, ids]) => {
    const start = flat.length;
    for (const x of ids) flat.push({ id: x, section: id, pos: flat.length });
    return { id, label: sectionLabel(id, 2026), total: ids.length, left: ids.filter((x) => !opts.decided?.includes(x)).length, start };
  });
  const start = opts.from ? sections.find((s) => s.id === opts.from)!.start : 0;
  const limit = opts.limit ?? 50;
  const items: FocusItem[] = [];
  let end = flat.length;
  for (let p = start; p < flat.length; p++) {
    const f = flat[p];
    if (opts.skip?.includes(f.id) || opts.decided?.includes(f.id)) continue;
    if (items.length === limit) {
      end = p;
      break;
    }
    items.push({ row: row(f.id), pos: p, section: f.section, signals: sig() });
  }
  for (const f of flat) if (opts.include?.includes(f.id) && !items.some((x) => x.pos === f.pos)) items.push({ row: row(f.id), pos: f.pos, section: f.section, signals: sig() });
  return { total: sections.reduce((n, s) => n + s.left, 0), version: 1, partial: false, sections, items, span: [start, end] };
}

const L1: Layout = [
  ["needs", ["a", "b"]],
  ["today", ["c", "d"]],
  ["m:2026-11", ["e", "f", "g"]],
];

describe("FocusSession", () => {
  it("walks the queue: decisions open the next, skipped ones stay left", () => {
    const s = new FocusSession(INBOX, ARG, "smart");
    expect(s.phase).toBe("loading");
    s.append(page([["today", ["a", "b", "c", "d"]]]));
    expect(s.currentId).toBe("a");
    expect(s.left()).toBe(4);
    s.decide("a", "done");
    expect(s.currentId).toBe("b");
    expect(s.left()).toBe(3);
    s.skip();
    expect(s.currentId).toBe("c");
    expect(s.left()).toBe(3);
    expect(s.skippedCount()).toBe(1);
    s.decide("c", "thinking");
    s.decide("d", "replied");
    expect(s.phase).toBe("ended");
    expect(s.current).toBeNull();
    expect(s.left()).toBe(1);
    expect(s.stats()).toEqual({ done: 1, replied: 1, snoozed: 0, thinking: 1, inbox: 0 });
    // The end card says "reminders set", never "snoozed" (docs/remind-me.md §7).
    expect(FocusSession.summary({ done: 2, replied: 0, snoozed: 3, thinking: 0, inbox: 0 })).toEqual(["2 done", "3 reminders set"]);
    expect(FocusSession.summary({ done: 0, replied: 0, snoozed: 1, thinking: 0, inbox: 0 })).toEqual(["1 reminder set"]);
    expect(s.revisitSkipped()).toBe(true);
    expect(s.currentId).toBe("b");
  });

  it("K goes back to the previous undecided one, skipped ones included; Z returns to the decided one", () => {
    const s = new FocusSession(INBOX, ARG, "smart");
    s.append(page([["today", ["a", "b", "c"]]]));
    s.skip();
    s.decide("b", "done");
    expect(s.currentId).toBe("c");
    expect(s.back()).toBe(true);
    expect(s.currentId).toBe("a");
    expect(s.back()).toBe(false);
    s.decide("a", "snoozed");
    expect(s.currentId).toBe("c");
    expect(s.undecide(["a"])).toBe(true);
    expect(s.currentId).toBe("a");
    expect(s.lastDecided()).toBe("b");
    expect(s.undecide(["zz"])).toBe(false);
  });

  it("a decision taken back without Z (a send failed later) leaves the walk where it is", () => {
    const s = new FocusSession(INBOX, ARG, "smart");
    s.append(page([["today", ["a", "b", "c"]]]));
    s.decide("a", "replied");
    expect(s.undecide(["a"], { stay: true })).toBe(true);
    expect(s.currentId).toBe("b");
    expect(s.skipped.has("a")).toBe(true);
    expect(s.left()).toBe(3);
    expect(s.back()).toBe(true);
    expect(s.currentId).toBe("a");
  });

  it("pages: the walk waits at an unloaded position, then carries on in order", () => {
    const s = new FocusSession(INBOX, ARG, "smart");
    s.append(page(L1, { limit: 2 }));
    expect(s.left()).toBe(7);
    expect(s.startTotal).toBe(7);
    s.decide("a", "done");
    s.decide("b", "done");
    expect(s.phase).toBe("fetching");
    expect(s.waitingAt).toEqual({ pos: 2, section: "today" });
    s.append(page(L1, { from: "today", skip: s.seenIds(), decided: ["a", "b"], limit: 3 }), "smart", ["a", "b"]);
    expect(s.currentId).toBe("c");
    expect(s.left()).toBe(5);
    expect(s.sectionLeft("today")).toBe(2);
    expect(s.ahead(3)).toEqual(["d", "e"]);
  });

  it("left() and sectionLeft() count decisions at once, before Rust answers", () => {
    const s = new FocusSession(INBOX, ARG, "smart");
    s.append(page(L1));
    s.decide("a", "done");
    expect(s.sectionLeft("needs")).toBe(1);
    expect(s.left()).toBe(6);
    s.undecide(["a"]);
    expect(s.sectionLeft("needs")).toBe(2);
    expect(s.left()).toBe(7);
  });

  it("] skips the rest of the section; [ goes to the previous section's first undecided", () => {
    const s = new FocusSession(INBOX, ARG, "smart");
    s.append(page(L1));
    expect(s.currentSection()?.id).toBe("needs");
    expect(s.nextSection()).toBe(true);
    expect(s.currentId).toBe("c");
    expect(s.skippedCount()).toBe(2);
    expect(s.sectionSkipped("needs")).toBe(2);
    s.decide("c", "done");
    expect(s.prevSection()).toBe(true);
    expect(s.currentId).toBe("a");
    expect(s.skippedCount()).toBe(0);
  });

  it("] past a section whose rest is not loaded counts that rest as skipped, and the walk never fetches it", () => {
    const s = new FocusSession(INBOX, ARG, "smart");
    s.append(page(L1, { limit: 1 }));
    expect(s.currentId).toBe("a");
    expect(s.nextSection()).toBe(true);
    expect(s.phase).toBe("fetching");
    expect(s.waitingAt?.section).toBe("today");
    s.append(page(L1, { from: "today", skip: s.seenIds() }));
    expect(s.currentId).toBe("c");
    expect(s.sectionSkipped("needs")).toBe(2);
    // Revisiting the skipped ones walks them again from the first.
    s.decide("c", "done");
    s.decide("d", "done");
    // Sections 1-3 are through (their skipped ones wait): the checkpoint offers them first.
    expect(s.phase).toBe("checkpoint");
    expect(s.earlySkipped()).toBe(2);
    expect(s.continueAfterCheckpoint()).toBe(true);
    s.decide("e", "done");
    s.decide("f", "done");
    s.decide("g", "done");
    expect(s.phase).toBe("ended");
    expect(s.skippedCount()).toBe(2);
    expect(s.revisitSkipped()).toBe(true);
    expect(s.currentId).toBe("a");
  });

  it("checkpoint: Smart leaves sections 1-3 for the backlog after a decision there; once; ↵ continues", () => {
    const s = new FocusSession(INBOX, ARG, "smart");
    s.append(page(L1));
    for (const id of ["a", "b", "c", "d"]) s.decide(id, "done");
    expect(s.phase).toBe("checkpoint");
    expect(s.current).toBeNull();
    expect(s.checkpointNext()?.id).toBe("m:2026-11");
    expect(s.continueAfterCheckpoint()).toBe(true);
    expect(s.currentId).toBe("e");
    // Not again in the same session.
    s.prevSection();
    s.undecide(["d"]);
    s.decide("d", "done");
    expect(s.phase).toBe("walking");
  });

  it("checkpoint with skipped ones in sections 1-3: ↵ goes through those first", () => {
    const s = new FocusSession(INBOX, ARG, "smart");
    s.append(page(L1));
    s.decide("a", "done");
    s.skip();
    s.decide("c", "done");
    s.decide("d", "done");
    expect(s.phase).toBe("checkpoint");
    expect(s.earlySkipped()).toBe(1);
    expect(s.revisitSkipped()).toBe(true);
    expect(s.currentId).toBe("b");
  });

  it("no checkpoint without a decision in sections 1-3, or outside Smart", () => {
    const s = new FocusSession(INBOX, ARG, "smart");
    s.append(page(L1));
    s.nextSection();
    s.nextSection();
    expect(s.phase).toBe("walking");
    expect(s.currentId).toBe("e");
    const n = new FocusSession(INBOX, ARG, "newest");
    n.append(page(L1), "newest");
    for (const id of ["a", "b", "c", "d"]) n.decide(id, "done");
    expect(n.phase).toBe("walking");
  });

  it("reorder: every order keeps its own cursor; a new order starts at its first undecided; decided and skipped are shared", () => {
    const s = new FocusSession(INBOX, ARG, "smart");
    s.append(page(L1));
    s.decide("a", "done");
    s.skip();
    expect(s.currentId).toBe("c");
    // Newest: not loaded yet; the store asks for its first page.
    expect(s.reorder("newest")).toBe(true);
    expect(s.phase).toBe("loading");
    const newest: Layout = [["today", ["g", "c", "a", "b"]], ["m:2026-11", ["d", "e", "f"]]];
    s.append(page(newest, { decided: ["a"] }), "newest", ["a"]);
    // Its own head, not the conversation Smart was on (I4).
    expect(s.currentId).toBe("g");
    expect(s.left()).toBe(6);
    s.decide("g", "done");
    expect(s.currentId).toBe("c");
    // Back to Smart: no request, Smart's own conversation (I3), not Newest's.
    expect(s.reorder("smart")).toBe(false);
    expect(s.currentId).toBe("c");
    expect(s.left()).toBe(5);
    expect(s.skipped.has("b")).toBe(true);
    // And Newest resumes on its own.
    s.decide("c", "done");
    expect(s.reorder("newest")).toBe(false);
    expect(s.currentId).toBe("d");
  });

  it("reorder: starting in Newest, Smart opens in Needs you even when Newest's conversation is loaded in Smart", () => {
    const s = new FocusSession(INBOX, ARG, "newest");
    const newest: Layout = [["today", ["c", "d", "a", "b"]], ["m:2026-11", ["e", "f", "g"]]];
    s.append(page(newest), "newest");
    expect(s.currentId).toBe("c");
    s.reorder("smart");
    s.append(page(L1), "smart");
    expect(s.currentSection()?.id).toBe("needs");
    expect(s.currentId).toBe("a");
  });

  it("reorder across pages: Smart → Newest → K K → Smart returns to Smart's conversation", () => {
    // 120 conversations; Smart reverses Newest's order. Pages of 50.
    const ids = Array.from({ length: 120 }, (_, i) => `t${i}`);
    const smart: Layout = [["needs", ids.slice(0, 10)], ["today", ids.slice(10, 60)], ["m:2026-11", ids.slice(60)]];
    const newest: Layout = [["today", [...ids].reverse().slice(0, 70)], ["m:2026-11", [...ids].reverse().slice(70)]];
    const s = new FocusSession(INBOX, ARG, "smart");
    s.append(page(smart));
    for (let i = 0; i < 45; i++) s.decide(s.currentId!, "done");
    expect(s.currentId).toBe("t45");
    s.append(page(smart, { skip: s.seenIds(), decided: [...s.decided.keys()] }), "smart", [...s.decided.keys()]);
    for (let i = 0; i < 10; i++) s.decide(s.currentId!, "done");
    expect(s.currentId).toBe("t55");
    expect(s.reorder("newest")).toBe(true);
    const dec = [...s.decided.keys()];
    s.append(page(newest, { decided: dec }), "newest", dec);
    expect(s.currentId).toBe("t119");
    s.decide("t119", "done");
    s.decide("t118", "done");
    s.skip();
    expect(s.back()).toBe(true);
    expect(s.back()).toBe(false);
    expect(s.reorder("smart")).toBe(false);
    expect(s.currentId).toBe("t55");
    expect(s.currentSection()?.id).toBe("today");
  });

  it("the walk wraps: past the end with undecided rows behind the cursor, it goes to the first", () => {
    const s = new FocusSession(INBOX, ARG, "newest");
    s.append(page(L1), "newest");
    // Skipped in Newest, then walked again from Smart's rail: unskipped, but behind Newest's cursor.
    s.skip();
    s.skip();
    expect(s.currentId).toBe("c");
    s.reorder("smart");
    s.append(page([["needs", ["a", "b"]], ["today", ["c", "d", "e", "f", "g"]]]), "smart");
    s.jumpTo("needs");
    expect(s.currentId).toBe("a");
    s.reorder("newest");
    expect(s.currentId).toBe("c");
    for (const id of ["c", "d", "e", "f", "g"]) s.decide(id, "done");
    expect(s.phase).toBe("walking");
    expect(s.currentId).toBe("a");
    s.decide("a", "done");
    s.decide("b", "done");
    expect(s.phase).toBe("ended");
    expect(s.left()).toBe(0);
  });

  it("the end card's ↵ reaches what is left even when nothing was skipped", () => {
    const s = new FocusSession(INBOX, ARG, "smart");
    s.append(page([["today", ["a", "b"]]]));
    s.decide("a", "done");
    s.decide("b", "done");
    // Rust still counts one more (it was not in any loaded page, e.g. new to the view).
    s.walk.baseTotal = 3;
    expect(s.phase).toBe("ended");
    expect(s.skippedCount()).toBe(0);
    expect(s.left()).toBe(1);
    expect(s.revisitSkipped()).toBe(false);
  });

  it("after a reorder, earlier decisions neither shrink left twice nor break Z", () => {
    const s = new FocusSession(INBOX, ARG, "smart");
    s.append(page(L1));
    s.decide("a", "done");
    s.decide("b", "done");
    s.reorder("newest");
    const newest: Layout = [["today", ["g", "c", "a", "b"]], ["m:2026-11", ["d", "e", "f"]]];
    s.append(page(newest, { decided: ["a", "b"] }), "newest", ["a", "b"]);
    expect(s.left()).toBe(5);
    expect(s.lastDecided()).toBe("b");
    expect(s.undecide(["b"])).toBe(true);
    expect(s.left()).toBe(6);
    // b was never loaded in Newest: the store asks for it by id, and it is current on arrival.
    expect(s.returning).toBe("b");
    expect(s.currentId).toBe("g");
    s.append(page(newest, { skip: s.seenIds(), decided: ["a"], limit: 1, include: ["b"] }), "newest", ["a"]);
    expect(s.currentId).toBe("b");
    expect(s.returning).toBeNull();
    s.decide("b", "done");
    expect(s.currentId).toBe("d");
    s.undecide(["b"]);
    expect(s.currentId).toBe("b");
    s.reorder("smart");
    expect(s.left()).toBe(6);
    expect(s.sectionLeft("needs")).toBe(1);
  });

  it("section counts of an order go stale after deciding elsewhere until a refresh page lands", () => {
    const ids = Array.from({ length: 80 }, (_, i) => `t${i}`);
    const smart: Layout = [["needs", ids.slice(0, 5)], ["m:2026-11", ids.slice(5)]];
    const newest: Layout = [["m:2026-11", [...ids].reverse()]];
    const s = new FocusSession(INBOX, ARG, "smart");
    s.append(page(smart, { limit: 10 }));
    s.reorder("newest");
    s.append(page(newest, { limit: 50 }), "newest", []);
    for (let i = 0; i < 30; i++) s.decide(s.currentId!, "done");
    s.reorder("smart");
    // t50..t79 were decided in Newest and are not loaded in Smart.
    expect(s.sectionsStale()).toBe(true);
    const dec = [...s.decided.keys()];
    s.append(page(smart, { skip: s.seenIds(), decided: dec, limit: 1 }), "smart", dec);
    expect(s.sectionsStale()).toBe(false);
    expect(s.sectionLeft("m:2026-11")).toBe(45);
    expect(s.currentId).toBe("t0");
  });

  it("Z on the checkpoint card earns it again; going on from it spends it", () => {
    const s = new FocusSession(INBOX, ARG, "smart");
    s.append(page(L1));
    for (const id of ["a", "b", "c", "d"]) s.decide(id, "done");
    expect(s.phase).toBe("checkpoint");
    s.undecide(["d"]);
    expect(s.currentId).toBe("d");
    s.decide("d", "done");
    expect(s.phase).toBe("checkpoint");
  });

  it("a decision on a conversation outside the walk does nothing; failures say why", () => {
    const s = new FocusSession(INBOX, ARG, "smart");
    s.append(page([["today", ["a"]]]));
    expect(s.decide("nope", "done")).toBe(false);
    expect(s.currentId).toBe("a");
    const e = new FocusSession(INBOX, ARG, "smart");
    e.append(page([]));
    expect(e.phase).toBe("ended");
    const f = new FocusSession(INBOX, ARG, "smart");
    f.fail("focus works on Inbox, a split, a mailbox or Think later");
    expect(f.phase).toBe("ended");
    expect(f.error).toMatch(/Inbox/);
  });

  it("chips say why, from captured signals only: unknown is never shown", () => {
    expect(signalChips(sig({ known: true }))).toEqual(["Waiting 3 d", "To you", "You’ve written to them"]);
    expect(signalChips(sig({ person: false, direct: false, waiting: false }))).toEqual(["Automated"]);
    expect(signalChips(sig({ person: null, direct: null, waiting: true }))).toEqual([]);
    expect(signalChips(sig({ ask: true }), "m:2026-08")).toEqual(["Still waiting on you · 3 d", "To you", "Asks you (AI)"]);
    const it0: FocusItem = { row: row("x"), pos: 0, section: "today", signals: sig(), batch: { key: "b@x", label: "GitHub", index: 2, size: 12 } };
    expect(batchChip(it0)).toBe("GitHub · 3 of 12");
  });

  it("rail: one segment per section; months more than six back merge into Older", () => {
    const months = Array.from({ length: 9 }, (_, i) => {
      const m = 11 - i;
      const y = m > 0 ? 2026 : 2025;
      const mm = m > 0 ? m : m + 12;
      return { id: `m:${y}-${String(mm).padStart(2, "0")}`, label: "x", total: 10, left: 10, start: 0 };
    });
    const segs = railSegments([{ id: "needs", label: "Needs you", total: 3, left: 3, start: 0 }, ...months], () => 5);
    expect(segs.map((x) => x.id)).toEqual(["needs", "m:2026-11", "m:2026-10", "m:2026-09", "m:2026-08", "m:2026-07", "m:2026-06", "older"]);
    expect(segs[segs.length - 1].ids).toEqual(["m:2026-05", "m:2026-04", "m:2026-03"]);
    expect(segs[segs.length - 1].left).toBe(15);
  });
});

describe("Smart routing (the mock's copy of focus::build)", () => {
  const T0 = 1_796_205_600; // 2026-12-02 10:00 UTC
  const c = { t0: T0, tzMin: 0 };
  const r = (id: string, when: number, p: Partial<FocusSignals> = {}, primary: string | null = null): RouteRow => ({ id, ts: when, when, signals: sig({ waiting: false, direct: false, ...p }), primary });
  it("routes like Rust: needs (longest wait), today, week, months newest first, batches", () => {
    const rows = [
      r("aug", T0 - 120 * 86400),
      r("today", T0 - 3600),
      r("needs-new", T0 - 86400, { waiting: true, direct: true }),
      r("needs-old", T0 - 9 * 86400, { waiting: true, direct: true }),
      r("week", T0 - 3 * 86400),
      ...["b1", "b2", "b3"].map((id, i) => r(id, T0 - 50 * 86400 - i, { person: false }, "bot@x")),
      r("solo-bot", T0 - 49 * 86400, { person: false }, "other@x"),
    ];
    const out = route(rows, "smart", c);
    expect(out.order.map((x) => x.id)).toEqual(["needs-old", "needs-new", "today", "week", "b1", "b2", "b3", "solo-bot", "aug"]);
    expect(out.sections.map((x) => x.id)).toEqual(["needs", "today", "week", "m:2026-10", "m:2026-08"]);
    expect(out.batch[4]).toEqual({ index: 0, size: 3 });
    expect(smartSection(r("edge", T0 - 10 * 3600), c)).toBe("today");
    expect(sectionLabel("m:2025-08", 2026)).toBe("Backlog · Aug 2025");
  });
});

const entry = (id: string, p: Partial<ThinkLaterEntry> = {}): ThinkLaterEntry => ({ accountId: "a", threadId: id, addedAt: 1, resurfaceAt: null, backAt: null, backReason: null, unread: false, ...p });

describe("ThinkLaterStore", () => {
  it("hides parked conversations from the inbox views, and un-parked ones from the pile", () => {
    const s = new ThinkLaterStore();
    s.apply([entry("p"), entry("back", { backAt: 5, backReason: "time" })]);
    expect(s.hidesIn(INBOX, "p")).toBe(true);
    expect(s.hidesIn({ kind: "split", id: "x" }, "p")).toBe(true);
    // Back conversations are in the inbox again; other views never hide.
    expect(s.hidesIn(INBOX, "back")).toBe(false);
    expect(s.hidesIn({ kind: "role", role: "starred" }, "p")).toBe(false);
    expect(s.hidesIn(PILE, "p")).toBe(false);
    expect(s.hidesIn(PILE, "gone")).toBe(true);
    expect(s.count()).toBe(2);
  });

  it("parks optimistically, restores on failure or Z, and ignores a stale list", () => {
    const s = new ThinkLaterStore();
    s.apply([]);
    const change = s.park([{ id: "a", accountId: "x", unread: true }], 2_000);
    expect(s.isParked("a")).toBe(true);
    expect(s.parkedUnread()).toBe(1);
    expect(s.last).toBe(change);
    // A list read that started before the park would show the old pile: dropped.
    expect(s.apply([], -1)).toBe(false);
    expect(s.isParked("a")).toBe(true);
    s.restore(change);
    expect(s.has("a")).toBe(false);
    expect(s.last).toBeNull();
  });

  it("re-parking one that came back clears its time and marker", () => {
    const s = new ThinkLaterStore();
    s.apply([entry("a", { backAt: 9, backReason: "reply", resurfaceAt: 8 })]);
    s.park([{ id: "a", accountId: "a" }], null);
    expect(s.get("a")?.backAt).toBeNull();
    expect(s.get("a")?.resurfaceAt).toBeNull();
    const un = s.unpark(["a"]);
    expect(s.has("a")).toBe(false);
    s.restore(un);
    expect(s.isParked("a")).toBe(true);
  });
});
