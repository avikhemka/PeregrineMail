import { describe, expect, it } from "vitest";
import type { SplitRule, SplitSummary } from "./api";
import { describeRule, fromRule, newCond, parseAddressList, problems, toRule, validAddressOrDomain } from "./rules";
import { effectiveView, splitsEnabled, stepSplit } from "./useSplits";
import { nextWithMail } from "./SplitEmpty";

const strip = (r: SplitRule | null) => JSON.parse(JSON.stringify(r));

describe("rule builder (SPL-2)", () => {
  it("round-trips the default rules", () => {
    const important: SplitRule = { all: [{ addressedToMe: true }, { not: { mailingList: true } }] };
    const b = fromRule(important)!;
    expect(b.match).toBe("all");
    expect(b.conds.map((c) => [c.kind, c.negate])).toEqual([["addressedToMe", false], ["mailingList", true]]);
    // Negated booleans come back as {mailingList:false}: same meaning, simpler JSON.
    expect(strip(toRule(b))).toEqual({ all: [{ addressedToMe: true }, { mailingList: false }] });

    const team = fromRule({ internal: "sender" })!;
    expect(strip(toRule(team))).toEqual({ all: [{ internal: "sender" }] });
  });

  it("keeps lists and negated lists", () => {
    const r: SplitRule = { any: [{ from: ["acme.com", "ana@b.com"] }, { not: { mailbox: ["m1"] } }, { account: ["a1"] }] };
    expect(strip(toRule(fromRule(r)!))).toEqual(r);
  });

  it("refuses to flatten deeper nesting", () => {
    expect(fromRule({ all: [{ any: [{ hasAttachment: true }] }] })).toBeNull();
    expect(fromRule({ not: { all: [] } })).toBeNull();
    expect(describeRule({ all: [{ any: [] }] })).toBe("Custom rule");
  });

  it("flags empty lists and empty rules", () => {
    const c = newCond("from");
    expect(problems({ match: "all", conds: [c] })).toEqual(["“From” needs at least one value."]);
    expect(problems({ match: "all", conds: [] })[0]).toMatch(/every conversation/);
    expect(problems({ match: "any", conds: [] })[0]).toMatch(/matches nothing/);
    expect(problems({ match: "all", conds: [{ ...c, values: ["acme.com"] }] })).toEqual([]);
  });

  it("parses typed address lists", () => {
    expect(parseAddressList("Ana@Acme.com, acme.com;  b.org  acme.com,")).toEqual(["ana@acme.com", "acme.com", "b.org"]);
    expect(validAddressOrDomain("@acme.com")).toBe(true);
    expect(validAddressOrDomain("ana@acme.com")).toBe(true);
    expect(validAddressOrDomain("acme")).toBe(false);
  });

  it("describes rules in plain words", () => {
    expect(describeRule({ all: [{ addressedToMe: true }, { not: { mailingList: true } }] })).toBe("Sent to me directly · and Not a mailing list");
    expect(describeRule({ any: [{ from: ["a.com"] }, { mailbox: ["m1"] }] }, { mailbox: () => "Clients" })).toBe("From a.com · or In label or folder Clients");
    expect(describeRule(null)).toMatch(/other splits/);
  });
});

const S = (id: string, unread = 0, total = unread): SplitSummary => ({ id, name: id, unread, total, rules: id === "other" ? null : { mailingList: true }, error: null });

describe("split navigation (SPL-1, NAV-6)", () => {
  const list = [S("imp", 2), S("team"), S("news", 5), S("other", 0, 3)];
  it("Tab / Shift+Tab wrap", () => {
    expect(stepSplit(list, "imp", 1)).toBe("team");
    expect(stepSplit(list, "other", 1)).toBe("imp");
    expect(stepSplit(list, "imp", -1)).toBe("other");
    expect(stepSplit(list, "gone", 1)).toBe("imp");
  });
  it("splits are on only with something besides Other", () => {
    expect(splitsEnabled([S("other")])).toBe(false);
    expect(splitsEnabled([])).toBe(false);
    expect(splitsEnabled(null)).toBe(false);
    expect(splitsEnabled(list)).toBe(true);
  });
  it("inbox shows its first split; missing splits fall back", () => {
    expect(effectiveView({ kind: "role", role: "inbox" }, list)).toEqual({ kind: "split", id: "imp" });
    expect(effectiveView({ kind: "role", role: "inbox" }, null)).toEqual({ kind: "role", role: "inbox" });
    expect(effectiveView({ kind: "split", id: "gone" }, list)).toEqual({ kind: "split", id: "imp" });
    expect(effectiveView({ kind: "split", id: "news" }, [S("other")])).toEqual({ kind: "role", role: "inbox" });
    expect(effectiveView({ kind: "role", role: "sent" }, list)).toEqual({ kind: "role", role: "sent" });
  });
  it("inbox zero points at the next split with unread, then with anything", () => {
    expect(nextWithMail(list, "team")?.id).toBe("news");
    expect(nextWithMail(list, "news")?.id).toBe("imp");
    expect(nextWithMail([S("a"), S("b"), S("other", 0, 2)], "a")?.id).toBe("other");
    expect(nextWithMail([S("a"), S("other")], "a")).toBeNull();
  });
});
