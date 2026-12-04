// AI bar v3: the pure parts of the composer's AI card (AiComposer.tsx), kept DOM-free so they
// are unit-tested: which key does what, the chips and tones, the status line, and how a
// selection or the caret becomes the session's region.

import type { AiEditOp } from "../../lib/api";
import { isImeKey } from "../../lib/keys";
import { markerHtml, tailStart, type RegionPlan } from "./insert";

export type Phase = "closed" | "prompt" | "streaming" | "result" | "error";
export type Origin = "draft" | "selection" | "email";

export interface Chip {
  op: AiEditOp;
  label: string;
  hint: string;
}

/** The quick edits, ⌘1–⌘4 in the card (and on the floating bar while text is selected). */
export const CHIPS: Chip[] = [
  { op: "shorten", label: "Shorten", hint: "Noticeably shorter than it is now" },
  { op: "lengthen", label: "Lengthen", hint: "Longer, with natural elaboration; no new facts" },
  { op: "fix-grammar", label: "Fix grammar", hint: "Spelling and grammar only; wording stays yours" },
  { op: "tone", label: "Tone", hint: "Pick a tone, or describe one" },
];

export const TONES = ["Friendly", "Formal", "Direct", "Warm", "Confident", "Apologetic"];
/** The tone menu's last row: closes the menu and starts a free instruction. */
export const CUSTOM_TONE = "Make it sound ";

export interface KeyLike {
  key: string;
  code?: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  repeat?: boolean;
  isComposing?: boolean;
  keyCode?: number;
}

/** ⌘1–⌘9 (by key or by physical position, so a shifted layout still works) → 0-based index;
 *  plain, ⇧, ⌥ and ⌃ digits are never picks: they type. */
