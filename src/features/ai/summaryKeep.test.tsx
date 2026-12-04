// Review fixes for stored summaries and Translate (owner request, 4 Dec 2026):
// - a summary keeps going when its conversation is left, is stored, and the card re-attaches;
// - the stored summary and translations are read with the thread detail (first frame);
// - an automatic summary is not "out of date" because of a draft; one in another language is;
// - ⇧T works with nothing detected as foreign, Translate again, an incomplete translation.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { AiChunkEvent, AiDoneEvent, AiErrorEvent, AiStatus, AiThreadExtras, MessageView, ThreadDetail } from "../../lib/api";

const status: AiStatus = { configured: true, defaultModel: "m", perAccountEnabled: { a1: true }, provider: "anthropic" };
vi.mock("./store", async (orig) => {
  const real = await orig<typeof import("./store")>();
  return { ...real, useAiStatus: () => status, peekAiStatus: () => status };
});
const calls: string[] = [];
const cancelled: string[] = [];
let n = 0;
const ls: { chunk?: (e: AiChunkEvent) => void; done?: (e: AiDoneEvent) => void; error?: (e: AiErrorEvent) => void } = {};
vi.mock("../../lib/api", async (orig) => {
  const real = await orig<typeof import("../../lib/api")>();
  const started = (kind: string) => async (a: unknown) => {
    calls.push(`${kind} ${JSON.stringify(a)}`);
    return { requestId: `r${++n}`, model: "claude-haiku-5-5", provider: "anthropic", sources: [] };
  };
  return {
    ...real,
    api: {
      ...real.api,
      aiSummarize: started("summarize"),
      aiTranslate: started("translate"),
      aiCachedSummary: async () => null,
      aiCancel: async (id: string) => {
        cancelled.push(id);
        return true;
      },
      onAiChunk: async (cb: (e: AiChunkEvent) => void) => ((ls.chunk = cb), () => {}),
      onAiDone: async (cb: (e: AiDoneEvent) => void) => ((ls.done = cb), () => {}),
      onAiError: async (cb: (e: AiErrorEvent) => void) => ((ls.error = cb), () => {}),
    },
  };
});

const { AiSummary, asDone } = await import("./AiSummary");
const { summaryCache } = await import("./store");
const runs = await import("./summaryRuns");
const { readExtras } = await import("./openExtras");
const { TranslateBar, TranslatedBody, translateLine } = await import("./TranslateBar");
const tr = await import("./translate");

const msg = (id: string, over: Partial<MessageView> = {}): MessageView =>
  ({ id, accountId: "a1", from: [{ name: "Sita", email: "sita@x.np" }], to: [], cc: [], date: 1, unread: false, starred: false, draft: false, snippet: "", bodyHtml: "<p>x</p>", hasRemoteContent: false, files: [], ...over }) as MessageView;
const detail = (k: number, extra: MessageView[] = []): ThreadDetail => ({ id: "t1", accountId: "a1", subject: "S", messages: [...Array.from({ length: k }, (_, i) => msg(`m${i}`)), ...extra] });
const tick = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  calls.length = 0;
  cancelled.length = 0;
  n = 0;
  summaryCache.clear();
  runs.resetSummaryRuns();
  tr.resetTranslations();
});

describe("a summary being written survives leaving the conversation", () => {
  it("keeps streaming without a card, is kept when done, and a card re-attaches to it", async () => {
    runs.startSummary("t1", 2, { model: "m", provider: "anthropic" });
    await vi.waitFor(() => expect(calls).toEqual([`summarize {"threadId":"t1"}`]));
    // The card for t1 is gone (the user moved on); events keep arriving.
    ls.chunk!({ requestId: "r1", delta: "Sita asks" });
    // Back on the conversation: the card shows the run, still writing.
    let html = renderToStaticMarkup(<AiSummary threadId="t1" detail={detail(2)} />);
    expect(html).toContain("Sita asks");
    expect(html).toContain("Writing…");
    expect(html).toContain("<kbd>Esc</kbd>"); // a summary in progress takes Esc
    ls.done!({ requestId: "r1", text: "Sita asks about the meeting.", usage: null });
    expect(cancelled).toEqual([]);
    expect(summaryCache.get("t1")?.text).toBe("Sita asks about the meeting.");
    html = renderToStaticMarkup(<AiSummary threadId="t1" detail={detail(2)} />);
    expect(html).toContain("Sita asks about the meeting.");
    expect(html).toContain("2 messages");
    expect(html).toContain("from earlier"); // finished while the conversation was closed
    expect(calls).toHaveLength(1); // nothing asked twice
  });

  it("dismissing the card cancels a running summary", async () => {
    runs.startSummary("t1", 2, { model: "m", provider: "anthropic" });
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    await tick();
    runs.dropSummary("t1");
    await vi.waitFor(() => expect(cancelled).toEqual(["r1"]));
    expect(runs.summaryRunOf("t1")).toBeUndefined();
    expect(renderToStaticMarkup(<AiSummary threadId="t1" detail={detail(2)} />)).toBe("");
  });

  it("a new request replaces the running one (the old one is cancelled)", async () => {
    runs.startSummary("t1", 2, { model: "m", provider: "anthropic" });
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    await tick();
    runs.startSummary("t1", 3, { model: "m", provider: "anthropic" });
    await vi.waitFor(() => expect(cancelled).toEqual(["r1"]));
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    ls.chunk!({ requestId: "r1", delta: "late" }); // the old one says nothing more
    expect(runs.summaryRunOf("t1")).toMatchObject({ status: "loading", text: "", messageCount: 3 });
  });
});

