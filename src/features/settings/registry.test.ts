// The Settings registry (docs/settings-redesign.md §6, §8.1): ids, copy rules, "nothing lost"
// coverage, and AI groups ordered by `order` so a new group needs no layout edit.
import { describe, expect, it } from "vitest";
import "./sections";
import * as K from "../../lib/keys";
import "../ai/settings";
import { allGroups, allRows, fallbackRow, groupsFor, registerSettingsGroup, rowDef, sectionId, SECTIONS, type SettingsCtx } from "./registry";
import { DEFAULTS, type SettingKey } from "./schema";

const ctx = (configured: boolean, chips = true): SettingsCtx => ({ accounts: [], values: DEFAULTS, ai: { configured, provider: "openrouter", chips } });

describe("settings registry", () => {
  it("nine sections on ⌘1–⌘9, Accounts first, What's New last; old ids still land", () => {
    expect(SECTIONS.map((s) => s.id)).toEqual(["accounts", "compose", "reading", "notifications", "time", "shortcuts", "ai", "general", "whatsnew"]);
    expect(sectionId("identities")).toBe("accounts");
    expect(sectionId("sending")).toBe("compose");
    expect(sectionId("appearance")).toBe("general");
    expect(sectionId("splits")).toBe("notifications");
    expect(sectionId("nonsense")).toBe("accounts");
  });

  it("group and row ids are unique, and every group's section exists", () => {
    const groups = allGroups();
    expect(new Set(groups.map((g) => g.id)).size).toBe(groups.length);
    const rows = allRows().map((r) => r.id);
    const dupes = rows.filter((id, i) => rows.indexOf(id) !== i);
    expect(dupes).toEqual([]);
    for (const g of groups) expect(SECTIONS.some((s) => s.id === g.section)).toBe(true);
    expect(() => registerSettingsGroup({ ...groups[0] })).toThrow(/twice/);
  });

  it("every tip is one sentence of at most 110 characters, with no cross-reference", () => {
    for (const r of allRows()) {
      if (!r.tip) continue;
      expect(r.tip.length, r.id).toBeLessThanOrEqual(110);
      expect(r.tip.match(/[.!?](\s|$)/g)?.length ?? 0, `${r.id}: ${r.tip}`).toBeLessThanOrEqual(1);
      expect(r.tip, r.id).not.toMatch(/Settings\s*[→›]/);
    }
  });

  it("nothing lost: every key in settings.json is edited by some row", () => {
    const covered = new Set(allRows().flatMap((r) => r.keys ?? []));
    // Not owner-editable from Settings: the update note's bookkeeping, and the default address
    // (set from an address's ⋯ › Make default, which writes the identity, not this key).
    // Insights' range is remembered from the page's own switch (Week · Month · Year · All).
    const allow = new Set<SettingKey>(["app.lastSeenVersion", "compose.defaultIdentityId", "insights.range"]);
    const missing = (Object.keys(DEFAULTS) as SettingKey[]).filter((k) => !covered.has(k) && !allow.has(k));
    expect(missing).toEqual([]);
  });

  it("rows find their section and fold; per-entity ids resolve to their row", () => {
    expect(rowDef("compose.undoSend")).toMatchObject({ section: "compose" });
    expect(rowDef("reading.imagesBlock")).toMatchObject({ section: "reading", fold: "reading.exceptions" });
    expect(rowDef("ai.styleNotes:acc1")).toMatchObject({ id: "ai.styleNotes", section: "ai" });
    expect(rowDef("nope")).toBeUndefined();
  });

  it("the palette offers about a dozen common settings", () => {
    const n = allRows().filter((r) => r.palette).length;
    expect(n).toBeGreaterThanOrEqual(10);
    expect(n).toBeLessThanOrEqual(18);
  });

  it("AI groups follow `order`; Answer chips at 60, and a group registered at 70 lands between it and Usage", () => {
    expect(groupsFor("ai", ctx(false)).map((g) => g.id)).toEqual(["ai.provider"]);
    expect(groupsFor("ai", ctx(true, false)).map((g) => g.id)).toEqual(["ai.provider", "ai.model", "ai.accounts", "ai.language", "ai.auto", "ai.usage"]);
    const before = groupsFor("ai", ctx(true)).map((g) => g.id);
    expect(before).toEqual(["ai.provider", "ai.model", "ai.accounts", "ai.language", "ai.auto", "ai.chips", "ai.usage"]);
    registerSettingsGroup({ id: "ai.test70", section: "ai", order: 70, rows: [], render: () => null });
    const after = groupsFor("ai", ctx(true)).map((g) => g.id);
    expect(after.indexOf("ai.test70")).toBe(after.indexOf("ai.chips") + 1);
    expect(after.indexOf("ai.usage")).toBe(after.indexOf("ai.test70") + 1);
  });
});

describe("settings registry: links that must land", () => {
  it("every static <Row id> in the sections resolves to a registry row (its label, tip, search)", () => {
    const files = import.meta.glob(["./sections/*.tsx", "./SignatureLibrary.tsx", "./NativeSettings.tsx", "../ai/settings/*.tsx", "../ai/style.tsx"], { query: "?raw", import: "default", eager: true }) as Record<string, string>;
    const ids = Object.values(files).flatMap((src) => [...src.matchAll(/<(?:Row|Fold|ChipSwitch)[^>]*?\s(?:id|rowId)="([^"]+)"/g)].map((m) => m[1]));
    expect(ids.length).toBeGreaterThan(30);
    // Folds name their own ids (not rows); everything else must be a row.
    const folds = new Set(allRows().flatMap((r) => (r.fold ? [r.fold] : [])));
    const missing = ids.filter((id) => !rowDef(id) && !folds.has(id));
    expect(missing).toEqual([]);
  });

  it("a row shown only under another falls back to it; gated AI rows fall back to the key", () => {
    expect(fallbackRow("time.remindWeekdays")).toBe("time.remindAuto");
    expect(fallbackRow("time.remindDays")).toBe("time.remindAuto");
    expect(fallbackRow("reading.imagesOrg")).toBe("reading.images");
    expect(fallbackRow("ai.model")).toBe("ai.key");
    expect(fallbackRow("ai.jobs")).toBe("ai.key");
    expect(fallbackRow("ai.styleNotes:acc1")).toBe("ai.style");
    expect(fallbackRow("ai.style")).toBe("ai.key");
    expect(fallbackRow("accounts.addAlias")).toBe("accounts.list");
    expect(fallbackRow("ai.key")).toBeUndefined();
    expect(fallbackRow("compose.undoSend")).toBeUndefined();
  });

  it("no palette “Settings: <label>” repeats a command's title", () => {
    const titles = Object.entries(K)
      .filter(([k, v]) => k.endsWith("_COMMANDS") && Array.isArray(v))
      .flatMap(([, v]) => (v as { title: string }[]).map((d) => d.title.toLowerCase()));
    for (const r of allRows().filter((x) => x.palette)) {
      const t = `settings: ${r.label.toLowerCase()}`;
      expect(titles.filter((x) => x === t || x.startsWith(`${t} `)), r.id).toEqual([]);
    }
  });
});
