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
  translate: "Translation",
  style: "Writing style",
  "auto-summary": "Automatic summaries",
  "auto-category": "Automatic categories",
  chips: "Answer chips",
  "reply-draft": "Chip replies",
  "reply-prepare": "Chip replies written ahead",
  verify: "Checking replies",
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

/** The dollar amount to show: "—" when no request in it has a known price (not "$0"). */
export function amountLabel(t: { costUsd: number; requests: number; unpriced?: number }): string {
  if (t.requests > 0 && (t.unpriced ?? 0) >= t.requests) return "—";
  return usd(t.costUsd);
}

/** The line under a total: "12 requests", "12 requests · 3 unpriced". */
export function subLabel(t: { requests: number; unpriced?: number }): string {
  const n = t.unpriced ?? 0;
  return n > 0 ? `${requestsLabel(t.requests)} · ${n.toLocaleString("en-US")} unpriced` : requestsLabel(t.requests);
}

/** Footer note: which amounts are estimates, and what has no price. "" when nothing to say. */
export function spendNote(allTime: AiSpendTotal): string {
  const parts: string[] = [];
  if (allTime.estimatedUsd > 0) parts.push("≈ amounts are estimated from token usage at list price; the rest is what the provider reported.");
  if (allTime.unpriced > 0)
    parts.push(
      `${requestsLabel(allTime.unpriced)} used a model with no known price: counted, but not in the dollar amounts.`,
    );
  return parts.join(" ");
}

/** How long a two-step "Clear history" stays armed without a second click. */
export const CONFIRM_MS = 4000;

/**
 * A two-step confirm that disarms itself: after `ms`, or on `disarm()` (Escape, a click
 * elsewhere). Never relies on blur, which a click does not reliably give a button in WKWebView.
 */
export function confirmGuard(set: (armed: boolean) => void, ms = CONFIRM_MS) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let armed = false;
  const stop = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };
  const disarm = () => {
    stop();
    if (armed) {
      armed = false;
      set(false);
    }
  };
  return {
    /** First click arms (returns false); a second click while armed confirms (returns true). */
    press(): boolean {
      if (armed) {
        disarm();
        return true;
      }
      armed = true;
      set(true);
      stop();
      timer = setTimeout(disarm, ms);
      return false;
    },
    disarm,
    get armed() {
      return armed;
    },
  };
}
