// Settings → AI → "Model for each job": resolution helpers, the rows (set, reset, stale warning,
// provider switch), the summary card's model, the setting's validation and the browser mock.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { api, type AiCachedSummary, type AiModel, type AiStarted, type AiStatus, type ThreadDetail } from "../../lib/api";
import { showToast } from "../../app/toasts";
import { JobModelsView } from "./JobModels";
import { CLAUDE_MODELS, installAiMock } from "./mockAi";
import { AI_JOBS, jobChoice, jobModel, jobModelInput, jobRows, recommendedInput, resetJobModelsInput, restoreInput } from "./settingsForm";
import { applyRecommendedModels, recommendedState, useMyDefaultModel } from "./recommended";
import { validateSetting } from "../settings/schema";

const OR_MODELS: AiModel[] = [
  { id: "openai/gpt-5-mini", name: "OpenAI: GPT-5 Mini", contextLength: 400_000, pricing: { prompt: "0.00000025", completion: "0.000002" } },
  { id: "google/gemini-2.5-flash", name: "Google: Gemini 2.5 Flash", contextLength: 1_048_576, pricing: { prompt: "0.0000003", completion: "0.0000025" } },
  { id: "anthropic/claude-sonnet-4.5", name: "Anthropic: Claude Sonnet 4.5", contextLength: 1_000_000, pricing: { prompt: "0.000003", completion: "0.000015" } },
];

const status = (over: Partial<AiStatus> = {}): AiStatus => ({
  configured: true,
  defaultModel: "openai/gpt-5-mini",
  perAccountEnabled: {},
  provider: "openrouter",
  providers: {
    openrouter: { configured: true, defaultModel: "openai/gpt-5-mini", jobModels: { draft: "anthropic/claude-sonnet-4.5", "auto-summary": "google/gemini-2.5-flash", edit: "gone/model" }, staleJobs: ["edit"] },
    anthropic: { configured: true, defaultModel: "claude-opus-5-5", jobModels: { "auto-category": "claude-haiku-5-5" } },
  },
  ...over,
});

describe("per-job model resolution", () => {
  it("a job's own model, else the default; a stale one falls back", () => {
    const s = status();
    expect(jobModel(s, "openrouter", "draft")).toBe("anthropic/claude-sonnet-4.5");
    expect(jobModel(s, "openrouter", "summarize")).toBe("openai/gpt-5-mini");
    expect(jobChoice(s, "openrouter", "edit")).toBe("gone/model");
    expect(jobModel(s, "openrouter", "edit")).toBe("openai/gpt-5-mini");
    // Per provider.
    expect(jobModel(s, "anthropic", "draft")).toBe("claude-opus-5-5");
    expect(jobModel(s, "anthropic", "auto-category")).toBe("claude-haiku-5-5");
    // An older backend (no jobModels): the default for everything.
    expect(jobModel({ configured: true, defaultModel: "m", perAccountEnabled: {} }, "openrouter", "draft")).toBe("m");
    expect(jobModel(null, "anthropic", "ask")).toBe("claude-opus-5-5");
  });

  it("a job with its own model needs no default (the composer gates on this, not the default)", () => {
    const s = status({
      defaultModel: null,
      providers: { openrouter: { configured: true, defaultModel: null, jobModels: { draft: "openai/gpt-5-mini" } }, anthropic: { configured: false, defaultModel: "claude-opus-5-5" } },
    });
    expect(jobModel(s, "openrouter", "draft")).toBe("openai/gpt-5-mini");
    expect(jobModel(s, "openrouter", "edit")).toBeNull();
  });

  it("one row per job, in order, labelled for people", () => {
    expect(AI_JOBS.map((j) => j.id)).toEqual(["draft", "edit", "summarize", "ask", "style", "auto-summary", "auto-category", "translate", "chips", "reply-draft", "verify"]);
    expect(AI_JOBS.map((j) => j.label)).toEqual([
      "Writing drafts",
      "Editing selected text",
      "Summaries",
      "Ask your inbox",
      "Writing-style profile",
      "Automatic summaries",
      "Automatic categories",
      "Translation",
      "Answer chips",
      "Chip replies",
      "Checking replies",
    ]);
    expect(AI_JOBS.find((j) => j.id === "auto-summary")?.tip).toContain("cheaper, faster");
  });

  it("set and reset send per-provider inputs", () => {
    expect(jobModelInput("anthropic", "summarize", "claude-haiku-5-5")).toEqual({ jobModels: { summarize: "claude-haiku-5-5" }, modelProvider: "anthropic" });
    expect(jobModelInput("openrouter", "summarize", null)).toEqual({ jobModels: { summarize: "" }, modelProvider: "openrouter" });
    const r = resetJobModelsInput("openrouter");
    expect(r.modelProvider).toBe("openrouter");
    expect(Object.keys(r.jobModels ?? {})).toHaveLength(AI_JOBS.length);
    expect(Object.values(r.jobModels ?? {}).every((v) => v === "")).toBe(true);
  });
});

