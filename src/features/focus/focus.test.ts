import { describe, expect, it } from "vitest";
import type { ThreadRow, View } from "../../lib/api";
import type { FocusItem, FocusSignals, ThinkLaterEntry } from "./api";
import { FocusSession, signalChips } from "./session";
import { ThinkLaterStore } from "./thinkLaterStore";

const INBOX: View = { kind: "role", role: "inbox" };
const PILE: View = { kind: "role", role: "thinklater" };
const sig = (p: Partial<FocusSignals> = {}): FocusSignals => ({ person: true, direct: true, waiting: true, ask: false, known: false, unread: false, score: 56, ...p });
const row = (id: string): ThreadRow => ({ id, accountId: "a", subject: id, snippet: "", participants: [], messageCount: 1, unread: true, starred: false, hasAttachments: false, lastMessageAt: 1 });
const items = (...ids: string[]): FocusItem[] => ids.map((id) => ({ row: row(id), signals: sig() }));

describe("FocusSession", () => {
  it("walks the queue: decisions open the next, skipped ones stay left", () => {
    const s = new FocusSession(INBOX);
    expect(s.phase).toBe("loading");
    s.append(items("a", "b", "c", "d"), 4);
    expect(s.currentId).toBe("a");
    expect(s.left()).toBe(4);
    s.decide("a", "done");
    expect(s.currentId).toBe("b");
    expect(s.left()).toBe(3);
    s.skip();
    expect(s.currentId).toBe("c");
    expect(s.left()).toBe(3);
    expect(s.skipped.has("b")).toBe(true);
    s.decide("c", "thinking");
    s.decide("d", "replied");
    // Only the skipped one is left: the walk ends there, and ↵ goes through it again.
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

  it("K goes back to the previous undecided one, skipped ones included", () => {
    const s = new FocusSession(INBOX);
    s.append(items("a", "b", "c"), 3);
    s.skip();
    s.decide("b", "done");
    expect(s.currentId).toBe("c");
    expect(s.back()).toBe(true);
    expect(s.currentId).toBe("a");
    expect(s.back()).toBe(false);
  });

  it("Z returns to the conversation whose decision it undid", () => {
    const s = new FocusSession(INBOX);
    s.append(items("a", "b", "c"), 3);
    s.decide("a", "done");
    s.decide("b", "snoozed");
    expect(s.currentId).toBe("c");
    expect(s.undecide(["b"])).toBe(true);
    expect(s.currentId).toBe("b");
    expect(s.left()).toBe(2);
    expect(s.lastDecided()).toBe("a");
    // An action on something that was never decided (S, U) changes nothing.
    expect(s.undecide(["zz"])).toBe(false);
  });

  it("a decision taken back without Z (a send failed later) leaves the walk where it is", () => {
    const s = new FocusSession(INBOX);
    s.append(items("a", "b", "c"), 3);
    s.decide("a", "replied");
    expect(s.currentId).toBe("b");
    expect(s.undecide(["a"], { stay: true })).toBe(true);
    expect(s.currentId).toBe("b");
    expect(s.skipped.has("a")).toBe(true);
    expect(s.left()).toBe(3);
    expect(s.back()).toBe(true);
    expect(s.currentId).toBe("a");
  });

  it("pages: the end of the loaded queue waits for more, then carries on", () => {
    const s = new FocusSession(INBOX);
    s.append(items("a", "b"), 5);
    expect(s.left()).toBe(5);
    expect(s.startTotal).toBe(5);
    s.decide("a", "done");
    s.decide("b", "done");
    expect(s.phase).toBe("fetching");
    expect(s.seenIds()).toEqual(["a", "b"]);
    s.append(items("c", "d", "e"), 3);
    expect(s.currentId).toBe("c");
    expect(s.left()).toBe(3);
    expect(s.ahead(3)).toEqual(["d", "e"]);
  });

  it("after a reorder, earlier decisions neither shrink 'left' nor break Z", () => {
    // focusStore.reorder: a new session carrying the earlier decisions, their ids skipped.
    const s = new FocusSession(INBOX);
    s.decided.set("old", "done");
    s.append(items("a", "b"), 2);
    expect(s.left()).toBe(2);
    expect(s.undecide(["old"])).toBe(true);
    expect(s.currentId).toBe("a");
    expect(s.phase).toBe("walking");
  });

  it("a decision on a conversation outside the walk does nothing", () => {
    const s = new FocusSession(INBOX);
    s.append(items("a"), 1);
    expect(s.decide("nope", "done")).toBe(false);
    expect(s.currentId).toBe("a");
  });

  it("an empty view ends at once; a failure says why", () => {
    const s = new FocusSession(INBOX);
    s.append([], 0);
    expect(s.phase).toBe("ended");
    const f = new FocusSession(INBOX);
    f.fail("focus works on Inbox, a split, a mailbox or Think later");
    expect(f.phase).toBe("ended");
    expect(f.error).toMatch(/Inbox/);
  });

  it("chips say why a conversation is where it is", () => {
    expect(signalChips(sig({ known: true }))).toEqual(["Person", "To you", "Waiting on you", "You’ve written to them"]);
    expect(signalChips(sig({ person: false, direct: false, waiting: false }))).toEqual(["Automated", "Cc or list"]);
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
