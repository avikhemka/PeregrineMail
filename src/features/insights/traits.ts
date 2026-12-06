// How you handle mail (docs/insights.md §3 card 6): every threshold is a named constant here,
// each with a test. Up to three traits, strongest first: the margin past the threshold,
// normalised by the threshold, so traits on different scales compare.

/** Decisions needed in the window before any trait shows. */
export const TRAITS_MIN_DECISIONS = 300;
export const KEYBOARD_SHARE = 0.9;
export const FOCUS_SHARE = 0.6;
export const DECIDER_SHARE = 0.8;
export const DECIDER_THINK_MAX = 0.05;
export const THINKER_SHARE = 0.08;
export const BRIEF_WORDS = 40;
export const THOROUGH_WORDS = 120;
export const WORDS_MIN_SENT = 20;
export const QUICK_SECS = 2 * 3600;
export const STEADY_DAYS = 24;
export const STEADY_OF = 30;
export const MAX_TRAITS = 3;

export type TraitId = "keyboard" | "focus" | "decider" | "thinker" | "brief" | "thorough" | "quick" | "steady";

export interface TraitInputs {
  decisions: number;
  /** Decisions + replies by key ÷ by key or click (null: none of either). */
  keyShare: number | null;
  focusShare: number;
  doneTrashShare: number;
  thinkShare: number;
  /** Words of replies ÷ replies (null under WORDS_MIN_SENT replies). */
  wordsPerReply: number | null;
  /** Card 4's typical reply time (null below its gate). */
  replySecs: number | null;
  activeOf30: number;
}

export interface Trait {
  id: TraitId;
  /** The number the line shows (a percent, words, seconds or days). */
  value: number;
  strength: number;
}

/** Every trait that holds, strongest first (ties by a fixed order), at most three. */
export function traits(t: TraitInputs): Trait[] {
  if (t.decisions < TRAITS_MIN_DECISIONS) return [];
  const out: Trait[] = [];
  const add = (id: TraitId, ok: boolean, value: number, strength: number) => ok && out.push({ id, value, strength });
  if (t.keyShare !== null) add("keyboard", t.keyShare >= KEYBOARD_SHARE, Math.round(t.keyShare * 100), (t.keyShare - KEYBOARD_SHARE) / KEYBOARD_SHARE);
  add("focus", t.focusShare >= FOCUS_SHARE, Math.round(t.focusShare * 100), (t.focusShare - FOCUS_SHARE) / FOCUS_SHARE);
  add("decider", t.doneTrashShare >= DECIDER_SHARE && t.thinkShare < DECIDER_THINK_MAX, Math.round(t.doneTrashShare * 100), (t.doneTrashShare - DECIDER_SHARE) / DECIDER_SHARE);
  add("thinker", t.thinkShare >= THINKER_SHARE, Math.round(t.thinkShare * 100), (t.thinkShare - THINKER_SHARE) / THINKER_SHARE);
  if (t.wordsPerReply !== null) {
    add("brief", t.wordsPerReply <= BRIEF_WORDS, Math.round(t.wordsPerReply), (BRIEF_WORDS - t.wordsPerReply) / BRIEF_WORDS);
    add("thorough", t.wordsPerReply >= THOROUGH_WORDS, Math.round(t.wordsPerReply), (t.wordsPerReply - THOROUGH_WORDS) / THOROUGH_WORDS);
  }
  if (t.replySecs !== null) add("quick", t.replySecs <= QUICK_SECS, t.replySecs, (QUICK_SECS - t.replySecs) / QUICK_SECS);
  add("steady", t.activeOf30 >= STEADY_DAYS, t.activeOf30, (t.activeOf30 - STEADY_DAYS) / STEADY_DAYS);
  const order: TraitId[] = ["keyboard", "focus", "decider", "thinker", "brief", "thorough", "quick", "steady"];
  out.sort((a, b) => b.strength - a.strength || order.indexOf(a.id) - order.indexOf(b.id));
  return out.slice(0, MAX_TRAITS);
}

/** The line for a trait, with its number (never a label). */
export function traitLine(t: Trait, replyTime: (secs: number) => string): string {
  switch (t.id) {
    case "keyboard":
      return `${t.value}% of your decisions are from the keyboard.`;
    case "focus":
      return `${t.value}% of your decisions happen in Focus.`;
    case "decider":
      return `You decide on first read: ${t.value}% done or trashed.`;
    case "thinker":
      return `You put ${t.value}% of what you decide on Think later.`;
    case "brief":
    case "thorough":
      return `Your replies average ${t.value} words.`;
    case "quick":
      return `You usually answer people within ${replyTime(t.value)}.`;
    case "steady":
      return `Active ${t.value} of the last ${STEADY_OF} days.`;
  }
}
