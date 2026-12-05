// What a conversation shows from the AI cache when it opens (its stored summary, each message's
// language and the stored translations) is read with the thread detail, in one local command
// (`ai_thread_extras`), through threadCache's extras hook: prefetches carry it too, so the
// summary card and a translated body are there on the view's first frame instead of being
// inserted above the mail a frame or two after it painted. Never sends anything; nothing is
// read without a key or for an account with AI off (the bench path has no key: no cost).

import { api, type AiThreadExtras, type ThreadDetail } from "../../lib/api";
import { invalidateAllThreads, setThreadExtras } from "../thread/threadCache";
import { accountEnabled } from "./settingsForm";
import { peekAiStatus, summaryCache, type CachedSummary } from "./store";
import { bodiesKey, resetTranslations, seedLanguages } from "./translate";
import { resetSummaryRuns } from "./summaryRuns";
import { resetChips, seedChips } from "../chips/chipsStore";

/** The front-cache entry for a stored summary, given the conversation's non-draft count now. */
export function cachedFrom(c: NonNullable<AiThreadExtras["summary"]>, nonDraft: number): CachedSummary {
  return {
    text: c.text,
    messageCount: c.messageCount,
    model: c.model,
    provider: c.provider,
    at: c.createdAt * 1000,
    current: c.current !== false,
    auto: !!c.auto,
    newer: c.newerMessages ?? 0,
    otherLanguage: !!c.otherLanguage,
    action: c.action ?? null,
    seenCount: nonDraft,
  };
}

/** Put a conversation's extras into the summary front cache and the translate store. */
export function seedExtras(d: ThreadDetail, x: AiThreadExtras): void {
  const nonDraft = d.messages.filter((m) => !m.draft).length;
  if (x.summary) summaryCache.set(d.id, cachedFrom(x.summary, nonDraft));
  seedLanguages(d.id, x.languages, bodiesKey(d.messages));
  seedChips(d.id, x.chips, nonDraft);
}

/** The hook: read the extras when AI can be used for the thread's account. */
export function readExtras(d: ThreadDetail, load: (id: string, bodyIds?: string[]) => Promise<AiThreadExtras> = api.aiThreadExtras): Promise<void> | undefined {
  if (!accountEnabled(peekAiStatus(), d.accountId)) return undefined;
  // Only the bodies this detail has (its `bodiesKey`): the backend reads no other body, so the
  // call stays a few ms on a long conversation's first open (ai.thread_extras.heavy_first_open).
  return load(d.id, bodiesKey(d.messages) ? bodiesKey(d.messages).split(",") : []).then(
    (x) => seedExtras(d, x),
    () => {},
  );
}

setThreadExtras((d) => readExtras(d));

// The browser mock's resetAiFront() (e2e: "as after a restart"): forget the in-memory state.
if (typeof window !== "undefined") {
  window.addEventListener("pg:reset-ai-front", () => {
    summaryCache.clear();
    resetSummaryRuns();
    resetTranslations();
    resetChips();
    invalidateAllThreads();
  });
}
