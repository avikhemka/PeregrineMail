// Automatic AI (AI-5, AI-8, SPL-6) in the UI: default-off settings, the Settings → AI
// section, the thread-list summary store, and the split editor's "AI category" condition.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { AiAutoStatus, SplitRule } from "../../lib/api";

const summaries = vi.fn(async (ids: string[]) =>
  Object.fromEntries(ids.filter((id) => id !== "short").map((id) => [id, { text: `Line for ${id}`, messageCount: 5, createdAt: 1 }])),
);
vi.mock("../../lib/api", async (orig) => {
  const real = await orig<typeof import("../../lib/api")>();
  return {
    ...real,
    api: {
      ...real.api,
      aiAutoSummaries: (ids: string[]) => summaries(ids),
      onAiAuto: async () => () => {},
    },
  };
});

const { autoSummaryStore } = await import("./autoSummary");
const { AutoAiSettings, CategoryEditor, autoStatusLine } = await import("./AutoAiSettings");
const { RuleBuilder } = await import("../splits/SplitEditor");
const { COND_KINDS, describeRule, fromRule, newCond, problems, toRule, unknownAiCategories, usesAi } = await import("../splits/rules");
const { DEFAULTS, categorySlug, newCategoryId, validateCategories, validateSetting } = await import("../settings/schema");

const strip = (r: SplitRule | null) => JSON.parse(JSON.stringify(r));

describe("automatic AI settings (AI-5)", () => {
  it("everything automatic is off by default", () => {
    expect(DEFAULTS["ai.auto.summaries"]).toBe(false);
    expect(DEFAULTS["ai.auto.categorize"]).toBe(false);
    expect(DEFAULTS["ai.categories"]).toEqual([]);
    expect(DEFAULTS["ai.auto.pauseOnLowBattery"]).toBe(true);
  });

  it("validates limits and categories like the backend", () => {
    expect(validateSetting("ai.auto.maxRequestsPerDay", 50)).toEqual({ ok: true, value: 50 });
    for (const bad of [0, 5001, 1.5, "x"]) expect(validateSetting("ai.auto.maxRequestsPerDay", bad).ok).toBe(false);
    expect(validateSetting("ai.auto.maxTokensPerDay", 999).ok).toBe(false);
    expect(validateCategories([{ name: " Receipts & invoices ", description: " Orders " }])).toEqual({
      ok: true,
      value: [{ id: "receipts-invoices", name: "Receipts & invoices", description: "Orders" }],
    });
    expect(validateCategories([{ id: "none", name: "x" }]).ok).toBe(false);
    expect(validateCategories([{ id: "a", name: "A" }, { id: "a", name: "B" }]).ok).toBe(false);
    expect(validateCategories([{ name: "" }]).ok).toBe(false);
    expect(validateCategories([{ name: "A", description: "x".repeat(301) }]).ok).toBe(false);
    expect(categorySlug("Receipts & invoices!")).toBe("receipts-invoices");
    expect(newCategoryId("Receipts", ["receipts"])).toBe("receipts-2");
  });

  it("the section says mail goes to the provider, and shows the switches off", () => {
    const html = renderToStaticMarkup(<AutoAiSettings provider="anthropic" />);
    expect(html).toContain("Off by default");
    // AI-5 with a later account (ACC-9 or a new sign-in): the opt-in does not extend to it.
    expect(html).toContain("an account you add while a switch here is on starts with AI off");
    expect(html).toContain("sends the text of your newest Inbox conversations to Claude API");
    expect(html).toContain("Automatic one-line summaries (sends mail to Claude API)");
    expect(html).toContain("Automatic AI categories (sends mail to Claude API)");
    expect(html).not.toMatch(/type="checkbox"[^>]*aria-describedby="ai-auto-warn"[^>]*checked=""/);
    expect(html).toContain('value="200"');
    expect(html).toContain('value="300000"');
  });

  it("status line shows usage against the caps", () => {
    const s: AiAutoStatus = {
      summaries: true,
      categorize: false,
      state: "cap-reached",
      detail: null,
      usage: { day: "2026-12-02", requests: 200, tokens: 81234 },
      maxRequests: 200,
      maxTokens: 300000,
      resumeAt: null,
      provider: "openrouter",
      model: "m",
    };
    expect(autoStatusLine(s)).toBe("Today’s limit is reached; it starts again tomorrow. Today: 200 of 200 requests, 81,234 of 300,000 tokens.");
    expect(autoStatusLine({ ...s, summaries: false })).toMatch(/^Off\. Nothing is sent/);
    expect(autoStatusLine({ ...s, state: "backoff", resumeAt: 1000 + 120, detail: "slow down" }, 1000 * 1000)).toMatch(/retrying in 2 min/);
  });

  it("the category editor lists name and what belongs", () => {
    const html = renderToStaticMarkup(<CategoryEditor categories={[{ id: "receipts", name: "Receipts", description: "Invoices and orders" }]} />);
    expect(html).toContain('value="Receipts"');
    expect(html).toContain('value="Invoices and orders"');
    expect(html).toContain("+ Add category");
    expect(renderToStaticMarkup(<CategoryEditor categories={[]} />)).toContain("No categories yet");
  });
});

