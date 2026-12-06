// A chip's reply in the composer (docs/answer-chips.md §3.3, §3.6, §8.3).
//
// The draft is one block region in the body (`data-pg-ai-region="chip"`, insert.ts), so ⌘J
// refines it as a whole like any other own text. A prepared draft is inserted in the frame the
// composer opens in; otherwise the contact's greeting and the chip's gist (grey ghost text, never
// saved) hold the place until the stream replaces them. Typing while it streams stops it and
// keeps what is there. Then `ai:verify` (local, final) lists what to look at: placeholders and
// flags get a dotted underline (CSS Custom Highlights: the body's DOM, undo stack and saved HTML
// are never touched by a decoration), ⌘' walks them, ⌥↵ takes a flag's fix, a fix that arrives
// while the draft is untouched is applied silently (one ⌘Z step), and ⌘↵ asks once more while a
// blank or a red flag is left. ⌘Z right after the draft lands removes the whole draft.
//
// Pure helpers first (tested without a DOM where possible), then the composer hook.

import { ledger, type AutoKind } from "../delight/ledger";
import { keptWords } from "../insights/kept";
import { useEffect, useLayoutEffect, useRef, useState, type MutableRefObject, type RefObject } from "react";
import { api, type AiChipSource, type AiEdit, type AiFlag, type AiReplyDraftArgs, type AiVerify, type AiVerifyEvent, type Participant } from "../../lib/api";
import { chordFromEvent, isImeKey } from "../../lib/keys";
import { useCommand } from "../../app/keyboard";
import type { EditorHandle } from "../composer/Editor";
import { cleanBody, htmlToText, textToParagraphs } from "../ai/insert";
import { aiBus } from "../ai/store";
import { describeAiError } from "../ai/errors";
import { chipEntry, clearReplied, keepDraft, markComposer, markReplied, rowState, seedChips, setDraftingChip, subscribe } from "./chipsStore";
import { keptVerify } from "./pickChip";
import { benchAfterPaint, benchPush } from "./bench";
import { keymap } from "../../lib/keys";

/** What a picked chip hands the composer (pickChip.ts). */
export interface AppliedFix {
  kind: AiFlag["kind"];
  /** The text it replaced ("" for a whole rewrite). */
  text: string;
  /** What went in ("" = deleted; null = filled by hand). */
  fix: string | null;
  /** A whole rewrite: `text` is the draft before it, `fix` the rewritten draft. */
  rewrite?: boolean;
}

/** What a sent chip reply adds to Insights' counts: the reply, the chip's words kept (token LCS,
 *  deleted words not counted), and the checker's fixes still in the sent text by kind; a new
 *  promise still flagged at send counts as flagged (shown apart: it went out as written). A fix
 *  reverted before sending counts nothing. */
export function chipCounts(draft: string, sent: string, applied: readonly AppliedFix[], flags: readonly AiFlag[]): Record<string, number> {
  const out: Record<string, number> = { chip_sent: 1, chip_words: keptWords(draft, sent), fix_fact: 0, fix_unsupported: 0, fix_style: 0, fix_promise: 0 };
  const kindOf = (k: AiFlag["kind"]): string | null =>
    k === "contradicted" ? "fix_fact" : k === "unsupported" || k === "placeholder" ? "fix_unsupported" : k === "phrase" || k === "tone" || k === "language" ? "fix_style" : k === "commitment" ? "fix_promise" : null;
  for (const a of applied) {
    const key = kindOf(a.kind);
    if (!key) continue;
    // A rewrite stands when what went out is closer to it than to the draft it replaced (so ⌘Z
    // or a full retype counts nothing).
    const kept = a.rewrite ? keptWords(a.fix ?? "", sent) > keptWords(a.text, sent) : a.fix ? sent.includes(a.fix) : a.text ? !sent.includes(a.text) : false;
    if (kept) out[key]++;
  }
  for (const f of flags) if (f.kind === "commitment" && f.text && sent.includes(f.text)) out.fix_promise++;
  return out;
}

export interface ChipComposeInit {
  threadId: string;
  accountId: string;
  version: string;
  chipId: string;
  /** 1-based slot, for the status line ("From 1 Approve PO-4471"). */
  digit: number;
  label: string;
  source: AiChipSource;
  to: Participant[];
  cc: Participant[];
  gist: string;
  /** Inserted at once: a prepared draft, or (local chips) his own earlier reply. */
  body: string | null;
  verify: AiVerify | null;
  /** The request's inputs when it streams. */
  answer?: { value: string; option: number | null } | null;
  answers?: { ask: string; option: string }[];
  skipAsks?: string[];
  /** `0 Other…`: Reply all with the AI bar open, no chip draft. */
  aiBar?: boolean;
  /** A kept draft opened again (nothing is inserted). */
  reopened?: boolean;
  /** performance.now() at the key press. */
  pickedAt: number;
  preparedHit: boolean;
}

