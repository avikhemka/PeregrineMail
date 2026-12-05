// Settings search (§5.2): over the static row index, so folded rows and sections not rendered
// are found. Label prefix > label word / substring > keywords > tip.
import { describe, expect, it } from "vitest";
import "./sections";
import { fallbackRow, searchSettings, settingsSearchExtras, type IndexedRow } from "./registry";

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

  it("a section is a result of its own, ahead of its rows; commands that only open Settings are not", () => {
    const extra = settingsSearchExtras([
      { id: "settings.time", title: "Settings: Time" },
      { id: "ai.settings", title: "AI settings" },
      { id: "triage.archive", title: "Archive" },
    ]);
    const hits = searchSettings("time", undefined, extra);
    expect(hits[0]).toMatchObject({ id: "section:time", section: "time", label: "Time" });
    expect(hits.some((h) => h.id === "time.zone")).toBe(true);
    expect(hits.some((h) => h.id.startsWith("shortcuts.cmd:settings."))).toBe(false);
    expect(extra.some((e) => e.id === "shortcuts.cmd:ai.settings")).toBe(false);
    expect(extra.some((e) => e.id === "shortcuts.cmd:triage.archive")).toBe(true);
  });

  it("finds a row that is shown only under another, and knows where to land instead", () => {
    expect(searchSettings("weekdays only")[0]).toMatchObject({ id: "time.remindWeekdays", section: "time" });
    expect(fallbackRow("time.remindWeekdays")).toBe("time.remindAuto");
  });

  it("indexes shortcut commands after settings of the same strength", () => {
    const hits = searchSettings("archive", undefined, [{ id: "shortcuts.cmd:triage.archive", section: "shortcuts", label: "Archive" }]);
    expect(hits.some((h) => h.id === "shortcuts.cmd:triage.archive" && h.section === "shortcuts")).toBe(true);
  });
});
