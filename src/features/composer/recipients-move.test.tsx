// Recipient chips that move (recipientMoves.ts, ChipMenu.tsx) and suggestions that say how you
// use each address (recency.ts, SuggestionRow.tsx, the mock's ranking).
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { Participant } from "../../lib/api";
import type { ContactRecency, ContactSuggestion } from "../../lib/contacts";
import { moveRecipient, undoMove, type Lists } from "./recipientMoves";
import { chipChordAction, chipMenuItems } from "./ChipMenu";
import { ago, cleanSubject, detailParts, recencyNote, recentBadges } from "./recency";
import { SuggestionRow } from "./SuggestionRow";
import { MIRA, mockRecency, rankMock } from "./mockContacts";

const P = (email: string, name: string | null = null): Participant => ({ name, email });
const L = (to: string[], cc: string[] = [], bcc: string[] = []): Lists => ({ to: to.map((e) => P(e)), cc: cc.map((e) => P(e)), bcc: bcc.map((e) => P(e)) });
const emails = (l: Lists) => ({ to: l.to.map((p) => p.email), cc: l.cc.map((p) => p.email), bcc: l.bcc.map((p) => p.email) });

describe("moving recipients", () => {
  it("moves between fields, at an index or the end, and undoes to the same place", () => {
    const l = L(["a@x", "b@x", "c@x"], ["d@x"]);
    const r = moveRecipient(l, "B@X", "to", "cc", 0)!;
    expect(emails(r.lists)).toEqual({ to: ["a@x", "c@x"], cc: ["b@x", "d@x"], bcc: [] });
    expect(r.step).toEqual({ email: "b@x", participant: P("b@x"), from: "to", fromIndex: 1, to: "cc", merged: false });
    expect(emails(undoMove(r.lists, r.step)!)).toEqual(emails(l));
    const end = moveRecipient(l, "a@x", "to", "bcc")!;
    expect(emails(end.lists).bcc).toEqual(["a@x"]);
  });

  it("never duplicates: an address already in the target only leaves the source, and comes back on undo", () => {
    const l = L(["a@x", "b@x"], ["B@x"]);
    const r = moveRecipient(l, "b@x", "to", "cc")!;
    expect(emails(r.lists)).toEqual({ to: ["a@x"], cc: ["B@x"], bcc: [] });
    expect(r.step.merged).toBe(true);
    expect(emails(undoMove(r.lists, r.step)!)).toEqual(emails(l));
  });

  it("reorders within a field; dropping a chip on its own place is no move", () => {
    const l = L(["a@x", "b@x", "c@x"]);
    expect(emails(moveRecipient(l, "a@x", "to", "to", 3)!.lists).to).toEqual(["b@x", "c@x", "a@x"]);
    expect(emails(moveRecipient(l, "c@x", "to", "to", 0)!.lists).to).toEqual(["c@x", "a@x", "b@x"]);
    expect(moveRecipient(l, "b@x", "to", "to", 1)).toBeNull();
    expect(moveRecipient(l, "b@x", "to", "to", 2)).toBeNull();
    const r = moveRecipient(l, "a@x", "to", "to", 2)!;
    expect(emails(r.lists).to).toEqual(["b@x", "a@x", "c@x"]);
    expect(emails(undoMove(r.lists, r.step)!).to).toEqual(["a@x", "b@x", "c@x"]);
    expect(moveRecipient(l, "zz@x", "to", "cc")).toBeNull();
  });

  it("an undo that no longer fits (the chip was removed or put back by hand) does nothing", () => {
    const r = moveRecipient(L(["a@x"]), "a@x", "to", "cc")!;
    expect(undoMove(L([], []), r.step)).toBeNull();
    expect(undoMove(L(["a@x"], ["a@x"]), r.step)).toBeNull();
  });

  it("chip keys: ⌥⌘T / ⌥⌘C / ⌥⌘B move (not to the same field), ⌘C copies, ⌫ removes", () => {
    expect(chipChordAction("mod+alt+b", "to")).toEqual({ kind: "move", to: "bcc" });
    expect(chipChordAction("mod+alt+t", "cc")).toEqual({ kind: "move", to: "to" });
    expect(chipChordAction("mod+alt+c", "cc")).toBeNull();
    expect(chipChordAction("mod+c", "to")).toEqual({ kind: "copy" });
    expect(chipChordAction("backspace", "to")).toEqual({ kind: "remove" });
    expect(chipChordAction("x", "to")).toBeNull();
  });

  it("the chip menu offers the other two fields with their keys, then copy, edit, remove", () => {
    expect(chipMenuItems("cc").map((i) => [i.label, i.keys.join("")])).toEqual([
      ["Move to To", "⌘⌥T"],
      ["Move to Bcc", "⌘⌥B"],
      ["Copy address", "⌘C"],
      ["Edit", ""],
      ["Remove", "⌫"],
    ]);
  });
});

