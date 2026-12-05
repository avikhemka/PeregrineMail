// The single path for a digit, a click, and ↵ in the question or the sheet (docs/answer-chips.md
// §3.3–§3.5): log the pick, then open the one question, the answer-each sheet, or the reply
// composer (Reply / Reply all / Forward as the chip says, with its recipients) holding the
// prepared draft at once, or the greeting and gist while the draft streams.

import { api, type AiAsk, type AiChip, type AiChipNeed, type AiChipSet, type AiReplyEvent, type AiVerify, type DraftKind as ComposeKind } from "../../lib/api";
import { showToast } from "../../app/toasts";
import type { ChipComposeInit } from "./chipDraft";
import { composerOpen, keepDraft, preparedReady, setView } from "./chipsStore";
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

/** What a kept chip draft was last checked as (flags, sources), by composer draft id: opening it
 *  again brings its blanks and flags back. This session only. */
export const keptVerify = new Map<string, AiVerify | null>();

/** How long a replaced kept draft can still be brought back (then it is deleted). */
export const REPLACED_UNDO_MS = 8000;

export function feedback(set: AiChipSet, e: Omit<AiReplyEvent, "accountId" | "threadId" | "version">): void {
  void api.aiReplyFeedback({ accountId: set.accountId, threadId: set.threadId, version: set.version, ...e }).catch(() => {});
}

const KIND: Record<AiChip["mode"], ComposeKind> = { reply: "reply", replyAll: "replyAll", forward: "forward" };

type Answers = { ask: string; option: string }[];

/** The ask (thread order) whose chosen option is a value only he has, among `answers` minus `skip`. */
function valueAsk(asks: AiAsk[], answers: Answers, skip: string[] = []): AiAsk | undefined {
  return asks.find((a) => !skip.includes(a.id) && answers.some((x) => x.ask === a.id && a.options.some((o) => o.id === x.option && o.stance === "value")));
}

/** The one question built for an ask (the core's `chips::ask_question`): the ask's own words. */
export function askQuestion(a: AiAsk): AiChipNeed {
  const kind: AiChipNeed["kind"] = a.kind === "meeting" ? "time" : a.kind === "payment" || a.kind === "approval" ? "amount" : "text";
  let q = a.quote.trim();
  if (!q.endsWith("?")) q = `${q.replace(/[.!,;:]+$/, "")}?`;
  if (q.length > 60) q = `${q.slice(0, 59).replace(/\s+\S*$/, "")}…`;
  return { question: q, kind, slot: kind === "time" ? "time" : kind === "amount" ? "amount" : "answer", options: [] };
}

/**
 * The one question a pick asks (§3.4, §3.5; the core's `chips::question_for`). A plain pick:
 * the chip's own. With answer-each choices: the first kept ask (thread order) whose chosen option
 * is a value; the chip's question when it was written for that ask, else one built from the ask;
 * none when no kept option needs a value.
 */
export function questionFor(set: AiChipSet, c: AiChip, answers?: Answers, skip?: string[]): AiChipNeed | null {
  if (!answers) return c.needs;
  const target = valueAsk(set.asks, answers, skip);
  if (!target) return null;
  const own = valueAsk(set.asks, c.answers);
  return c.needs && own?.id === target.id ? c.needs : askQuestion(target);
}

/** A value option in the kept answers that still needs the one question. */
export function needsValue(set: AiChipSet, answers: Answers | undefined, skip: string[] | undefined): boolean {
  return !!answers && !!valueAsk(set.asks, answers, skip);
}

/** The answer-each choices sent back unchanged (any order, nothing left out): the chip as planned. */
export function sameAsPlanned(c: AiChip, o: PickOpts): boolean {
  if (o.skipAsks?.length) return false;
  if (!o.answers) return true;
  const key = (v: Answers) => v.map((x) => `${x.ask}=${x.option}`).sort().join(",");
  return key(o.answers) === key(c.answers);
}

