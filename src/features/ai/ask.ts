// AI-7 "ask your inbox": pure helpers for the Ask panel (AiAsk.tsx). The answer's
// citations ([1], [2][3], [1, 4]) become links to the source threads; the last
// question and answer are kept for the session so ⇧A brings them back at once.

import type { AiSource } from "../../lib/api";
import { describeAiError, type AiErrorView } from "./errors";

export type AnswerPart = { t: "text"; s: string } | { t: "cite"; n: number };

export interface AnswerBlock {
  kind: "p" | "li";
  parts: AnswerPart[];
}

const CITE = /\[(\d{1,2}(?:\s*[,;]\s*\d{1,2})*)\]/g;

/** Split a line into text and citation parts. Numbers outside 1..max stay as text. */
export function splitCitations(line: string, max: number): AnswerPart[] {
  const out: AnswerPart[] = [];
  let last = 0;
  const push = (s: string) => {
    if (!s) return;
    const prev = out[out.length - 1];
    if (prev?.t === "text") prev.s += s;
    else out.push({ t: "text", s });
  };
  for (const m of line.matchAll(CITE)) {
    const ns = m[1].split(/[,;]/).map((x) => Number(x.trim()));
    if (!ns.every((n) => n >= 1 && n <= max)) continue;
    push(line.slice(last, m.index));
    for (const n of ns) out.push({ t: "cite", n });
    last = (m.index ?? 0) + m[0].length;
  }
  push(line.slice(last));
  return out;
}

/** Paragraphs and "- " points, each split into text and citations. */
export function parseAnswer(text: string, max: number): AnswerBlock[] {
  const blocks: AnswerBlock[] = [];
  for (const raw of text.split(/\n+/)) {
    const line = raw.trim();
    if (!line) continue;
    const m = line.match(/^[-•*]\s+(.*)$/);
    blocks.push({ kind: m ? "li" : "p", parts: splitCitations(m ? m[1] : line, max) });
  }
  return blocks;
}

/** Source numbers the answer cites, in order of first mention. */
export function citedSources(text: string, max: number): number[] {
  const seen: number[] = [];
  for (const b of parseAnswer(text, max)) for (const p of b.parts) if (p.t === "cite" && !seen.includes(p.n)) seen.push(p.n);
  return seen;
}

/** The answer as plain text for the clipboard, with a numbered source list. */
export function answerForClipboard(text: string, sources: AiSource[]): string {
  const cited = citedSources(text, sources.length);
  const list = sources.filter((s) => cited.includes(s.n)).map((s) => `[${s.n}] ${s.subject} — ${s.from}`);
  return list.length ? `${text.trim()}\n\n${list.join("\n")}` : text.trim();
}

/** describeAiError, with ask's own wording where the shared text speaks of a selection. */
export function askError(code: string, message = ""): AiErrorView | null {
  const v = describeAiError(code, message);
  if (v && code === "too-long") return { ...v, detail: "Shorten the question, or pick a model with a larger context." };
  return v;
}

// ── session memory (not persisted) ──

export interface AskSession {
  question: string;
  /** The threads the answer was written from, numbered as it cites them. */
  sources: AiSource[];
  answer: string;
  /** Stopped with Esc before the end. */
  stopped: boolean;
}

let last: AskSession | null = null;

export function lastAsk(): AskSession | null {
  return last;
}

export function rememberAsk(s: AskSession | null): void {
  last = s;
}

/**
 * What the panel keeps when it closes. An answer is kept only with the question it was
 * written for: a question edited after the answer (and never sent) does not carry it.
 */
export function sessionOnClose(l: {
  /** The input's text now. */
  question: string;
  /** The question the shown answer was written for. */
  asked: string;
  phase: "prompt" | "streaming" | "done" | "error";
  answer: string;
  sources: AiSource[];
  stopped: boolean;
}): AskSession {
  const hasAnswer = (l.phase === "done" || l.phase === "streaming") && !!l.answer;
  if (!hasAnswer) return { question: l.question, sources: [], answer: "", stopped: false };
  return { question: l.asked, sources: l.sources, answer: l.answer, stopped: l.stopped || l.phase === "streaming" };
}
