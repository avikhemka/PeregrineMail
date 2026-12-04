// Browser mock of the automatic AI queue (AI-5, AI-8, SPL-6), installed by src/lib/mock.ts.
// Nothing is "sent": summaries and categories are derived from the row locally, but only
// while the matching setting is on, exactly as the backend only shows its cache then.
//   ai_auto_status, ai_auto_summaries {threadIds}; `ai:auto` after AI settings change.
// The split mock asks `mockAiCategoryOf` for the "aiCategory" rule condition.

import type { AiAutoStatus, AiAutoSummary, ThreadRow } from "../../lib/api";
import { settingsMock } from "../settings/mockSettings";

/** AI-8 "long": 4+ messages (the backend also counts long text). */
export const MOCK_LONG_MESSAGES = 4;

const words = (s: string) => s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 3);

/** SPL-6: the category the mock classifier gives a row: the first category with a word of its
 *  name or text in the subject or snippet, else "none". null = not classified (feature off). */
export function mockAiCategoryOf(row: ThreadRow): string | null {
  const cats = settingsMock.value("ai.categories");
  if (!settingsMock.value("ai.auto.categorize") || !cats.length) return null;
  const hay = new Set(words(`${row.subject} ${row.snippet}`));
  for (const c of cats) {
    if ([...words(c.name), ...words(c.description)].some((w) => hay.has(w) || hay.has(w.replace(/s$/, "")))) return c.id;
  }
  return "none";
}

/** e2e: the verdict of chosen rows ("legacy": a line stored before "Action for you"). */
export const mockAutoActions = new Map<string, "yes" | "waiting" | "none" | "legacy">();

/** e2e: rows whose line is full length (LINE_MAX_CHARS, 160), as a real one-liner can be. */
export const mockAutoLong = new Set<string>();

export function mockAutoSummary(row: ThreadRow): AiAutoSummary | null {
  if (!settingsMock.value("ai.auto.summaries") || row.messageCount < MOCK_LONG_MESSAGES) return null;
  const who = row.participants[0]?.name?.split(" ")[0] ?? row.participants[0]?.email ?? "Someone";
  const subj = row.subject || "this";
  // "Action for you" by message count: 3n → yes, 3n+1 → waiting, 3n+2 → none; 9+ messages: a
  // line stored before it (no verdict).
  const n = row.messageCount;
  const forced = mockAutoActions.get(row.id);
  const kind = forced ? (forced === "legacy" ? null : forced) : n >= 9 ? null : (["yes", "waiting", "none"] as const)[n % 3];
  const action = kind ? { action: kind, detail: "" } : null;
  const short = `${who} and ${n - 1} replies on “${subj}”.`;
  const text = mockAutoLong.has(row.id)
    ? `${short} ${who} asks everyone to confirm the revised plan, the budget and the dates before the review on Friday, and is still waiting.`.slice(0, 159) + "…"
    : short;
  return { text, messageCount: n, createdAt: Math.floor(Date.now() / 1000), action };
}

export function installAutoMock(d: {
  register: (cmd: string, h: (args: Record<string, unknown>) => unknown) => void;
  rows: () => ThreadRow[];
  byId: (id: string) => ThreadRow | undefined;
}): void {
  d.register("ai_auto_status", async (): Promise<AiAutoStatus> => {
    const summaries = settingsMock.value("ai.auto.summaries");
    const categorize = settingsMock.value("ai.auto.categorize");
    const done = summaries ? Math.min(60, d.rows().filter((r) => r.messageCount >= MOCK_LONG_MESSAGES).length) : 0;
    const cats = categorize && settingsMock.value("ai.categories").length ? Math.min(40, d.rows().length) : 0;
    const requests = Math.min(settingsMock.value("ai.auto.maxRequestsPerDay"), done + cats);
    const today = new Date();
    return {
      summaries,
      categorize,
      state: summaries || categorize ? (requests >= settingsMock.value("ai.auto.maxRequestsPerDay") ? "cap-reached" : "idle") : "off",
      detail: null,
      usage: {
        day: `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`,
        requests,
        tokens: requests * 420,
      },
      maxRequests: settingsMock.value("ai.auto.maxRequestsPerDay"),
      maxTokens: settingsMock.value("ai.auto.maxTokensPerDay"),
      resumeAt: null,
      provider: settingsMock.value("ai.provider"),
      model: settingsMock.value("ai.defaultModel"),
    };
  });
  d.register("ai_auto_summaries", async ({ threadIds }) => {
    const out: Record<string, AiAutoSummary> = {};
    for (const id of (threadIds ?? []) as string[]) {
      const r = d.byId(id);
      const s = r && mockAutoSummary(r);
      if (s) out[id] = s;
    }
    return out;
  });
}