export const CHIP_REGION = "chip";
const REGION_SEL = `[data-pg-ai-region="${CHIP_REGION}"]`;
const TAIL_SEL = "[data-peregrine-signature], [data-peregrine-quote], .gmail_quote";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The region's opening markup around `inner`. */
export function chipRegionHtml(inner: string, live = false): string {
  return `<div data-pg-ai-region="${CHIP_REGION}" class="pg-ai-region pg-ai-region--chip${live ? " pg-ai-region--live" : ""}">${inner}</div>`;
}

/** Greeting and gist until the stream starts: the greeting is real text, the gist a ghost. */
export function ghostHtml(greeting: string | null, gist: string): string {
  const g = greeting ? `<div>${esc(greeting)}</div><div><br></div>` : "";
  return `${g}<div class="pg-chip-ghost" data-pg-chip-ghost="" contenteditable="false">${esc(gist)}</div>`;
}

/** Placeholders the draft carries ("[delivery date]"), in order. */
export const PLACEHOLDER = /\[[^[\]\n]{1,40}\]/g;

export interface Spot {
  /** Offset in the own text (`ownText`). */
  start: number;
  end: number;
  text: string;
  kind: "placeholder" | "flag";
  severity: AiFlag["severity"];
  flag: AiFlag | null;
}

/**
 * Where to underline: every placeholder, and every flag whose text is in the own text (the
 * occurrence nearest its `start` hint; offsets are UTF-16, as the backend sends them). A flag on a
 * placeholder's text merges into it. Sorted by position.
 */
export function locateSpots(text: string, flags: readonly AiFlag[]): Spot[] {
  const out: Spot[] = [];
  PLACEHOLDER.lastIndex = 0;
  for (let m = PLACEHOLDER.exec(text); m; m = PLACEHOLDER.exec(text)) out.push({ start: m.index, end: m.index + m[0].length, text: m[0], kind: "placeholder", severity: "info", flag: null });
  for (const f of flags) {
    if (!f.text || f.kind === "placeholder") continue;
    let best = -1;
    for (let i = text.indexOf(f.text); i >= 0; i = text.indexOf(f.text, i + 1)) if (best < 0 || Math.abs(i - f.start) < Math.abs(best - f.start)) best = i;
    if (best < 0) continue;
    const same = out.find((s) => s.start === best && s.end === best + f.text.length);
    if (same) {
      same.flag = f;
      same.severity = f.severity;
      continue;
    }
    out.push({ start: best, end: best + f.text.length, text: f.text, kind: "flag", severity: f.severity, flag: f });
  }
  return out.sort((a, b) => a.start - b.start);
}

/** The spot ⌘' goes to from caret offset `at` (the selection's start; `sel` the spot selected
 *  now, if any): the first one after it, wrapping. */
export function nextSpot(spots: readonly Spot[], at: number, selected: Spot | null): Spot | null {
  if (!spots.length) return null;
  const from = selected ? selected.start + 1 : at;
  return spots.find((s) => s.start >= from) ?? spots[0];
}

/** Blanks or red flags left: the two-step ⌘↵ asks once more while any is. */
export function blanksLeft(spots: readonly Spot[]): number {
  return spots.filter((s) => s.kind === "placeholder" || s.severity === "high").length;
}

/** The two-step send's line, worded by what is left: "1 blank left", "2 flagged spots left",
 *  "3 to check"; then how to go on (⌘↵ again, or the time again for Send later). */
export function confirmText(spots: readonly Spot[], later = false): string {
  const blanks = spots.filter((s) => s.kind === "placeholder").length;
  const red = spots.filter((s) => s.kind !== "placeholder" && s.severity === "high").length;
  const what = !red ? `${blanks} ${blanks === 1 ? "blank" : "blanks"} left` : !blanks ? `${red} flagged ${red === 1 ? "spot" : "spots"} left` : `${blanks + red} to check`;
  return `${what} · ${later ? "choose the time again to schedule" : "⌘↵ again to send"}`;
}

/** Apply `find → replace` edits to plain text (first occurrence each); the ones that applied. */
export function applyEditsText(text: string, edits: readonly AiEdit[]): { text: string; applied: AiEdit[] } {
  let t = text;
  const applied: AiEdit[] = [];
  for (const e of edits) {
    const i = t.indexOf(e.find);
    if (i < 0 || !e.find) continue;
    t = t.slice(0, i) + e.replace + t.slice(i + e.find.length);
    applied.push(e);
  }
  return { text: t, applied };
}

/** A final `ai:verify` that carries a rewrite he did not get (he typed in the draft): its flags
 *  describe the rewrite, not the text on screen. Keep the flags of the text he has, add the
 *  event's that occur in it, and take the rest (state, cost, sources) from the event. */
