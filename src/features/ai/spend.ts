// Formatting for Settings → AI → Spend (pure, tested in spend.test.ts).

import type { AiSpendTotal } from "../../lib/api";

/** Local midnight today and on the 1st of this month, unix seconds (the windows ai_spend sums). */
export function spendWindows(now = new Date()): { dayStart: number; monthStart: number } {
  const day = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const month = new Date(now.getFullYear(), now.getMonth(), 1);
  return { dayStart: Math.floor(day.getTime() / 1000), monthStart: Math.floor(month.getTime() / 1000) };
}

/** "$0", "<$0.01", "$0.42", "$12.30", "$1,204". */
export function usd(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "$0";
  if (n < 0.01) return "<$0.01";
  if (n >= 1000) return `$${Math.round(n).toLocaleString("en-US")}`;
  return `$${n.toFixed(2)}`;
}

const FEATURES: Record<string, string> = {
  draft: "Draft",
  edit: "Edit",
  summarize: "Summary",
  ask: "Ask your inbox",
  style: "Writing style",
  "auto-summary": "Automatic summaries",
  "auto-category": "Automatic categories",
};

export function featureLabel(kind: string): string {
  return FEATURES[kind] ?? kind;
}

/** "3 requests", "1 request". */
export function requestsLabel(n: number): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? "request" : "requests"}`;
}

/** Title text for a total: requests, and what part is an estimate or unpriced. */
export function totalTitle(t: AiSpendTotal): string {
  const parts = [requestsLabel(t.requests), `${t.tokens.toLocaleString("en-US")} tokens`];
  if (t.estimatedUsd > 0) parts.push(`${usd(t.estimatedUsd)} estimated at list price`);
  if (t.unpriced > 0) parts.push(`${t.unpriced.toLocaleString("en-US")} with no known price`);
  return parts.join(" · ");
}