describe("read with the thread detail", () => {
  const extras: AiThreadExtras = {
    summary: { text: "Kept summary.", provider: "anthropic", model: "m", messageCount: 2, createdAt: 1, current: true, newerMessages: 0, auto: false },
    languages: {
      target: "English",
      messages: [{ messageId: "m0", code: "nep", name: "Nepali", english: false }],
      translations: [{ messageId: "m0", lang: "English", text: "Hello brother.", provider: "anthropic", model: "m", createdAt: 1 }],
    },
  };

  it("seeds the card and the translation, so the first render has both and no frame is mounted", async () => {
    const d = detail(2);
    await readExtras(d, async () => extras);
    expect(renderToStaticMarkup(<AiSummary threadId="t1" detail={d} />)).toContain("Kept summary.");
    expect(renderToStaticMarkup(<TranslateBar threadId="t1" detail={d} />)).toContain("Translated from Nepali");
    const body = renderToStaticMarkup(
      <TranslatedBody threadId="t1" messageId="m0">
        <iframe title="frame" />
      </TranslatedBody>,
    );
    expect(body).toContain("Hello brother.");
    expect(body).not.toContain("iframe");
    expect(tr.peekLanguages("t1")?.bodies).toBe("m0,m1");
    expect(calls).toEqual([]);
  });

  it("asks only for the bodies the detail has (the backend sanitises no collapsed body on open)", async () => {
    const load = vi.fn(async (_id: string, _ids?: string[]) => extras);
    const d = detail(2, [msg("m2", { bodyHtml: null }), msg("d1", { draft: true })]);
    await readExtras(d, load);
    expect(load).toHaveBeenCalledWith("t1", ["m0", "m1"]);
  });

  it("reads nothing for an account with AI off", () => {
    const load = vi.fn(async () => extras);
    expect(readExtras({ ...detail(2), accountId: "off" }, load)).toBeDefined();
    status.perAccountEnabled.off = false;
    expect(readExtras({ ...detail(2), accountId: "off" }, load)).toBeUndefined();
    delete status.perAccountEnabled.off;
  });
});

describe("which stored summary is current", () => {
  const auto = { text: "Sita and 1 reply.", messageCount: 3, model: "m", provider: "anthropic" as const, at: 1, current: true, auto: true, newer: 0, seenCount: 2 };

  it("an automatic summary stays current with a draft in the thread", () => {
    // The row's count (3) includes the draft; the conversation has 2 non-draft messages.
    expect(asDone(auto, 2)).toMatchObject({ current: true });
    summaryCache.set("t1", auto);
    const html = renderToStaticMarkup(<AiSummary threadId="t1" detail={detail(2, [msg("d1", { draft: true })])} />);
    expect(html).toContain("One line");
    expect(html).toContain("Full summary");
    expect(html).not.toContain("Update");
    // A new message since: older.
    expect(asDone(auto, 3)).toMatchObject({ current: false, newer: 1 });
  });

  it("one in another language than the Summary language is offered an Update", () => {
    summaryCache.set("t1", { text: "बैठक भोलि छ।", messageCount: 2, model: "m", provider: "anthropic", at: 1, current: false, auto: false, newer: 0, otherLanguage: true });
    const html = renderToStaticMarkup(<AiSummary threadId="t1" detail={detail(2)} />);
    expect(html).toContain("Not in English · Update");
    expect(calls).toEqual([]);
  });
});

describe("Translate on request, again, and incomplete", () => {
  const en = { messageId: "m0", code: "eng", name: "English", english: true };

  it("a translated message with no detected foreign language still has a line", () => {
    const plain = { messageId: "m0", code: "", name: "", english: false };
    expect(translateLine([plain], [{ status: "done", text: "Hi" }], false, true, "English")).toMatchObject({ text: "Translated into English", action: "Show original", again: true });
    expect(translateLine([plain], [{ status: "loading", text: "" }], false, true, "English")).toMatchObject({ text: "Translating…" });
    expect(translateLine([plain], [{ status: "done", text: "Hi" }], true, true, "English")).toMatchObject({ text: "Showing the original", action: "Show translation", again: true });
  });

  it("an incomplete translation says so, on the line and under the text", () => {
    const ne = { messageId: "m0", code: "nep", name: "Nepali", english: false };
    expect(translateLine([ne], [{ status: "done", text: "Hi", incomplete: true }], false, true, "English")).toMatchObject({ text: "Only partly translated from Nepali", again: true });
  });

  it("translate() of English-detected mail sends one request per message; again redoes a done one", async () => {
    await tr.loadLanguages("t1", true, async () => ({ target: "English", messages: [en], translations: [] }));
    tr.translate("t1", ["m0", "m1"], false, "English");
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    await tick();
    ls.done!({ requestId: "r1", text: "Namaste, the meeting is tomorrow.", usage: null, incomplete: true });
    ls.done!({ requestId: "r2", text: "Thanks.", usage: null });
    expect(tr.translationOf("t1", "m0")).toMatchObject({ status: "done", incomplete: true });
    const body = renderToStaticMarkup(<TranslatedBody threadId="t1" messageId="m0"><i>o</i></TranslatedBody>);
    expect(body).toContain("The translation stops here");
    expect(renderToStaticMarkup(<TranslateBar threadId="t1" detail={detail(2)} />)).toContain("Translate again");
    // Asking again without `again` sends nothing; with it, both go again.
    tr.translate("t1", ["m0", "m1"], false, "English");
    await tick();
    expect(calls).toHaveLength(2);
    tr.translate("t1", ["m0", "m1"], true, "English");
    await vi.waitFor(() => expect(calls).toHaveLength(4));
  });

  it("⇧T before the languages are read still translates (target from the setting)", async () => {
    tr.translate("t9", ["x"], false, "English");
    await vi.waitFor(() => expect(calls).toEqual([`translate {"threadId":"t9","messageId":"x"}`]));
  });
});