export function verifyForTouched(prev: AiVerify | null, next: AiVerify, own: string): AiVerify {
  const kept = prev?.flags ?? [];
  const more = next.flags.filter((f) => f.text && own.includes(f.text) && !kept.some((k) => k.text === f.text && k.kind === f.kind));
  const flags = [...kept, ...more];
  return { ...next, flags, factsChecked: prev?.factsChecked ?? next.factsChecked, state: next.state === "unchecked" ? "unchecked" : flags.some((f) => f.severity !== "info") ? "flags" : "checked" };
}

/** The status line's text (§3.6). */
export function statusText(v: { digit: number; label: string; phase: ChipPhase; spots: number; facts: number; cost: number | null; source: AiChipSource; error: string | null; kept?: boolean }): string {
  const head = `From ${v.digit} ${v.label}${v.kept && v.phase !== "reopened" ? " · Draft kept" : ""}`;
  switch (v.phase) {
    case "ghost":
    case "streaming":
      return `${head} · Writing in your voice…`;
    case "checking":
      return `${head} · Checking facts…`;
    case "flags":
      return `${head} · ${v.spots} to look at · ⌘' next`;
    case "checked":
      return `${head} · Checked · ${v.facts} ${v.facts === 1 ? "fact" : "facts"}${v.cost !== null ? ` · ≈ ${cents(v.cost)}` : ""}`;
    case "local":
      return `${head} · From your earlier reply · not checked`;
    case "unchecked":
      return `${head} · Not checked`;
    case "reopened":
      return `${head} · Draft kept`;
    case "error":
      return `${head} · ${v.error ?? "Couldn’t finish"} · ⌘J retry`;
    case "removed":
      return `${head} · Draft removed · ⌘⇧Z put it back`;
    default:
      return head;
  }
}

export function cents(usd: number): string {
  const c = usd * 100;
  return c < 0.1 ? "<0.1¢" : `${c < 10 ? c.toFixed(1) : Math.round(c)}¢`;
}

export type ChipPhase = "ghost" | "streaming" | "checking" | "checked" | "flags" | "unchecked" | "local" | "reopened" | "error" | "removed";

// ── DOM helpers (own text: everything before the signature and the quoted mail) ──

interface TextMap {
  text: string;
  nodes: { node: Text; start: number }[];
}

/** The own part's text, with block breaks as "\n", and where each text node starts in it. */
export function ownTextMap(root: HTMLElement): TextMap {
  const nodes: { node: Text; start: number }[] = [];
  let text = "";
  const walk = (n: Node) => {
    if (n.nodeType === 3) {
      nodes.push({ node: n as Text, start: text.length });
      text += (n as Text).data;
      return;
    }
    if (n.nodeType !== 1) return;
    const el = n as HTMLElement;
    if (el.matches(TAIL_SEL) || el.hasAttribute("data-pg-chip-ghost")) return;
    if (el.tagName === "BR") {
      text += "\n";
      return;
    }
    const block = /^(DIV|P|LI|BLOCKQUOTE|H[1-6])$/.test(el.tagName);
    if (block && text && !text.endsWith("\n")) text += "\n";
    for (const c of el.childNodes) walk(c);
    if (block && text && !text.endsWith("\n")) text += "\n";
  };
  for (const c of root.childNodes) walk(c);
  return { text, nodes };
}

/** A DOM range over own-text offsets [start, end). */
export function rangeAt(map: TextMap, start: number, end: number): Range | null {
  const at = (off: number, isEnd: boolean) => {
    for (const { node, start: s } of map.nodes) {
      const e = s + node.data.length;
      if (off >= s && (off < e || (isEnd && off === e))) return { node, offset: off - s };
    }
    return null;
  };
  const a = at(start, false);
  const b = at(end, true);
  if (!a || !b) return null;
  const r = document.createRange();
  r.setStart(a.node, a.offset);
  r.setEnd(b.node, b.offset);
  return r;
}

/** Own-text offset of a DOM position (the caret). */
function offsetOf(map: TextMap, node: Node, offset: number): number {
  for (const { node: n, start } of map.nodes) if (n === node) return start + offset;
  // An element position: the text before it.
  let best = 0;
  for (const { node: n, start } of map.nodes) {
    const pos = node.compareDocumentPosition(n);
    if (pos & Node.DOCUMENT_POSITION_PRECEDING || (node.childNodes[offset - 1] && node.childNodes[offset - 1].contains(n))) best = start + n.data.length;
  }
  return best;
}

type HighlightsApi = { highlights?: Map<string, unknown> };
declare const Highlight: { new (...ranges: Range[]): unknown } | undefined;

/** Paint (or clear) the dotted underlines. A no-op where Custom Highlights don't exist. */
function paint(ranges: { amber: Range[]; red: Range[] } | null): void {
  const css = (typeof CSS !== "undefined" ? CSS : undefined) as unknown as HighlightsApi | undefined;
  if (!css?.highlights || typeof Highlight === "undefined") return;
  if (!ranges) {
    css.highlights.delete("pg-chip-flag");
    css.highlights.delete("pg-chip-red");
    return;
  }
  css.highlights.set("pg-chip-flag", new Highlight(...ranges.amber));
  css.highlights.set("pg-chip-red", new Highlight(...ranges.red));
}

