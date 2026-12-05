// The single path for a digit, a click, and ↵ in the question or the sheet (docs/answer-chips.md
// §3.3–§3.5): log the pick, then open the one question, the answer-each sheet, or the reply
// composer (Reply / Reply all / Forward as the chip says, with its recipients) holding the
// prepared draft at once, or the greeting and gist while the draft streams.

import { api, type AiChip, type AiChipSet, type AiReplyEvent, type DraftKind as ComposeKind } from "../../lib/api";
import type { ChipComposeInit } from "./chipDraft";
import { keepDraft, preparedReady, setView } from "./chipsStore";
import { chipOpenT0 } from "./bench";

export interface PickOpts {
  /** The one question's answer (value "" = left blank). */
  answer?: { value: string; option: number | null };
  /** Answer each: the option per ask, and the asks left out. */
  answers?: { ask: string; option: string }[];
  skipAsks?: string[];
  /** performance.now() at the key press (the status line's pick → send time). */
  at?: number;
}

/** Where the composer intents go (Shell listens). Swappable in tests. */
export const composeBus = {
  open(detail: { kind: ComposeKind; threadId: string; chip: ChipComposeInit }): void {
    window.dispatchEvent(new CustomEvent("pg:compose", { detail }));
  },
  reopen(detail: { reopen: unknown; chip: ChipComposeInit }): void {
    window.dispatchEvent(new CustomEvent("pg:compose", { detail }));
  },
};

export function feedback(set: AiChipSet, e: Omit<AiReplyEvent, "accountId" | "threadId" | "version">): void {
  void api.aiReplyFeedback({ accountId: set.accountId, threadId: set.threadId, version: set.version, ...e }).catch(() => {});
}

const KIND: Record<AiChip["mode"], ComposeKind> = { reply: "reply", replyAll: "replyAll", forward: "forward" };

/** A value option in the kept answers that still needs the one question. */
export function needsValue(set: AiChipSet, answers: { ask: string; option: string }[] | undefined, skip: string[] | undefined): boolean {
  if (!answers) return false;
  return answers.some((a) => !skip?.includes(a.ask) && set.asks.find((k) => k.id === a.ask)?.options.find((o) => o.id === a.option)?.stance === "value");
}

/** The prepared draft to insert for this pick, if there is one that fits. */
export function preparedFor(set: AiChipSet, c: AiChip, o: PickOpts): AiChip["prepared"] {
  const p = c.prepared;
  if (!p) return null;
  if (set.source === "local") return p;
  if (set.source !== "full" || !preparedReady(c) || o.answers || o.skipAsks?.length) return null;
  if (c.needs) return o.answer && o.answer.value && p.answer === o.answer.value ? p : null;
  return p;
}

/**
 * Pick chip `index` of the painted `set`. Returns false when there is no such chip.
 * `first`: a fresh pick (digit / click); false when it comes from the question or the sheet
 * (the pick was logged already).
 */
export function pickChip(set: AiChipSet, index: number, o: PickOpts = {}, first = true): boolean {
  const c = set.chips[index];
  if (!c) return false;
  const threadId = set.threadId;
  const at = o.at ?? performance.now();
  const p = preparedFor(set, c, o);
  if (first) feedback(set, { kind: "picked", chipId: c.id, rank: index + 1, preparedHit: !!p && !c.needs && !c.combine });
  const base: Omit<ChipComposeInit, "body" | "verify"> = {
    threadId,
    accountId: set.accountId,
    version: set.version,
    chipId: c.id,
    digit: index + 1,
    label: c.label,
    source: set.source,
    to: c.to.map((x) => ({ name: x.name, email: x.email })),
    cc: c.cc.map((x) => ({ name: x.name, email: x.email })),
    gist: c.gist,
    pickedAt: at,
    preparedHit: !!p,
  };
  // Its draft was kept: the same digit opens it again (no request).
  if (c.draftId && first) {
    const draftId = c.draftId;
    void api.draftGet(draftId).then(
      (d) => composeBus.reopen({ reopen: d, chip: { ...base, body: null, verify: null, reopened: true } }),
      () => {
        keepDraft(threadId, c.id, null);
        pickChip(set, index, o, false);
      },
    );
    return true;
  }
  // Another chip's kept draft is replaced by this one.
  if (first) {
    for (const k of set.chips) {
      if (k.draftId && k.id !== c.id) {
        void api.draftDiscard(k.draftId).catch(() => {});
        void api.aiReplyKeep(threadId, set.version, k.id, null).catch(() => {});
        keepDraft(threadId, k.id, null);
      }
    }
  }
  if (c.combine && !o.answers) {
    chipOpenT0.at = at;
    setView(threadId, { kind: "combine", chipId: c.id });
    return true;
  }
  const asks = c.needs && o.answer === undefined && (!o.answers || needsValue(set, o.answers, o.skipAsks));
  if (asks) {
    chipOpenT0.at = at;
    setView(threadId, { kind: "question", chipId: c.id, ...(o.answers ? { answers: o.answers, skipAsks: o.skipAsks ?? [] } : {}) });
    void api.aiReplyWarm(set.accountId, threadId, set.version, c.id).catch(() => {});
    return true;
  }
  if (o.answer && c.needs) feedback(set, { kind: "answered", chipId: c.id, slot: c.needs.slot, answer: o.answer.value, option: o.answer.option });
  setView(threadId, { kind: "row" });
  composeBus.open({
    kind: KIND[c.mode],
    threadId,
    chip: {
      ...base,
      body: p ? p.body : null,
      verify: p ? p.verify : null,
      ...(o.answer ? { answer: o.answer } : {}),
      ...(o.answers ? { answers: o.answers } : {}),
      ...(o.skipAsks ? { skipAsks: o.skipAsks } : {}),
    },
  });
  return true;
}

/** `0 Other…`: Reply all with the AI bar open (today's ⌘J); a "none fit" signal. */
export function pickOther(set: AiChipSet | null, threadId: string, accountId: string): boolean {
  if (set) feedback(set, { kind: "other" });
  composeBus.open({
    kind: "replyAll",
    threadId,
    chip: { threadId, accountId, version: set?.version ?? "", chipId: "", digit: 0, label: "", source: set?.source ?? "full", to: [], cc: [], gist: "", body: null, verify: null, aiBar: true, pickedAt: performance.now(), preparedHit: false },
  });
  return true;
}
