// Stored summaries shown when a conversation opens, and Translate (owner request, 4 Dec 2026):
// the card renders a kept summary with no request, marks one written before newer mail, shows
// the automatic one-line summary as such; the translate line offers, shows and toggles.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { AiStatus, ThreadDetail, MessageView } from "../../lib/api";

const status: AiStatus = { configured: true, defaultModel: "m", perAccountEnabled: { a1: true }, provider: "anthropic" };
vi.mock("./store", async (orig) => {
  const real = await orig<typeof import("./store")>();
  return { ...real, useAiStatus: () => status };
});
const calls: string[] = [];
vi.mock("../../lib/api", async (orig) => {
  const real = await orig<typeof import("../../lib/api")>();
  return {
    ...real,
    api: {
      ...real.api,
      aiSummarize: (...a: unknown[]) => {
        calls.push(`summarize ${JSON.stringify(a)}`);
        return new Promise(() => {});
      },
      aiTranslate: (...a: unknown[]) => {
        calls.push(`translate ${JSON.stringify(a)}`);
        return new Promise(() => {});
      },
      aiCachedSummary: async () => null,
    },
  };
});

const { AiSummary } = await import("./AiSummary");
const { summaryCache } = await import("./store");
const { TranslateBar, TranslatedBody, translateLine } = await import("./TranslateBar");
const tr = await import("./translate");

const msg = (id: string, over: Partial<MessageView> = {}): MessageView =>
  ({ id, accountId: "a1", from: [{ name: "Sita", email: "sita@x.np" }], to: [], cc: [], date: 1, unread: false, starred: false, draft: false, snippet: "", bodyHtml: "<p>x</p>", hasRemoteContent: false, files: [], ...over }) as MessageView;
const detail = (n: number): ThreadDetail => ({ id: "t1", accountId: "a1", subject: "S", messages: Array.from({ length: n }, (_, i) => msg(`m${i}`)) });
const stored = { text: "Sita asks about the meeting.\n- Decision: 10am", messageCount: 2, model: "claude-haiku-5-5", provider: "anthropic" as const, at: 1, current: true, auto: false };

beforeEach(() => {
  calls.length = 0;
  summaryCache.clear();
  tr.resetTranslations();
});

describe("stored summary on open", () => {
  it("shows the kept summary at once, with no request, and leaves Esc to the conversation", () => {
    summaryCache.set("t1", stored);
    const html = renderToStaticMarkup(<AiSummary threadId="t1" detail={detail(2)} />);
    expect(html).toContain("Sita asks about the meeting.");
    expect(html).toContain("Decision: 10am");
    expect(html).toContain("2 messages");
    expect(html).toContain("from earlier");
    expect(html).not.toContain("Update");
    expect(html).not.toContain("<kbd>Esc</kbd>"); // opened by itself: Esc still leaves the conversation
    expect(html).toContain('aria-label="Summarise again"');
    expect(calls).toEqual([]);
  });

  it("marks a summary written before newer messages, with Update (no request until pressed)", () => {
    summaryCache.set("t1", stored);
    const html = renderToStaticMarkup(<AiSummary threadId="t1" detail={detail(4)} />);
    expect(html).toContain("Before the latest 2 messages · Update");
    expect(html).toContain("Sita asks about the meeting.");
    expect(calls).toEqual([]);
    summaryCache.set("t1", { ...stored, current: false });
    expect(renderToStaticMarkup(<AiSummary threadId="t1" detail={detail(2)} />)).toContain("Before the latest message · Update");
  });

  it("shows the automatic one-line summary as such, with Full summary", () => {
    summaryCache.set("t1", { ...stored, text: "Sita and 1 reply on the meeting.", auto: true });
    const html = renderToStaticMarkup(<AiSummary threadId="t1" detail={detail(2)} />);
    expect(html).toContain("Automatic summary");
    expect(html).toContain("Full summary");
    expect(html).toContain("Sita and 1 reply on the meeting.");
  });

  it("nothing stored: nothing shown, nothing sent", () => {
    expect(renderToStaticMarkup(<AiSummary threadId="t1" detail={detail(2)} />)).toBe("");
    expect(calls).toEqual([]);
  });
});

const ne = { messageId: "m0", code: "nep", name: "Nepali", english: false };
const en = { messageId: "m1", code: "eng", name: "English", english: true };