function caretToEnd(el: HTMLElement, region: HTMLElement | null): void {
  const target = region ?? el;
  const sel = window.getSelection();
  if (!sel) return;
  const r = document.createRange();
  r.selectNodeContents(target);
  r.collapse(false);
  // Inside the last line, not after the block.
  const last = target.lastElementChild;
  if (last && last.tagName === "DIV" && !last.hasAttribute("data-pg-chip-ghost")) {
    r.selectNodeContents(last);
    r.collapse(false);
  }
  sel.removeAllRanges();
  sel.addRange(r);
}

/** The blank or flag the chip draft selected last (⌘', or on landing). */
let spotRange: Range | null = null;
function selectSpot(r: Range): void {
  spotRange = r.cloneRange();
  const sel = window.getSelection();
  sel?.removeAllRanges();
  sel?.addRange(r);
}
/** True when `r` is that selection (the AI quick bar stays away from it). */
export function isChipSpot(r: Range): boolean {
  const s = spotRange;
  if (!s) return false;
  try {
    return r.compareBoundaryPoints(Range.START_TO_START, s) === 0 && r.compareBoundaryPoints(Range.END_TO_END, s) === 0;
  } catch {
    return false;
  }
}

// ── the composer hook ──

export interface ChipDraftDeps {
  editor: RefObject<EditorHandle | null>;
  /** Resolves to the composer draft's id (local, a few ms). */
  draftId: () => Promise<string>;
  recipients: () => { to: string[]; cc: string[] };
  fromName: () => string | undefined;
  /** The body changed: autosave it (marks the body edited). */
  onBodyChange: (html: string) => void;
}

/** What a send of a chip draft hands the send controller. */
export interface ChipSent {
  /** The `sent` feedback, run once the message leaves the undo window. */
  released?: () => void;
  /** The send was undone (or failed and reopened): the row is live again. */
  undone: () => void;
  /** The chip context for the composer the draft reopens in (status line, flags, two-step ⌘↵). */
  reopen?: ChipComposeInit;
}

export interface ChipDraftGuard {
  streaming(): boolean;
  /** Stop a stream and drop the ghost (the composer is closing). */
  stop(): void;
  /** ⌘↵ (or a Send later time, `later`): true = held back once (a blank or a red flag is left);
   *  the next one sends. */
  holdSend(later?: boolean): boolean;
  /** ⌘↵ handed the draft to the send queue ("You replied" at once; `scheduledFor`: Send later's
   *  time label, "Reply scheduled for …" instead). */
  sent(scheduledFor?: string | null): ChipSent | undefined;
  /** The composer closed: kept (Esc) / discarded / empty. */
  closed(how: "kept" | "unscheduled" | "discarded" | "empty", draftId: string | null): void;
}

export interface ChipDraftView {
  active: boolean;
  phase: ChipPhase;
  line: string;
  spots: number;
  /** "1 blank left · ⌘↵ again to send". */
  confirm: string | null;
  /** The selected flag's source and fix ("Thread says … · ⌥↵ use it"). */
  note: string | null;
  /** "Fixed 1 thing · ⌘Z undo". */
  fixed: string | null;
  newer: boolean;
  verify: AiVerify | null;
  model: string | null;
}

const IDLE: ChipDraftView = { active: false, phase: "removed", line: "", spots: 0, confirm: null, note: null, fixed: null, newer: false, verify: null, model: null };

interface Session {
  phase: ChipPhase;
  /** Whole-draft ⌘Z: the region it removed and the line put in its place (⌘⇧Z puts it back). */
  removed: { region: HTMLElement; blank: HTMLElement; phase: ChipPhase } | null;
  /** Send later held once: the line says "choose the time again". */
  armedLater: boolean;
  run: { cancel(): void } | null;
  requestId: string | null;
  verify: AiVerify | null;
  /** Edits that came while he had typed: shown as flags with their fix. */
  extra: AiFlag[];
  landed: boolean;
  touched: boolean;
  armed: boolean;
  selected: Spot | null;
  /** Before a silent fix / rewrite (⌘Z puts it back). */
  preFix: string | null;
  /** Fixes put in (silently or with ⌥↵): Insights counts those still in the sent text. */
  applied: AppliedFix[];
  fixed: number;
  inserted: string;
  error: string | null;
  model: string | null;
  greeting: string | null;
}

