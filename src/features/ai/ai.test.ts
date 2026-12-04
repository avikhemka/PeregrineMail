import { describe, expect, it, vi } from "vitest";
import type { AiChunkEvent, AiDoneEvent, AiErrorEvent, AiModel, AiStarted, AiStatus } from "../../lib/api";
import { describeAiError } from "./errors";
import { cleanBody, composeBody, markerHtml, planDraft, planEdit, tailStart, textToInline, textToParagraphs, wordCount } from "./insert";
import { accountEnabled, checkKey, filterModels, formatContext, perMillion, priceLabel } from "./settingsForm";
import { AiBus, type AiBusBackend } from "./stream";
import { parseSummary } from "./AiSummary";

const SIG = `<div data-peregrine-signature="me@x.io"><p>— Sam</p></div>`;
const QUOTE = `<div data-peregrine-quote=""><p>On Tue, Ana wrote:</p><blockquote type="cite">old &amp; quoted</blockquote></div>`;
const A = markerHtml("a");
const B = markerHtml("b");

/** Simulate a stream: compose the body after each chunk, like the composer does. */
function streamInto(split: ReturnType<typeof planDraft>, chunks: string[]) {
  let text = "";
  const frames: string[] = [];
  for (const c of chunks) {
    text += c;
    frames.push(composeBody(split, text, { live: true }));
  }
  return { frames, final: composeBody(split, text) };
}

describe("cleanBody: what autosave and send store", () => {
  const SIG = `<div data-peregrine-signature="a@b.c"><div>— Sam</div></div>`;
  it("drops AI region wrappers (inline and block) and live wrappers, keeping <div> lines", () => {
    const body = `<div>Hi <span data-pg-ai-region="s1" class="pg-ai-region">there</span></div><div data-pg-ai-region="s1" class="pg-ai-region pg-ai-region--live"><div>One</div><div><br></div><div>Two</div></div>${SIG}`;
    expect(cleanBody(body)).toBe(`<div>Hi there</div><div>One</div><div><br></div><div>Two</div>${SIG}`);
  });
  it("drops a size / colour step's marker left in the user's text, never the signature's or the quote's", () => {
    const quote = `<div class="gmail_quote" data-peregrine-quote="reply"><span style="font-size: xxx-large;">theirs</span></div>`;
    const body = `<div><span style="font-size: -webkit-xxx-large;">a</span><span style="color: rgb(1, 2, 3); font-weight: 700;">b</span><font size="7">c</font></div>${SIG}${quote}`;
    expect(cleanBody(body)).toBe(`<div><span>a</span><span style="font-weight: 700;">b</span><font>c</font></div>${SIG}${quote}`);
  });
  it("leaves a body with nothing to clean byte for byte", () => {
    const body = `<div>Hi <b>Ana</b>,</div><div><br></div><div><span style="font-size: 16px;">big</span></div>${SIG}`;
    expect(cleanBody(body)).toBe(body);
  });
  it("drops inline elements an AI round left empty in the user's text (nested too), never in the signature or the quote", () => {
    const quote = `<div class="gmail_quote" data-peregrine-quote="reply"><span style="font-size: 20px;"></span><b></b>theirs</div>`;
    const sig = `<div data-peregrine-signature="a@b.c"><div>— Sam<span></span></div></div>`;
    const body = `<div>Short <span style="font-size: 16px;"><b></b></span>text<i></i></div><div><br></div>${sig}${quote}`;
    expect(cleanBody(body)).toBe(`<div>Short text</div><div><br></div>${sig}${quote}`);
    // An element holding a <br> or an image is not empty.
    const kept = `<div><span style="font-size: 16px;"><br></span><b><img src="x"></b></div>${SIG}`;
    expect(cleanBody(kept)).toBe(kept);
  });
});