/** The prepared draft to insert for this pick, if there is one that fits. */
export function preparedFor(set: AiChipSet, c: AiChip, o: PickOpts): AiChip["prepared"] {
  const p = c.prepared;
  if (!p) return null;
  if (set.source === "local") return p;
  if (set.source !== "full" || !preparedReady(c) || !sameAsPlanned(c, o)) return null;
  if (c.needs) return o.answer && o.answer.value && p.answer === o.answer.value ? p : null;
  return p;
}

/** The chip drafts kept for this set other than `keep`'s: unlinked now, deleted once the undo
 *  window closes (Undo brings the link back). The composer's usual discard rule (§3.6). */
function replaceKept(set: AiChipSet, keep: string): void {
  for (const k of set.chips) {
    if (!k.draftId || k.id === keep) continue;
    const draftId = k.draftId;
    const threadId = set.threadId;
    keepDraft(threadId, k.id, null);
    void api.aiReplyKeep(threadId, set.version, k.id, null).catch(() => {});
    const timer = setTimeout(() => void api.draftDiscard(draftId).catch(() => {}), REPLACED_UNDO_MS);
    showToast({
      text: `Earlier draft from “${k.label}” discarded`,
      action: {
        label: "Undo",
        run: () => {
          clearTimeout(timer);
          keepDraft(threadId, k.id, draftId);
          void api.aiReplyKeep(threadId, set.version, k.id, draftId).catch(() => {});
        },
      },
      ttl: REPLACED_UNDO_MS,
    });
  }
}

/**
 * Pick chip `index` of the painted `set`. Returns false when there is no such chip, or when a
 * composer is open (click, digit and a queued digit share this rule: nothing is logged, nothing
 * is discarded, nothing takes focus from what he is typing).
 * `first`: a fresh pick (digit / click); false when it comes from the question or the sheet
 * (the pick was logged already).
 */
export function pickChip(set: AiChipSet, index: number, o: PickOpts = {}, first = true): boolean {
  const c = set.chips[index];
  if (!c || composerOpen()) return false;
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
  // Its draft was kept: the same digit opens it again (no request), with its blanks and flags.
  if (c.draftId && first) {
    const draftId = c.draftId;
    void api.draftGet(draftId).then(
      (d) => composeBus.reopen({ reopen: d, chip: { ...base, body: null, verify: keptVerify.get(draftId) ?? null, reopened: true } }),
      () => {
        keepDraft(threadId, c.id, null);
        pickChip(set, index, o, false);
      },
    );
    return true;
  }
  if (c.combine && !o.answers) {
    chipOpenT0.at = at;
    setView(threadId, { kind: "combine", chipId: c.id });
    return true;
  }
  const need = questionFor(set, c, o.answers, o.skipAsks);
  if (need && o.answer === undefined) {
    chipOpenT0.at = at;
    setView(threadId, { kind: "question", chipId: c.id, need, ...(o.answers ? { answers: o.answers, skipAsks: o.skipAsks ?? [] } : {}) });
    void api.aiReplyWarm(set.accountId, threadId, set.version, c.id).catch(() => {});
    return true;
  }
  if (o.answer && need) feedback(set, { kind: "answered", chipId: c.id, slot: need.slot, answer: o.answer.value, option: o.answer.option });
  setView(threadId, { kind: "row" });
  // Another chip's kept draft is replaced only now, when this one's composer opens.
  replaceKept(set, c.id);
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
  if (composerOpen()) return false;
  if (set) feedback(set, { kind: "other" });
  composeBus.open({
    kind: "replyAll",
    threadId,
    chip: { threadId, accountId, version: set?.version ?? "", chipId: "", digit: 0, label: "", source: set?.source ?? "full", to: [], cc: [], gist: "", body: null, verify: null, aiBar: true, pickedAt: performance.now(), preparedHit: false },
  });
  return true;
}
