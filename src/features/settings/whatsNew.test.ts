import { describe, expect, it } from "vitest";
import pkg from "../../../package.json";
import { parseChangelog, parseHeading, parseInline, releases, shippedReleases } from "./changelog";
import { compareVersions, sameVersion, updateNote } from "./updateNote";
import { validateSetting } from "./schema";

describe("parseInline", () => {
  it("splits code, bold, links and PR refs into runs", () => {
    expect(parseInline("Press `⌘F` to **find** in [the docs](https://example.com/a) (#12)")).toEqual([
      { k: "text", text: "Press " },
      { k: "code", text: "⌘F" },
      { k: "text", text: " to " },
      { k: "bold", children: [{ k: "text", text: "find" }] },
      { k: "text", text: " in " },
      { k: "link", href: "https://example.com/a", children: [{ k: "text", text: "the docs" }] },
      { k: "ref", text: "#12" },
    ]);
  });
  it("keeps HTML and non-web links as plain text", () => {
    expect(parseInline("<img src=x onerror=alert(1)> [x](javascript:void) [y](docs/ROADMAP.md)")).toEqual([
      { k: "text", text: "<img src=x onerror=alert(1)> " },
      { k: "text", text: "x" },
      { k: "text", text: " " },
      { k: "text", text: "y" },
    ]);
  });
  it("leaves unclosed markers and non-ref parentheses alone", () => {
    expect(parseInline("a `b and **c (in progress) (#1, #2)")).toEqual([
      { k: "text", text: "a `b and **c (in progress)" },
      { k: "ref", text: "#1, #2" },
    ]);
  });
});

describe("parseHeading", () => {
  it("reads version, date and unreleased headings", () => {
    expect(parseHeading("0.2.10 — 5 Dec 2026")).toEqual({ title: "0.2.10", version: "0.2.10", date: "5 Dec 2026" });
    expect(parseHeading("Unreleased (0.2.11)")).toEqual({ title: "Unreleased (0.2.11)", version: "0.2.11", date: null });
    expect(parseHeading("[v1.0.0] - 2026-01-02")).toEqual({ title: "1.0.0", version: "1.0.0", date: "2026-01-02" });
  });
});

describe("parseChangelog", () => {
  const md = [
    "# Changelog",
    "",
    "Preamble is skipped.",
    "",
    "## 0.3.0 — 6 Dec 2026",
    "",
    "A headline.",
    "",
    "### New",
    "- First thing",
    "  wrapped onto a second line (#3)",
    "  - a sub-point",
    "- Second thing",
    "",
    "### Fixed",
    "- A fix",
    "",
    "## 0.2.0 — 1 Dec 2026",
    "### Under the hood",
    "- Plumbing",
  ].join("\n");
  it("builds releases in file order with groups, wrapped and nested bullets", () => {
    const r = parseChangelog(md);
    expect(r.map((x) => x.version)).toEqual(["0.3.0", "0.2.0"]);
    expect(r[0].intro).toEqual([[{ k: "text", text: "A headline." }]]);
    expect(r[0].groups.map((g) => g.title)).toEqual(["New", "Fixed"]);
    const first = r[0].groups[0].items[0];
    expect(first.inl).toEqual([
      { k: "text", text: "First thing wrapped onto a second line" },
      { k: "ref", text: "#3" },
    ]);
    expect(first.children.map((c) => c.plain)).toEqual(["a sub-point"]);
    expect(first.plain).toContain("a sub-point");
    expect(r[0].groups[0].items).toHaveLength(2);
    expect(r[1].groups[0]).toMatchObject({ title: "Under the hood", items: [{ plain: "Plumbing" }] });
  });
  it("parses the bundled CHANGELOG.md: versions newest first, each with changes", () => {
    const all = releases();
    expect(all.length).toBeGreaterThan(0);
    for (const r of all) expect(r.groups.some((g) => g.items.length > 0)).toBe(true);
    const numbered = all.map((r) => r.version).filter((v): v is string => !!v && !all.find((x) => x.version === v)!.title.startsWith("Unreleased"));
    const key = (v: string) => v.split(".").map((n) => n.padStart(6, "0")).join(".");
    expect([...numbered].sort((a, b) => key(b).localeCompare(key(a)))).toEqual(numbered);
  });
});

