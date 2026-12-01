// Pure logic behind the AI settings panel (AI-1, AI-5): key validation, model
// search and formatting, per-account flags.

import type { AiModel, AiStatus } from "../../lib/api";

export type KeyCheck = { ok: true; key: string } | { ok: false; reason: string };

/** Light client-side check; OpenRouter is the judge (a bad key surfaces as invalid-key on first use). */
export function checkKey(input: string): KeyCheck {
  const key = input.trim();
  if (!key) return { ok: false, reason: "Paste your OpenRouter key." };
  if (/\s/.test(key)) return { ok: false, reason: "The key shouldn’t contain spaces." };
  if (key.length < 20) return { ok: false, reason: "That looks too short for an OpenRouter key." };
  if (!/^sk-/.test(key)) return { ok: false, reason: "OpenRouter keys start with “sk-or-”." };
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

/** USD per token (decimal string) → "$0.15" per million tokens; "free" for 0. */
export function perMillion(perToken: string): string {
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
  return `${p} in · ${c} out`;
}

export function isFree(m: AiModel): boolean {
  return Number(m.pricing.prompt) === 0 && Number(m.pricing.completion) === 0;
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
