// Two AI providers (OpenRouter, Claude API): settings logic, error wording, the
// persisted summary cache (PRD §7.4) and the browser mock.

import { afterEach, describe, expect, it, vi } from "vitest";
import type { AiCachedSummary, AiModel, AiSpend, AiStarted, AiStatus, ThreadDetail } from "../../lib/api";
import { asDone, findCachedSummary } from "./AiSummary";
import { describeAiError } from "./errors";
import { CLAUDE_MODELS, installAiMock } from "./mockAi";
import { activeProvider, checkKey, filterModels, isFree, perMillion, priceLabel, providerLabel, providerStatus } from "./settingsForm";
import type { CachedSummary } from "./store";

const status = (over: Partial<AiStatus> = {}): AiStatus => ({
  configured: true,
  defaultModel: "claude-opus-5-5",
  perAccountEnabled: {},
  provider: "anthropic",
  providers: {
    openrouter: { configured: true, defaultModel: "openai/gpt-5-mini" },
    anthropic: { configured: true, defaultModel: "claude-opus-5-5" },
  },
  ...over,
});

describe("provider switch and key entry (AI-1)", () => {
  it("reads the active provider and each provider's own state", () => {
    expect(activeProvider(null)).toBe("openrouter");
    expect(activeProvider({ configured: true, defaultModel: null, perAccountEnabled: {} })).toBe("openrouter"); // older backend
    const s = status({ providers: { openrouter: { configured: true, defaultModel: "x/y" }, anthropic: { configured: false, defaultModel: "claude-opus-5-5" } } });
    expect(activeProvider(s)).toBe("anthropic");
    expect(providerStatus(s, "openrouter")).toEqual({ configured: true, defaultModel: "x/y" });
    expect(providerStatus(s, "anthropic").configured).toBe(false);
    // An older backend: the top-level fields describe OpenRouter.
    expect(providerStatus({ configured: true, defaultModel: "m", perAccountEnabled: {} }, "openrouter")).toEqual({ configured: true, defaultModel: "m" });
    expect(providerStatus(null, "anthropic")).toEqual({ configured: false, defaultModel: "claude-opus-5-5" });
    expect(providerLabel("anthropic")).toBe("Claude API");
    expect(providerLabel(undefined)).toBe("OpenRouter");
  });

  it("checks each provider's key shape without echoing it", () => {
    expect(checkKey("", "anthropic")).toEqual({ ok: false, reason: "Paste your Claude API key." });
    expect(checkKey("  sk-ant-api03-0123456789abcdef  ", "anthropic")).toEqual({ ok: true, key: "sk-ant-api03-0123456789abcdef" });
    const or = checkKey("sk-or-v1-0123456789abcdef0123", "anthropic");
    expect(or.ok).toBe(false);
    expect(!or.ok && or.reason).toContain("OpenRouter key");
    expect(checkKey("sk-ant-short", "anthropic").ok).toBe(false);
    expect(checkKey("sk-ant-api03 0123456789abcdef", "anthropic").ok).toBe(false);
    // OpenRouter keeps its rules.
    expect(checkKey("sk-or-v1-0123456789abcdef0123", "openrouter").ok).toBe(true);
    expect(checkKey("sk-or-v1-0123456789abcdef0123").ok).toBe(true);
  });
});

describe("Claude API model picker", () => {
  it("searches Claude models; unknown prices show as —", () => {
    expect(filterModels(CLAUDE_MODELS, "haiku", null).map((m) => m.id)).toEqual(["claude-haiku-5-5"]);
    expect(filterModels(CLAUDE_MODELS, "opus", null).map((m) => m.id)).toEqual(["claude-opus-5-5"]);
    expect(filterModels(CLAUDE_MODELS, "", "claude-sonnet-5-5")[0].id).toBe("claude-sonnet-5-5");
    expect(CLAUDE_MODELS.map((m) => m.id)).toEqual(["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-2"]);
    expect(priceLabel(CLAUDE_MODELS[0])).toBe("$4 in · $20 out");
    expect(priceLabel(CLAUDE_MODELS[2])).toBe("$0.10 in · $0.50 out");
    const unknown: AiModel = { id: "claude-next", name: "Claude Next", contextLength: 1_000_000, pricing: { prompt: "", completion: "" } };
    expect(perMillion("")).toBe("—");
    expect(priceLabel(unknown)).toBe("—");
    expect(isFree(unknown)).toBe(false);
  });
});

describe("errors name the active provider", () => {
  it("wording follows the provider; codes are shared", () => {
    expect(describeAiError("invalid-key", "", "anthropic")?.title).toBe("The Claude API didn’t accept your key");
    expect(describeAiError("invalid-key", "", "openrouter")?.title).toBe("OpenRouter didn’t accept your key");
    expect(describeAiError("no-key", "", "anthropic")?.detail).toContain("Claude API key");
    expect(describeAiError("network", "", "anthropic")?.title).toContain("the Claude API");
    expect(describeAiError("insufficient-credits", "", "anthropic")?.detail).toContain("Claude Console");
    const r = describeAiError("rate-limited", "The Claude API is rate-limiting requests. Try again in 7 seconds.", "anthropic");
    expect(r?.detail).toContain("7 seconds");
    expect(r?.next).toBe("retry");
    const refused = describeAiError("refused", "Claude declined this request (cybersecurity policy).", "anthropic");
    expect(refused?.title).toBe("Claude declined this request");
    expect(refused?.detail).toContain("cybersecurity");
    expect(refused?.next).toBe("model");
  });
});

