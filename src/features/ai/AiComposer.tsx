// The AI card in the composer (⌘J), AI bar v3 (docs/m1-design.md "AI bar").
//
// One card, one instruction field in every state. Every result is written in place in the
// body, inside the session's region (`data-pg-ai-region`, insert.ts): a draft at the caret, a
// rewrite over the selection, or the user's whole own text (never the signature or the quoted
// history). After a result the field takes the next instruction ("shorter", "mention Friday"):
// each round rewrites the region as it is now, hand edits included, and is one undo step.
//
//   scope on ⌘J   empty own text → draft (New email / Reply)
//                 a selection    → that selection, exactly (the user's range is never changed)
//                 otherwise      → Whole email (⌘I: Insert at cursor)
//   keys          ↵ write / rewrite / refine (empty field in a result: Keep) · ⇧↵ new line
//                 ⌘1–⌘4 Shorten, Lengthen, Fix grammar, Tone · Tab to the chips
//                 ⌘Z / ⇧⌘Z undo / redo a round · ⌘R retry · ⌥⌘Z discard all · ⌘↵ keep
//                 Esc: tone menu → stop → keep and close
// Bare digits and letters always type: nothing acts on a printable key while the field has
// focus. A floating quick bar under a selection in the body runs the same edits (⌘1–⌘4).

import { useEffect, useLayoutEffect, useRef, useState, type MutableRefObject, type RefObject } from "react";
import { createPortal } from "react-dom";
import { api, type AiEditOp } from "../../lib/api";
import { useCommand } from "../../app/keyboard";
import { showToast } from "../../app/toasts";
import type { EditorHandle } from "../composer/Editor";
import { describeAiError, type AiErrorView } from "./errors";
import { cleanBody, hasFormatting, htmlToText, planRegion, REGION_ATTR, renderGenerated, sameText, tailStart, withRegion, type RegionLook, type RegionMode, type RegionPlan } from "./insert";
import { CHIPS, CUSTOM_TONE, TONES, cardKey, cmdDigit, draftPlan, emailPlan, resultStatus, roundLabel, selectionPlan, streamStatus, toneKey, words, type Origin, type Phase } from "./bar";
import { accountEnabled, activeProvider, jobModel } from "./settingsForm";
import { aiBus, useAiStatus } from "./store";
import type { AiRun } from "./stream";
import { AiErrorCard, IconQuill } from "./ui";
import { hasStyleProfile, migrateVoicePref, StyleLine } from "./style";
import { setSetting, useSettings } from "../settings/store";
import "./ai.css";

declare global {
  interface Window {
    /** Dev-only bench hooks (bench/ui/run.mjs): ms per AI bar step. */
    __pgAiOpen?: number[];
    __pgAiStreamStart?: number[];
    __pgAiAction?: number[];
    __pgAiChunk?: number[];
    __pgAiQuick?: number[];
  }
}

interface Props {
  editor: RefObject<EditorHandle | null>;
  accountId: string | undefined;
  fromName: string | undefined;
  threadId: string | undefined;
  draftId: () => string | undefined;
  /** AI-6: the draft's To/Cc addresses (examples sent to them are preferred). */
  recipients?: () => string[];
  isReply: boolean;
  /** The body changed (autosave). */
  onBodyChange: (html: string) => void;
  /** Filled in for the composer: Send is refused while a round streams, and close stops it
   *  first (the region goes back), so a half-written text and its live markup never reach the
   *  draft or the wire. Esc in the body goes to the card first. */
  guard?: MutableRefObject<AiComposerGuard | null>;
}

export interface AiComposerGuard {
  streaming(): boolean;
  /** Cancel a running round and put the region back as it was before it started. */
  stop(): void;
  /** Esc from the body: the card takes it (keep and close, or stop) while it is open. */
  escape(): boolean;
}

/** The instruction box grows with what you type up to this many lines, then scrolls. */
export const PROMPT_MAX_LINES = 6;

/** Fit a textarea to its text: one line empty, up to `maxLines`, then it scrolls. The cap is
 *  also bounded by the CSS max-height and `capPx` (the room the composer has left), and is
 *  rounded down to whole lines so a line is never shaved; it never goes below one line. */
export function fitTextarea(el: HTMLTextAreaElement, maxLines = PROMPT_MAX_LINES, capPx = Infinity): void {
  const cs = getComputedStyle(el);
  const line = parseFloat(cs.lineHeight) || 20;
  const pad = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
  const cssMax = parseFloat(cs.maxHeight); // "none" → NaN
  const limit = Math.min(line * maxLines + pad, Number.isFinite(cssMax) ? cssMax : Infinity, capPx);
  const max = Math.round(pad + line * Math.max(1, Math.floor((limit - pad + 0.5) / line)));
  el.style.height = "auto";
  const h = el.scrollHeight;
  el.style.height = `${Math.min(h, max)}px`;
  el.style.overflowY = h > max ? "auto" : "hidden";
  // Typing at the end of a box that scrolls (or just got shorter): keep the caret's line in view.
  if (h > max && el.selectionEnd === el.value.length) el.scrollTop = h;
}

/** Fit the instruction box, then, if that leaves the body less than its minimum (the editor's
 *  toolbar plus `.ed-wrap`'s min-height; a short window, a long Cc opened) or pushes the
 *  composer past its height, give the shortfall back out of the box so the body and Send stay
 *  in view. */
export function fitPrompt(el: HTMLTextAreaElement): void {
  fitTextarea(el);
  const c = el.closest<HTMLElement>(".composer");
  if (!c) return;
  const ed = c.querySelector<HTMLElement>(":scope > .ed");
  const over = Math.max(c.scrollHeight - c.clientHeight, ed ? ed.scrollHeight - ed.clientHeight : 0);
  if (over > 0) fitTextarea(el, PROMPT_MAX_LINES, el.offsetHeight - over);
}

// ── the body: where the user's own text ends ──────────────────────────────────────────────

const SIG_SEL = "[data-peregrine-signature]";
const QUOTE_SEL = '[data-peregrine-quote], .gmail_quote, #divRplyFwdMsg, .moz-cite-prefix, blockquote[type="cite"]';

/** The first element in document order matching `sel` (top-level tail blocks come first). */
function firstOf(root: HTMLElement, sel: string): Element | null {
  let best: Element | null = null;
  for (const el of root.querySelectorAll(sel)) {
    if (!best || best.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_PRECEDING) best = el;
    if (el.parentElement === root) break;
  }
  return best;
}

/** Is the point (node, offset) inside `el` or after it? */
function atOrAfter(el: Element, node: Node, offset: number): boolean {
  if (el.contains(node)) return true;
  const r = document.createRange();
  r.setStartBefore(el);
  return r.comparePoint(node, offset) >= 0;
}