describe("thread-list summaries (AI-8)", () => {
  beforeEach(() => {
    autoSummaryStore.reset();
    summaries.mockClear();
  });

  it("asks nothing while the feature is off", async () => {
    autoSummaryStore.request(["a", "b"]);
    await autoSummaryStore.flushNow();
    expect(summaries).not.toHaveBeenCalled();
    expect(autoSummaryStore.get("a", 5)).toBeNull();
  });

  it("batches the visible rows, shows a line only for the message count it was written for", async () => {
    autoSummaryStore.setEnabled(true);
    autoSummaryStore.request(["a", "b", "short"]);
    autoSummaryStore.request(["a", "b", "short"]);
    await autoSummaryStore.flushNow();
    expect(summaries).toHaveBeenCalledTimes(1);
    expect(summaries.mock.calls[0][0]).toEqual(["a", "b", "short"]);
    expect(autoSummaryStore.get("a", 5)).toBe("Line for a");
    expect(autoSummaryStore.get("a", 6)).toBeNull(); // a new message arrived: stale until redone
    expect(autoSummaryStore.get("short", 1)).toBeNull();
    // Known rows aren't asked again; new results re-ask only those.
    autoSummaryStore.request(["a", "b", "short"]);
    await autoSummaryStore.flushNow();
    expect(summaries).toHaveBeenCalledTimes(1);
    autoSummaryStore.invalidate(["b"]);
    await autoSummaryStore.flushNow();
    expect(summaries.mock.calls[1][0]).toEqual(["b"]);
    // A re-read keeps the old line until the new one is here (no flash back to the snippet).
    autoSummaryStore.invalidate(["a"]);
    expect(autoSummaryStore.get("a", 5)).toBe("Line for a");
    await autoSummaryStore.flushNow();
    // Another provider or model: its own lines, never the old one's under the new name.
    const calls = summaries.mock.calls.length;
    autoSummaryStore.setScope("anthropic|claude-x");
    expect(autoSummaryStore.get("a", 5)).toBeNull();
    await autoSummaryStore.flushNow();
    expect(summaries.mock.calls[calls][0]).toEqual(["a", "b", "short"]);
    expect(autoSummaryStore.get("a", 5)).toBe("Line for a");
    // Rows that scrolled far away are dropped; the ones on screen stay.
    autoSummaryStore.request(Array.from({ length: 4100 }, (_, i) => `far${i}`));
    await autoSummaryStore.flushNow();
    autoSummaryStore.request(["a"]);
    autoSummaryStore.request(["a", "b"]);
    await autoSummaryStore.flushNow();
    expect(summaries.mock.calls[summaries.mock.calls.length - 1][0]).toEqual(["b"]); // b was dropped, a (on screen) kept
    // Off hides everything at once.
    autoSummaryStore.setEnabled(false);
    expect(autoSummaryStore.get("a", 5)).toBeNull();
  });
});

describe("split rule: AI category (SPL-6)", () => {
  it("round-trips and describes", () => {
    const r: SplitRule = { any: [{ aiCategory: ["receipts", "jobs"] }, { not: { aiCategory: ["news"] } }] };
    const b = fromRule(r)!;
    expect(b.conds.map((c) => [c.kind, c.negate, c.values])).toEqual([
      ["aiCategory", false, ["receipts", "jobs"]],
      ["aiCategory", true, ["news"]],
    ]);
    expect(strip(toRule(b))).toEqual(r);
    expect(usesAi(r)).toBe(true);
    expect(usesAi({ all: [{ hasAttachment: true }] })).toBe(false);
    expect(describeRule({ aiCategory: ["receipts"] }, { aiCategory: () => "Receipts" })).toBe("AI category is Receipts");
    expect(COND_KINDS.find((k) => k.kind === "aiCategory")?.hint).toMatch(/Until a conversation is classified/);
  });

  it("needs a category and flags deleted ones", () => {
    const c = newCond("aiCategory");
    expect(problems({ match: "all", conds: [c] })).toEqual(["“AI category is” needs at least one value."]);
    expect(unknownAiCategories({ match: "all", conds: [{ ...c, values: ["receipts", "gone"] }] }, ["receipts"])).toEqual(["gone"]);
  });

  it("the editor offers the defined categories as checkboxes", () => {
    const cond = { ...newCond("aiCategory"), values: ["jobs"] };
    const props = {
      builder: { match: "all" as const, conds: [cond] },
      text: {},
      accounts: [],
      mailboxes: [],
      mailboxName: (id: string) => id,
      setBuilder: () => {},
      setCond: () => {},
      setText: () => {},
    };
    const html = renderToStaticMarkup(
      <RuleBuilder {...props} aiCategories={[{ id: "receipts", name: "Receipts", description: "" }, { id: "jobs", name: "Recruiting", description: "Hiring" }]} />,
    );
    expect(html).toContain('<option value="aiCategory:0" selected="">AI category is</option>');
    expect(html).toContain("AI category is not");
    expect(html).toMatch(/aria-label="AI category Receipts"/);
    expect(html).toMatch(/checked=""[^>]*aria-label="AI category Recruiting"|aria-label="AI category Recruiting"[^>]*checked=""/);
    const none = renderToStaticMarkup(<RuleBuilder {...props} aiCategories={[]} />);
    expect(none).toContain("No AI categories yet — add them in Settings → AI");
  });
});