describe("draft insertion (AI-2)", () => {
  it("replaces an empty body and keeps signature and quote byte-for-byte", () => {
    const body = `<p>${A}<br></p>${SIG}${QUOTE}`;
    const sp = planDraft(body);
    expect(sp.mode).toBe("replace");
    const { frames, final } = streamInto(sp, ["Hi Ana,", "\n\nThat works", " for me.\n\nBest,\nSam"]);
    for (const f of frames) expect(f.endsWith(SIG + QUOTE)).toBe(true);
    expect(final).toBe(`<div>Hi Ana,</div><div><br></div><div>That works for me.</div><div><br></div><div>Best,<br>Sam</div>${SIG}${QUOTE}`);
  });

  it("treats &nbsp; / <br> only as empty", () => {
    expect(planDraft(`<p>&nbsp;</p><div><br></div>${SIG}`).mode).toBe("replace");
  });

  it("inserts at the caret inside own text", () => {
    const body = `<p>Thanks for this. ${A}See you then.</p>${SIG}`;
    const sp = planDraft(body);
    expect(sp.mode).toBe("inline");
    const { final } = streamInto(sp, ["One more ", "thing:\nbring <the> deck."]);
    expect(final).toBe(`<p>Thanks for this. One more thing:<br>bring &lt;the&gt; deck.See you then.</p>${SIG}`);
  });

  it("caret inside the signature or quote → block before the tail", () => {
    const body = `<p>Hello there</p><div data-peregrine-signature="me@x.io"><p>— ${A}Sam</p></div>${QUOTE}`;
    const sp = planDraft(body);
    expect(sp.mode).toBe("block");
    expect(composeBody(sp, "Extra line")).toBe(`<p>Hello there</p><div>Extra line</div>${SIG}${QUOTE}`);
  });

  it("no caret in the body → block before the signature", () => {
    const sp = planDraft(`<p>Hi</p>${SIG}`);
    expect(sp.mode).toBe("block");
    expect(sp.after).toBe(SIG);
  });

  it("no signature: the tail is the quote; no quote either: the end", () => {
    expect(tailStart(`<p>x</p>${QUOTE}`)).toBe(8);
    expect(tailStart(`<p>x</p>`)).toBe(8);
    // a user's own blockquote (⌘⇧9) is not the quoted history
    expect(tailStart(`<blockquote>mine</blockquote>`)).toBe(29);
  });

  it("live frames wrap the generated part; cleanBody strips wrappers and markers", () => {
    const sp = planDraft(`<p><br></p>${SIG}`);
    const live = composeBody(sp, "Hi", { live: true });
    expect(live).toBe(`<div class="pg-ai-live"><div>Hi</div></div>${SIG}`);
    expect(cleanBody(live)).toBe(`<div>Hi</div>${SIG}`);
    const withEnd = composeBody(sp, "Hi\n\nBye", { endMarker: true });
    expect(withEnd).toBe(`<div>Hi</div><div><br></div><div>Bye${markerHtml("end")}</div>${SIG}`);
    expect(cleanBody(withEnd)).toBe(`<div>Hi</div><div><br></div><div>Bye</div>${SIG}`);
    // A live wrapper around several <div> lines comes off whole (balanced, not the first </div>).
    const multi = composeBody(sp, "Hi\n\nThere\n\nBye", { live: true });
    expect(cleanBody(multi)).toBe(`<div>Hi</div><div><br></div><div>There</div><div><br></div><div>Bye</div>${SIG}`);
  });

  it("escapes model text and handles CRLF", () => {
    expect(textToInline(`a & b\r\nc`)).toBe("a &amp; b<br>c");
    expect(textToParagraphs("\n\nx\n\n\n\ny")).toBe("<div>x</div><div><br></div><div>y</div>");
    expect(textToParagraphs("")).toBe("");
    expect(wordCount("  one two\nthree ")).toBe(3);
  });
});

describe("edit insertion (AI-3)", () => {
  it("replaces exactly the selection", () => {
    const sp = planEdit(`<p>Keep ${A}this bit${B} please.</p>${SIG}`)!;
    expect(sp.selected).toBe("this bit");
    expect(composeBody(sp, "that part")).toBe(`<p>Keep that part please.</p>${SIG}`);
  });

  it("a selection across paragraphs still leaves the rest intact", () => {
    const sp = planEdit(`<p>One ${A}two</p><p>three${B} four</p>${SIG}`)!;
    expect(composeBody(sp, "2-3")).toBe(`<p>One 2-3 four</p>${SIG}`);
  });

  it("no markers → null", () => {
    expect(planEdit("<p>x</p>")).toBeNull();
  });
});