export function cmdDigit(e: KeyLike): number | null {
  if (!e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return null;
  const d = /^Digit([1-9])$/.exec(e.code ?? "")?.[1] ?? (/^[1-9]$/.test(e.key) ? e.key : null);
  return d ? Number(d) - 1 : null;
}

const isKey = (e: KeyLike, letter: string) => e.code === `Key${letter.toUpperCase()}` || e.key.toLowerCase() === letter;

export type CardKey =
  | { kind: "escape" }
  | { kind: "toggle" } // ⌘J
  | { kind: "keep" } // ⌘↵
  | { kind: "chip"; index: number } // ⌘1–⌘4
  | { kind: "insertToggle" } // ⌘I
  | { kind: "retry" } // ⌘R
  | { kind: "discard" } // ⌥⌘Z
  | { kind: "undo" } // ⌘Z
  | { kind: "redo" } // ⇧⌘Z
  | { kind: "tab"; back: boolean }
  | { kind: "enter" }
  | { kind: "swallow" } // a ⌘ combination while streaming
  | null; // the field's (types)

/**
 * What a key does in the AI card (spec §6). The caret is in the instruction field in every
 * state, so every printable key — digits, letters, shifted keys — is the field's: an action
 * needs ⌘, Tab, Enter or Esc. While an input method composes, every key is the field's
 * (`isImeKey`). A held key acts once: its auto-repeats are swallowed, except undo / redo and
 * Tab, which step (as the keymap's `repeat` commands do).
 */
export function cardKey(e: KeyLike, phase: Phase, fieldEmpty: boolean): CardKey {
  const k = cardKeyOnce(e, phase, fieldEmpty);
  if (k && e.repeat && k.kind !== "undo" && k.kind !== "redo" && k.kind !== "tab") return { kind: "swallow" };
  return k;
}

function cardKeyOnce(e: KeyLike, phase: Phase, fieldEmpty: boolean): CardKey {
  if (isImeKey(e)) return null;
  const mod = !!(e.metaKey || e.ctrlKey);
  if (e.key === "Escape") return { kind: "escape" };
  if (mod && isKey(e, "j")) return { kind: "toggle" };
  if (phase === "streaming") return mod ? { kind: "swallow" } : null;
  if (mod && e.key === "Enter") return { kind: "keep" };
  const d = cmdDigit(e);
  if (d !== null && d < CHIPS.length) return { kind: "chip", index: d };
  if (mod && !e.altKey && !e.shiftKey && isKey(e, "i")) return { kind: "insertToggle" };
  if (mod && !e.altKey && !e.shiftKey && isKey(e, "r")) return { kind: "retry" };
  if (mod && e.altKey && (e.code === "KeyZ" || e.key.toLowerCase() === "z")) return { kind: "discard" };
  if (mod && isKey(e, "z") && phase === "result" && fieldEmpty) return e.shiftKey ? { kind: "redo" } : { kind: "undo" };
  if (e.key === "Tab" && !mod && !e.altKey) return { kind: "tab", back: !!e.shiftKey };
  if (e.key === "Enter" && !e.shiftKey && !e.altKey && !mod) return { kind: "enter" };
  return null;
}

export type ToneKey = { kind: "pick"; index: number } | { kind: "move"; by: number } | { kind: "enter" } | { kind: "close" } | { kind: "swallow" } | null;

/** Keys while the tone menu is open. The caret stays in the instruction field (as in the
 *  When picker), so printable keys type a description; ⌘1–⌘6 pick a tone, ⌘7 is Custom…,
 *  ↑/↓ move, ↵ picks the highlighted one (or uses the typed description), Esc closes. The held
 *  ⌘4 that opened the menu auto-repeats into it: a repeat never picks, enters or closes (only
 *  ↑/↓ step). */
export function toneKey(e: KeyLike): ToneKey {
  if (isImeKey(e)) return null;
  const isMove = (e.key === "ArrowDown" || e.key === "ArrowUp") && !e.metaKey;
  if (e.repeat && !isMove && (e.key === "Escape" || e.key === "Enter" || cmdDigit(e) !== null)) return { kind: "swallow" };
  if (e.key === "Escape") return { kind: "close" };
  const d = cmdDigit(e);
  if (d !== null && d <= TONES.length) return { kind: "pick", index: d };
  if (e.key === "ArrowDown" && !e.metaKey) return { kind: "move", by: 1 };
  if (e.key === "ArrowUp" && !e.metaKey) return { kind: "move", by: -1 };
  if (e.key === "Enter" && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) return { kind: "enter" };
  return null;
}

export function words(text: string): number {
  return (text.trim().match(/\S+/g) ?? []).length;
}

/** The status line of a finished round. */
export function resultStatus(origin: Origin, round: number, before: string, after: string): string {
  if (origin === "draft" && round === 1 && !before.trim()) return `Written · ${words(after)} words`;
  return `Round ${round} · ${words(before)} → ${words(after)} words`;
}

/** The streaming status: nothing yet (reading the thread / thinking), then the words so far. */
export function streamStatus(text: string, hasThread: boolean, slow: boolean, retrying: boolean): string {
  if (text) return `Writing… ${words(text)} words`;
  if (retrying) return "Trying again…";
  if (slow) return "Still working… Esc to stop";
  return hasThread ? "Reading the conversation…" : "Thinking…";
}

/** Label of a round, as later rounds see it in "Earlier instructions". */
export function roundLabel(spec: { instruction?: string | null; op?: AiEditOp | null; tone?: string | null }): string {
  if (spec.op) {
    const base = spec.op === "tone" ? `Make the tone ${spec.tone ?? "more professional"}` : CHIPS.find((c) => c.op === spec.op)!.label;
    return spec.instruction?.trim() ? `${base} (${spec.instruction.trim()})` : base;
  }
  return spec.instruction?.trim() ?? "";
}

const BLOCK_EDGE_END = /(<\/(p|div|li|h[1-6]|blockquote)>\s*<(p|div|li|h[1-6]|blockquote)\b[^>]*>|<\/(p|div|li|h[1-6]|blockquote)>)$/i;
const BLOCK_EDGE_START = /^(<\/(p|div|li|h[1-6]|blockquote)>\s*<(p|div|li|h[1-6]|blockquote)\b[^>]*>|<(p|div|li|h[1-6]|blockquote)\b[^>]*>)/i;

/**
 * A selection as the region: `html` holds marker "a" at its start and "b" at its end. Block
 * edges at either end (a triple-click ends at the start of the next paragraph) stay outside, so
 * the rewritten text never pulls the next paragraph into this one.
 */
export function selectionPlan(html: string): RegionPlan | null {
  const a = html.indexOf(markerHtml("a"));
  const b = html.indexOf(markerHtml("b"));
  if (a < 0 || b < a) return null;
  let before = html.slice(0, a);
  let inner = html.slice(a + markerHtml("a").length, b);
  let after = html.slice(b + markerHtml("b").length);
  for (let m = BLOCK_EDGE_END.exec(inner); m && m[0].length < inner.length; m = BLOCK_EDGE_END.exec(inner)) {
    after = m[0] + after;
    inner = inner.slice(0, -m[0].length);
  }
  for (let m = BLOCK_EDGE_START.exec(inner); m && m[0].length < inner.length; m = BLOCK_EDGE_START.exec(inner)) {
    before += m[0];
    inner = inner.slice(m[0].length);
  }
  return { before, inner, after, mode: "inline" };
}

/**
 * A draft as the region: `html` holds marker "a" at the caret (or none). An empty own text is
 * replaced (the empty paragraph is the region, so undo puts it back exactly); a caret in the
 * own text writes there; anywhere else, just before the signature / quoted history.
 */
export function draftPlan(html: string): RegionPlan {
  const mark = markerHtml("a");
  const at = html.indexOf(mark);
  const clean = html.split(mark).join("");
  const tail = tailStart(clean);
  const own = clean.slice(0, tail);
  const empty = !/<img\b/i.test(own) && !own.replace(/<[^>]+>/g, "").replace(/&nbsp;| /g, " ").trim();
  if (empty) return { before: "", inner: own, after: clean.slice(tail), mode: "block" };
  if (at >= 0 && at <= tail) return { before: clean.slice(0, at), inner: "", after: clean.slice(at), mode: "inline" };
  return { before: own, inner: "", after: clean.slice(tail), mode: "block" };
}

/** Whole email: the user's own text, never the signature or the quoted history. */
export function emailPlan(html: string): RegionPlan {
  const t = tailStart(html);
  return { before: "", inner: html.slice(0, t), after: html.slice(t), mode: "block" };
}