interface Tails {
  sig: Element | null;
  quote: Element | null;
  /** Whichever of the two comes first: where the user's own text ends. */
  first: Element | null;
}
function tails(root: HTMLElement): Tails {
  const sig = root.querySelector(SIG_SEL);
  const quote = firstOf(root, QUOTE_SEL);
  const first = sig && quote ? (sig.compareDocumentPosition(quote) & Node.DOCUMENT_POSITION_FOLLOWING ? sig : quote) : (sig ?? quote);
  return { sig, quote, first };
}

/** The user's own text (before the signature / quote) as plain text, without layout. */
function ownText(root: HTMLElement, t: Tails): string {
  const r = document.createRange();
  r.selectNodeContents(root);
  if (t.first) r.setEndBefore(t.first);
  return r.toString();
}

type Clamp = { range: Range } | { quoted: true } | null;

/** The selection as the region: inside the user's own text, or inside the signature (asked
 *  for). One reaching into the signature or the quote is cut there; one wholly in the quote is
 *  refused. Nothing in the document changes. */
function clampSelection(root: HTMLElement, range: Range, t: Tails): Clamp {
  if (t.quote && atOrAfter(t.quote, range.startContainer, range.startOffset)) return { quoted: true };
  const r = range.cloneRange();
  const inSig = !!t.sig && atOrAfter(t.sig, r.startContainer, r.startOffset);
  const limit = inSig ? t.quote : t.first;
  if (limit && atOrAfter(limit, r.endContainer, r.endOffset)) r.setEndBefore(limit);
  if (!root.contains(r.commonAncestorContainer) || !r.toString().trim()) return null;
  return { range: r };
}

function rangeHtml(r: Range): string {
  const d = document.createElement("div");
  d.appendChild(r.cloneContents());
  return d.innerHTML;
}

/** The current selection in the editor body, if any (and not collapsed). */
function bodySelection(root: HTMLElement): Range | null {
  const s = window.getSelection();
  if (!s || !s.rangeCount) return null;
  const r = s.getRangeAt(0);
  if (r.collapsed || !root.contains(r.commonAncestorContainer) || !r.toString().trim()) return null;
  return r;
}

function caretIn(root: HTMLElement): Range | null {
  const s = window.getSelection();
  if (!s || !s.rangeCount) return null;
  const r = s.getRangeAt(0);
  return root.contains(r.startContainer) ? r.cloneRange() : null;
}

/** Insert zero-width markers at the range ends (the body is rewritten right after). */
function markRange(r: Range, both: boolean): void {
  const mk = (n: "a" | "b") => {
    const el = document.createElement("span");
    el.setAttribute("data-pg-ai-mark", n);
    return el;
  };
  if (both) {
    const end = r.cloneRange();
    end.collapse(false);
    end.insertNode(mk("b"));
  }
  const start = r.cloneRange();
  start.collapse(true);
  start.insertNode(mk("a"));
}

// The CSS Custom Highlight API shows the selection the card works on while focus is in the
// field, without touching the document (and without changing the user's selection).
type HighlightCtor = new (...r: Range[]) => unknown;
const highlights = (): { set(k: string, v: unknown): void; delete(k: string): void } | null =>
  (typeof CSS !== "undefined" && (CSS as unknown as { highlights?: { set(k: string, v: unknown): void; delete(k: string): void } }).highlights) || null;
function showHighlight(r: Range | null): void {
  const h = highlights();
  const H = (globalThis as unknown as { Highlight?: HighlightCtor }).Highlight;
  if (!h || !H) return;
  if (r) h.set("pg-ai-scope", new H(r));
  else h.delete("pg-ai-scope");
}

const after = (fn: () => void) =>
  requestAnimationFrame(() => {
    const ch = new MessageChannel();
    ch.port1.onmessage = fn;
    ch.port2.postMessage(0);
  });
function benchMark(name: "__pgAiOpen" | "__pgAiStreamStart" | "__pgAiQuick", t0: number): void {
  if (!import.meta.env.DEV) return;
  after(() => {
    const arr = (window[name] ??= []);
    arr.push(performance.now() - t0);
    if (arr.length > 500) arr.shift();
  });
}
function benchSync(name: "__pgAiAction" | "__pgAiChunk", t0: number): void {
  if (!import.meta.env.DEV) return;
  const arr = (window[name] ??= []);
  arr.push(performance.now() - t0);
  if (arr.length > 500) arr.shift();
}
const eventTime = () => {
  const e = (typeof window !== "undefined" ? (window as unknown as { event?: Event }).event : undefined);
  return e && e.timeStamp > 0 && performance.now() - e.timeStamp < 1000 ? e.timeStamp : performance.now();
};

// ── session ──────────────────────────────────────────────────────────────────────────────

interface Spec {
  instruction?: string | null;
  op?: AiEditOp | null;
  tone?: string | null;
}

interface Round {
  spec: Spec;
  label: string;
  /** The region's HTML before and after this round (wrappers excluded). */
  before: string;
  after: string;
  textBefore: string;
  textAfter: string;
}

interface Session {
  sid: string;
  origin: Origin;
  mode: RegionMode;
  rounds: Round[];
  /** One redo slot: the round undone and the region's HTML at that moment (hand edits kept). */
  redo: { round: Round; html: string } | null;
  firstInstruction: string;
}

/** What ⌘J decided (before any round). */
type Scope =
  | { kind: "draft"; caret: Range | null }
  | { kind: "selection"; range: Range; user: Range; words: number; formatted: boolean }
  | { kind: "email"; caret: Range | null; words: number; insert: boolean; formatted: boolean }
  | { kind: "quoted" };

let sidSeq = 0;
const newSid = () => `ai${Date.now().toString(36)}${(++sidSeq).toString(36)}`;

interface QuickPos {
  x: number;
  y: number;
  above: boolean;
}