// ── event routing ──

function fakeBackend() {
  const cbs: { chunk?: (e: AiChunkEvent) => void; done?: (e: AiDoneEvent) => void; error?: (e: AiErrorEvent) => void } = {};
  const cancel = vi.fn(async () => true);
  const backend: AiBusBackend = {
    onChunk: async (cb) => ((cbs.chunk = cb), () => {}),
    onDone: async (cb) => ((cbs.done = cb), () => {}),
    onError: async (cb) => ((cbs.error = cb), () => {}),
    cancel,
  };
  return { backend, cbs, cancel };
}
const started = (id: string): AiStarted => ({ requestId: id, model: "m", provider: "openrouter" });
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("AiBus", () => {
  it("accumulates chunks for its own request only, then finishes once", async () => {
    const { backend, cbs } = fakeBackend();
    const bus = new AiBus(backend);
    const seen: string[] = [];
    const done = vi.fn();
    bus.run(async () => started("r1"), { onChunk: (t) => seen.push(t), onDone: done });
    await tick();
    cbs.chunk!({ requestId: "r1", delta: "Hel" });
    cbs.chunk!({ requestId: "other", delta: "XX" });
    cbs.chunk!({ requestId: "r1", delta: "lo" });
    cbs.done!({ requestId: "r1", text: "Hello", usage: null });
    cbs.chunk!({ requestId: "r1", delta: "late" });
    expect(seen).toEqual(["Hel", "Hello"]);
    expect(done).toHaveBeenCalledTimes(1);
    expect(done).toHaveBeenCalledWith("Hello", null, { incomplete: false });
  });

  it("replays events that arrived before the command resolved", async () => {
    const { backend, cbs } = fakeBackend();
    const bus = new AiBus(backend);
    let resolve!: (s: AiStarted) => void;
    const seen: string[] = [];
    const done = vi.fn();
    bus.run(() => new Promise<AiStarted>((r) => (resolve = r)), { onChunk: (t) => seen.push(t), onDone: done });
    await tick();
    cbs.chunk!({ requestId: "r2", delta: "a" });
    cbs.chunk!({ requestId: "r2", delta: "b" });
    cbs.done!({ requestId: "r2", text: "", usage: null });
    resolve(started("r2"));
    await tick();
    expect(seen).toEqual(["a", "ab"]);
    expect(done).toHaveBeenCalledWith("ab", null, { incomplete: false });
  });

  it("cancel stops delivery, calls ai_cancel and swallows the cancelled error", async () => {
    const { backend, cbs, cancel } = fakeBackend();
    const bus = new AiBus(backend);
    const chunk = vi.fn();
    const err = vi.fn();
    const r = bus.run(async () => started("r3"), { onChunk: chunk, onError: err });
    await tick();
    cbs.chunk!({ requestId: "r3", delta: "x" });
    r.cancel();
    cbs.chunk!({ requestId: "r3", delta: "y" });
    cbs.error!({ requestId: "r3", code: "cancelled", message: "" });
    expect(chunk).toHaveBeenCalledTimes(1);
    expect(err).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledWith("r3");
  });

  it("cancel before the command resolves cancels the request once it has an id", async () => {
    const { backend, cancel } = fakeBackend();
    const bus = new AiBus(backend);
    let resolve!: (s: AiStarted) => void;
    const r = bus.run(() => new Promise<AiStarted>((res) => (resolve = res)), {});
    r.cancel();
    await tick();
    resolve(started("r4"));
    await tick();
    await tick();
    expect(cancel).toHaveBeenCalledWith("r4");
  });

  it("command errors arrive through onError", async () => {
    const { backend } = fakeBackend();
    const bus = new AiBus(backend);
    const err = vi.fn();
    bus.run(() => Promise.reject({ code: "no-model", message: "Pick one" }), { onError: err });
    await tick();
    await tick();
    expect(err).toHaveBeenCalledWith({ code: "no-model", message: "Pick one" });
  });
});