describe("persisted summaries (PRD §7.4; owner request 4 Dec 2026: no paying twice)", () => {
  const row: AiCachedSummary = { text: "Ana wants a date.", provider: "anthropic", model: "claude-opus-5-5", messageCount: 3, createdAt: 1_700_000_000, current: true, newerMessages: 0, auto: false };

  it("shows a stored summary from the app DB without asking the model, then keeps it in memory by thread", async () => {
    const memory = new Map<string, CachedSummary>();
    const load = vi.fn(async () => row);
    const c = await findCachedSummary("t1", { memory, load });
    expect(c).toMatchObject({ text: "Ana wants a date.", messageCount: 3, model: "claude-opus-5-5", provider: "anthropic", at: 1_700_000_000_000, current: true, auto: false });
    expect(load).toHaveBeenCalledWith("t1");
    // Leave and come back: the in-memory front cache answers, still no request.
    load.mockClear();
    expect((await findCachedSummary("t1", { memory, load }))?.text).toBe(row.text);
    expect(load).not.toHaveBeenCalled();
  });

  it("a summary by another provider or model is still shown (the model is metadata)", async () => {
    const other = { ...row, provider: "openrouter" as const, model: "google/gemini-2.5-flash" };
    const c = await findCachedSummary("t1", { memory: new Map(), load: async () => other });
    expect(c?.text).toBe(row.text);
    expect(c?.model).toBe("google/gemini-2.5-flash");
  });

  it("marks one written before newer messages as not current (shown, with Update)", async () => {
    const memory = new Map<string, CachedSummary>();
    const c = (await findCachedSummary("t1", { memory, load: async () => row }))!;
    expect(asDone(c, 3)).toMatchObject({ current: true, cached: true });
    expect(asDone(c, 5)).toMatchObject({ current: false, messageCount: 3 });
    const older = (await findCachedSummary("t2", { memory, load: async () => ({ ...row, current: false, newerMessages: 2 }) }))!;
    expect(asDone(older, 3).current).toBe(false);
  });

  it("an automatic one-line summary is shown as such", async () => {
    const c = (await findCachedSummary("t1", { memory: new Map(), load: async () => ({ ...row, auto: true }) }))!;
    expect(asDone(c, 3)).toMatchObject({ auto: true });
  });

  it("misses and failures mean nothing stored", async () => {
    const memory = new Map<string, CachedSummary>();
    const none = vi.fn(async () => null);
    expect(await findCachedSummary("t1", { memory, load: none })).toBeNull();
    expect(none).toHaveBeenCalled();
    const boom = vi.fn(async () => {
      throw { code: "internal", message: "db" };
    });
    expect(await findCachedSummary("t2", { memory, load: boom })).toBeNull();
  });
});

// ── the browser mock ──

function thread(id: string, n: number): ThreadDetail {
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
  return { id, accountId: "a1", subject: "Lunch", messages: Array.from({ length: n }, (_, i) => msg(i)) } as unknown as ThreadDetail;
}

function mockAi(query = "aifail=0") {
  const handlers = new Map<string, (args: Record<string, unknown>) => unknown>();
  const events: { name: string; payload: unknown }[] = [];
  const threads = new Map([["t1", thread("t1", 2)]]);
  installAiMock({
    register: (cmd, h) => handlers.set(cmd, h),
    emit: (name, payload) => events.push({ name, payload }),
    threadDetail: (id) => threads.get(id)!,
    accounts: () => [{ id: "a1", email: "me@example.com", displayName: "Sam Me" } as never],
    rows: () => [],
    params: new URLSearchParams(query),
  });
  const call = async <T,>(cmd: string, args: Record<string, unknown> = {}) => {
    const p = Promise.resolve(handlers.get(cmd)!(args)) as Promise<T>;
    p.catch(() => {}); // the caller asserts on it; don't report it as unhandled meanwhile
    await vi.advanceTimersByTimeAsync(2000);
    return p;
  };
  return { call, events, threads };
}

