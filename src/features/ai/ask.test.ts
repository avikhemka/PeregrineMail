import { describe, expect, it } from "vitest";
import type { AiPreview, AiSource } from "../../lib/api";
import { Keymap, M1_COMMANDS, M2_COMMANDS, M3_COMMANDS, M4_COMMANDS, M5_COMMANDS, M6_COMMANDS } from "../../lib/keys";
import { allConflicts } from "../settings/keymapEdit";
import { READING_COMMANDS } from "../thread/readingCommands";
import { commandItems } from "../palette/items";
import { answerForClipboard, askError, citedSources, lastAsk, parseAnswer, previewKey, rememberAsk, splitCitations, withoutSource } from "./ask";
import { describeAiError } from "./errors";
import { contextParts } from "./ui";

const src = (n: number, over: Partial<AiSource> = {}): AiSource => ({
  n,
  threadId: `t${n}`,
  accountId: "a1",
  subject: `Subject ${n}`,
  from: `Sender ${n}`,
  date: 1_700_000_000,
  messages: 2,
  truncated: false,
  ...over,
});

const preview = (over: Partial<AiPreview> = {}): AiPreview => ({
  model: "test/model",
  messages: [],
  maxTokens: 800,
  estimatedPromptTokens: 4000,
  truncated: false,
  omittedMessages: 0,
  threadMessages: 5,
  voiceSamples: 0,
  sources: [src(1), src(2), src(3)],
  searchQueries: ["lunch thursday", "lunch", "thursday"],
  sourcesLeftOut: 0,
  ...over,
});

describe("ask: citations (AI-7)", () => {
  it("turns [n], [n][m] and [n, m] into source links", () => {
    expect(splitCitations("Lunch is at noon [1].", 3)).toEqual([{ t: "text", s: "Lunch is at noon " }, { t: "cite", n: 1 }, { t: "text", s: "." }]);
    expect(splitCitations("Both [2][3]", 3)).toEqual([{ t: "text", s: "Both " }, { t: "cite", n: 2 }, { t: "cite", n: 3 }]);
    expect(splitCitations("see [1, 3]", 3)).toEqual([{ t: "text", s: "see " }, { t: "cite", n: 1 }, { t: "cite", n: 3 }]);
  });

  it("leaves numbers that are not sources as text", () => {
    expect(splitCitations("item [4] and [0] and [x]", 3)).toEqual([{ t: "text", s: "item [4] and [0] and [x]" }]);
    expect(splitCitations("mixed [1, 9]", 3)).toEqual([{ t: "text", s: "mixed [1, 9]" }]);
    expect(splitCitations("", 3)).toEqual([]);
  });

  it("parses paragraphs and points, and lists what is cited", () => {
    const text = "Yes, Thursday at noon [2].\n\n- Ann confirmed [2]\n- The room is booked [3][2]\n";
    const blocks = parseAnswer(text, 3);
    expect(blocks.map((b) => b.kind)).toEqual(["p", "li", "li"]);
    expect(blocks[1].parts[0]).toEqual({ t: "text", s: "Ann confirmed " });
    expect(citedSources(text, 3)).toEqual([2, 3]);
    // Half-streamed citation: shown as text until it closes.
    expect(parseAnswer("Noon [", 3)[0].parts).toEqual([{ t: "text", s: "Noon [" }]);
  });

  it("copies the answer with the cited sources only", () => {
    const out = answerForClipboard("Noon [2].", [src(1), src(2)]);
    expect(out).toBe("Noon [2].\n\n[2] Subject 2 — Sender 2");
    expect(answerForClipboard("No idea.", [src(1)])).toBe("No idea.");
  });
});

describe("ask: sources and session", () => {
  it("removes a source from the pinned list, else from the preview", () => {
    const p = preview();
    expect(withoutSource(p, null, "t2")).toEqual(["t1", "t3"]);
    expect(withoutSource(p, ["t3", "t1"], "t1")).toEqual(["t3"]);
    expect(withoutSource(null, null, "t1")).toEqual([]);
  });

  it("keys previews by trimmed question and pinned threads", () => {
    expect(previewKey(" lunch ", null)).toBe(previewKey("lunch", null));
    expect(previewKey("lunch", ["t1"])).not.toBe(previewKey("lunch", null));
  });

  it("remembers the last question for the session", () => {
    rememberAsk({ question: "q", pinned: null, sent: preview(), answer: "a [1]", usage: null, stopped: false });
    expect(lastAsk()?.answer).toBe("a [1]");
    rememberAsk(null);
    expect(lastAsk()).toBeNull();
  });

  it("describes the request as conversations, with what was left out (PRD §7.5)", () => {
    const parts = contextParts({ preview: preview({ sourcesLeftOut: 4, truncated: true }) }).map((p) => p.text);
    expect(parts).toEqual(["3 conversations · 5 messages", "4 more matches not sent", "trimmed to fit"]);
    expect(contextParts({ preview: preview({ sources: [src(1)], threadMessages: 1 }) }).map((p) => p.text)).toEqual(["1 conversation · 1 message"]);
  });

  it("words too-long for a question, not a selection", () => {
    expect(askError("too-long", "x")?.detail).toBe("Shorten the question, or pick a model with a larger context.");
    expect(askError("too-long")?.next).toBe("model");
    expect(askError("cancelled")).toBeNull();
    expect(askError("no-results", "None.")?.detail).toBe("None.");
  });

  it("has a calm message for no results", () => {
    expect(describeAiError("no-results", "No mail matched that question.")).toEqual({ title: "No mail matched", detail: "No mail matched that question.", next: null });
  });
});

describe("ask: shortcut and palette", () => {
  const km = () => {
    const k = new Keymap();
    for (const c of [...M1_COMMANDS, ...M2_COMMANDS, ...M3_COMMANDS, ...M4_COMMANDS, ...M5_COMMANDS, ...M6_COMMANDS, ...READING_COMMANDS]) k.define(c);
    return k;
  };

  it("⇧A opens Ask and clashes with nothing", () => {
    const k = km();
    expect(k.keysFor("ai.ask")).toEqual(["shift+a"]);
    expect(allConflicts(k.definitions(), {}).size).toBe(0);
    let ran = false;
    k.on("ai.ask", () => void (ran = true));
    expect(k.handle({ key: "A", shiftKey: true })).toBe(true);
    expect(ran).toBe(true);
  });

  it("is listed in the palette (remappable like every command)", () => {
    const k = km();
    const item = commandItems(k.commands()).find((i) => i.action.kind === "command" && i.action.id === "ai.ask");
    expect(item?.keys).toEqual(["shift+a"]);
    expect(k.definitions().find((d) => d.id === "ai.ask")?.keys).toEqual(["shift+a"]);
  });
});