// ── settings form (AI-1, AI-5) ──

const models: AiModel[] = [
  { id: "openai/gpt-4o-mini", name: "OpenAI: GPT-4o-mini", contextLength: 128_000, pricing: { prompt: "0.00000015", completion: "0.0000006" } },
  { id: "anthropic/claude-haiku-4.5", name: "Anthropic: Claude Haiku 4.5", contextLength: 200_000, pricing: { prompt: "0.000001", completion: "0.000005" } },
  { id: "meta-llama/llama-3.3-70b-instruct:free", name: "Meta: Llama 3.3 70B Instruct (free)", contextLength: 65_536, pricing: { prompt: "0", completion: "0" } },
  { id: "google/gemini-2.5-pro", name: "Google: Gemini 2.5 Pro", contextLength: 1_048_576, pricing: { prompt: "0.00000125", completion: "0.00001" } },
];

describe("settings form", () => {
  it("validates the key without echoing it", () => {
    expect(checkKey("")).toEqual({ ok: false, reason: "Paste your OpenRouter key." });
    expect(checkKey("sk-or-v1 abc").ok).toBe(false);
    expect(checkKey("sk-or-v1-short").ok).toBe(false);
    expect(checkKey("pk-1234567890123456789012").ok).toBe(false);
    expect(checkKey("  sk-or-v1-0123456789abcdef0123  ")).toEqual({ ok: true, key: "sk-or-v1-0123456789abcdef0123" });
  });

  it("searches models by word starts in name or id; current default first", () => {
    expect(filterModels(models, "haiku", null).map((m) => m.id)).toEqual(["anthropic/claude-haiku-4.5"]);
    expect(filterModels(models, "gpt mini", null).map((m) => m.id)).toEqual(["openai/gpt-4o-mini"]);
    expect(filterModels(models, "free", null).map((m) => m.id)).toEqual(["meta-llama/llama-3.3-70b-instruct:free"]);
    expect(filterModels(models, "aiku", null)).toEqual([]);
    expect(filterModels(models, "", "google/gemini-2.5-pro")[0].id).toBe("google/gemini-2.5-pro");
  });

  it("formats context and price", () => {
    expect(formatContext(128_000)).toBe("128K");
    expect(formatContext(1_048_576)).toBe("1M");
    expect(formatContext(2_000_000)).toBe("2M");
    expect(perMillion("0.00000015")).toBe("$0.15");
    expect(perMillion("0.000015")).toBe("$15");
    expect(perMillion("0.000000078")).toBe("$0.078");
    expect(priceLabel(models[1])).toBe("$1 in · $5 out");
    expect(priceLabel(models[2])).toBe("Free");
  });

  it("per-account flags: missing = on; no key = off everywhere", () => {
    const s: AiStatus = { configured: true, defaultModel: null, perAccountEnabled: { a: true, b: false } };
    expect(accountEnabled(s, "a")).toBe(true);
    expect(accountEnabled(s, "b")).toBe(false);
    expect(accountEnabled(s, "c")).toBe(true);
    expect(accountEnabled({ ...s, configured: false }, "a")).toBe(false);
    expect(accountEnabled(null, "a")).toBe(false);
  });
});

describe("errors and summary", () => {
  it("maps codes to the next step", () => {
    expect(describeAiError("cancelled")).toBeNull();
    expect(describeAiError("invalid-key")?.next).toBe("settings");
    expect(describeAiError("rate-limited")?.next).toBe("retry");
    expect(describeAiError("no-model")?.next).toBe("model");
    expect(describeAiError("weird", "boom")?.detail).toBe("boom");
  });

  it("parses overview + points", () => {
    expect(parseSummary("Ana wants a date.\n- Decision: yes\n- Open: who\n  continues")).toEqual({ lead: "Ana wants a date.", points: ["Decision: yes", "Open: who continues"] });
  });
});
