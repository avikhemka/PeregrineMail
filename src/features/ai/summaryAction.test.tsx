// "Action for you" (owner request, 4 Dec 2026): the parser mirror, the summary card's footer row
// and badge, a summary stored before it (no row), the streamed line held back, and the compact
// marker after a one-line summary in the thread list.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { AiAutoSummary, AiChunkEvent, AiDoneEvent, AiErrorEvent, AiStatus, MessageView, ThreadDetail } from "../../lib/api";

const status: AiStatus = { configured: true, defaultModel: "m", perAccountEnabled: { a1: true }, provider: "anthropic" };
vi.mock("./store", async (orig) => {
  const real = await orig<typeof import("./store")>();
  return { ...real, useAiStatus: () => status, peekAiStatus: () => status };
});
let n = 0;
const ls: { chunk?: (e: AiChunkEvent) => void; done?: (e: AiDoneEvent) => void; error?: (e: AiErrorEvent) => void } = {};
let autoLines: Record<string, AiAutoSummary> = {};
vi.mock("../../lib/api", async (orig) => {
  const real = await orig<typeof import("../../lib/api")>();
  return {
    ...real,
    api: {
      ...real.api,
      aiSummarize: async () => ({ requestId: `r${++n}`, model: "m", provider: "anthropic", sources: [] }),
      aiCachedSummary: async () => null,
      aiCancel: async () => true,
      aiAutoSummaries: async (ids: string[]) => Object.fromEntries(ids.filter((id) => autoLines[id]).map((id) => [id, autoLines[id]])),
      onAiAuto: async () => () => {},
      onAiChunk: async (cb: (e: AiChunkEvent) => void) => ((ls.chunk = cb), () => {}),
      onAiDone: async (cb: (e: AiDoneEvent) => void) => ((ls.done = cb), () => {}),
      onAiError: async (cb: (e: AiErrorEvent) => void) => ((ls.error = cb), () => {}),
    },
  };
});

const { splitAction, actionLine, ACTION_MARKER } = await import("./summaryAction");
const { AiSummary, ActionRow, asDone } = await import("./AiSummary");
const { summaryCache } = await import("./store");
const runs = await import("./summaryRuns");
const { cachedFrom } = await import("./openExtras");
const { autoSummaryStore } = await import("./autoSummary");

const msg = (id: string): MessageView =>
  ({ id, accountId: "a1", from: [{ name: "Sita", email: "sita@x.np" }], to: [], cc: [], date: 1, unread: false, starred: false, draft: false, snippet: "", bodyHtml: "<p>x</p>", hasRemoteContent: false, files: [] }) as MessageView;
const detail = (k: number): ThreadDetail => ({ id: "t1", accountId: "a1", subject: "S", messages: Array.from({ length: k }, (_, i) => msg(`m${i}`)) });

beforeEach(() => {
  n = 0;
  summaryCache.clear();
  runs.resetSummaryRuns();
  autoSummaryStore.reset();
  autoLines = {};
});

