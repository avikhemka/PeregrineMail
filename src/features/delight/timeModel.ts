// Time bought back (docs/delight-and-focus.md §7): an honest estimate, computed at display from
// raw counts (never stored as seconds). Basis: the Keystroke-Level Model (Card, Moran and
// Newell): point with the mouse ~1.1 s, click 0.2 s, hand between keyboard and mouse 0.4 s,
// keystroke 0.28 s, plus ~0.5 s for a web mail client to show the next screen. Thinking and
// writing time are the same anywhere and are left out on both sides. Constants rounded down.
// The "How we count" popover renders this same table.

export const TIME_MODEL_V = 1;

export type Baseline = "mouse" | "shortcuts" | "none";

export interface CountLike {
  kind: string;
  surface: string;
  via: string;
  n: number;
}

/** Decision kinds (not a reply or a skip). */
export const DECISION_KINDS = new Set(["done", "trash", "spam", "moved", "muted", "snoozed", "thinking"]);

/** The only kinds that can earn time or clicks (docs/insights.md §5.1): a whitelist, so no kind
 *  added later (words, chips, summaries) can inflate the estimate. */
export const TIME_KINDS: ReadonlySet<string> = new Set([...DECISION_KINDS, "replied", "skipped"]);

export interface ModelRow {
  id: string;
  event: string;
  mouse: string;
  peregrine: string;
  secs: number | null;
  clicks: number | null;
}

/** The table, as shown in How we count. */
export const MODEL_ROWS: ModelRow[] = [
  { id: "focus", event: "Decision by key in Focus (done, trash, spam, move, mute, Think later): the next conversation is already open", mouse: "act (point, click) + open the next (point, click) + 2 waits ≈ 4.0 s", peregrine: "≈ 0.3 s", secs: 3, clicks: 2 },
  { id: "list", event: "Decision by key in the list or reader", mouse: "act (point, click) + wait ≈ 2.2 s", peregrine: "≈ 0.3 s", secs: 1.5, clicks: 1 },
  { id: "snooze", event: "Remind me by key", mouse: "the row above, plus menu and preset", peregrine: "", secs: 1, clicks: 1 },
  { id: "reply", event: "Reply sent with ⌘↵", mouse: "click Reply, click Send, wait ≈ 2.8 s", peregrine: "≈ 0.6 s", secs: 2, clicks: 2 },
  { id: "skip", event: "Skip (J) in Focus", mouse: "back to the list, open the next, wait ≈ 2.4 s", peregrine: "≈ 0.3 s", secs: 1.5, clicks: 1 },
  { id: "mouse", event: "Any action done with the mouse in Peregrine", mouse: "", peregrine: "", secs: 0, clicks: 0 },
  { id: "bulk", event: "A bulk action on N conversations", mouse: "", peregrine: "", secs: null, clicks: 1 },
  { id: "writing", event: "Writing time, AI summaries, answer chips", mouse: "", peregrine: "", secs: null, clicks: null },
];

const row = (id: string) => MODEL_ROWS.find((r) => r.id === id)!;
/** Shortcuts baseline: only the wait for the next screen, per keyed decision. */
export const SHORTCUT_WAIT = 0.5;

export interface Saved {
  secs: number;
  clicks: number;
}

/** Seconds and clicks saved by one count row. */
function one(c: CountLike, baseline: Baseline): Saved {
  if (c.via !== "key" || c.n <= 0 || !TIME_KINDS.has(c.kind)) return { secs: 0, clicks: 0 };
  if (baseline === "shortcuts") return { secs: DECISION_KINDS.has(c.kind) ? SHORTCUT_WAIT * c.n : 0, clicks: 0 };
  let s = 0;
  let k = 0;
  if (DECISION_KINDS.has(c.kind)) {
    const base = c.surface === "focus" ? row("focus") : row("list");
    s = base.secs!;
    k = base.clicks!;
    if (c.kind === "snoozed") {
      s += row("snooze").secs!;
      k += row("snooze").clicks!;
    }
  } else if (c.kind === "replied") {
    s = row("reply").secs!;
    k = row("reply").clicks!;
  } else if (c.kind === "skipped" && c.surface === "focus") {
    s = row("skip").secs!;
    k = row("skip").clicks!;
  }
  return { secs: s * c.n, clicks: k * c.n };
}

/** Everything saved by these counts; null when the baseline is "none". Seconds rounded down. */
export function saved(counts: readonly CountLike[], baseline: Baseline): Saved | null {
  if (baseline === "none") return null;
  let secs = 0;
  let clicks = 0;
  for (const c of counts) {
    const o = one(c, baseline);
    secs += o.secs;
    clicks += o.clicks;
  }
  return { secs: Math.floor(secs), clicks: baseline === "shortcuts" ? 0 : Math.floor(clicks) };
}

/** Conversations handled (decisions on any surface, however made). */
export function handled(counts: readonly CountLike[]): number {
  let n = 0;
  for (const c of counts) if (DECISION_KINDS.has(c.kind)) n += Math.max(0, c.n);
  return n;
}