describe("translate helpers", () => {
  it("finds the messages not in the target language, in order", () => {
    const t = { target: "English", langs: new Map([["m0", ne], ["m1", en]]) };
    expect(tr.foreignMessages(t, ["m0", "m1", "m2"])).toEqual([ne]);
    expect(tr.foreignMessages({ target: "Nepali", langs: t.langs }, ["m0", "m1"])).toEqual([en]);
    expect(tr.foreignMessages(undefined, ["m0"])).toEqual([]);
    expect(tr.languageList([ne, { ...ne, messageId: "m2", name: "Hindi" }, ne])).toBe("Nepali and Hindi");
  });
});

describe("translate line and body", () => {
  const load = async () => ({ target: "English", messages: [ne, en], translations: [] });

  it("offers a translation for Nepali mail; English mail gets no line", async () => {
    await tr.loadLanguages("t1", true, load);
    const html = renderToStaticMarkup(<TranslateBar threadId="t1" detail={detail(2)} />);
    expect(html).toContain("Written in Nepali");
    expect(html).toContain("Translate to English");
    expect(html).toContain("⇧T");
    await tr.loadLanguages("t2", true, async () => ({ target: "English", messages: [en], translations: [] }));
    expect(renderToStaticMarkup(<TranslateBar threadId="t2" detail={{ ...detail(2), id: "t2" }} />)).toBe("");
    expect(calls).toEqual([]);
  });

  it("a stored translation shows in place of the body at once; Show original toggles back", async () => {
    await tr.loadLanguages("t1", true, async () => ({
      target: "English",
      messages: [ne, en],
      translations: [{ messageId: "m0", lang: "English", text: "Hello brother,\n\nThe meeting is at 10.", provider: "anthropic", model: "m", createdAt: 1 }],
    }));
    let bar = renderToStaticMarkup(<TranslateBar threadId="t1" detail={detail(2)} />);
    expect(bar).toContain("Translated from Nepali");
    expect(bar).toContain("Show original");
    let body = renderToStaticMarkup(
      <TranslatedBody threadId="t1" messageId="m0">
        <i>original</i>
      </TranslatedBody>,
    );
    expect(body).toContain("<p>Hello brother,</p><p>The meeting is at 10.</p>");
    expect(body).not.toContain("original");
    // The English message keeps its own body.
    expect(renderToStaticMarkup(<TranslatedBody threadId="t1" messageId="m1"><i>own</i></TranslatedBody>)).toBe("<i>own</i>");
    tr.toggleOriginal("t1");
    bar = renderToStaticMarkup(<TranslateBar threadId="t1" detail={detail(2)} />);
    expect(bar).toContain("Written in Nepali");
    expect(bar).toContain("Show translation");
    body = renderToStaticMarkup(<TranslatedBody threadId="t1" messageId="m0"><i>original</i></TranslatedBody>);
    expect(body).toBe("<i>original</i>");
    expect(calls).toEqual([]);
  });

  it("Translate sends one request per foreign message only, and shows progress", async () => {
    await tr.loadLanguages("t1", true, load);
    tr.translate("t1", ["m0"]);
    await vi.waitFor(() => expect(calls).toEqual([`translate [{"threadId":"t1","messageId":"m0"}]`]), { timeout: 3000 });
    expect(renderToStaticMarkup(<TranslateBar threadId="t1" detail={detail(2)} />)).toContain("Translating from Nepali…");
    // Asking again while it runs sends nothing more.
    tr.translate("t1", ["m0"]);
    await new Promise((r) => setTimeout(r, 50));
    expect(calls).toHaveLength(1);
  });

  it("with Offer translation off, no line until something is translated", () => {
    const done = { status: "done" as const, text: "Hi" };
    expect(tr.foreignMessages).toBeTypeOf("function");
    expect(translateLine([ne], [undefined], false, false, "English")).toBeNull();
    expect(translateLine([ne], [undefined], false, true, "English")).toMatchObject({ text: "Written in Nepali", action: "Translate to English", state: "offer" });
    expect(translateLine([ne], [done], false, false, "English")).toMatchObject({ text: "Translated from Nepali", action: "Show original" });
    expect(translateLine([ne], [{ status: "loading", text: "" }], false, false, "English")).toMatchObject({ state: "loading", action: "" });
    expect(translateLine([ne], [{ status: "error", text: "", err: { title: "Rate limited", detail: "", next: "retry" } as never }], false, true, "English")).toMatchObject({ state: "error", action: "Try again" });
    expect(translateLine([], [], false, true, "English")).toBeNull();
  });
});
