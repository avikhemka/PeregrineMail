import { describe, expect, it } from "vitest";
import type { AiSource } from "../../lib/api";
import { Keymap, M1_COMMANDS, M2_COMMANDS, M3_COMMANDS, M4_COMMANDS, M5_COMMANDS, M6_COMMANDS } from "../../lib/keys";
import { allConflicts } from "../settings/keymapEdit";
import { READING_COMMANDS } from "../thread/readingCommands";
import { commandItems } from "../palette/items";
import { answerForClipboard, askError, citedSources, lastAsk, parseAnswer, rememberAsk, sessionOnClose, splitCitations } from "./ask";
import { describeAiError } from "./errors";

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

describe("ask: session and errors", () => {
  it("remembers the last question for the session", () => {
    rememberAsk({ question: "q", sources: [src(1)], answer: "a [1]", stopped: false });
    expect(lastAsk()?.answer).toBe("a [1]");
    rememberAsk(null);
    expect(lastAsk()).toBeNull();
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

  it("keeps an answer only with the question it answered", () => {
    const base = { question: "When is the board meeting?", asked: "When is the board meeting?", phase: "done" as const, answer: "Tuesday [1]", sources: [src(1)], stopped: false };
    expect(sessionOnClose(base)).toEqual({ question: "When is the board meeting?", sources: [src(1)], answer: "Tuesday [1]", stopped: false });
    // Edited after the answer, closed without sending: the answer comes back under its own question.
    const edited = sessionOnClose({ ...base, question: "What did Ravi say about pricing" });
    expect(edited.question).toBe("When is the board meeting?");
    expect(edited.answer).toBe("Tuesday [1]");
    // No answer yet: the typed text is kept as a draft, with nothing under it.
    expect(sessionOnClose({ ...base, phase: "prompt", answer: "", question: "draft" })).toEqual({ question: "draft", sources: [], answer: "", stopped: false });
    // Closed mid-stream: kept as stopped.
    expect(sessionOnClose({ ...base, phase: "streaming" }).stopped).toBe(true);
  });
});
