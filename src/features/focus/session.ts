// Focus mode's walk through one view (docs/focus-mode.md §4): a snapshot of the queue Rust
// ordered, the decision taken on each conversation, the skipped ones, and where the walk is.
// No React and no bridge here (the shell feeds pages in and reads `current`), so the rules are
// unit-tested on their own.

import type { ThreadRow, View } from "../../lib/api";
import type { FocusItem, FocusSignals } from "./api";

/** What a key did to a conversation. "inbox": taken off the Think later pile (in that view). */
export type Decision = "done" | "replied" | "snoozed" | "thinking" | "inbox";

export type FocusPhase = "loading" | "walking" | "fetching" | "ended";

export interface FocusStats {
  done: number;
  replied: number;
  snoozed: number;
  thinking: number;
  inbox: number;
}

export class FocusSession {
  readonly view: View;
  /** Loaded queue, in order. */
  items: FocusItem[] = [];
  private index = new Map<string, number>();
  /** Not loaded yet (Rust's total minus what the last page brought). */
  more = 0;
  /** Index of the conversation on screen; `items.length` once nothing undecided is ahead. */
  pos = 0;
  readonly decided = new Map<string, Decision>();
  readonly skipped = new Set<string>();
  /** Decisions in order (Z goes back to them). */
  private history: string[] = [];
  phase: FocusPhase = "loading";
  /** Rust refused the view or the read failed. */
  error: string | null = null;
  /** The first page's `total`: the progress bar's whole. */
  startTotal = 0;

  constructor(view: View) {
    this.view = view;
  }

  /** Every id the session has seen (the `skip` of the next page request). */
  seenIds(): string[] {
    return this.items.map((i) => i.row.id);
  }

  /** A page arrived. `total`: Rust's count of the view minus what was skipped in the request. */
  append(items: FocusItem[], total: number): void {
    const first = this.phase === "loading";
    for (const it of items) {
      if (this.index.has(it.row.id)) continue;
      this.index.set(it.row.id, this.items.length);
      this.items.push(it);
    }
    this.more = Math.max(0, total - items.length);
    if (first) {
      this.startTotal = total;
      this.pos = 0;
    }
    this.phase = "walking";
    // Waiting at the end for this page: step onto its first undecided conversation.
    const at = this.nextFrom(first ? 0 : this.pos, false);
    this.pos = at;
    if (at >= this.items.length) this.phase = this.more > 0 ? "fetching" : "ended";
  }

  fail(message: string): void {
    this.error = message;
    this.phase = "ended";
  }

  get current(): FocusItem | null {
    return this.phase === "walking" ? (this.items[this.pos] ?? null) : null;
  }

  get currentId(): string | null {
    return this.current?.row.id ?? null;
  }

  has(id: string): boolean {
    return this.index.has(id);
  }

  row(id: string): ThreadRow | undefined {
    const i = this.index.get(id);
    return i === undefined ? undefined : this.items[i].row;
  }

  signals(id: string): FocusSignals | undefined {
    const i = this.index.get(id);
    return i === undefined ? undefined : this.items[i].signals;
  }

  /** Undecided and not skipped, from `start` on (`includeSkipped`: skipped ones count too). */
  private nextFrom(start: number, includeSkipped: boolean): number {
    for (let i = Math.max(0, start); i < this.items.length; i++) {
      const id = this.items[i].row.id;
      if (!this.decided.has(id) && (includeSkipped || !this.skipped.has(id))) return i;
    }
    return this.items.length;
  }

  /** Move to the next undecided conversation after the current one; at the end of the loaded
   *  queue, "fetching" when Rust has more, else "ended". */
  private advance(): void {
    this.pos = this.nextFrom(this.pos + 1, false);
    if (this.pos >= this.items.length) this.phase = this.more > 0 ? "fetching" : "ended";
  }

  /** Conversations left to decide (the current one and skipped ones included). */
  left(): number {
    let decidedHere = 0;
    for (const id of this.decided.keys()) if (this.index.has(id)) decidedHere++;
    return this.items.length - decidedHere + this.more;
  }

