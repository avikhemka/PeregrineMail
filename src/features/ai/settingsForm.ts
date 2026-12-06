// Pure logic behind the AI settings panel (AI-1, AI-5): providers, key validation,
// model search and formatting, per-account flags.

import type { AiJob, AiModel, AiProvider, AiSettingsInput, AiStatus } from "../../lib/api";

export const PROVIDERS: AiProvider[] = ["openrouter", "anthropic"];

/** What each provider is called in the UI, and where its key comes from. */
export const PROVIDER_INFO: Record<AiProvider, { label: string; service: string; keyName: string; placeholder: string; keyHelp: string; defaultModel: string | null }> = {
  openrouter: {
    label: "OpenRouter",
    service: "OpenRouter",
    keyName: "OpenRouter key",
    placeholder: "sk-or-v1-…",
    keyHelp: "Create one at openrouter.ai → Keys. It’s stored in the macOS Keychain and never shown again.",
    defaultModel: null,
  },
  anthropic: {
    label: "Claude API",
    service: "the Claude API",
    keyName: "Claude API key",
    placeholder: "sk-ant-…",
    keyHelp: "Create one in the Claude Console → API keys. It’s checked once with Anthropic, then stored in the macOS Keychain and never shown again.",
    defaultModel: "claude-opus-5-5",
  },
};

/** The active provider ("openrouter" for an older backend). */
export function activeProvider(status: AiStatus | null | undefined): AiProvider {
  return status?.provider ?? "openrouter";
}

/** "OpenRouter" / "Claude API": the short name for labels like "Sends to …". */
export function providerLabel(p: AiProvider | null | undefined): string {
  return PROVIDER_INFO[p ?? "openrouter"].label;
}

/** Key state of one provider (falls back to the top-level fields for the active one). */
export function providerStatus(status: AiStatus | null, p: AiProvider): { configured: boolean; defaultModel: string | null } {
  const s = status?.providers?.[p];
  if (s) return s;
  if (status && activeProvider(status) === p) return { configured: status.configured, defaultModel: status.defaultModel };
  return { configured: false, defaultModel: PROVIDER_INFO[p].defaultModel };
}

export type KeyCheck = { ok: true; key: string } | { ok: false; reason: string };

/** Light client-side check; the provider is the judge (the Claude API key is checked on save). */
export function checkKey(input: string, provider: AiProvider = "openrouter"): KeyCheck {
  const key = input.trim();
  const { keyName } = PROVIDER_INFO[provider];
  if (!key) return { ok: false, reason: `Paste your ${keyName}.` };
  if (/\s/.test(key)) return { ok: false, reason: "The key shouldn’t contain spaces." };
  if (key.length < 20) return { ok: false, reason: `That looks too short for an ${provider === "anthropic" ? "Anthropic" : "OpenRouter"} key.` };
  if (provider === "anthropic") {
    if (!key.startsWith("sk-ant-")) return { ok: false, reason: key.startsWith("sk-or-") ? "That’s an OpenRouter key. Claude API keys start with “sk-ant-”." : "Claude API keys start with “sk-ant-”." };
  } else if (!/^sk-/.test(key)) return { ok: false, reason: "OpenRouter keys start with “sk-or-”." };
  return { ok: true, key };
}

/** AI-5: missing = on. */
export function accountEnabled(status: AiStatus | null, accountId: string | null | undefined): boolean {
  if (!status?.configured) return false;
  if (!accountId) return true;
  return status.perAccountEnabled[accountId] !== false;
}

/** Usable for an action at all (key set). The model is checked by the backend (no-model). */
export function aiReady(status: AiStatus | null): boolean {
  return !!status?.configured;
}

/** "128K", "1M", "8,192". */
export function formatContext(n: number): string {
  if (!n) return "—";
  if (n >= 1_000_000) return `${+(n / 1_000_000).toFixed(n % 1_000_000 ? 1 : 0)}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}K`;
  return n.toLocaleString("en-US");
}

/** USD per token (decimal string) → "$0.15" per million tokens; "free" for 0; "—" unknown. */
export function perMillion(perToken: string): string {
  if (!perToken?.trim()) return "—";
  const v = Number(perToken);
  if (!Number.isFinite(v) || v < 0) return "—";
  if (v === 0) return "free";
  const m = v * 1_000_000;
  return `$${m >= 10 ? m.toFixed(0) : m >= 1 ? m.toFixed(2).replace(/\.00$/, "") : m.toFixed(3).replace(/0$/, "")}`;
}

export function priceLabel(m: AiModel): string {
  const p = perMillion(m.pricing.prompt);
  const c = perMillion(m.pricing.completion);
  if (p === "free" && c === "free") return "Free";
  if (p === "—" && c === "—") return "—";
  return `${p} in · ${c} out`;
}

export function isFree(m: AiModel): boolean {
  return !!m.pricing.prompt.trim() && Number(m.pricing.prompt) === 0 && Number(m.pricing.completion) === 0;
}

/**
 * Search: every word must match the name or id (start of a word or after a
 * "/", "-", ":"). Order: the current default first, then by name.
 */