export function useChipDraft(init: ChipComposeInit | undefined, kind: string, threadId: string | undefined, deps: ChipDraftDeps, guard: MutableRefObject<ChipDraftGuard | null>): ChipDraftView {
  const active = !!init && !init.aiBar;
  const S = useRef<Session>({ removed: null, armedLater: false, phase: init?.reopened ? "reopened" : init?.body != null ? (init.source === "local" ? "local" : "checked") : "ghost", run: null, requestId: null, verify: init?.verify ?? null, extra: [], landed: false, touched: false, armed: false, selected: null, preFix: null, applied: [], fixed: 0, inserted: "", error: null, model: null, greeting: null });
  const [view, setView] = useState<ChipDraftView>(IDLE);
  const depsRef = useRef(deps);
  depsRef.current = deps;
  const spotsRef = useRef<Spot[]>([]);

  const el = () => deps.editor.current?.el() ?? null;
  const region = () => el()?.querySelector<HTMLElement>(REGION_SEL) ?? null;

  /** Recompute the spots, the underlines and the status line. */
  const refresh = () => {
    if (!active || !init) return;
    const s = S.current;
    const root = el();
    let spots: Spot[] = [];
    if (root && s.phase !== "removed" && s.phase !== "ghost" && s.phase !== "streaming") {
      const map = ownTextMap(root);
      spots = locateSpots(map.text, [...(s.verify?.flags ?? []), ...s.extra]);
      const amber: Range[] = [];
      const red: Range[] = [];
      for (const sp of spots) {
        const r = rangeAt(map, sp.start, sp.end);
        if (r) (sp.severity === "high" && sp.flag ? red : amber).push(r);
      }
      paint({ amber, red });
    } else paint(null);
    spotsRef.current = spots;
    if ((s.phase === "checked" || s.phase === "reopened") && spots.length) s.phase = "flags";
    if (s.phase === "flags" && !spots.length) s.phase = init.reopened && !s.verify ? "reopened" : s.verify?.state === "unchecked" ? "unchecked" : "checked";
    const blanks = blanksLeft(spots);
    if (!blanks) s.armed = false;
    const e = chipEntry(init.threadId);
    const sel = s.selected && spots.find((x) => x.start === s.selected!.start && x.text === s.selected!.text);
    const fixNote = sel?.flag && sel.flag.fix !== null ? `${sel.flag.note}${sel.flag.fix ? " · ⌥↵ use it" : " · ⌥↵ remove it"}` : sel?.flag ? sel.flag.note : null;
    setView({
      active: s.phase !== "removed" || s.removed !== null,
      phase: s.phase,
      line: statusText({ digit: init.digit, label: init.label, phase: s.phase, spots: spots.length, facts: s.verify?.factsChecked ?? 0, cost: s.verify?.costUsd ?? null, source: init.source, error: s.error, kept: !!init.reopened }),
      spots: spots.length,
      confirm: s.armed ? confirmText(spots, s.armedLater) : null,
      note: fixNote,
      fixed: s.preFix !== null && !s.touched ? `Fixed ${s.fixed} ${s.fixed === 1 ? "thing" : "things"} · ⌘Z undo` : null,
      newer: !!e.set && e.set.version === init.version ? !e.set.current : !!e.set && rowState(init.threadId, e) === "stale",
      verify: s.verify,
      model: s.model,
    });
  };
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  const save = () => {
    const root = el();
    if (root) depsRef.current.onBodyChange(cleanBody(root.innerHTML));
  };

  const land = (text: string) => {
    const s = S.current;
    const r = region();
    if (r) {
      r.innerHTML = textToParagraphs(text);
      r.classList.remove("pg-ai-region--live");
    }
    s.inserted = text;
    s.landed = true;
    s.touched = false;
    const root = el();
    if (root && document.activeElement === root) {
      const map = ownTextMap(root);
      const first = locateSpots(map.text, [])[0];
      const range = first ? rangeAt(map, first.start, first.end) : null;
      if (range) {
        selectSpot(range);
        s.selected = first;
      } else caretToEnd(root, r);
    }
    depsRef.current.editor.current?.refresh();
    save();
  };

  const stopStream = (keep: boolean) => {
    const s = S.current;
    if (s.phase !== "ghost" && s.phase !== "streaming") return;
    s.run?.cancel();
    s.run = null;
    const r = region();
    r?.querySelector("[data-pg-chip-ghost]")?.remove();
    r?.classList.remove("pg-ai-region--live");
    if (keep) {
      s.phase = "unchecked";
      s.landed = true;
      s.touched = true;
      s.inserted = r ? htmlToText(r.innerHTML) : "";
    }
  };

  const start = () => {
    if (!init) return;
    const s = S.current;
    void (async () => {
      const draftId = await depsRef.current.draftId().catch(() => "");
      if (S.current.phase !== "ghost") return; // typed over, or closed, meanwhile
      const rc = depsRef.current.recipients();
      const args: AiReplyDraftArgs = {
        accountId: init.accountId,
        threadId: init.threadId,
        version: init.version,
        chipId: init.chipId,
        draftId,
        fromName: depsRef.current.fromName(),
        answer: init.answer ?? null,
        ...(init.answers ? { answers: init.answers } : {}),
        ...(init.skipAsks ? { skipAsks: init.skipAsks } : {}),
        to: rc.to,
        cc: rc.cc,
      };
      s.run = aiBus.run(() => api.aiReplyDraft(args), {
        onStarted: (st) => {
          s.requestId = st.requestId;
          s.model = st.model;
          const g = (st as { greeting?: string | null }).greeting ?? null;
          if (g && !s.greeting && S.current.phase === "ghost") {
            s.greeting = g;
            const r = region();
            if (r) r.innerHTML = ghostHtml(g, init.gist);
          }
        },
        onChunk: (text) => {
          if (S.current.phase !== "ghost" && S.current.phase !== "streaming") return;
          s.phase = "streaming";
          const r = region();
          if (!r) return;
          r.innerHTML = textToParagraphs(text);
          const root = el();
          if (root && document.activeElement === root) caretToEnd(root, r);
          refreshRef.current();
        },
        onDone: (text) => {
          if (S.current.phase !== "ghost" && S.current.phase !== "streaming") return;
          s.run = null;
          s.phase = "checking";
          land(text);
          refreshRef.current();
        },
        onError: (err) => {
          s.run = null;
          if (S.current.phase !== "ghost" && S.current.phase !== "streaming") return;
          if (err.code === "stale") {
            // New mail since these chips: read the conversation's stored chips again.
            void api.aiThreadExtras(init.threadId).then((x) => seedChips(init.threadId, x.chips ?? null, 0), () => {});
          }
          // Nothing is lost: the greeting and the gist stay as text he can finish.
          const r = region();
          const g = r?.querySelector("[data-pg-chip-ghost]");
          if (g) g.outerHTML = `<div>${esc(init.gist)}</div>`;
          s.phase = "error";
          s.error = err.code === "stale" ? "New message since these suggestions" : (describeAiError(err.code, err.message)?.title ?? "Couldn’t finish");
          s.landed = true;
          s.touched = true;
          save();
          refreshRef.current();
        },
      });
    })();
  };

  // ── insert in the frame the composer opens in ──
  useLayoutEffect(() => {
    if (!active || !init) return;
    const ed = deps.editor.current;
    const root = ed?.el();
    if (!ed || !root) return;
    const s = S.current;
    if (init.reopened) {
      // A kept (or undone) draft: as he left it, with its blanks and flags back and the caret
      // on the first one. It is his text now: no silent fixes, no whole-draft ⌘Z.
      s.landed = true;
      s.touched = true;
      ed.focus();
      const map = ownTextMap(root);
      const first = locateSpots(map.text, s.verify?.flags ?? [])[0];
      const range = first ? rangeAt(map, first.start, first.end) : null;
      if (range && first) {
        selectSpot(range);
        s.selected = first;
      }
      refresh();
      return;
    }
    if (init.body !== null) {
      ed.setHtml(chipRegionHtml(textToParagraphs(init.body)));
      s.inserted = init.body;
      s.landed = true;
      ed.focus();
      const map = ownTextMap(root);
      const first = locateSpots(map.text, [])[0];
      const range = first ? rangeAt(map, first.start, first.end) : null;
      if (range) {
        selectSpot(range);
        s.selected = first;
      } else caretToEnd(root, region());
      save();
      refresh();
      benchAfterPaint("__pgChipPickPrepared", init.pickedAt);
    } else {
      ed.setHtml(chipRegionHtml(ghostHtml(null, init.gist), true));
      ed.focus();
      caretToEnd(root, region());
      // Marks the body edited, so the backend's draft (signature, quote) is appended after it.
      save();
      start();
      refresh();
      benchAfterPaint("__pgChipPickStream", init.pickedAt);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── one composer at a time; "R / ↵ with chips shown" is a signal too ──
  useEffect(() => {
    const done = markComposer(threadId ?? null, active && init ? init.chipId : null);
    if (!init && threadId && (kind === "reply" || kind === "replyAll")) {
      const e = chipEntry(threadId);
      const st = rowState(threadId, e);
      if (e.set && (st === "ready" || st === "lite" || st === "local" || st === "kept")) void api.aiReplyFeedback({ kind: "repliedPlain", accountId: e.set.accountId, threadId, version: e.set.version }).catch(() => {});
    }
    return done;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── verify events, the stale signal, body edits and the keys inside the body ──
  useEffect(() => {
    if (!active || !init) return;
    const un = api.onAiVerify((e: AiVerifyEvent) => {
      const s = S.current;
      if (!s.requestId || e.requestId !== s.requestId) return;
      if (s.phase === "removed" || s.phase === "error") return;
      const prev = s.verify;
      s.verify = s.touched && e.rewrite !== null ? verifyForTouched(prev, e.verify, htmlToText(region()?.innerHTML ?? "")) : e.verify;
      const r = region();
      if (!s.touched && r && (e.edits.length || e.rewrite !== null)) {
        // Applied only while the draft is as it landed: never moves text under his cursor.
        const before = r.innerHTML;
        const text = htmlToText(r.innerHTML);
        const next = e.rewrite ?? applyEditsText(text, e.edits).text;
        if (next !== text) {
          s.preFix = before;
          s.fixed += e.rewrite !== null ? 1 : applyEditsText(text, e.edits).applied.length;
          if (e.rewrite !== null) s.applied.push({ kind: "phrase", text, fix: next, rewrite: true });
          else for (const x of e.edits) s.applied.push({ kind: "contradicted", text: x.find, fix: x.replace });
          r.innerHTML = textToParagraphs(next);
          save();
        }
      } else if (e.edits.length) {
        s.extra = [...s.extra, ...e.edits.map((x, i): AiFlag => ({ id: `edit-${x.flagId}-${i}`, kind: "contradicted", severity: "high", text: x.find, start: 0, fix: x.replace, note: "Suggested fix", source: null }))];
      }
      if (e.stage === "final" || s.phase === "checking") s.phase = e.stage === "final" ? (e.verify.state === "unchecked" ? "unchecked" : "checked") : "checking";
      refreshRef.current();
    });
    const unStore = subscribe(() => refreshRef.current());
    return () => {
      void un.then((f) => f());
      unStore();
      paint(null);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!active || !init) return;
    const root = el();
    if (!root) return;
    const beforeInput = () => {
      const s = S.current;
      if (s.phase === "ghost" || s.phase === "streaming") {
        // Typing while it streams: the stream stops, his text stays, the rest is dropped.
        stopStream(true);
        refreshRef.current();
      }
    };
    let raf = 0;
    const onInput = () => {
      const s = S.current;
      // His first real input after a whole-draft ⌘Z: the removed draft is gone for good.
      if (s.removed) s.removed = null;
      if (s.landed) {
        s.touched = true;
        s.preFix = null;
        s.armed = false;
        s.selected = null;
      }
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => refreshRef.current());
    };
    const onKey = (e: KeyboardEvent) => {
      if (isImeKey(e)) return;
      const s = S.current;
      const chord = chordFromEvent(e);
      if (chord === "alt+enter" && s.selected) {
        // ⌥↵ on a selected flag: take its fix (never a newline).
        e.preventDefault();
        e.stopPropagation();
        applyFix();
        return;
      }
      if (chord === "mod+z" && !e.repeat) {
        if (s.preFix !== null && !s.touched) {
          const r = region();
          if (r) {
            e.preventDefault();
            e.stopPropagation();
            r.innerHTML = s.preFix;
            s.preFix = null;
            s.fixed = 0;
            save();
            refreshRef.current();
            return;
          }
        }
        if (s.landed && !s.touched && s.phase !== "removed") {
          const r = region();
          if (r) {
            // Right after it lands: one ⌘Z removes the whole draft (⌘⇧Z puts it back).
            e.preventDefault();
            e.stopPropagation();
            const blank = document.createElement("div");
            blank.appendChild(document.createElement("br"));
            r.replaceWith(blank);
            const sel = window.getSelection();
            const rg = document.createRange();
            rg.setStart(blank, 0);
            rg.collapse(true);
            sel?.removeAllRanges();
            sel?.addRange(rg);
            s.removed = { region: r, blank, phase: s.phase };
            s.phase = "removed";
            setDraftingChip(null);
            depsRef.current.editor.current?.refresh();
            save();
            refreshRef.current();
          }
        }
      }
      if (chord === "mod+shift+z" && !e.repeat && s.removed && s.removed.blank.isConnected) {
        e.preventDefault();
        e.stopPropagation();
        const { region: r, blank, phase } = s.removed;
        blank.replaceWith(r);
        s.removed = null;
        s.phase = phase;
        setDraftingChip(init!.chipId);
        caretToEnd(el()!, r);
        depsRef.current.editor.current?.refresh();
        save();
        refreshRef.current();
      }
    };
    const onSel = () => {
      const s = S.current;
      if (!s.selected) return;
      const sel = window.getSelection();
      if (!sel?.rangeCount || sel.toString() !== s.selected.text) {
        s.selected = null;
        refreshRef.current();
      }
    };
    root.addEventListener("beforeinput", beforeInput, true);
    root.addEventListener("input", onInput);
    root.addEventListener("keydown", onKey, true);
    document.addEventListener("selectionchange", onSel);
    return () => {
      cancelAnimationFrame(raf);
      root.removeEventListener("beforeinput", beforeInput, true);
      root.removeEventListener("input", onInput);
      root.removeEventListener("keydown", onKey, true);
      document.removeEventListener("selectionchange", onSel);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const applyFix = () => {
    const s = S.current;
    const sp = s.selected;
    if (!sp?.flag || sp.flag.fix === null) return;
    const sel = window.getSelection();
    if (!sel?.rangeCount || sel.toString() !== sp.text) return;
    if (sp.flag.fix) document.execCommand("insertText", false, sp.flag.fix);
    else document.execCommand("delete");
    s.applied.push({ kind: sp.flag.kind, text: sp.text, fix: sp.flag.fix });
    s.verify = s.verify ? { ...s.verify, flags: s.verify.flags.filter((f) => f !== sp.flag) } : s.verify;
    s.extra = s.extra.filter((f) => f !== sp.flag);
    s.selected = null;
    refreshRef.current();
  };

  /** ⌘': select the next blank or flag (wraps). */
  const nextFlag = () => {
    const root = el();
    const s = S.current;
    if (!root || !active) return false;
    const map = ownTextMap(root);
    const spots = locateSpots(map.text, [...(s.verify?.flags ?? []), ...s.extra]);
    if (!spots.length) return false;
    const sel = window.getSelection();
    const at = sel?.rangeCount && root.contains(sel.getRangeAt(0).startContainer) ? offsetOf(map, sel.getRangeAt(0).startContainer, sel.getRangeAt(0).startOffset) : 0;
    const cur = s.selected && spots.find((x) => x.start === s.selected!.start && x.text === s.selected!.text);
    const sp = nextSpot(spots, at, cur ?? null);
    const range = sp ? rangeAt(map, sp.start, sp.end) : null;
    if (!sp || !range) return false;
    root.focus({ preventScroll: true });
    selectSpot(range);
    s.selected = sp;
    (range.startContainer.parentElement as HTMLElement | null)?.scrollIntoView?.({ block: "nearest" });
    refreshRef.current();
    // Run from the composer's own key handler (not Keymap.handle): the event's time.
    const ev = (window as unknown as { event?: Event }).event;
    benchPush("__pgChipNextFlag", keymap.currentPressAt ?? (ev && ev.timeStamp > 0 ? Math.min(ev.timeStamp, performance.now()) : null));
    return true;
  };
  const hasSpots = view.spots > 0;
  useCommand("chips.nextFlag", nextFlag, active && hasSpots);

  guard.current = {
    streaming: () => active && (S.current.phase === "ghost" || S.current.phase === "streaming"),
    stop: () => stopStream(false),
    holdSend: (later = false) => {
      const s = S.current;
      if (!active || s.phase === "removed") return false;
      if (s.armed) return false;
      const root = el();
      if (!root) return false;
      const spots = locateSpots(ownTextMap(root).text, [...(s.verify?.flags ?? []), ...s.extra]);
      if (!blanksLeft(spots)) return false;
      s.armed = true;
      s.armedLater = later;
      refreshRef.current();
      return true;
    },
    sent: (scheduledFor = null) => {
      if (!threadId) return undefined;
      const tid = threadId;
      const e = chipEntry(tid);
      markReplied(tid, scheduledFor);
      const undone = () => clearReplied(tid);
      if (!active || !init) return { undone };
      const s = S.current;
      const root = el();
      const sentText = root ? ownTextMap(root).text.trim() : "";
      const event = { kind: "sent" as const, accountId: init.accountId, threadId: init.threadId, version: init.version, chipId: init.chipId, draftText: s.inserted, sentText, msPickToSend: Math.round(performance.now() - init.pickedAt) };
      const counted = chipCounts(s.inserted, sentText, s.applied, s.verify?.flags ?? []);
      if (e.set) keepDraft(tid, init.chipId, null);
      return {
        // Counted only once the send is final: an undone send reopens the draft and sends again.
        released: () => {
          void api.aiReplyFeedback(event).catch(() => {});
          // Insights (docs/insights.md §3 card 5): counted once the send is final.
          for (const [k, n] of Object.entries(counted)) if (n > 0) ledger.recordAuto(k as AutoKind, "compose", n);
        },
        undone,
        reopen: s.phase === "removed" ? undefined : { ...init, body: null, verify: s.verify, reopened: true },
      };
    },
    closed: (how, draftId) => {
      if (!active || !init) return;
      if (how === "kept" || how === "unscheduled") {
        if (S.current.phase === "removed" || !draftId) return;
        keepDraft(init.threadId, init.chipId, draftId);
        keptVerify.set(draftId, S.current.verify);
        void api.aiReplyKeep(init.threadId, init.version, init.chipId, draftId).catch(() => {});
      } else {
        keepDraft(init.threadId, init.chipId, null);
        void api.aiReplyKeep(init.threadId, init.version, init.chipId, null).catch(() => {});
        if (how === "discarded" && !S.current.touched) void api.aiReplyFeedback({ kind: "discarded", accountId: init.accountId, threadId: init.threadId, version: init.version, chipId: init.chipId }).catch(() => {});
      }
    },
  };

  return active ? view : IDLE;
}
