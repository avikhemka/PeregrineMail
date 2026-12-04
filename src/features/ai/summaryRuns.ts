// Running summaries, by thread (owner request, 4 Dec 2026: leaving a conversation must not lose
// a summary that is being paid for). A summary keeps streaming when its conversation closes:
// the backend stores it once finished (ai_cache), and a card that mounts again for the thread
// re-attaches to the run, still streaming or finished. Only the card's own dismiss (× / Esc)
// or a new request cancels one. Like translate.ts, a module store outside React.

import { useSyncExternalStore } from "react";
import { api, type AiProvider, type AiStarted, type AiSummaryAction } from "../../lib/api";
import { splitAction } from "./summaryAction";
import { describeAiError, type AiErrorView } from "./errors";
import { aiBus, summaryCache } from "./store";
import type { AiRun } from "./stream";

export interface SummaryRun {
  status: "loading" | "done" | "error";
  /** While loading: everything so far, as written. Done: the summary without its "Action for
   *  you" line, which is in `action`. */
  text: string;
  /** Done: the "Action for you" line (null when the model left it out). */
  action?: AiSummaryAction | null;
  /** Non-draft messages when it was asked for. */
  messageCount: number;
  model: string;
  err?: AiErrorView;
}

const runs = new Map<string, SummaryRun>();
const live = new Map<string, AiRun>();
const MAX_KEPT = 64;
let version = 0;
const subs = new Set<() => void>();
const bump = () => {
  version++;
  for (const s of subs) s();
};
const subscribe = (f: () => void) => {
  subs.add(f);
  return () => subs.delete(f);
};

export function summaryRunOf(threadId: string): SummaryRun | undefined {
  return runs.get(threadId);
}

/** Ask for a new summary of `threadId` (replaces a running one). On success it goes into the
 *  front cache too (the backend has stored it). */
export function startSummary(threadId: string, messageCount: number, fallback: { model: string; provider: AiProvider }): void {
  live.get(threadId)?.cancel();
  runs.delete(threadId);
  runs.set(threadId, { status: "loading", text: "", messageCount, model: fallback.model });
  while (runs.size > MAX_KEPT) {
    const oldest = [...runs.entries()].find(([, r]) => r.status !== "loading");
    if (!oldest) break;
    runs.delete(oldest[0]);
  }
  let sent: AiStarted | null = null;
  const set = (r: SummaryRun) => {
    if (live.get(threadId) !== run) return; // replaced or dismissed
    runs.set(threadId, r);
    bump();
  };
  const run: AiRun = aiBus.run(() => api.aiSummarize({ threadId }), {
    onStarted: (s) => {
      sent = s;
    },
    onChunk: (text) => set({ status: "loading", text, messageCount, model: sent?.model ?? fallback.model }),
    onDone: (raw) => {
      const model = sent?.model ?? fallback.model;
      // As the backend stores it: the text, and the "Action for you" line as its own field.
      const { body: text, action } = splitAction(raw);
      if (live.get(threadId) === run) {
        summaryCache.set(threadId, { text, messageCount, model, provider: sent?.provider ?? fallback.provider, at: Date.now(), current: true, auto: false, action });
      }
      set({ status: "done", text, messageCount, model, action });
      if (live.get(threadId) === run) live.delete(threadId);
    },
    onError: (e) => {
      const v = describeAiError(e.code, e.message);
      if (live.get(threadId) !== run) return;
      live.delete(threadId);
      if (v) runs.set(threadId, { status: "error", text: "", messageCount, model: fallback.model, err: v });
      else runs.delete(threadId);
      bump();
    },
  });
  live.set(threadId, run);
  bump();
}

/** The card was dismissed: stop a running summary (what it used is still logged) and forget
 *  the run. */
export function dropSummary(threadId: string): void {
  const r = live.get(threadId);
  live.delete(threadId);
  r?.cancel();
  if (runs.delete(threadId)) bump();
}

/** Tests. */
export function resetSummaryRuns(): void {
  for (const r of live.values()) r.cancel();
  live.clear();
  runs.clear();
  bump();
}

export function useSummaryRuns(): number {
  return useSyncExternalStore(subscribe, () => version, () => version);
}