describe("splitAction (mirror of src-tauri/src/ai/action.rs)", () => {
  it("reads the three forms and takes the line out of the text", () => {
    expect(splitAction("Ana asks for the budget.\n- Due Friday.\nAction for you: Yes — Ana asks: “send the budget?” by Friday")).toEqual({
      body: "Ana asks for the budget.\n- Due Friday.",
      action: { action: "yes", detail: "Ana asks: “send the budget?” by Friday" },
    });
    expect(splitAction("x\nAction for you: Waiting on you — the vendor waits on your approval").action).toEqual({ action: "waiting", detail: "the vendor waits on your approval" });
    expect(splitAction("x\nAction for you: None — FYI; Ravi owns it.").action).toEqual({ action: "none", detail: "FYI; Ravi owns it." });
  });

  it("tolerates markdown, whitespace, case and a detail running on", () => {
    expect(splitAction("Lead.\n\n  **Action for you:** **Yes** – Bob: “send the deck”  \n\n")).toEqual({ body: "Lead.", action: { action: "yes", detail: "Bob: “send the deck”" } });
    expect(splitAction("Lead.\n- **ACTION FOR YOU**: waiting on you: approval of the PO").action).toEqual({ action: "waiting", detail: "approval of the PO" });
    expect(splitAction("Lead.\n### Action for you : None").action).toEqual({ action: "none", detail: "" });
    expect(splitAction("Lead.\nAction for you: Yes -   Sita asks\nwhether you can join").action).toEqual({ action: "yes", detail: "Sita asks whether you can join" });
  });

  it("no line, or one it can't read: no action (and no stray line)", () => {
    expect(splitAction("Just a summary.\n- point")).toEqual({ body: "Just a summary.\n- point", action: null });
    expect(splitAction("Lead.\nAction for you: Maybe")).toEqual({ body: "Lead.", action: null });
    expect(splitAction("Lead.\nAction for you: Yesterday's news").action).toBeNull();
  });

  it("while streaming, the start of the label is held back", () => {
    expect(splitAction("Lead.\n- point\nAction fo", true).body).toBe("Lead.\n- point");
    expect(splitAction("Lead.\n- point\nAction fo").body).toBe("Lead.\n- point\nAction fo");
    expect(splitAction("Lead.\n- Anna", true).body).toBe("Lead.\n- Anna");
    expect(splitAction("Lead.\nAction for you: Ye", true)).toEqual({ body: "Lead.", action: null });
  });

  it("the verdict on the same line, or first, and a note after the line", () => {
    expect(splitAction("Ravi asks for the PO approval. Action for you: Yes")).toEqual({ body: "Ravi asks for the PO approval.", action: { action: "yes", detail: "" } });
    expect(splitAction("Lead.\n- The team waits. **Action for you:** Waiting on you — PO sign-off")).toEqual({ body: "Lead.\n- The team waits.", action: { action: "waiting", detail: "PO sign-off" } });
    expect(splitAction("He wrote the action for you: maybe later")).toEqual({ body: "He wrote the action for you: maybe later", action: null });
    expect(splitAction("Action for you: Yes\nRavi asks for the PO approval.")).toEqual({ body: "Ravi asks for the PO approval.", action: { action: "yes", detail: "" } });
    expect(splitAction("Lead.\n- point\nAction for you: None — FYI\n\nNote: 3 earlier messages were omitted.")).toEqual({
      body: "Lead.\n- point\nNote: 3 earlier messages were omitted.",
      action: { action: "none", detail: "FYI" },
    });
    expect(splitAction("Lead.\nAction for you: Yes — Bob asks\n- a list item")).toEqual({ body: "Lead.\n- a list item", action: { action: "yes", detail: "Bob asks" } });
    expect(splitAction("Lead.\nAction for you: Waiting: on you — the PO").action).toEqual({ action: "waiting", detail: "the PO" });
    const d = splitAction(`Lead.\nAction for you: Yes — ${"word ".repeat(200)}`).action!.detail;
    expect([...d].length).toBeLessThanOrEqual(300);
    expect(d.endsWith("…")).toBe(true);
  });

  it("while streaming, a verdict still arriving shows no badge yet", () => {
    for (const partial of ["Waiting on yo", "Waiting", "Waiting on you", "No", "No act", "None", "Yes", "Yes "]) {
      expect(splitAction(`Lead.\nAction for you: ${partial}`, true), partial).toEqual({ body: "Lead.", action: null });
    }
    expect(splitAction("Lead.\nAction for you: Waiting on you — the ven", true).action).toEqual({ action: "waiting", detail: "the ven" });
    expect(splitAction("Lead.\nAction for you: No action — FYI", true).action).toEqual({ action: "none", detail: "FYI" });
    // A finished line (something after it) or the stream done: read as is.
    expect(splitAction("Lead.\nAction for you: Yes\nmore", true).action?.action).toBe("yes");
    expect(splitAction("Lead.\nAction for you: None").action).toEqual({ action: "none", detail: "" });
  });

  it("round-trips through actionLine", () => {
    for (const a of [{ action: "yes", detail: "Ana: “budget?”" }, { action: "waiting", detail: "PO" }, { action: "none", detail: "" }] as const) {
      expect(splitAction(`Lead.\n${actionLine(a)}`).action).toEqual(a);
    }
  });
});