const NOW = Date.UTC(2026, 11, 2, 10) / 1000; // Wed 2 Dec 2026 10:00 UTC
const D = 86_400;

describe("recency words", () => {
  it("says the more recent direction, quietly", () => {
    expect(recencyNote({ lastSent: NOW - 2 * D, lastReceived: NOW - 5 * D, sent90: 3, received90: 1, threads: [] }, NOW)).toEqual({ text: "You emailed 2d ago", tone: "fresh" });
    expect(recencyNote({ lastReceived: NOW - D, sent90: 0, received90: 1, threads: [] }, NOW)).toEqual({ text: "Wrote to you yesterday", tone: "fresh" });
    expect(recencyNote({ lastSent: NOW - 200 * D, sent90: 0, received90: 0, threads: [] }, NOW)).toEqual({ text: "No mail in 6 months", tone: "stale" });
    expect(recencyNote({ lastSent: NOW - 500 * D, sent90: 0, received90: 0, threads: [] }, NOW)?.text).toBe("No mail in over a year");
    expect(recencyNote({ sent90: 0, received90: 0, threads: [] }, NOW)).toEqual({ text: "No mail yet", tone: "none" });
    expect(recencyNote(undefined, NOW)).toBeNull();
  });

  it("relative times", () => {
    expect(ago(NOW - 60, NOW)).toBe("today");
    expect(ago(NOW - 3 * D, NOW)).toBe("3d ago");
    expect(ago(NOW - 21 * D, NOW)).toBe("3w ago");
    expect(ago(NOW - 100 * D, NOW)).toBe("3mo ago");
    expect(ago(NOW - 800 * D, NOW)).toBe("2y ago");
    expect(cleanSubject("Re: Fwd: RE: Plans")).toBe("Plans");
    expect(cleanSubject("Re: ")).toBe("(no subject)");
  });

  it("the highlighted row's detail: the last two conversations, how often lately", () => {
    const d = detailParts({ lastSent: NOW - D, sent90: 30, received90: 2, threads: [{ threadId: "t", subject: "Re: Q3 plan", date: NOW - D }, { threadId: "u", subject: "Offsite", date: NOW - 9 * D }] }, NOW)!;
    expect(d.threads.map((t) => t.subject)).toEqual(["Q3 plan", "Offsite"]);
    expect(d.counts).toBe("you wrote 24+×, they wrote 2× in 90 days");
    expect(detailParts({ sent90: 0, received90: 0, threads: [] }, NOW)).toBeNull();
  });

  it("a Recent badge goes on the person's address in current use, only when they have several", () => {
    const list: ContactSuggestion[] = MIRA.map((m) => ({ ...m.p, recency: m.r(NOW) }));
    expect([...recentBadges(list, NOW)]).toEqual(["mira@castell.studio"]);
    expect(recentBadges(list.slice(1, 2), NOW).size).toBe(0);
    expect(recentBadges([{ ...list[1] }, { ...list[2], recency: undefined }], NOW)).toEqual(new Set(["mira.castell@fastmail.example"]));
    expect(recentBadges([P("a@x"), P("b@x")], NOW).size).toBe(0); // no names: no person to group by
  });

  it("the badge follows sending (like the ranking), and never marks an address out of use", () => {
    const ana = (email: string, r: Partial<ContactRecency>): ContactSuggestion => ({ name: "Ana Ruiz", email, recency: { sent90: 0, received90: 0, threads: [], ...r } });
    // You email work (5 days ago); personal wrote to you yesterday: the badge is on work.
    const work = ana("ana@work.test", { lastSent: NOW - 5 * D, sent90: 6 });
    const personal = ana("ana@home.test", { lastReceived: NOW - D, received90: 1 });
    expect([...recentBadges([personal, work], NOW)]).toEqual(["ana@work.test"]);
    // Emailed 400 days ago and a new address with no mail: nothing is current, no badge.
    const old = ana("aruiz@oldco.test", { lastSent: NOW - 400 * D });
    expect(recentBadges([old, ana("ana@new.test", {})], NOW).size).toBe(0);
    // None emailed lately: the one they wrote from last (within the window).
    expect([...recentBadges([old, personal], NOW)]).toEqual(["ana@home.test"]);
    expect(recentBadges([old, ana("a2@x.test", { lastReceived: NOW - 300 * D })], NOW).size).toBe(0);
  });
});