export function filterModels(models: AiModel[], query: string, current: string | null): AiModel[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const hits = words.length
    ? models.filter((m) => {
        const hay = `${m.name} ${m.id}`.toLowerCase();
        return words.every((w) => {
          let i = hay.indexOf(w);
          while (i >= 0) {
            if (i === 0 || /[\s/:\-.(]/.test(hay[i - 1])) return true;
            i = hay.indexOf(w, i + 1);
          }
          return false;
        });
      })
    : models.slice();
  return hits.sort((a, b) => (a.id === current ? -1 : b.id === current ? 1 : a.name.localeCompare(b.name)));
}

/** Provider part of an id ("anthropic/claude-3.5-haiku" → "anthropic"). */
export function provider(id: string): string {
  return id.includes("/") ? id.split("/")[0] : "";
}

// ── per-job models (owner request: different models for different jobs) ──

export interface AiJobInfo {
  id: AiJob;
  label: string;
  /** Suggestion shown on hover (never forced). */
  tip?: string;
}

const CHEAP_TIP = "Runs in the background on many conversations: a cheaper, faster model keeps the cost down.";

/** Every job, in the order Settings → AI lists them. Ids are the spend log's kinds. */
export const AI_JOBS: AiJobInfo[] = [
  { id: "draft", label: "Writing drafts", tip: "A stronger model writes better drafts." },
  { id: "edit", label: "Editing selected text" },
  { id: "summarize", label: "Summaries" },
  { id: "ask", label: "Ask your inbox", tip: "Reads several conversations at once: a model with a large context helps." },
  { id: "style", label: "Writing-style profile", tip: "Runs rarely, so a stronger model costs little." },
  { id: "auto-summary", label: "Automatic summaries", tip: CHEAP_TIP },
  { id: "auto-category", label: "Automatic categories", tip: CHEAP_TIP },
  { id: "translate", label: "Translation", tip: "Translates a whole message: a model that writes the target language well matters more than speed." },
  { id: "chips", label: "Answer chips", tip: "Suggests the replies under a summary and plans each one. A mid-tier model is enough." },
  { id: "reply-draft", label: "Chip replies", tip: "Writes the email a chip picked, and repairs it when the check finds a problem. Uses the Writing drafts model when left on the default." },
  { id: "verify", label: "Checking replies", tip: "Reviews a chip reply against the conversation. A fast model is recommended." },
];

/** The model chosen for `job` on `p`, as stored (null: the default model). */
export function jobChoice(status: AiStatus | null, p: AiProvider, job: AiJob): string | null {
  return status?.providers?.[p]?.jobModels?.[job]?.trim() || null;
}

/** The model `job` actually uses on `p`: its own choice unless the provider no longer offers
 *  it, else the default model (the backend resolves the same way). */
export function jobModel(status: AiStatus | null, p: AiProvider, job: AiJob): string | null {
  const c = jobChoice(status, p, job);
  if (c && !status?.providers?.[p]?.staleJobs?.includes(job)) return c;
  return recommendedModel(status, p, job) ?? providerStatus(status, p).defaultModel;
}

/** The preset's model for `job` on `p` while "Use recommended models" is on (else null). */
export function recommendedModel(status: AiStatus | null, p: AiProvider, job: AiJob): string | null {
  if (status?.modelPreset !== "recommended") return null;
  return status.providers?.[p]?.recommended?.[job] ?? null;
}

/** Whether the provider has a recommended model for every job (the button is offered then). */
export function canRecommend(status: AiStatus | null, p: AiProvider): boolean {
  const r = status?.providers?.[p]?.recommended;
  return !!r && AI_JOBS.every((j) => !!r[j.id]);
}

/** `ai_settings_set` input for "Use recommended models": the preset on, `p`'s entries cleared. */
export function recommendedInput(p: AiProvider): AiSettingsInput {
  return { ...resetJobModelsInput(p), modelPreset: "recommended" };
}

/** The input that puts back what "Use recommended models" replaced. */
export function restoreInput(p: AiProvider, preset: AiStatus["modelPreset"], jobModels: Partial<Record<AiJob, string>>): AiSettingsInput {
  return { jobModels: { ...resetJobModelsInput(p).jobModels, ...jobModels }, modelProvider: p, modelPreset: preset ?? "custom" };
}

export interface JobRow extends AiJobInfo {
  /** Chosen model id (null: default). */
  chosen: string | null;
  /** The chosen model is no longer offered: the default is used. */
  stale: boolean;
  /** The model shown (the chosen one, or the default when unset or stale). */
  model: AiModel | null;
  /** The recommended model while the preset is on (null: off, or none for this provider). */
  recommended: string | null;
}

/** The rows of "Model for each job". `models` (the provider's cached list) also flags a
 *  choice that left the list, before the backend's next status says so. */
export function jobRows(status: AiStatus | null, p: AiProvider, models: AiModel[] | null): JobRow[] {
  const def = providerStatus(status, p).defaultModel;
  const find = (id: string | null) => (id && models?.find((m) => m.id === id)) || null;
  return AI_JOBS.map((j) => {
    const chosen = jobChoice(status, p, j.id);
    const stale = !!chosen && (!!status?.providers?.[p]?.staleJobs?.includes(j.id) || (!!models?.length && !find(chosen)));
    const rec = recommendedModel(status, p, j.id);
    return { ...j, chosen, stale, model: find(stale ? (rec ?? def) : (chosen ?? rec ?? def)), recommended: rec };
  });
}

/** `ai_settings_set` input for one job ("" / null: back to the default). */
export function jobModelInput(p: AiProvider, job: AiJob, model: string | null): AiSettingsInput {
  return { jobModels: { [job]: model ?? "" }, modelProvider: p };
}

/** `ai_settings_set` input putting every job back on the default model. */
export function resetJobModelsInput(p: AiProvider): AiSettingsInput {
  return { jobModels: Object.fromEntries(AI_JOBS.map((j) => [j.id, ""])) as Partial<Record<AiJob, string>>, modelProvider: p };
}

/** "Claude Haiku 4.5" for "Anthropic: Claude Haiku 4.5" (the list's vendor prefix dropped). */
export function modelTitle(m: AiModel | null, fallbackId: string | null): string {
  return m ? m.name.replace(/^[^:]+:\s*/, "") : (fallbackId ?? "");
}
