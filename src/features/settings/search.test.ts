// Settings search (§5.2): over the static row index, so folded rows and sections not rendered
// are found. Label prefix > label word / substring > keywords > tip.
import { describe, expect, it } from "vitest";
import "./sections";
import { searchSettings, type IndexedRow } from "./registry";

const row = (id: string, label: string, extra: Partial<IndexedRow> = {}): IndexedRow => ({ id, label, section: "general", group: "g", ...extra });

describe("settings search", () => {
  it("“undo” finds Undo send first", () => {
    expect(searchSettings("undo")[0]).toMatchObject({ id: "compose.undoSend", section: "compose" });
  });

  it("finds rows inside folds and says which fold", () => {
    expect(searchSettings("never load")[0]).toMatchObject({ id: "reading.imagesBlock", fold: "reading.exceptions" });
    expect(searchSettings("from rules")[0]).toMatchObject({ id: "accounts.fromRules", fold: "accounts.advanced" });
    expect(searchSettings("tokens a day")[0]).toMatchObject({ id: "ai.autoTokens", fold: "ai.limits" });
  });

  it("ranks label prefix, then a word or substring, then keywords, then the tip", () => {
    const rows = [row("tip", "Alpha", { tip: "mentions zeta here" }), row("kw", "Beta", { keywords: ["zeta"] }), row("sub", "The zeta row"), row("pre", "Zeta first")];
    expect(searchSettings("zeta", rows).map((h) => h.id)).toEqual(["pre", "sub", "kw", "tip"]);
  });

  it("no match is empty; blank is empty; at most 12", () => {
    expect(searchSettings("qqqzzz")).toEqual([]);
    expect(searchSettings("   ")).toEqual([]);
    expect(searchSettings("e").length).toBeLessThanOrEqual(12);
  });

  it("indexes shortcut commands after settings of the same strength", () => {
    const hits = searchSettings("archive", undefined, [{ id: "shortcuts.cmd:triage.archive", section: "shortcuts", label: "Archive" }]);
    expect(hits.some((h) => h.id === "shortcuts.cmd:triage.archive" && h.section === "shortcuts")).toBe(true);
  });
});
