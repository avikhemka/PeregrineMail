// Moving between the messages of the open conversation from the keyboard (ThreadView.tsx):
// ⌥↓ / ⌥↑ next / previous message, ⌘↑ / ⌘↓ first / latest, O expand or collapse the current
// one, ⇧O (or ⌥-click on a header) everything. ↑/↓ and J/K stay on conversations.
//
// Pure: the view hands in what is on screen (message ids in order, which are expanded, the
// header positions it measured) and applies the plan it gets back. No DOM here.

/** One row of the conversation as drawn: a message, or the "N earlier messages" divider that
 *  stands in for a run of collapsed ones. */
export type ThreadItem<M> = { kind: "msg"; m: M; i: number } | { kind: "more"; count: number; ids: string[] };

/** Collapse long runs (3 or more) of collapsed messages into the first one plus one divider.
 *  `keep`: messages never folded away even when collapsed (the latest, the current one: O on it
 *  must leave it on screen). */
export function threadItems<M extends { id: string }>(messages: M[], expanded: Set<string>, showAll: boolean, keep?: Set<string>): ThreadItem<M>[] {
  const out: ThreadItem<M>[] = [];
  let run: { m: M; i: number }[] = [];
  const flush = () => {
    if (!showAll && run.length >= 3) {
      out.push({ kind: "msg", ...run[0] });
      out.push({ kind: "more", count: run.length - 1, ids: run.slice(1).map((r) => r.m.id) });
    } else run.forEach((r) => out.push({ kind: "msg", ...r }));
    run = [];
  };
  messages.forEach((m, i) => {
    if (expanded.has(m.id) || keep?.has(m.id)) {
      flush();
      out.push({ kind: "msg", m, i });
    } else run.push({ m, i });
  });
  flush();
  return out;
}

/** A drawn message's header position, relative to the reading pane's scroll box. */
export interface MsgRect {
  id: string;
  top: number;
  bottom: number;
}

/** How far into the pane a message must reach to count as "at the top" (px). */
const TOP_SLACK = 8;

/**
 * The message keys act on. The current one while any of it is still on screen; otherwise the
 * one at the top of the pane (the one being read). On a conversation still scrolled to its top:
 * in the usual opening layout (the latest the only open message, and in view) the latest, what
 * the owner just read; with several open (unread replies) the first open one on screen, where
 * reading starts.
 */
export function resolveCurrent(opts: {
  current: string | null;
  rects: MsgRect[];
  /** The pane's visible range, same coordinates as `rects`. */
  pane: { top: number; bottom: number };
  /** The pane is scrolled to its very top. */
  atTop: boolean;
  latestId: string | null;
  /** The expanded messages. Unset: treated as only the latest being open. */
  expanded?: Set<string>;
}): string | null {
  const { current, rects, pane, atTop, latestId, expanded } = opts;
  if (!rects.length) return current ?? latestId;
  const onScreen = (r: MsgRect) => r.top < pane.bottom && r.bottom > pane.top;
  if (current) {
    const r = rects.find((x) => x.id === current);
    if (r && onScreen(r)) return current;
  }
  if (atTop) {
    const onlyLatestOpen = !expanded || (!!latestId && expanded.size === 1 && expanded.has(latestId));
    if (onlyLatestOpen && latestId) {
      const r = rects.find((x) => x.id === latestId);
      if (r && r.top < pane.bottom) return latestId;
    } else if (expanded) {
      const first = rects.find((r) => expanded.has(r.id) && onScreen(r));
      if (first) return first.id;
    }
  }
  const line = pane.top + TOP_SLACK;
  const holding = rects.find((r) => r.top <= line && r.bottom > line);
  if (holding) return holding.id;
  const below = rects.find((r) => r.top >= pane.top);
  return (below ?? rects[rects.length - 1]).id;
}

export type MessageMove = "next" | "prev" | "first" | "last";

/** The message a move lands on, or null at the ends (no wrap). */
export function moveTarget(ids: string[], current: string | null, move: MessageMove): string | null {
  if (!ids.length) return null;
  if (move === "first") return ids[0];
  if (move === "last") return ids[ids.length - 1];
  const i = current ? ids.indexOf(current) : -1;
  if (i < 0) return move === "next" ? ids[0] : ids[ids.length - 1];
  const j = move === "next" ? i + 1 : i - 1;
  return j >= 0 && j < ids.length ? ids[j] : null;
}

/**
 * What landing on `target` needs: expand it, and open the "N earlier messages" divider when the
 * move reaches it. A step (⌥↓ / ⌥↑) reaches it on a message hidden behind it, or on the
 * collapsed message drawn just above it (the run's first): from there on every message is drawn
 * and each step is one row. A jump (⌘↑ / ⌘↓) only expands its target.
 */
export function revealPlan(target: string, expanded: Set<string>, items: ThreadItem<{ id: string }>[], step = true): { showAll: boolean; expand: boolean } {
  let showAll = false;
  if (step) {
    for (let k = 0; k < items.length; k++) {
      const it = items[k];
      if (it.kind === "more" ? it.ids.includes(target) : it.m.id === target && items[k + 1]?.kind === "more") {
        showAll = true;
        break;
      }
    }
  }
  return { showAll, expand: !expanded.has(target) };
}

/**
 * The expanded set after the conversation's detail is fetched again (a sync delta, the mark-read
 * that follows opening it). Only messages new since `prev` open themselves (unread ones, and a
 * new latest): what O, ⇧O or a click collapsed stays collapsed. Same set back when nothing is new.
 */
export function expandedAfterUpdate<M extends { id: string; unread: boolean }>(prev: M[], expanded: Set<string>, next: M[]): Set<string> {
  const had = new Set(prev.map((m) => m.id));
  const last = next[next.length - 1];
  let out = expanded;
  for (const m of next) {
    if (!had.has(m.id) && (m.unread || m === last) && !out.has(m.id)) {
      if (out === expanded) out = new Set(expanded);
      out.add(m.id);
    }
  }
  return out;
}

/** ⇧O: anything collapsed or hidden → everything open; else back to the opening layout. */
export function toggleAllPlan(ids: string[], expanded: Set<string>, initial: Set<string>): { expanded: Set<string>; showAll: boolean } {
  const anyClosed = ids.some((id) => !expanded.has(id));
  return anyClosed ? { expanded: new Set(ids), showAll: true } : { expanded: new Set(initial), showAll: false };
}