describe("paragraphs under a group", () => {
  it("keeps a note between bullets and a lazy continuation line, in order", () => {
    const r = parseChangelog(["## 1.0.0 — 1 Jan 2027", "### Fixed", "- One", "continued (#1)", "", "These need a re-sign-in:", "still the note", "- Two (#2)"].join("\n"));
    const items = r[0].groups[0].items;
    expect(items.map((b) => [b.para ?? false, b.plain])).toEqual([
      [false, "One continued#1"],
      [true, "These need a re-sign-in: still the note"],
      [false, "Two#2"],
    ]);
  });
});

describe("the bundled CHANGELOG.md and this build", () => {
  const all = releases();
  it("has a dated, finished entry for the package.json version", () => {
    const mine = all.find((r) => sameVersion(r.version, pkg.version) && !/^unreleased/i.test(r.title));
    expect(mine, `CHANGELOG.md needs "## ${pkg.version} — <date>"`).toBeTruthy();
    expect(mine!.date).toMatch(/\d{4}/);
    expect(mine!.groups.flatMap((g) => g.items).some((b) => /\(in progress\)/i.test(b.plain))).toBe(false);
  });
  it("What's New leaves out Unreleased sections and versions newer than the build", () => {
    const md = ["## Unreleased (0.3.0)", "### New", "- Soon", "## 0.2.11 — 6 Dec 2026", "### New", "- Later", "## 0.2.10 — 5 Dec 2026", "### New", "- Now", "## 0.2.9 — 4 Dec 2026", "### New", "- Before"].join("\n");
    expect(shippedReleases(parseChangelog(md), "0.2.10").map((r) => r.title)).toEqual(["0.2.10", "0.2.9"]);
    expect(shippedReleases(all, pkg.version)[0].version).toBe(pkg.version);
  });
});

describe("update note", () => {
  it("compares versions numerically", () => {
    expect(compareVersions("0.2.10", "0.2.9")).toBeGreaterThan(0);
    expect(compareVersions("v0.2.9", "0.2.10")).toBeLessThan(0);
    expect(compareVersions("1.0.0", "1.0")).toBe(0);
    expect(compareVersions("1.0.0-beta", "1.0.0")).toBeLessThan(0);
  });
  it("an older build (rollback) neither toasts nor lowers the stored version", () => {
    expect(updateNote("0.2.10", "0.2.11", true)).toEqual({ toast: false, markSeen: false });
  });
  it("first run only records the version", () => {
    expect(updateNote("0.2.11", null, true)).toEqual({ toast: false, markSeen: true });
    // Accounts already set up but nothing recorded: an update from before What's New existed.
    expect(updateNote("0.2.11", null, true, true)).toEqual({ toast: true, markSeen: true });
    expect(updateNote("0.2.11", null, false, true)).toEqual({ toast: false, markSeen: true });
  });
  it("same version: nothing", () => {
    expect(updateNote("0.2.11", "0.2.11", true)).toEqual({ toast: false, markSeen: false });
    expect(updateNote("0.2.11", "v0.2.11", true)).toEqual({ toast: false, markSeen: false });
  });
  it("a new version toasts once (when the setting is on) and records it", () => {
    expect(updateNote("0.2.11", "0.2.10", true)).toEqual({ toast: true, markSeen: true });
    expect(updateNote("0.2.11", "0.2.10", false)).toEqual({ toast: false, markSeen: true });
  });
  it("sameVersion ignores a leading v", () => {
    expect(sameVersion("v1.2.3", "1.2.3")).toBe(true);
    expect(sameVersion(null, "1.2.3")).toBe(false);
  });
  it("validates the new keys", () => {
    expect(validateSetting("app.lastSeenVersion", " 0.2.11 ")).toEqual({ ok: true, value: "0.2.11" });
    expect(validateSetting("app.lastSeenVersion", "")).toEqual({ ok: true, value: null });
    expect(validateSetting("app.lastSeenVersion", 3).ok).toBe(false);
    expect(validateSetting("app.showWhatsNew", false)).toEqual({ ok: true, value: false });
    expect(validateSetting("app.showWhatsNew", "no").ok).toBe(false);
  });
});
