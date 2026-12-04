// AI bar v3: the region in the body (insert.ts) and the card's pure rules (bar.ts).
import { describe, expect, it } from "vitest";
import { CHIPS, TONES, cardKey, cmdDigit, draftPlan, emailPlan, resultStatus, roundLabel, selectionPlan, streamStatus, toneKey } from "./bar";
import { cleanBody, composeBody, hasFormatting, htmlToText, markerHtml, planRegion, regionWrap, sameText, textToParagraphs, unwrapTags, withRegion } from "./insert";
import { AiBus, type AiBusBackend } from "./stream";
import type { AiChunkEvent, AiDoneEvent, AiErrorEvent } from "../../lib/api";

const SIG = `<div data-peregrine-signature="me@x.io"><p>— Sam</p></div>`;
const QUOTE = `<div data-peregrine-quote=""><p>On Tue, Ana wrote:</p><blockquote type="cite">old &amp; quoted</blockquote></div>`;
const A = markerHtml("a");
const B = markerHtml("b");

describe("planRegion: the session's region, from first wrapper to last", () => {
  it("splits around one wrapper and returns its content without the wrapper", () => {
    const html = `<p>Hi ${regionWrap("s1", "inline", "<b>old</b> text")} there</p>${SIG}`;
    const p = planRegion(html, "s1")!;
    expect(p).toEqual({ before: "<p>Hi ", inner: "<b>old</b> text", after: ` there</p>${SIG}`, mode: "inline", middle: regionWrap("s1", "inline", "<b>old</b> text") });
    expect(withRegion(p, "s1", "new", null)).toBe(`<p>Hi new there</p>${SIG}`);
    expect(withRegion(p, "s1", p.inner, "result")).toBe(html);
  });
  it("WebKit clones the span when a paragraph is split inside it: the region is first..last", () => {
    const open = `<span data-pg-ai-region="s1" class="pg-ai-region">`;
    const html = `<p>A ${open}one</span></p><p>${open}two</span> B</p><p>C</p>`;
    const p = planRegion(html, "s1")!;
    expect(p.before).toBe("<p>A ");
    expect(p.inner).toBe("one</p><p>two");
    expect(p.after).toBe(" B</p><p>C</p>");
  });
  it("nested spans and divs inside the region are matched, not mistaken for its end", () => {
    const html = `${regionWrap("s9", "block", `<div><p>x <span>y</span></p></div><p>z</p>`)}${QUOTE}`;
    const p = planRegion(html, "s9")!;
    expect(p.inner).toBe(`<div><p>x <span>y</span></p></div><p>z</p>`);
    expect(p.after).toBe(QUOTE);
    expect(p.mode).toBe("block");
  });
  it("another session's wrapper is not this one; a missing region is null", () => {
    expect(planRegion(`<p>${regionWrap("s2", "inline", "x")}</p>`, "s1")).toBeNull();
    expect(planRegion("<p>nothing</p>", "s1")).toBeNull();
  });
});

describe("cleanBody strips regions (autosave and send never store them)", () => {
  it("unwraps every region and live wrapper, keeping content and other spans", () => {
    const html = `<p>a ${regionWrap("s1", "inline", `<span style="x">b</span><br>c`, "live")} d</p>${regionWrap("s2", "block", "<p>e</p>")}`;
    expect(cleanBody(html)).toBe(`<p>a <span style="x">b</span><br>c d</p><p>e</p>`);
  });
  it("unwrapTags leaves void elements and comments alone", () => {
    expect(unwrapTags(`<div x><img src="a"><!-- <div> --><br></div>`, (t) => t.startsWith("<div x"))).toBe(`<img src="a"><!-- <div> --><br>`);
  });
});

describe("htmlToText: what the model sees", () => {
  it("paragraphs, blank lines and <br> round-trip with textToParagraphs", () => {
    const text = "Hi Bob,\n\nThe total is $4,000.\nPay by Friday.\n\nThanks";
    expect(htmlToText(textToParagraphs(text))).toBe(text);
  });
  it("entities decode; markup goes", () => {
    expect(htmlToText(`<p>A &amp; <b>B</b>&nbsp;&lt;c&gt; &#8364;</p>`)).toBe("A & B <c> €");
  });
  it("a selection across paragraphs keeps its line break", () => {
    expect(htmlToText("tail of one</p><p>head of two")).toBe("tail of one\nhead of two");
  });
});