describe("AI mock: two providers", () => {
  afterEach(() => vi.useRealTimers());

  it("switches provider, keeps each key and model, checks Claude keys on save", async () => {
    vi.useFakeTimers();
    const { call } = mockAi("ai=configured&aifail=0");
    let s = await call<AiStatus>("ai_status");
    expect(s.provider).toBe("openrouter");
    expect(s.configured).toBe(true);

    await call("ai_settings_set", { settings: { provider: "anthropic" } });
    s = await call<AiStatus>("ai_status");
    expect(s.provider).toBe("anthropic");
    expect(s.configured).toBe(false); // AI-1: hidden until the Claude API has a key
    expect(s.defaultModel).toBe("claude-opus-5-5");
    expect(s.providers?.openrouter?.configured).toBe(true);

    await expect(call("ai_key_set", { key: "sk-or-v1-0123456789abcdef", provider: "anthropic" })).rejects.toMatchObject({ code: "invalid-key" });
    await expect(call("ai_key_set", { key: "sk-ant-bad-0123456789abcdef", provider: "anthropic" })).rejects.toMatchObject({ code: "invalid-key" });
    expect((await call<AiStatus>("ai_status")).configured).toBe(false);
    expect(await call("ai_key_set", { key: "sk-ant-offline-0123456789", provider: "anthropic" })).toMatchObject({ verified: false });
    expect(await call("ai_key_set", { key: "sk-ant-api03-0123456789abcdef", provider: "anthropic" })).toEqual({ verified: true, message: null });
    expect((await call<AiStatus>("ai_status")).configured).toBe(true);

    expect((await call<AiModel[]>("ai_models", { provider: "anthropic" })).map((m) => m.id)).toContain("claude-haiku-5-5");
    expect((await call<AiModel[]>("ai_models", { provider: "openrouter" })).some((m) => m.id.includes("/"))).toBe(true);
    await call("ai_settings_set", { settings: { defaultModel: "claude-haiku-5-5", modelProvider: "anthropic" } });
    s = await call<AiStatus>("ai_status");
    expect(s.defaultModel).toBe("claude-haiku-5-5");
    expect(s.providers?.openrouter?.defaultModel).toBe("anthropic/claude-haiku-4.5");

    const st = await call<AiStarted>("ai_summarize", { args: { threadId: "t1" } });
    expect(st).toMatchObject({ provider: "anthropic", model: "claude-haiku-5-5" });
    expect(st).not.toHaveProperty("preview"); // no request details reach the UI
  });

  it("logs spend per feature and model; Claude estimated, OpenRouter as reported", async () => {
    vi.useFakeTimers();
    const { call } = mockAi("ai=claude&aifail=0");
    const empty = await call<AiSpend>("ai_spend", { dayStart: 0, monthStart: 0 });
    expect(empty.allTime.requests).toBe(0);
    await call("ai_summarize", { args: { threadId: "t1" } });
    await vi.advanceTimersByTimeAsync(10_000);
    const s = await call<AiSpend>("ai_spend", { dayStart: 0, monthStart: 0 });
    expect(s.allTime.requests).toBe(1);
    expect(s.allTime.costUsd).toBeGreaterThan(0);
    expect(s.allTime.estimatedUsd).toBe(s.allTime.costUsd);
    expect(s.byFeature[0].key).toBe("summarize");
    expect(s.byModel[0]).toMatchObject({ key: "claude-opus-5-5", provider: "anthropic" });
    expect(await call("ai_openrouter_usage", {})).toBeNull(); // no OpenRouter key
    expect(await call("ai_spend_clear", {})).toBe(1);
    expect((await call<AiSpend>("ai_spend", { dayStart: 0, monthStart: 0 })).allTime.requests).toBe(0);
  });

  it("keeps finished summaries per thread, whatever the model; marks them once a new message arrives", async () => {
    vi.useFakeTimers();
    const { call, events, threads } = mockAi("ai=claude&aifail=0");
    expect(await call("ai_cached_summary", { threadId: "t1" })).toBeNull();
    await call("ai_summarize", { args: { threadId: "t1" } });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(events.some((e) => e.name === "ai:done")).toBe(true);
    const c = await call<AiCachedSummary>("ai_cached_summary", { threadId: "t1" });
    expect(c).toMatchObject({ provider: "anthropic", model: "claude-opus-5-5", messageCount: 2, current: true, auto: false });
    // Another model: still there (the model is metadata), no new request.
    await call("ai_settings_set", { settings: { defaultModel: "claude-sonnet-5-5" } });
    expect(await call<AiCachedSummary>("ai_cached_summary", { threadId: "t1" })).toMatchObject({ model: "claude-opus-5-5", current: true });
    // A new message: still shown, marked as older.
    threads.set("t1", thread("t1", 3));
    expect(await call<AiCachedSummary>("ai_cached_summary", { threadId: "t1" })).toMatchObject({ current: false, newerMessages: 1, messageCount: 2 });
  });

  it("a refusal arrives as ai:error refused", async () => {
    vi.useFakeTimers();
    const { call, events } = mockAi("ai=claude&aierror=refused");
    await call("ai_edit", { args: { text: "Please make this shorter and clearer for the team.", op: "shorten" } });
    await vi.advanceTimersByTimeAsync(10_000);
    const err = events.find((e) => e.name === "ai:error")?.payload as { code: string; message: string };
    expect(err.code).toBe("refused");
    expect(err.message).toContain("declined");
  });
});