describe("suggestion rows", () => {
  const rows: ContactSuggestion[] = MIRA.map((m) => ({ ...m.p, recency: m.r(NOW) }));

  it("render name, address, badge and note; the highlighted one adds its conversations", () => {
    const html = renderToStaticMarkup(<SuggestionRow id="s0" s={rows[0]} active recent now={NOW} />);
    expect(html).toContain('class="sug-email">mira@castell.studio<');
    expect(html).toContain(">Recent<");
    expect(html).toContain("You emailed 2d ago");
    expect(html).toContain("Brand refresh — round 2");
    expect(html).toContain('aria-selected="true"');
    const quiet = renderToStaticMarkup(<SuggestionRow id="s2" s={rows[2]} active={false} recent={false} now={NOW} />);
    expect(quiet).toContain("No mail in 6 months");
    expect(quiet).not.toContain("sug-detail");
    expect(quiet).not.toContain("Recent<");
  });

  it("an address without a name is still the one .sug-email (and no note before the index is built)", () => {
    const html = renderToStaticMarkup(<SuggestionRow id="s" s={P("zed@x.test")} active={false} recent={false} now={NOW} />);
    expect(html).toBe('<li id="s" role="option" aria-selected="false" class="sug" data-email="zed@x.test"><span class="sug-line"><span class="sug-email sug-email--only">zed@x.test</span></span></li>');
  });

  it("the mock ranks a name with three addresses like the core: the one you use first", () => {
    const shuffled = [rows[2], rows[1], rows[0]];
    expect(rankMock(shuffled, "mira", NOW).map((s) => s.email)).toEqual(["mira@castell.studio", "mira.castell@fastmail.example", "mcastell@oldagency.example"]);
    // Like the core: real use beats a name or address that merely starts with what was typed.
    const ruiz: ContactSuggestion[] = [
      { name: "Bo Ruiz", email: "ruiz.b@x.test", recency: { sent90: 0, received90: 0, threads: [] } },
      { name: "Ana Ruiz", email: "ana@larkhill.test", recency: { lastSent: NOW - 2 * D, sent90: 3, received90: 0, threads: [] } },
      { name: "Cy Ruiz", email: "cy@x.test", recency: { sent90: 0, received90: 0, threads: [] } },
    ];
    expect(rankMock(ruiz, "ruiz", NOW).map((s) => s.email)).toEqual(["ana@larkhill.test", "ruiz.b@x.test", "cy@x.test"]);
    expect(rankMock(ruiz, "cy@x.test", NOW)[0].email).toBe("cy@x.test");
    expect(mockRecency("someone@else.example", 3, NOW)).toEqual(mockRecency("someone@else.example", 3, NOW));
  });
});