export function AiComposer({ editor, accountId, fromName, threadId, draftId, recipients, isReply, onBodyChange, guard }: Props) {
  const status = useAiStatus();
  const hasProfile = hasStyleProfile(status, accountId);
  const usable = accountEnabled(status, accountId);
  const voice = useSettings().values["ai.useWritingStyle"];
  useEffect(() => {
    migrateVoicePref((on) => setSetting("ai.useWritingStyle", on));
  }, []);

  const [phase, setPhase] = useState<Phase>("closed");
  const [instruction, setInstruction] = useState("");
  const [err, setErr] = useState<AiErrorView | null>(null);
  const [streamText, setStreamText] = useState("");
  const [slow, setSlow] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [toneOpen, setToneOpen] = useState(false);
  const [toneIdx, setToneIdx] = useState(0);
  const [chipIdx, setChipIdx] = useState(0);
  const [, setTick] = useState(0);
  const rerender = () => setTick((n) => n + 1);
  const [quick, setQuick] = useState<QuickPos | null>(null);

  const scope = useRef<Scope | null>(null);
  const session = useRef<Session | null>(null);
  const run = useRef<AiRun | null>(null);
  const roundCtx = useRef<{ spec: Spec; before: string; textIn: string; prev: Phase; wrap: HTMLElement | null; mode: RegionMode } | null>(null);
  const kept = useRef<{ before: string; after: string } | null>(null);
  const retryRef = useRef<() => void>(() => {});
  const cardRef = useRef<HTMLDivElement>(null);
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const quickRef = useRef<HTMLDivElement>(null);
  const raf = useRef(0);
  const slowTimer = useRef(0);
  const phaseRef = useRef(phase);
  phaseRef.current = phase;

  const ed = () => editor.current;
  const root = () => ed()?.el() ?? null;
  const sess = () => session.current;
  const origin: Origin = sess()?.origin ?? (scope.current?.kind === "selection" || scope.current?.kind === "quoted" ? "selection" : scope.current?.kind === "email" && !scope.current.insert ? "email" : "draft");

  const commitBody = () => {
    const e = ed();
    if (e) onBodyChange(cleanBody(e.getHtml()));
  };

  // ── guards for the composer ──
  const stopRef = useRef<() => void>(() => {});
  const escRef = useRef<() => boolean>(() => false);
  useEffect(() => {
    if (!guard) return;
    guard.current = { streaming: () => phaseRef.current === "streaming", stop: () => stopRef.current(), escape: () => escRef.current() };
    return () => {
      guard.current = null;
    };
  }, [guard]);

  // While a round streams the body is locked: a key typed there would be overwritten.
  useEffect(() => {
    const el = root();
    if (!el || phase !== "streaming") return;
    const prev = el.getAttribute("contenteditable");
    el.setAttribute("contenteditable", "false");
    el.setAttribute("aria-busy", "true");
    return () => {
      if (prev === null) el.removeAttribute("contenteditable");
      else el.setAttribute("contenteditable", prev);
      el.removeAttribute("aria-busy");
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase]);

  useEffect(
    () => () => {
      run.current?.cancel();
      cancelAnimationFrame(raf.current);
      clearTimeout(slowTimer.current);
      showHighlight(null);
    },
    [],
  );

  // ── region helpers ──
  const plan = (): RegionPlan | null => {
    const s = sess();
    const e = ed();
    return s && e ? planRegion(e.getHtml(), s.sid) : null;
  };
  /** Rewrite the body with the region holding `inner` (look null: unwrapped). */
  const setRegion = (p: RegionPlan, inner: string, look: RegionLook | null) => {
    const s = sess()!;
    ed()?.setHtml(withRegion(p, s.sid, inner, look));
  };
  const wrappers = (): HTMLElement[] => {
    const s = sess();
    const el = root();
    return s && el ? [...el.querySelectorAll<HTMLElement>(`[${REGION_ATTR}="${s.sid}"]`)] : [];
  };
  /** Take the wrappers out in place (the text, the caret and native undo stay). Returns a
   *  range at the end of the region. */
  const unwrapDom = (): Range | null => {
    const ws = wrappers();
    if (!ws.length) return null;
    const last = ws[ws.length - 1];
    const r = document.createRange();
    r.selectNodeContents(last);
    r.collapse(false);
    const tailNode = last.lastChild;
    for (const w of ws) w.replaceWith(...w.childNodes);
    if (tailNode && tailNode.isConnected) {
      // After a block wrapper's last paragraph: put the caret at that paragraph's end.
      const end = tailNode.nodeType === Node.ELEMENT_NODE && /^(P|DIV|LI)$/.test((tailNode as Element).tagName) ? tailNode : null;
      if (end) {
        r.selectNodeContents(end);
        r.collapse(false);
        const br = (end as Element).lastChild;
        if (br && br.nodeName === "BR") r.setEndBefore(br), r.collapse(false);
      } else {
        r.setStartAfter(tailNode);
        r.collapse(true);
      }
    }
    return r;
  };

  // ── open / close ──
  const resetCard = () => {
    setErr(null);
    setNotice(null);
    setStreamText("");
    setToneOpen(false);
    setChipIdx(0);
  };

  /** Decide the scope from the live DOM (no backend call) and open in `prompt`. */
  const openFresh = (t0 = performance.now()): boolean => {
    const el = root();
    if (!el) return false;
    resetCard();
    session.current = null;
    retryRef.current = () => {};
    const t = tails(el);
    const r = bodySelection(el);
    let sc: Scope;
    const c = r ? clampSelection(el, r, t) : null;
    if (c && "quoted" in c) sc = { kind: "quoted" };
    else if (c) {
      const html = rangeHtml(c.range);
      sc = { kind: "selection", range: c.range, user: r!.cloneRange(), words: words(htmlToText(html)), formatted: hasFormatting(html) };
    } else {
      const own = ownText(el, t);
      const caret = caretIn(el);
      if (!own.trim() && !(t.first ? false : el.querySelector("img"))) sc = { kind: "draft", caret };
      else {
        const ownHtml = (() => {
          const rr = document.createRange();
          rr.selectNodeContents(el);
          if (t.first) rr.setEndBefore(t.first);
          return rangeHtml(rr);
        })();
        sc = { kind: "email", caret, words: words(htmlToText(ownHtml)), insert: false, formatted: hasFormatting(ownHtml) };
      }
    }
    scope.current = sc;
    showHighlight(sc.kind === "selection" ? sc.range : null);
    if (sc.kind === "quoted") {
      setErr({ title: "Quoted text can’t be edited", detail: "Select part of your own text.", next: null });
      setPhase("error");
      benchMark("__pgAiOpen", t0);
      return true;
    }
    // Setup problems show at once, from the local status: the job's own model, else the default.
    const job = sc.kind === "draft" ? "draft" : "edit";
    if (!jobModel(status ?? null, activeProvider(status), job)) {
      setErr(describeAiError("no-model", ""));
      setPhase("error");
      benchMark("__pgAiOpen", t0);
      return true;
    }
    setPhase("prompt");
    benchMark("__pgAiOpen", t0);
    return true;
  };

  /** Close the card. With a session that has rounds, its text is kept. */
  const close = (focusEditor = true) => {
    const t0 = performance.now();
    run.current?.cancel();
    run.current = null;
    cancelAnimationFrame(raf.current);
    clearTimeout(slowTimer.current);
    showHighlight(null);
    const s = sess();
    const sc = scope.current;
    let caret: Range | null = null;
    if (s) {
      caret = unwrapDom();
      commitBody();
    }
    session.current = null;
    scope.current = null;
    setPhase("closed");
    resetCard();
    const e = ed();
    if (focusEditor && e) {
      e.focus();
      const sel = window.getSelection();
      // The user's own selection comes back exactly as it was.
      const back = !s && sc?.kind === "selection" ? sc.user : caret;
      if (back && sel) {
        try {
          sel.removeAllRanges();
          sel.addRange(back);
        } catch {
          /* detached */
        }
      }
    }
    benchSync("__pgAiAction", t0);
  };

  /** Keep the result: wrappers out, caret at the end of the region, focus in the body. */
  const keep = () => {
    const t0 = performance.now();
    const s = sess();
    const p = plan();
    if (s && p && s.rounds.length) {
      const top = s.rounds[s.rounds.length - 1];
      kept.current = { before: withRegion(p, s.sid, top.before, null), after: cleanBody(withRegion(p, s.sid, p.inner, null)) };
      showToast({ key: "ai-undo", text: "Kept AI text", keys: ["⌘", "Z"], keysLabel: "to undo", ttl: 4000 });
    }
    close(true);
    benchSync("__pgAiAction", t0);
  };

  const open = (): boolean => {
    if (!usable) return false;
    const t0 = eventTime();
    const ph = phaseRef.current;
    if (ph === "streaming") return true;
    if (ph === "closed") return openFresh(t0);
    const el = root();
    const inCard = cardRef.current?.contains(document.activeElement);
    if (inCard) {
      if (ph === "result") keep();
      else close();
      return true;
    }
    // Focus is in the body (or the headers).
    const r = el ? bodySelection(el) : null;
    const inRegion = r && wrappers().some((w) => w.contains(r.commonAncestorContainer));
    if (ph === "result" && !(r && !inRegion)) {
      fieldRef.current?.focus();
      return true;
    }
    // A new selection (or the card was left open): keep what there is and start over on it.
    if (ph === "result") {
      const s = sess()!;
      const p = plan();
      if (p && s.rounds.length) kept.current = { before: withRegion(p, s.sid, s.rounds[s.rounds.length - 1].before, null), after: cleanBody(withRegion(p, s.sid, p.inner, null)) };
      for (const w of wrappers()) w.replaceWith(...w.childNodes);
      commitBody();
      session.current = null;
    } else if (sess()) {
      for (const w of wrappers()) w.replaceWith(...w.childNodes);
      session.current = null;
    }
    return openFresh(t0);
  };
  useCommand("ai.compose", open, usable);

  // ── rounds ──
  const fail = (er: { code: string; message: string }) => {
    cancelAnimationFrame(raf.current);
    clearTimeout(slowTimer.current);
    run.current = null;
    const ctx = roundCtx.current;
    restoreRound();
    const v = describeAiError(er.code, er.message);
    if (!v) {
      setPhase(ctx?.prev === "result" ? "result" : "prompt");
      return;
    }
    if (er.code === "no-change") {
      setErr({ title: er.message || "Couldn’t change this further", detail: "Nothing was changed. Try another instruction.", next: null });
    } else setErr(v);
    setPhase("error");
  };

  /** Put the region back as it was when the round started. */
  const restoreRound = () => {
    const ctx = roundCtx.current;
    const s = sess();
    const p = plan();
    if (!ctx || !s || !p) return;
    setRegion(p, ctx.before, s.rounds.length ? "result" : "pending");
    roundCtx.current = null;
  };

  /** Start a round: create the session's region if there is none, lock the body, stream. */
  const startRound = (spec: Spec) => {
    const t0 = eventTime();
    const e = ed();
    const el = root();
    if (!e || !el || !accountId) return;
    const prev = phaseRef.current === "result" ? "result" : "prompt";
    let s = sess();
    let p: RegionPlan | null;
    if (s) {
      p = plan();
      if (!p) {
        // The region is gone (deleted by hand): the session ends; ⌘J's scope again.
        session.current = null;
        openFresh();
        return;
      }
    } else {
      const sc = scope.current;
      if (!sc || sc.kind === "quoted") return;
      let o: Origin;
      if (sc.kind === "selection") {
        markRange(sc.range, true);
        p = selectionPlan(e.getHtml());
        o = "selection";
      } else if (sc.kind === "email" && !sc.insert) {
        p = emailPlan(e.getHtml());
        o = "email";
      } else {
        const caret = sc.caret && sc.caret.startContainer.isConnected && el.contains(sc.caret.startContainer) ? sc.caret : null;
        if (caret && (!tails(el).first || !atOrAfter(tails(el).first!, caret.startContainer, caret.startOffset))) markRange(caret, false);
        p = draftPlan(e.getHtml());
        o = "draft";
      }
      if (!p) return;
      s = { sid: newSid(), origin: o, mode: p.mode, rounds: [], redo: null, firstInstruction: spec.instruction ?? "" };
      session.current = s;
      showHighlight(null);
    }
    const textIn = htmlToText(p.inner).trim();
    // The region keeps its text (quietly) until the first words arrive.
    e.setHtml(withRegion(p, s.sid, p.inner, "live"));
    const wrap = el.querySelector<HTMLElement>(`[${REGION_ATTR}="${s.sid}"]`);
    if (textIn) wrap?.classList.add("pg-ai-region--dim");
    wrap?.scrollIntoView?.({ block: "nearest" });
    roundCtx.current = { spec, before: p.inner, textIn, prev, wrap, mode: p.mode };
    retryRef.current = () => startRound(spec);
    resetCard();
    setRetrying(false);
    setSlow(false);
    clearTimeout(slowTimer.current);
    slowTimer.current = window.setTimeout(() => setSlow(true), 8000);
    phaseRef.current = "streaming";
    setPhase("streaming");
    benchMark("__pgAiStreamStart", t0);
    const sx = s;
    const history = sx.rounds.map((r) => r.label).filter(Boolean);
    const ownAfter = (h: string) => h.slice(0, tailStart(h));
    const firstDraft = sx.origin === "draft" && !sx.rounds.length && !textIn && !!spec.instruction?.trim();
    const common = { threadId: threadId ?? null, draftId: draftId() ?? null, fromName: fromName ?? null, recipients: recipients?.() ?? [] };
    run.current = aiBus.run(
      () =>
        firstDraft
          ? api.aiDraft({ accountId, instruction: spec.instruction!.trim(), useVoiceSamples: voice, ...common })
          : api.aiRewrite({
              accountId,
              origin: sx.origin,
              text: textIn,
              instruction: spec.instruction?.trim() || null,
              op: spec.op ?? null,
              tone: spec.tone ?? null,
              history,
              contextBefore: sx.origin === "selection" ? htmlToText(p!.before) : null,
              contextAfter: sx.origin === "selection" ? htmlToText(ownAfter(p!.after)) : null,
              useVoiceSamples: sx.origin === "draft" && voice,
              ...common,
            }),
      {
        onChunk: (t) => {
          setStreamText(t);
          cancelAnimationFrame(raf.current);
          raf.current = requestAnimationFrame(() => {
            const c0 = performance.now();
            const w = roundCtx.current?.wrap;
            if (!w) return;
            w.innerHTML = renderGenerated(p!.mode, t);
            if (w.classList.contains("pg-ai-region--dim")) w.classList.remove("pg-ai-region--dim");
            ed()?.refresh();
            benchSync("__pgAiChunk", c0);
          });
        },
        onReset: () => {
          setRetrying(true);
          setStreamText("");
        },
        onDone: (t) => finish(t),
        onError: (er) => fail(er),
      },
    );
  };

  const finish = (raw: string) => {
    cancelAnimationFrame(raf.current);
    clearTimeout(slowTimer.current);
    run.current = null;
    const ctx = roundCtx.current;
    const s = sess();
    const e = ed();
    if (!ctx || !s || !e) return;
    const out = raw.replace(/^\s*\n/, "").replace(/\s+$/, "");
    if (!out.trim() || (ctx.textIn && sameText(ctx.textIn, out))) {
      restoreRound();
      setNotice("No changes. Try a more specific instruction.");
      setInstruction(ctx.spec.instruction ?? "");
      setPhase(ctx.prev);
      return;
    }
    const w = ctx.wrap;
    if (w && w.isConnected) {
      w.innerHTML = renderGenerated(ctx.mode, out);
      w.className = "pg-ai-region";
    } else {
      const p = plan();
      if (p) setRegion(p, renderGenerated(ctx.mode, out), "result");
    }
    e.refresh();
    const after = plan()?.inner ?? renderGenerated(ctx.mode, out);
    s.rounds.push({ spec: ctx.spec, label: roundLabel(ctx.spec), before: ctx.before, after, textBefore: ctx.textIn, textAfter: out });
    s.redo = null;
    if (s.rounds.length === 1) s.firstInstruction = ctx.spec.instruction ?? "";
    roundCtx.current = null;
    commitBody();
    setStreamText(out);
    setInstruction("");
    setPhase("result");
  };

  /** Esc while streaming: the region goes back, the instruction back in the field. */
  const cancelRound = () => {
    const ctx = roundCtx.current;
    const r = run.current;
    run.current = null;
    r?.cancel();
    cancelAnimationFrame(raf.current);
    clearTimeout(slowTimer.current);
    restoreRound();
    setStreamText("");
    if (ctx?.spec.instruction) setInstruction(ctx.spec.instruction);
    const next = ctx?.prev ?? "prompt";
    phaseRef.current = next;
    setPhase(next);
  };
  stopRef.current = () => {
    if (phaseRef.current === "streaming") cancelRound();
  };
  escRef.current = () => {
    const ph = phaseRef.current;
    if (ph === "closed") return false;
    if (ph === "streaming") cancelRound();
    else if (ph === "result") keep();
    else close();
    return true;
  };

  const undo = (): boolean => {
    const t0 = performance.now();
    const s = sess();
    const p = plan();
    if (!s || !p || !s.rounds.length) return false;
    const top = s.rounds.pop()!;
    s.redo = { round: top, html: p.inner };
    if (s.rounds.length) {
      setRegion(p, top.before, "result");
      setPhase("result");
    } else {
      // Back to before round 1: the original text (formatting included), in the prompt with
      // the first instruction again. The region stays as the scope until the card closes.
      setRegion(p, top.before, "pending");
      setInstruction(s.firstInstruction);
      setPhase("prompt");
    }
    commitBody();
    setNotice(null);
    rerender();
    benchSync("__pgAiAction", t0);
    return true;
  };

  const redo = (): boolean => {
    const t0 = performance.now();
    const s = sess();
    const p = plan();
    if (!s?.redo || !p) return false;
    s.rounds.push(s.redo.round);
    setRegion(p, s.redo.html, "result");
    s.redo = null;
    commitBody();
    setPhase("result");
    rerender();
    benchSync("__pgAiAction", t0);
    return true;
  };

  const discardAll = () => {
    const t0 = performance.now();
    const s = sess();
    const p = plan();
    if (!s || !p || !s.rounds.length) return;
    setRegion(p, s.rounds[0].before, null);
    session.current = null;
    scope.current = null;
    commitBody();
    setPhase("closed");
    resetCard();
    ed()?.focus();
    showToast({ key: "ai-undo", text: "AI changes discarded", ttl: 3000 });
    benchSync("__pgAiAction", t0);
  };

  /** ⌘R: run the top round again on the same input; it replaces that round (no new step). */
  const retryRound = () => {
    const s = sess();
    const p = plan();
    if (!s || !p || !s.rounds.length) return;
    const top = s.rounds.pop()!;
    setRegion(p, top.before, s.rounds.length ? "result" : "pending");
    startRound(top.spec);
  };

  // ⌘Z in the body undoes the last round while the region is exactly what it left; after Keep,
  // while the body is exactly what was kept. Otherwise it is the editor's own undo.
  // With a selection and the card closed, ⌘1–⌘4 run the quick edits; Esc hides the quick bar.
  useEffect(() => {
    const el = root();
    if (!el) return;
    const onKey = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "z") {
        const s = sess();
        const p = plan();
        if (s && p && s.rounds.length && p.inner === s.rounds[s.rounds.length - 1].after && phaseRef.current === "result") {
          e.preventDefault();
          e.stopPropagation();
          undo();
          return;
        }
        const k = kept.current;
        const ed0 = ed();
        if (k && ed0) {
          if (cleanBody(ed0.getHtml()) === k.after) {
            e.preventDefault();
            e.stopPropagation();
            ed0.setHtml(k.before);
            kept.current = null;
            onBodyChange(cleanBody(k.before));
            showToast({ key: "ai-undo", text: "AI text undone", ttl: 2000 });
            return;
          }
          kept.current = null;
        }
        return;
      }
      const d = cmdDigit(e);
      if (d !== null && d < CHIPS.length && quickVisible.current) {
        e.preventDefault();
        e.stopPropagation();
        if (!e.repeat) quickAct(CHIPS[d].op);
        return;
      }
      if (e.key === "Escape" && quickVisible.current) {
        e.preventDefault();
        e.stopPropagation();
        quickHide.current = true;
        setQuick(null);
      }
    };
    el.addEventListener("keydown", onKey, true);
    return () => el.removeEventListener("keydown", onKey, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor.current]);

  // ── the floating quick bar under a selection in the body ──
  const quickVisible = useRef(false);
  const quickHide = useRef(false);
  const quickRange = useRef<Range | null>(null);
  const dragging = useRef(false);
  const quickT0 = useRef(0);
  const placeQuick = (ev?: Event) => {
    const el = root();
    const ph = phaseRef.current;
    const r = el && !dragging.current && document.activeElement === el && (ph === "closed" || ph === "result") ? bodySelection(el) : null;
    const t = r && el ? tails(el) : null;
    const startsInTail = !!(r && t?.first && atOrAfter(t.first, r.startContainer, r.startOffset));
    const inRegion = !!(r && wrappers().some((w) => w.contains(r.commonAncestorContainer)));
    if (!r || startsInTail || inRegion) {
      quickHide.current = false;
      quickRange.current = null;
      if (quickVisible.current) {
        quickVisible.current = false;
        setQuick(null);
      }
      return;
    }
    if (quickHide.current && quickRange.current && r.compareBoundaryPoints(Range.START_TO_START, quickRange.current) === 0 && r.compareBoundaryPoints(Range.END_TO_END, quickRange.current) === 0) return;
    quickHide.current = false;
    quickRange.current = r.cloneRange();
    const rect = r.getBoundingClientRect();
    const host = el!.closest(".composer")?.getBoundingClientRect();
    const below = rect.bottom + 6;
    const above = below + 40 > Math.min(window.innerHeight, host?.bottom ?? window.innerHeight);
    quickT0.current = ev?.timeStamp && performance.now() - ev.timeStamp < 1000 ? ev.timeStamp : performance.now();
    quickVisible.current = true;
    setQuick({ x: rect.left + rect.width / 2, y: above ? rect.top - 6 : below, above });
  };
  useEffect(() => {
    const el = root();
    if (!el || !usable) return;
    const onSel = (e: Event) => placeQuick(e);
    const down = () => {
      dragging.current = true;
      if (quickVisible.current) {
        quickVisible.current = false;
        setQuick(null);
      }
    };
    const up = (e: Event) => {
      if (!dragging.current) return;
      dragging.current = false;
      setTimeout(() => placeQuick(e), 0);
    };
    const blur = () => setTimeout(() => placeQuick(), 0);
    document.addEventListener("selectionchange", onSel);
    el.addEventListener("pointerdown", down);
    window.addEventListener("pointerup", up, true);
    el.addEventListener("blur", blur);
    el.addEventListener("focus", blur);
    window.addEventListener("resize", blur);
    return () => {
      document.removeEventListener("selectionchange", onSel);
      el.removeEventListener("pointerdown", down);
      window.removeEventListener("pointerup", up, true);
      el.removeEventListener("blur", blur);
      el.removeEventListener("focus", blur);
      window.removeEventListener("resize", blur);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor.current, usable]);
  useEffect(() => {
    if (phase !== "closed" && phase !== "result") {
      quickVisible.current = false;
      setQuick(null);
    }
  }, [phase]);
  // Clamp into the window once its size is known (before paint: no jump, no layout shift).
  useLayoutEffect(() => {
    const q = quickRef.current;
    if (!q || !quick) return;
    const w = q.offsetWidth;
    const h = q.offsetHeight;
    const host = root()?.closest(".composer")?.getBoundingClientRect();
    const minX = Math.max(8, (host?.left ?? 0) + 8);
    const maxX = Math.min(window.innerWidth - 8, (host?.right ?? window.innerWidth) - 8) - w;
    q.style.left = `${Math.round(Math.max(minX, Math.min(maxX, quick.x - w / 2)))}px`;
    q.style.top = `${Math.round(quick.above ? quick.y - h : quick.y)}px`;
    q.style.visibility = "visible";
    benchMark("__pgAiQuick", quickT0.current);
  }, [quick]);

  /** A quick-bar action on the current selection: an op runs at once; Tone opens the card on
   *  its tone menu; Ask AI opens the card for a free instruction. */
  const quickAct = (what: AiEditOp | "ask") => {
    if (phaseRef.current === "streaming") return;
    quickVisible.current = false;
    setQuick(null);
    const ph = phaseRef.current;
    if (ph === "result") {
      // Keep the current result, then work on the new selection.
      const s = sess();
      const p = plan();
      if (s && p && s.rounds.length) kept.current = { before: withRegion(p, s.sid, s.rounds[s.rounds.length - 1].before, null), after: cleanBody(withRegion(p, s.sid, p.inner, null)) };
      for (const w of wrappers()) w.replaceWith(...w.childNodes);
      commitBody();
      session.current = null;
    }
    if (!openFresh()) return;
    if (scope.current?.kind !== "selection") return;
    if (what === "ask") return;
    if (what === "tone") {
      setToneIdx(0);
      setToneOpen(true);
      return;
    }
    startRound({ op: what, instruction: null });
  };

  // ── focus and the field's size ──
  useLayoutEffect(() => {
    if (phase === "closed") return;
    const a = document.activeElement;
    if (phase === "streaming") cardRef.current?.focus();
    // The field, unless the user is on a chip or a button of the card.
    else if (a !== fieldRef.current && (a === cardRef.current || !cardRef.current?.contains(a))) fieldRef.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase]);
  useLayoutEffect(() => {
    const el = fieldRef.current;
    if (el) fitPrompt(el);
  }, [instruction, phase]);
  const fieldUp = phase !== "closed";
  useEffect(() => {
    const el = fieldRef.current;
    if (!fieldUp || !el || typeof ResizeObserver === "undefined") return;
    let lastW = -1; // the box's own height changes (fitPrompt) don't count, only its width
    let fitRaf = 0;
    const ro = new ResizeObserver((entries) => {
      let resized = false;
      for (const en of entries) {
        if (en.target !== el) resized = true;
        else if (Math.round(en.contentRect.width) !== lastW) {
          lastW = Math.round(en.contentRect.width);
          resized = true;
        }
      }
      // Next frame: re-fitting inside the callback can resize what it observes (a loop
      // WebKit reports as an error when the scope label changes width).
      if (resized) {
        cancelAnimationFrame(fitRaf);
        fitRaf = requestAnimationFrame(() => fitPrompt(el));
      }
    });
    ro.observe(el);
    const c = el.closest(".composer");
    if (c) for (const ch of c.children) if (!ch.contains(el)) ro.observe(ch);
    return () => {
      cancelAnimationFrame(fitRaf);
      ro.disconnect();
    };
  }, [fieldUp]);

  // ── actions ──
  const submit = () => {
    const ins = instruction.trim();
    if (!ins) {
      fieldRef.current?.focus();
      return;
    }
    startRound({ instruction: ins });
  };
  const runChip = (i: number) => {
    const c = CHIPS[i];
    if (!c || !chipsShown) return;
    setChipIdx(i);
    if (c.op === "tone") {
      const t0 = performance.now();
      setToneIdx(0);
      setToneOpen(true);
      fieldRef.current?.focus();
      benchSync("__pgAiAction", t0);
      return;
    }
    startRound({ op: c.op, instruction: instruction.trim() || null });
  };
  const pickTone = (i: number) => {
    setToneOpen(false);
    if (i >= TONES.length) {
      setInstruction(CUSTOM_TONE);
      requestAnimationFrame(() => {
        const f = fieldRef.current;
        if (f) {
          f.focus();
          f.setSelectionRange(f.value.length, f.value.length);
        }
      });
      return;
    }
    startRound({ op: "tone", tone: TONES[i].toLowerCase(), instruction: instruction.trim() || null });
  };
  const toggleInsert = () => {
    const sc = scope.current;
    if (phaseRef.current !== "prompt" || sess() || sc?.kind !== "email") return;
    scope.current = { ...sc, insert: !sc.insert };
    rerender();
  };

  /** Tab order inside the card: field → chips → actions → field (and the style line's links). */
  const tabMove = (back: boolean) => {
    const card = cardRef.current;
    if (!card) return;
    const ring: HTMLElement[] = [fieldRef.current, card.querySelector<HTMLElement>('.ai-chips [tabindex="0"]'), ...card.querySelectorAll<HTMLElement>(".ai-actions button, .ai-style-line .ai-link, [data-ai-next]")].filter((x): x is HTMLElement => !!x);
    if (!ring.length) return;
    const at = ring.findIndex((x) => x === document.activeElement || x.contains(document.activeElement));
    const next = ring[(Math.max(0, at) + (back ? ring.length - 1 : 1)) % ring.length];
    next.focus();
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    const stop = () => {
      e.preventDefault();
      e.stopPropagation();
    };
    const target = e.target as HTMLElement;
    const inField = target === fieldRef.current;
    const ne = { key: e.key, code: e.nativeEvent.code, metaKey: e.metaKey, ctrlKey: e.ctrlKey, altKey: e.altKey, shiftKey: e.shiftKey, repeat: e.repeat, isComposing: e.nativeEvent.isComposing, keyCode: e.keyCode };
    // The tone menu first (the caret stays in the field: printable keys describe a tone).
    if (toneOpen && phase !== "streaming") {
      const t = toneKey(ne);
      if (t) {
        stop();
        if (t.kind === "close") {
          setToneOpen(false);
          fieldRef.current?.focus();
        } else if (t.kind === "pick") pickTone(t.index);
        else if (t.kind === "move") setToneIdx((i) => (i + t.by + TONES.length + 1) % (TONES.length + 1));
        else if (instruction.trim() && toneIdx === 0 && inField) {
          // ↵ with a description typed: that is the tone.
          const d = instruction.trim();
          setToneOpen(false);
          setInstruction("");
          startRound({ op: "tone", tone: d });
        } else pickTone(toneIdx);
        return;
      }
    }
    const k = cardKey(ne, phase, !instruction);
    // Keys on a chip: ←/→ move, ↵/Space run, a printable key goes back to the field and types.
    if (target.classList.contains("ai-chip") && !k?.kind.match(/escape|toggle|keep|chip|tab|swallow/)) {
      if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
        stop();
        const n = (chipIdx + (e.key === "ArrowRight" ? 1 : CHIPS.length - 1)) % CHIPS.length;
        setChipIdx(n);
        cardRef.current?.querySelectorAll<HTMLElement>(".ai-chip")[n]?.focus();
        return;
      }
      if (e.key === "Enter" || e.key === " ") {
        stop();
        runChip(chipIdx);
        return;
      }
      if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
        stop();
        setInstruction((x) => x + e.key);
        fieldRef.current?.focus();
        return;
      }
    }
    if (!k) {
      if (e.key === "Enter" && e.shiftKey && inField) e.stopPropagation(); // a new line
      return;
    }
    switch (k.kind) {
      case "escape":
        stop();
        if (phase === "streaming") cancelRound();
        else if (phase === "result") keep();
        else close();
        return;
      case "toggle":
        stop();
        if (phase === "streaming") return;
        if (phase === "result") keep();
        else close();
        return;
      case "swallow":
        stop();
        return;
      case "keep":
        stop();
        if (phase === "result") keep();
        else if (phase === "prompt" && inField) submit();
        return;
      case "chip":
        stop();
        if ((phase === "prompt" || phase === "result") && !e.repeat) runChip(k.index);
        return;
      case "insertToggle":
        stop();
        toggleInsert();
        return;
      case "retry":
        stop();
        if (phase === "result") retryRound();
        else if (phase === "error") retryRef.current();
        return;
      case "discard":
        stop();
        if (phase === "result") discardAll();
        return;
      case "undo":
        if (!inField) return;
        stop();
        undo();
        return;
      case "redo":
        if (!inField) return;
        stop();
        redo();
        return;
      case "tab":
        stop();
        tabMove(k.back);
        return;
      case "enter":
        if (!inField) return; // buttons and links take their own Enter
        stop();
        if (phase === "prompt") submit();
        else if (phase === "result") {
          if (instruction.trim()) submit();
          else keep();
        } else if (phase === "error") cardRef.current?.querySelector<HTMLButtonElement>("[data-ai-next]")?.click();
        return;
    }
  };

  if (!usable) return null;

  const s = sess();
  const sc = scope.current;
  const chipsShown = (phase === "prompt" && (s ? s.origin !== "draft" || !!s.rounds.length || !!htmlToText(plan()?.inner ?? "").trim() : sc?.kind === "selection" || (sc?.kind === "email" && !sc.insert))) || phase === "result";
  const formatted = phase === "prompt" && !s && ((sc?.kind === "selection" && sc.formatted) || (sc?.kind === "email" && !sc.insert && sc.formatted));
  const top = s?.rounds[s.rounds.length - 1];
  const scopeLabel =
    s && s.rounds.length
      ? s.origin === "draft"
        ? isReply
          ? "Reply"
          : "New email"
        : s.origin === "selection"
          ? `Selection · ${words(top?.textAfter ?? "")} words`
          : `Whole email · ${words(top?.textAfter ?? "")} words`
      : sc?.kind === "selection"
        ? `Selection · ${sc.words} words`
        : sc?.kind === "email"
          ? null
          : s?.origin === "selection"
            ? "Selection"
            : s?.origin === "email"
              ? "Whole email"
              : isReply
                ? "Reply"
                : "New email";
  const placeholder =
    phase === "result"
      ? "Refine… e.g. “shorter”, “mention Friday”"
      : origin === "draft" && !(s && htmlToText(plan()?.inner ?? "").trim())
        ? isReply
          ? "Write a reply that…"
          : "Write an email that…"
        : origin === "selection"
          ? "Tell AI how to change the selection…"
          : "Change this email… e.g. “change the amount to $4,200 everywhere”";
  const primary =
    phase === "streaming"
      ? { label: "Stop", key: "Esc", run: cancelRound, disabled: false }
      : phase === "result"
        ? instruction.trim()
          ? { label: "Refine", key: "↵", run: submit, disabled: false }
          : { label: "Keep", key: "↵", run: keep, disabled: false }
        : phase === "error"
          ? null
          : origin === "draft" && !(s && htmlToText(plan()?.inner ?? "").trim())
            ? { label: "Write", key: "↵", run: submit, disabled: !instruction.trim() }
            : { label: "Rewrite", key: "↵", run: submit, disabled: !instruction.trim() };
  const cls = `ai-bar ai-bar--${phase} ai-bar--${origin}${toneOpen ? " ai-bar--tones" : ""}`;

  return (
    <>
      {phase !== "closed" && (
        <div
          ref={cardRef}
          className={cls}
          role="region"
          aria-label="AI"
          tabIndex={-1}
          onKeyDown={onKeyDown}
          onMouseDown={(e) => {
            // A click on the card's chrome keeps the caret in the field.
            if (e.target === e.currentTarget || (e.target as HTMLElement).classList.contains("ai-bar-row")) {
              e.preventDefault();
              fieldRef.current?.focus();
            }
          }}
        >
          <div className="ai-bar-row">
            <span className="ai-badge" aria-hidden="true">
              <IconQuill size={14} />
            </span>
            {sc?.kind === "email" && !s ? (
              <span className="ai-scope ai-seg" role="group" aria-label="What the AI works on" title="⌘I switches">
                <button type="button" className={`ai-seg-btn${!sc.insert ? " is-on" : ""}`} aria-pressed={!sc.insert} tabIndex={-1} onMouseDown={(e) => e.preventDefault()} onClick={() => sc.insert && toggleInsert()}>
                  Whole email · {sc.words} words
                </button>
                <button type="button" className={`ai-seg-btn${sc.insert ? " is-on" : ""}`} aria-pressed={sc.insert} tabIndex={-1} onMouseDown={(e) => e.preventDefault()} onClick={() => !sc.insert && toggleInsert()}>
                  Insert at cursor
                </button>
              </span>
            ) : (
              scopeLabel && <span className="ai-scope" title={scopeLabel}>{scopeLabel}</span>
            )}
            <textarea
              ref={fieldRef}
              className="ai-input ai-input--prompt"
              rows={1}
              value={instruction}
              placeholder={placeholder}
              aria-label="Instruction for the AI"
              aria-describedby="ai-status-line"
              disabled={phase === "streaming"}
              onChange={(e) => {
                setInstruction(e.target.value);
                if (notice) setNotice(null);
              }}
              spellCheck
            />
            {primary && (
              <button className="ai-btn ai-btn--go" onMouseDown={(e) => e.preventDefault()} onClick={primary.run} disabled={primary.disabled} title={`${primary.label} (${primary.key})`} tabIndex={-1}>
                {primary.label} <kbd>{primary.key}</kbd>
              </button>
            )}
          </div>

          {toneOpen && (phase === "prompt" || phase === "result") && (
            <div className="ai-tone-menu" role="listbox" aria-label="Tone">
              {[...TONES, "Custom…"].map((t, i) => (
                <div
                  key={t}
                  role="option"
                  aria-selected={i === toneIdx}
                  className={`ai-tone${i === toneIdx ? " is-active" : ""}`}
                  onMouseDown={(e) => e.preventDefault()}
                  onMouseMove={() => setToneIdx(i)}
                  onClick={() => pickTone(i)}
                >
                  <span>{t}</span>
                  <kbd>⌘{i + 1}</kbd>
                </div>
              ))}
              <div className="ai-tone-hint">Type to describe a tone · ↵</div>
            </div>
          )}

          {(chipsShown || phase === "streaming" || (phase === "prompt" && (!!notice || formatted || origin !== "draft"))) && (
            <div className="ai-foot">
              {chipsShown && (
                <div className="ai-chips" role="toolbar" aria-label="Quick edits">
                  {CHIPS.map((c, i) => (
                    <button
                      key={c.op}
                      type="button"
                      className={`ai-chip${c.op === "tone" && toneOpen ? " is-open" : ""}`}
                      tabIndex={i === chipIdx ? 0 : -1}
                      title={`${c.hint} (⌘${i + 1})`}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => runChip(i)}
                    >
                      {c.label}
                      {c.op === "tone" && <span aria-hidden="true"> ▸</span>}
                      <kbd>⌘{i + 1}</kbd>
                    </button>
                  ))}
                </div>
              )}
              <span className="ai-status-line" id="ai-status-line" role="status">
                {phase === "streaming" && (
                  <>
                    <span className="ai-pulse" aria-hidden="true" />
                    {streamStatus(streamText, !!threadId, slow, retrying)}
                  </>
                )}
                {phase === "result" && top && resultStatus(s!.origin, s!.rounds.length, top.textBefore, top.textAfter)}
                {phase === "prompt" && notice}
                {phase === "prompt" && !notice && formatted && "Formatting in this part will be simplified · Undo restores it"}
                {phase === "prompt" && !notice && !formatted && origin !== "draft" && (
                  <>
                    <kbd>↵</kbd> rewrite · <kbd>Tab</kbd> for quick edits · <kbd>Esc</kbd> close
                  </>
                )}
              </span>
              {phase === "result" && (
                <span className="ai-actions">
                  <button type="button" className="ai-btn ai-btn--quiet" tabIndex={-1} onMouseDown={(e) => e.preventDefault()} onClick={() => undo()} title="Undo this round (⌘Z)">
                    Undo <kbd>⌘Z</kbd>
                  </button>
                  <button type="button" className="ai-btn ai-btn--quiet" tabIndex={-1} onMouseDown={(e) => e.preventDefault()} onClick={retryRound} title="Try this round again (⌘R)">
                    Retry <kbd>⌘R</kbd>
                  </button>
                  <button type="button" className="ai-btn ai-btn--quiet" tabIndex={-1} onMouseDown={(e) => e.preventDefault()} onClick={discardAll} title="Put back the text from before the AI (⌥⌘Z)">
                    Discard all <kbd>⌥⌘Z</kbd>
                  </button>
                </span>
              )}
            </div>
          )}

          {phase === "prompt" && origin === "draft" && !(s && s.rounds.length) && <StyleLine on={voice} hasProfile={hasProfile} accountId={accountId} />}

          {phase === "error" && err && <AiErrorCard err={err} onRetry={() => retryRef.current()} compact />}
        </div>
      )}

      {quick &&
        createPortal(
          <div ref={quickRef} className="ai-quick" role="toolbar" aria-label="AI quick edits" style={{ visibility: "hidden" }} onMouseDown={(e) => e.preventDefault()}>
            {CHIPS.map((c, i) => (
              <button key={c.op} type="button" className="ai-quick-btn" tabIndex={-1} title={`${c.hint} (⌘${i + 1})`} onClick={() => quickAct(c.op)}>
                {c.label}
                {c.op === "tone" && <span aria-hidden="true"> ▸</span>}
              </button>
            ))}
            <span className="ai-quick-sep" aria-hidden="true" />
            <button type="button" className="ai-quick-btn ai-quick-btn--ask" tabIndex={-1} title="Tell the AI what to change (⌘J)" onClick={() => quickAct("ask")}>
              <IconQuill size={12} /> Ask AI…
            </button>
          </div>,
          document.body,
        )}
    </>
  );
}