describe("Per job (Settings › AI)", () => {
  const render = (s: AiStatus, p: "openrouter" | "anthropic", models: AiModel[] | null) =>
    renderToStaticMarkup(
      <JobModelsView provider={p} defaultModel={s.providers?.[p]?.defaultModel ?? null} rows={jobRows(s, p, models)} models={models} onPick={() => {}} onReset={() => {}} />,
    );

  it("shows the default, chosen models with their price, and a quiet stale warning", () => {
    const html = render(status(), "openrouter", OR_MODELS);
    expect(html).toContain("Writing drafts");
    expect(html).toContain("Claude Sonnet 4.5");
    expect(html).toContain("$3 in · $15 out");
    // A job on the default says only "Default" (the name in its tip, no price repeated).
    expect(html).toContain(">Default<");
    expect(html).toContain('data-tip="Default: GPT-5 Mini"');
    expect(html).not.toContain("$0.25 in · $2 out");
    expect(html).toContain("OpenRouter no longer offers gone/model; using the default.");
    expect(html).toContain(">Reset all<");
  });

  it("flags a choice that left the model list even before the backend says so", () => {
    const s = status({ providers: { openrouter: { configured: true, defaultModel: "openai/gpt-5-mini", jobModels: { ask: "old/model" } } } });
    const rows = jobRows(s, "openrouter", OR_MODELS);
    expect(rows.find((r) => r.id === "ask")).toMatchObject({ chosen: "old/model", stale: true });
    expect(rows.find((r) => r.id === "ask")?.model?.id).toBe("openai/gpt-5-mini");
    // Without a list yet: trusted.
    expect(jobRows(s, "openrouter", null).find((r) => r.id === "ask")?.stale).toBe(false);
  });

  it("no reset link while every job uses the default", () => {
    const s = status({ providers: { openrouter: { configured: true, defaultModel: "openai/gpt-5-mini" } } });
    const html = render(s, "openrouter", OR_MODELS);
    expect(html).not.toContain(">Reset all<");
    expect(html.match(/>Default</g)).toHaveLength(AI_JOBS.length);
    expect(html.match(/data-tip="Default: GPT-5 Mini"/g)).toHaveLength(AI_JOBS.length);
  });

  it("switching provider shows that provider's own choices", () => {
    const html = render(status(), "anthropic", CLAUDE_MODELS);
    expect(html).toContain('data-tip="Default: Claude Opus 5.5"');
    expect(html).toContain("Claude Haiku 5.5");
    expect(html).not.toContain("Claude Sonnet 4.5");
    expect(html).not.toContain("no longer offers");
    expect(html.match(/data-tip="Default: Claude Opus 5\.5"/g)).toHaveLength(AI_JOBS.length - 1);
  });

  it("Reset all calls back once", () => {
    // No DOM here: find the reset button's onClick in the element tree and call it.
    type El = { props?: { onClick?: () => void; className?: string; children?: unknown } };
    const find = (n: unknown): El | null => {
      if (!n || typeof n !== "object") return null;
      if (Array.isArray(n)) return n.map(find).find(Boolean) ?? null;
      const e = n as El;
      if (e.props?.className?.includes("ai-jobs-reset")) return e;
      return find(e.props?.children);
    };
    const onReset = vi.fn();
    const s = status();
    find(JobModelsView({ provider: "openrouter", defaultModel: "openai/gpt-5-mini", rows: jobRows(s, "openrouter", OR_MODELS), models: OR_MODELS, onPick: () => {}, onReset }))?.props?.onClick?.();
    expect(onReset).toHaveBeenCalledTimes(1);
  });
});