describe("the summary card's footer row", () => {
  it("shows 'Action for you', the badge and the detail; each verdict has its own badge", () => {
    for (const [action, word] of [["yes", "Yes"], ["waiting", "Waiting on you"], ["none", "None"]] as const) {
      const html = renderToStaticMarkup(<ActionRow action={{ action, detail: "Bob asks: “send it”" }} />);
      expect(html).toContain("Action for you");
      expect(html).toContain(`ai-sum-badge ai-sum-badge--${action}`);
      expect(html).toContain(`>${word}<`);
      expect(html).toContain("Bob asks: “send it”");
    }
    expect(renderToStaticMarkup(<ActionRow action={{ action: "none", detail: "" }} />)).not.toContain("ai-sum-action-detail");
  });

  it("a stored summary with an action shows the row; a legacy one shows none", () => {
    summaryCache.set("t1", cachedFrom({ text: "Lead.\n- point", provider: "anthropic", model: "m", messageCount: 2, createdAt: 1, current: true, action: { action: "waiting", detail: "your vendor pick" } }, 2));
    let html = renderToStaticMarkup(<AiSummary threadId="t1" detail={detail(2)} />);
    expect(html).toContain("ai-sum-badge--waiting");
    expect(html).toContain("your vendor pick");
    expect(html).not.toContain("Action for you: Waiting");
    // Stored before "Action for you": no `action` field at all.
    summaryCache.set("t1", cachedFrom({ text: "Older summary.", provider: "anthropic", model: "m", messageCount: 2, createdAt: 1, current: true }, 2));
    html = renderToStaticMarkup(<AiSummary threadId="t1" detail={detail(2)} />);
    expect(html).toContain("Older summary.");
    expect(html).not.toContain("ai-sum-action");
    // …and it is current: nothing marks it for an update.
    expect(asDone(summaryCache.get("t1")!, 2)).toMatchObject({ current: true, action: null });
  });

  it("a summary from before the latest message mutes its row and says so", () => {
    summaryCache.set("t1", cachedFrom({ text: "Lead.", provider: "anthropic", model: "m", messageCount: 2, createdAt: 1, current: true, action: { action: "yes", detail: "Ram asks: “confirm the plan?”" } }, 2));
    let html = renderToStaticMarkup(<AiSummary threadId="t1" detail={detail(2)} />);
    expect(html).not.toContain("ai-sum-action--stale");
    html = renderToStaticMarkup(<AiSummary threadId="t1" detail={detail(3)} />);
    expect(html).toContain("ai-sum-action--stale");
    expect(html).toContain("as of before the latest message");
  });

  it("a streamed summary: the line never shows as text, and the finished one stores it apart", async () => {
    runs.startSummary("t1", 2, { model: "m", provider: "anthropic" });
    await vi.waitFor(() => expect(ls.chunk).toBeDefined());
    await new Promise((r) => setTimeout(r, 0));
    ls.chunk!({ requestId: "r1", delta: "Sita asks for the deck.\n- Due Monday.\nAction fo" });
    let html = renderToStaticMarkup(<AiSummary threadId="t1" detail={detail(2)} />);
    expect(html).toContain("Due Monday.");
    expect(html).not.toContain("Action fo");
    ls.chunk!({ requestId: "r1", delta: "r you: Yes — Sita asks: “send the deck by Monday”" });
    ls.done!({ requestId: "r1", text: "Sita asks for the deck.\n- Due Monday.\nAction for you: Yes — Sita asks: “send the deck by Monday”", usage: null });
    expect(summaryCache.get("t1")).toMatchObject({ text: "Sita asks for the deck.\n- Due Monday.", action: { action: "yes", detail: "Sita asks: “send the deck by Monday”" } });
    html = renderToStaticMarkup(<AiSummary threadId="t1" detail={detail(2)} />);
    expect(html).toContain("ai-sum-badge--yes");
    expect(html).not.toContain("Action for you: Yes");
  });
});

describe("one-line summaries in the list", () => {
  it("yes / waiting get a quiet marker; none and legacy lines get none", async () => {
    autoLines = {
      y: { text: "Bob asks for the quote.", messageCount: 5, createdAt: 1, action: { action: "yes", detail: "" } },
      w: { text: "The team waits on the vendor pick.", messageCount: 5, createdAt: 1, action: { action: "waiting", detail: "" } },
      n: { text: "FYI from Bob.", messageCount: 5, createdAt: 1, action: { action: "none", detail: "" } },
      old: { text: "An old line.", messageCount: 5, createdAt: 1 },
    };
    autoSummaryStore.setEnabled(true);
    autoSummaryStore.request(["y", "w", "n", "old"]);
    await autoSummaryStore.flushNow();
    expect(["y", "w", "n", "old"].map((id) => autoSummaryStore.getAction(id, 5))).toEqual(["yes", "waiting", null, null]);
    expect(autoSummaryStore.getAction("y", 6)).toBeNull(); // only with the line itself
    // The row (ThreadRow.tsx) shows these after the line; e2e checks them on screen.
    expect(ACTION_MARKER).toEqual({ yes: "needs your reply", waiting: "waiting on you" });
  });
});