describe("plans", () => {
  it("selectionPlan keeps block edges outside (a triple-click never merges the next paragraph)", () => {
    const html = `<p>${A}Whole first paragraph.</p><p>${B}Second.</p>${SIG}`;
    const p = selectionPlan(html)!;
    expect(p.inner).toBe("Whole first paragraph.");
    expect(p.before).toBe("<p>");
    expect(p.after).toBe(`</p><p>Second.</p>${SIG}`);
    // Rewritten and undone: the original body exactly.
    const done = withRegion(p, "s", "Short.", "result");
    expect(cleanBody(done)).toBe(`<p>Short.</p><p>Second.</p>${SIG}`);
    expect(withRegion(planRegion(done, "s")!, "s", p.inner, null)).toBe(`<p>Whole first paragraph.</p><p>Second.</p>${SIG}`);
  });
  it("selectionPlan of a middle sentence", () => {
    const p = selectionPlan(`<p>One. ${A}Two two.${B} Three.</p>`)!;
    expect([p.before, p.inner, p.after]).toEqual(["<p>One. ", "Two two.", " Three.</p>"]);
  });
  it("draftPlan: empty own text is the region (replaced); a caret writes inline; else before the tail", () => {
    expect(draftPlan(`<p><br></p>${SIG}${QUOTE}`)).toEqual({ before: "", inner: "<p><br></p>", after: SIG + QUOTE, mode: "block" });
    expect(draftPlan(`<p>Hi ${A}</p>${SIG}`)).toEqual({ before: "<p>Hi ", inner: "", after: `</p>${SIG}`, mode: "inline" });
    expect(draftPlan(`<p>Hi</p>${SIG}`)).toEqual({ before: "<p>Hi</p>", inner: "", after: SIG, mode: "block" });
  });
  it("emailPlan: the own text only, never the signature or quote", () => {
    const p = emailPlan(`<p>Pay $4,000.</p><p>Again $4,000.</p>${SIG}${QUOTE}`);
    expect(p.inner).toBe("<p>Pay $4,000.</p><p>Again $4,000.</p>");
    expect(p.after).toBe(SIG + QUOTE);
  });
  it("composeBody with a region wraps the generated text in the session's wrapper", () => {
    const body = composeBody({ before: "<p>x ", after: " y</p>", mode: "inline" }, "a\nb", { region: "s1", live: true });
    expect(body).toBe(`<p>x <span data-pg-ai-region="s1" class="pg-ai-region pg-ai-region--live">a<br>b</span> y</p>`);
  });
});

describe("refine twice, undo twice: the original body, byte for byte", () => {
  it("rounds replace only the region; edits outside it survive", () => {
    const original = `<p>Hi <b>Bob</b>, the total is $4,000.</p>${SIG}${QUOTE}`;
    const p0 = emailPlan(original);
    let body = withRegion(p0, "s", p0.inner, "result");
    const rounds: { before: string; after: string }[] = [];
    for (const out of ["<p>Hi Bob, the total is $4,200.</p>", "<p>Bob: $4,200.</p>"]) {
      const p = planRegion(body, "s")!;
      body = withRegion(p, "s", out, "result");
      rounds.push({ before: p.inner, after: out });
    }
    // A hand edit in the signature between rounds.
    body = body.replace("— Sam", "— Samuel");
    for (const r of rounds.reverse()) {
      const p = planRegion(body, "s")!;
      expect(p.inner).toBe(r.after);
      body = withRegion(p, "s", r.before, "result");
    }
    const end = withRegion(planRegion(body, "s")!, "s", planRegion(body, "s")!.inner, null);
    expect(end).toBe(original.replace("— Sam", "— Samuel"));
  });
});