  /** The end card's summary: "3 done, 2 replied, 4 reminders set, …" (docs/remind-me.md §6.3). */
  static summary(st: FocusStats): string[] {
    return [
      st.done && `${st.done.toLocaleString("en-US")} done`,
      st.replied && `${st.replied.toLocaleString("en-US")} replied`,
      st.snoozed && `${st.snoozed.toLocaleString("en-US")} ${st.snoozed === 1 ? "reminder" : "reminders"} set`,
      st.thinking && `${st.thinking.toLocaleString("en-US")} to think about`,
      st.inbox && `${st.inbox.toLocaleString("en-US")} back in the Inbox`,
    ].filter(Boolean) as string[];
  }

  stats(): FocusStats {
    const s: FocusStats = { done: 0, replied: 0, snoozed: 0, thinking: 0, inbox: 0 };
    for (const d of this.decided.values()) s[d]++;
    return s;
  }

  /** A decision on `id` (any conversation of the session); the next one opens when it was the
   *  current one. False when `id` is not part of the walk. */
  decide(id: string, kind: Decision): boolean {
    if (!this.index.has(id) || this.decided.has(id)) return false;
    const wasCurrent = this.currentId === id;
    this.decided.set(id, kind);
    this.skipped.delete(id);
    this.history.push(id);
    if (wasCurrent) this.advance();
    return true;
  }

  /** J: leave the current one as it is (still left) and go on. */
  skip(): boolean {
    const id = this.currentId;
    if (!id) return false;
    this.skipped.add(id);
    this.advance();
    return true;
  }

  /** K: back to the previous undecided conversation (skipped ones included). */
  back(): boolean {
    const from = this.phase === "walking" ? this.pos : this.items.length;
    for (let i = from - 1; i >= 0; i--) {
      if (!this.decided.has(this.items[i].row.id)) {
        this.pos = i;
        this.phase = "walking";
        return true;
      }
    }
    return false;
  }

  /** Z undid these conversations' decision: the first one is current again. `stay`: the
   *  decision was taken back without the user asking (a send that failed later): the walk stays
   *  where it is and they wait with the skipped ones (K or the end card reaches them). */
  undecide(ids: string[], opts: { stay?: boolean } = {}): boolean {
    const undone = ids.filter((id) => this.decided.has(id));
    if (!undone.length) return false;
    for (const id of undone) {
      this.decided.delete(id);
      this.history = this.history.filter((h) => h !== id);
      if (opts.stay && id !== this.currentId) this.skipped.add(id);
    }
    if (opts.stay) return true;
    // Decided before a reorder: not part of this queue (it comes back with the next page).
    const back = undone.filter((id) => this.index.has(id));
    if (!back.length) return true;
    this.pos = Math.min(...back.map((id) => this.index.get(id)!));
    this.phase = "walking";
    return true;
  }

  /** The id of the newest decision (Z in focus returns to it). */
  lastDecided(): string | null {
    return this.history[this.history.length - 1] ?? null;
  }

  /** End card's ↵ with skipped ones: walk them again from the first. */
  revisitSkipped(): boolean {
    if (!this.skipped.size) return false;
    this.skipped.clear();
    this.pos = this.nextFrom(0, true);
    this.phase = this.pos < this.items.length ? "walking" : "ended";
    return this.phase === "walking";
  }

  /** Ids to warm next (the conversation after the current one and two more). */
  ahead(n = 3): string[] {
    const out: string[] = [];
    for (let i = this.pos + 1; i < this.items.length && out.length < n; i++) {
      const id = this.items[i].row.id;
      if (!this.decided.has(id) && !this.skipped.has(id)) out.push(id);
    }
    return out;
  }
}

/** The "why" chips of a conversation (docs/focus-mode.md §6). */
export function signalChips(s: FocusSignals | undefined): string[] {
  if (!s) return [];
  const out = [s.person ? "Person" : "Automated", s.direct ? "To you" : "Cc or list"];
  if (s.waiting) out.push("Waiting on you");
  if (s.ask) out.push("Asks you");
  if (s.known) out.push("You’ve written to them");
  return out;
}