describe("recommended models (ai-speed §6)", () => {
  const FAST = "claude-haiku-5-5";
  const STRONG = "claude-sonnet-5-5";
  const table = Object.fromEntries(AI_JOBS.map((j) => [j.id, ["draft", "ask", "style", "reply-draft"].includes(j.id) ? STRONG : FAST]));
  const ant = (over: Partial<AiStatus> = {}, jobModels: Record<string, string> = {}): AiStatus => ({
    configured: true,
    defaultModel: "claude-opus-5-5",
    perAccountEnabled: {},
    provider: "anthropic",
    providers: { anthropic: { configured: true, defaultModel: "claude-opus-5-5", jobModels, recommended: table }, openrouter: { configured: false, defaultModel: null, recommended: {} } },
    ...over,
  });

  it("resolution: a job's own choice, else the preset's model while it is on, else the default", () => {
    expect(jobModel(ant(), "anthropic", "chips")).toBe("claude-opus-5-5");
    const on = ant({ modelPreset: "recommended" }, { ask: "claude-opus-5-5" });
    expect(jobModel(on, "anthropic", "chips")).toBe(FAST);
    expect(jobModel(on, "anthropic", "draft")).toBe(STRONG);
    expect(jobModel(on, "anthropic", "ask")).toBe("claude-opus-5-5");
  });

  it("the button's state, the rows' text, and the inputs for set and undo", () => {
    expect(recommendedState(ant())).toBe("off");
    expect(recommendedState(ant({ modelPreset: "recommended" }))).toBe("on");
    expect(recommendedState(ant({ modelPreset: "recommended" }, { ask: "claude-opus-5-5" }))).toBe("off");
    expect(recommendedState(ant({ provider: "openrouter" }))).toBe("unavailable");
    expect(recommendedState(ant({ configured: false }))).toBe("unavailable");
    const on = ant({ modelPreset: "recommended" }, { ask: "claude-opus-5-5" });
    const models = CLAUDE_MODELS;
    const html = renderToStaticMarkup(<JobModelsView provider="anthropic" defaultModel="claude-opus-5-5" rows={jobRows(on, "anthropic", models)} models={models} recommended="off" onRecommend={() => {}} onPick={() => {}} onReset={() => {}} />);
    expect(html).toContain("Use recommended models");
    expect(html).toContain("Recommended · Claude Haiku 5.5");
    expect(html).toContain("differs from recommended");
    const inert = renderToStaticMarkup(<JobModelsView provider="anthropic" defaultModel="claude-opus-5-5" rows={jobRows(ant({ modelPreset: "recommended" }), "anthropic", models)} models={models} recommended="on" onPick={() => {}} onReset={() => {}} />);
    expect(inert).toContain("Recommended models are on");
    expect(inert).toMatch(/<button[^>]*disabled/);
    expect(recommendedInput("anthropic")).toEqual({ ...resetJobModelsInput("anthropic"), modelPreset: "recommended" });
    expect(restoreInput("anthropic", "custom", { ask: "claude-opus-5-5" }).jobModels?.ask).toBe("claude-opus-5-5");
    expect(restoreInput("anthropic", undefined, {}).modelPreset).toBe("custom");
  });
});