describe("cardKey: printable keys always type", () => {
  const phases = ["prompt", "result", "error"] as const;
  it("bare digits and letters (R, Z, 1–4 included) are the field's in every state", () => {
    for (const ph of [...phases, "streaming" as const])
      for (const key of ["1", "2", "3", "4", "r", "R", "z", "Z", "i", "j", "a", " ", "!", "@"]) expect(cardKey({ key, code: /\d/.test(key) ? `Digit${key}` : undefined }, ph, true)).toBeNull();
  });
  it("⌘1–⌘4 are the chips; ⌘5+ and ⇧/⌥/⌃ digits are not", () => {
    expect(cardKey({ key: "1", code: "Digit1", metaKey: true }, "prompt", true)).toEqual({ kind: "chip", index: 0 });
    expect(cardKey({ key: "4", code: "Digit4", metaKey: true }, "result", false)).toEqual({ kind: "chip", index: 3 });
    expect(cardKey({ key: "5", code: "Digit5", metaKey: true }, "result", true)).toBeNull();
    expect(cmdDigit({ key: "!", code: "Digit1", metaKey: true, shiftKey: true })).toBeNull();
    expect(cmdDigit({ key: "1", code: "Digit1", ctrlKey: true })).toBeNull();
  });
  it("Enter, ⌘↵, Esc, ⌘J, Tab", () => {
    expect(cardKey({ key: "Enter" }, "result", true)).toEqual({ kind: "enter" });
    expect(cardKey({ key: "Enter", shiftKey: true }, "result", true)).toBeNull();
    expect(cardKey({ key: "Enter", metaKey: true }, "result", true)).toEqual({ kind: "keep" });
    expect(cardKey({ key: "Escape" }, "streaming", true)).toEqual({ kind: "escape" });
    expect(cardKey({ key: "j", code: "KeyJ", metaKey: true }, "streaming", true)).toEqual({ kind: "toggle" });
    expect(cardKey({ key: "Tab", shiftKey: true }, "prompt", true)).toEqual({ kind: "tab", back: true });
  });
  it("⌘Z / ⇧⌘Z undo and redo a round only in a result with an empty field (else native)", () => {
    expect(cardKey({ key: "z", code: "KeyZ", metaKey: true }, "result", true)).toEqual({ kind: "undo" });
    expect(cardKey({ key: "z", code: "KeyZ", metaKey: true, shiftKey: true }, "result", true)).toEqual({ kind: "redo" });
    expect(cardKey({ key: "z", code: "KeyZ", metaKey: true }, "result", false)).toBeNull();
    expect(cardKey({ key: "z", code: "KeyZ", metaKey: true }, "prompt", true)).toBeNull();
    expect(cardKey({ key: "Ω", code: "KeyZ", metaKey: true, altKey: true }, "result", true)).toEqual({ kind: "discard" });
    expect(cardKey({ key: "r", code: "KeyR", metaKey: true }, "result", true)).toEqual({ kind: "retry" });
    expect(cardKey({ key: "i", code: "KeyI", metaKey: true }, "prompt", true)).toEqual({ kind: "insertToggle" });
  });
  it("while streaming every ⌘ combination is swallowed (⌘↵ never sends a half-written body)", () => {
    expect(cardKey({ key: "Enter", metaKey: true }, "streaming", true)).toEqual({ kind: "swallow" });
    expect(cardKey({ key: "1", code: "Digit1", metaKey: true }, "streaming", true)).toEqual({ kind: "swallow" });
  });
  it("an input method composing owns every key", () => {
    expect(cardKey({ key: "Enter", isComposing: true }, "prompt", false)).toBeNull();
    expect(cardKey({ key: "Enter", keyCode: 229 }, "prompt", false)).toBeNull();
  });
});

describe("toneKey (the caret stays in the field)", () => {
  it("⌘1–⌘6 pick a tone, ⌘7 is Custom…; digits type", () => {
    expect(toneKey({ key: "1", code: "Digit1", metaKey: true })).toEqual({ kind: "pick", index: 0 });
    expect(toneKey({ key: "7", code: "Digit7", metaKey: true })).toEqual({ kind: "pick", index: TONES.length });
    expect(toneKey({ key: "8", code: "Digit8", metaKey: true })).toBeNull();
    expect(toneKey({ key: "2", code: "Digit2" })).toBeNull();
    expect(toneKey({ key: "w" })).toBeNull();
  });
  it("↑/↓ move, ↵ picks, Esc closes", () => {
    expect(toneKey({ key: "ArrowDown" })).toEqual({ kind: "move", by: 1 });
    expect(toneKey({ key: "ArrowUp" })).toEqual({ kind: "move", by: -1 });
    expect(toneKey({ key: "Enter" })).toEqual({ kind: "enter" });
    expect(toneKey({ key: "Escape" })).toEqual({ kind: "close" });
  });
});

describe("toneKey: 0.2.8's key model (digits type, ⌘N picks), IME and held keys", () => {
  it("plain and shifted digits are the field's (\"5th-grade level\", \"@team voice\")", () => {
    for (const d of ["1", "2", "5", "6"]) expect(toneKey({ key: d, code: `Digit${d}` })).toBeNull();
    expect(toneKey({ key: "!", code: "Digit1", shiftKey: true })).toBeNull();
    expect(toneKey({ key: "@", code: "Digit2", shiftKey: true })).toBeNull();
  });
  it("⌘1–⌘6 pick by key or physical position; ⌘⇧digit, ⌃digit, ⌥digit and ⌘V are not picks", () => {
    expect(toneKey({ key: "&", code: "Digit6", metaKey: true })).toEqual({ kind: "pick", index: 5 });
    expect(TONES[5]).toBe("Apologetic");
    expect(toneKey({ key: "2", code: "Digit2", metaKey: true, shiftKey: true })).toBeNull();
    expect(toneKey({ key: "2", code: "Digit2", ctrlKey: true })).toBeNull();
    expect(toneKey({ key: "™", code: "Digit2", altKey: true })).toBeNull();
    expect(toneKey({ key: "v", code: "KeyV", metaKey: true })).toBeNull();
  });
  it("while an input method composes every key is the field's (WebKit's commit Enter is keyCode 229)", () => {
    expect(toneKey({ key: "Enter", isComposing: true })).toBeNull();
    expect(toneKey({ key: "Enter", keyCode: 229 })).toBeNull();
    expect(toneKey({ key: "Escape", keyCode: 229 })).toBeNull();
    expect(toneKey({ key: "1", code: "Digit1", metaKey: true, isComposing: true })).toBeNull();
  });
  it("the held ⌘4 that opened the menu never picks; a held ↵ / Esc acts once; ↑/↓ step", () => {
    expect(toneKey({ key: "4", code: "Digit4", metaKey: true, repeat: true })).toEqual({ kind: "swallow" });
    expect(toneKey({ key: "Enter", repeat: true })).toEqual({ kind: "swallow" });
    expect(toneKey({ key: "Escape", repeat: true })).toEqual({ kind: "swallow" });
    expect(toneKey({ key: "ArrowDown", repeat: true })).toEqual({ kind: "move", by: 1 });
    expect(toneKey({ key: "o", code: "KeyO", repeat: true })).toBeNull();
  });
});

describe("cardKey: IME and held keys", () => {
  it("an IME key is the field's (Enter commits the candidate, Esc cancels it)", () => {
    expect(cardKey({ key: "Enter", keyCode: 229 }, "prompt", false)).toBeNull();
    expect(cardKey({ key: "Escape", isComposing: true }, "result", true)).toBeNull();
  });
  it("a held ⌘↵, ⌘1, ↵, ⌘J or Esc acts once; ⌘Z / ⇧⌘Z and Tab step on", () => {
    expect(cardKey({ key: "Enter", metaKey: true, repeat: true }, "result", true)).toEqual({ kind: "swallow" });
    expect(cardKey({ key: "1", code: "Digit1", metaKey: true, repeat: true }, "result", true)).toEqual({ kind: "swallow" });
    expect(cardKey({ key: "Enter", repeat: true }, "prompt", false)).toEqual({ kind: "swallow" });
    expect(cardKey({ key: "j", code: "KeyJ", metaKey: true, repeat: true }, "result", true)).toEqual({ kind: "swallow" });
    expect(cardKey({ key: "Escape", repeat: true }, "result", true)).toEqual({ kind: "swallow" });
    expect(cardKey({ key: "z", code: "KeyZ", metaKey: true, repeat: true }, "result", true)).toEqual({ kind: "undo" });
    expect(cardKey({ key: "Tab", repeat: true }, "result", true)).toEqual({ kind: "tab", back: false });
    expect(cardKey({ key: "a", code: "KeyA", repeat: true }, "prompt", false)).toBeNull();
  });
});