describe("recommended models: the way back and Z (ai-speed §6.2)", () => {
  const table = Object.fromEntries(AI_JOBS.map((j) => [j.id, ["draft", "ask", "style", "reply-draft"].includes(j.id) ? "claude-sonnet-5-5" : "claude-haiku-5-5"]));
  const ant = (over: Partial<AiStatus> = {}): AiStatus => ({
    configured: true,
    defaultModel: "claude-opus-5-5",
    perAccountEnabled: {},
    provider: "anthropic",
    providers: { anthropic: { configured: true, defaultModel: "claude-opus-5-5", jobModels: {}, recommended: table }, openrouter: { configured: false, defaultModel: null, recommended: {} } },
    ...over,
  });
  type Fake = { key: string; target: unknown; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; repeat: boolean; isComposing: boolean; prevented: boolean; preventDefault(): void; stopImmediatePropagation(): void };
  let fns: { type: string; f: (e: Fake) => void }[] = [];
  const press = (target: unknown = null, key = "z"): Fake => {
    const e: Fake = { key, target, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, repeat: false, isComposing: false, prevented: false, preventDefault() { this.prevented = true; }, stopImmediatePropagation() {} };
    for (const x of fns.filter((x) => x.type === "keydown")) x.f(e);
    return e;
  };
  beforeEach(() => {
    fns = [];
    vi.stubGlobal("window", {
      addEventListener: (type: string, f: (e: Fake) => void) => fns.push({ type, f }),
      removeEventListener: (type: string, f: (e: Fake) => void) => (fns = fns.filter((x) => !(x.type === type && x.f === f))),
    });
    vi.spyOn(api, "aiStatus").mockResolvedValue(ant());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("Z undoes once; never from a text field; not after another key or a newer undoable toast", async () => {
    const set = vi.spyOn(api, "aiSettingsSet").mockResolvedValue(undefined);
    expect(await applyRecommendedModels(ant())).toBe(true);
    expect(set).toHaveBeenCalledTimes(1);
    // A modifier alone changes nothing; Z undoes, once.
    press(null, "Shift");
    expect(press().prevented).toBe(true);
    expect(set).toHaveBeenCalledTimes(2);
    expect(set.mock.calls[1][0].modelPreset).toBe("custom");
    press();
    expect(set).toHaveBeenCalledTimes(2);
    // In a field: Z is a letter, and Z is given back to the app from then on.
    expect(await applyRecommendedModels(ant())).toBe(true);
    expect(press({ tagName: "INPUT" }).prevented).toBe(false);
    expect(press().prevented).toBe(false);
    expect(set).toHaveBeenCalledTimes(3);
    // Another key first (E may have archived a row, with no toast): Z is the app's undo.
    expect(await applyRecommendedModels(ant())).toBe(true);
    press(null, "e");
    expect(press().prevented).toBe(false);
    expect(set).toHaveBeenCalledTimes(4);
    // Again, then a newer undoable action: its toast owns Z from then on.
    expect(await applyRecommendedModels(ant())).toBe(true);
    showToast({ text: "Archived", keys: ["Z"], keysLabel: "to undo", ttl: 5000 });
    expect(press().prevented).toBe(false);
    expect(set).toHaveBeenCalledTimes(5);
  });

  it("Use my default model: the preset off, the per-job choices left alone; the button shows only with the preset on", async () => {
    const set = vi.spyOn(api, "aiSettingsSet").mockResolvedValue(undefined);
    expect(await useMyDefaultModel()).toBe(true);
    expect(set).toHaveBeenCalledWith({ modelPreset: "custom" });
    const rows = jobRows(ant({ modelPreset: "recommended" }), "anthropic", CLAUDE_MODELS);
    const on = renderToStaticMarkup(<JobModelsView provider="anthropic" defaultModel="claude-opus-5-5" rows={rows} models={CLAUDE_MODELS} recommended="on" presetOn onUseDefault={() => {}} onPick={() => {}} onReset={() => {}} />);
    expect(on).toContain("Use my default model");
    expect(on).toContain("Choosing a Model above also turns this off.");
    const off = renderToStaticMarkup(<JobModelsView provider="anthropic" defaultModel="claude-opus-5-5" rows={jobRows(ant(), "anthropic", CLAUDE_MODELS)} models={CLAUDE_MODELS} recommended="off" onPick={() => {}} onReset={() => {}} />);
    expect(off).not.toContain("Use my default model");
  });
});

describe("ai.models setting", () => {
  it("validates like the Rust registry", () => {
    expect(validateSetting("ai.models", { summarize: "  cheap/model ", draft: "", edit: null })).toEqual({ ok: true, value: { summarize: "cheap/model" } });
    expect(validateSetting("ai.anthropic.models", { nope: "x" }).ok).toBe(false);
    expect(validateSetting("ai.models", { ask: 3 }).ok).toBe(false);
    expect(validateSetting("ai.models", ["x"]).ok).toBe(false);
    expect(validateSetting("ai.models", { ask: "x".repeat(201) }).ok).toBe(false);
  });
});

// ── the browser mock ──

function thread(id: string): ThreadDetail {
  const msg = (i: number) => ({
    id: `${id}-m${i}`,
    accountId: "a1",
    from: [{ name: "Ana Lima", email: "ana@example.com" }],
    to: [{ name: null, email: "me@example.com" }],
    cc: [],
    date: 1_700_000_000 + i,
    unread: false,
    starred: false,
    draft: false,
    snippet: "Lunch on Friday?",
    bodyHtml: "<p>Lunch on Friday?</p>",
    hasRemoteContent: false,
    files: [],
  });
  return { id, accountId: "a1", subject: "Lunch", messages: [msg(0), msg(1)] } as unknown as ThreadDetail;
}

function mockAi(query: string) {
  const handlers = new Map<string, (args: Record<string, unknown>) => unknown>();
  const events: { name: string; payload: unknown }[] = [];
  installAiMock({
    register: (cmd, h) => handlers.set(cmd, h),
    emit: (name, payload) => events.push({ name, payload }),
    threadDetail: () => thread("t1"),
    accounts: () => [{ id: "a1", email: "me@example.com", displayName: "Sam Me" } as never],
    rows: () => [],
    params: new URLSearchParams(query),
  });
  const call = async <T,>(cmd: string, args: Record<string, unknown> = {}) => {
    const p = Promise.resolve(handlers.get(cmd)!(args)) as Promise<T>;
    p.catch(() => {});
    await vi.advanceTimersByTimeAsync(2000);
    return p;
  };
  return { call, events };
}

describe("AI mock: per-job models", () => {
  afterEach(() => vi.useRealTimers());

  it("requests use the job's model per provider; reset and stale fall back", async () => {
    vi.useFakeTimers();
    const { call, events } = mockAi("ai=claude&aifail=0");
    await call("ai_settings_set", { settings: { jobModels: { summarize: "claude-haiku-5-5", draft: "claude-gone-1" }, modelProvider: "anthropic" } });
    let s = await call<AiStatus>("ai_status");
    expect(s.providers?.anthropic?.jobModels).toEqual({ summarize: "claude-haiku-5-5", draft: "claude-gone-1" });
    expect(s.providers?.anthropic?.staleJobs).toEqual(["draft"]);
    expect(s.providers?.openrouter?.jobModels).toEqual({});
    expect(await call<AiStarted>("ai_summarize", { args: { threadId: "t1" } })).toMatchObject({ model: "claude-haiku-5-5" });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(events.some((e) => e.name === "ai:done")).toBe(true);
    // The stored summary names the model that wrote it, and stays when the summaries model
    // changes (owner request, 4 Dec 2026: never pay twice for the same summary).
    expect(await call<AiCachedSummary>("ai_cached_summary", { threadId: "t1" })).toMatchObject({ model: "claude-haiku-5-5" });
    await call("ai_settings_set", { settings: { defaultModel: "claude-sonnet-5-5" } });
    expect(await call<AiCachedSummary>("ai_cached_summary", { threadId: "t1" })).toMatchObject({ model: "claude-haiku-5-5" });
    await call("ai_settings_set", { settings: { jobModels: { summarize: "claude-sonnet-5-5" } } });
    expect(await call<AiCachedSummary>("ai_cached_summary", { threadId: "t1" })).toMatchObject({ model: "claude-haiku-5-5", current: true });
    // Edit has no choice: the default.
    expect(await call<AiStarted>("ai_edit", { args: { text: "Make this shorter please.", op: "shorten" } })).toMatchObject({ model: "claude-sonnet-5-5" });
    // Reset all.
    await call("ai_settings_set", { settings: { jobModels: Object.fromEntries(AI_JOBS.map((j) => [j.id, ""])) } });
    s = await call<AiStatus>("ai_status");
    expect(s.providers?.anthropic?.jobModels).toEqual({});
    expect(await call<AiStarted>("ai_summarize", { args: { threadId: "t1" } })).toMatchObject({ model: "claude-sonnet-5-5" });
    await expect(call("ai_settings_set", { settings: { jobModels: { nope: "x" } } })).rejects.toMatchObject({ code: "invalid" });
  });

  it("?aijobs=demo seeds choices for both providers, one stale", async () => {
    vi.useFakeTimers();
    const { call } = mockAi("ai=configured&aijobs=demo&aifail=0");
    const s = await call<AiStatus>("ai_status");
    expect(s.providers?.openrouter?.staleJobs).toEqual(["auto-category"]);
    expect(s.providers?.anthropic?.jobModels?.["auto-summary"]).toBe("claude-haiku-5-5");
    expect(await call<AiStarted>("ai_draft", { args: { accountId: "a1", instruction: "Say yes" } })).toMatchObject({ model: "anthropic/claude-sonnet-4.5" });
  });
});