describe("status and labels", () => {
  it("result line", () => {
    expect(resultStatus("draft", 1, "", "one two three")).toBe("Written · 3 words");
    expect(resultStatus("email", 2, "a b c d", "a b")).toBe("Round 2 · 4 → 2 words");
  });
  it("streaming line", () => {
    expect(streamStatus("", true, false, false)).toBe("Reading the conversation…");
    expect(streamStatus("", false, false, false)).toBe("Thinking…");
    expect(streamStatus("", false, true, false)).toBe("Still working… Esc to stop");
    expect(streamStatus("", false, false, true)).toBe("Trying again…");
    expect(streamStatus("a b", false, true, false)).toBe("Writing… 2 words");
  });
  it("round labels for history", () => {
    expect(roundLabel({ op: "shorten" })).toBe("Shorten");
    expect(roundLabel({ op: "shorten", instruction: "keep the dates" })).toBe("Shorten (keep the dates)");
    expect(roundLabel({ op: "tone", tone: "warm" })).toBe("Make the tone warm");
    expect(roundLabel({ instruction: " mention Friday " })).toBe("mention Friday");
    expect(CHIPS.map((c) => c.label)).toEqual(["Shorten", "Lengthen", "Fix grammar", "Tone"]);
  });
  it("formatting warning and sameText", () => {
    expect(hasFormatting("<p>plain</p><p><br></p>")).toBe(false);
    expect(hasFormatting('<p>a <a href="x">link</a></p>')).toBe(true);
    // Size, colour and font from the Aa menu / ⌘⇧> (styled spans; WebKit's <font>), a quote block.
    expect(hasFormatting('<div>a <span style="font-size: 16px;">big</span></div>')).toBe(true);
    expect(hasFormatting('<div><span style="color: rgb(26, 115, 232);">blue</span></div>')).toBe(true);
    expect(hasFormatting('<div><font style="font-size: 16px;">big</font></div>')).toBe(true);
    expect(hasFormatting('<div><font color="#d93025">red</font></div>')).toBe(true);
    expect(hasFormatting("<blockquote><div>mine</div></blockquote>")).toBe(true);
    // A plain span (WebKit's leftovers, the region wrapper) is not formatting.
    expect(hasFormatting('<div><span>plain</span> <span data-pg-ai-region="s1" class="pg-ai-region">x</span></div>')).toBe(false);
    expect(sameText("a  b\n", " a b")).toBe(true);
  });
});

describe("AiBus: a reset chunk starts the text over", () => {
  it("text so far is dropped and onReset runs", async () => {
    let chunk: (e: AiChunkEvent) => void = () => {};
    let done: (e: AiDoneEvent) => void = () => {};
    const be: AiBusBackend = {
      onChunk: async (cb) => ((chunk = cb), () => {}),
      onDone: async (cb) => ((done = cb), () => {}),
      onError: async (_cb: (e: AiErrorEvent) => void) => () => {},
      cancel: async () => true,
    };
    const bus = new AiBus(be);
    const seen: string[] = [];
    let resets = 0;
    let final = "";
    bus.run(async () => ({ requestId: "r1", model: "m", provider: "openrouter" }), { onChunk: (t) => seen.push(t), onReset: () => resets++, onDone: (t) => (final = t) });
    await new Promise((r) => setTimeout(r, 0));
    chunk({ requestId: "r1", delta: "not shorter" });
    chunk({ requestId: "r1", delta: "", reset: true });
    chunk({ requestId: "r1", delta: "Short" });
    done({ requestId: "r1", text: "Short", usage: null });
    expect(seen).toEqual(["not shorter", "Short"]);
    expect(resets).toBe(1);
    expect(final).toBe("Short");
  });
});
