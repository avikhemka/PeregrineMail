// Focus mode's walk (docs/delight-and-focus.md §3.2, §4.4): one session per focus run. Rust
// routes the view once at the session's start (`t0`) and serves each order as pages of
// positions; this class holds what the UI knows of every order it has loaded, and the walk's
// state that is shared across orders (decided, skipped, history). No React and no bridge here
// (the store feeds pages in and reads `current`), so the rules are unit-tested on their own.
//
// Per order (`OrderWalk`): the loaded items by position, the position ranges a page accounted
// for (`covered`), the sections with what was left when the page was asked for, and a cursor.
// A section's loaded rows are always a prefix of it (pages start at a section's first row and
// skip what is loaded), so a position not covered is simply not loaded yet: the walk stops
// there and asks for the page that starts at that section ("fetching").

import type { ThreadRow, View } from "../../lib/api";
import type { FocusItem, FocusOrder, FocusQueue, FocusSection, FocusSessionArg, FocusSignals } from "./api";

/** What a key did to a conversation. "inbox": taken off the Think later pile (in that view). */
export type Decision = "done" | "replied" | "snoozed" | "thinking" | "inbox";

/** "checkpoint": Smart's "You're caught up on this week" card (§9.1). */
export type FocusPhase = "loading" | "walking" | "fetching" | "checkpoint" | "ended";

export interface FocusStats {
  done: number;
  replied: number;
  snoozed: number;
  thinking: number;
  inbox: number;
}

/** Sections 1-3 of Smart: the day's mail. */
export const EARLY_SECTIONS = new Set(["needs", "today", "week"]);
/** Gaps between decisions longer than this are not active time. */
export const IDLE_MS = 2 * 60_000;

export interface OrderWalk {
  order: FocusOrder;
  /** Loaded items sorted by position. */
  items: FocusItem[];
  posById: Map<string, number>;
  byPos: Map<number, FocusItem>;
  /** Merged [from, to) position ranges every page accounted for. */
  covered: [number, number][];
  sections: FocusSection[];
  /** The view's size in this order (the last section's end). */
  length: number;
  partial: boolean;
  /** Rust's `total` and the decided ids sent with the request it answered. */
  baseTotal: number;
  reqDecided: Set<string>;
  /** Where the walk was in this order (restored by a reorder back). */
  cursorId: string | null;
  /** Unloaded rests of sections `]` skipped: section id → first skipped position. */
  tails: Map<string, number>;
}

function newWalk(order: FocusOrder): OrderWalk {
  return { order, items: [], posById: new Map(), byPos: new Map(), covered: [], sections: [], length: 0, partial: false, baseTotal: 0, reqDecided: new Set(), cursorId: null, tails: new Map() };
}

/** Add [a, b) to merged ranges. */
function cover(ranges: [number, number][], a: number, b: number): [number, number][] {
  if (b <= a) return ranges;
  const out: [number, number][] = [];
  let cur: [number, number] = [a, b];
  for (const r of ranges) {
    if (r[1] < cur[0]) out.push(r);
    else if (r[0] > cur[1]) {
      out.push(cur);
      cur = r;
    } else cur = [Math.min(r[0], cur[0]), Math.max(r[1], cur[1])];
  }
  out.push(cur);
  return out.sort((x, y) => x[0] - y[0]);
}

/** End of the covered range holding `p`, or -1. */
function coveredTo(ranges: [number, number][], p: number): number {
  for (const r of ranges) if (p >= r[0] && p < r[1]) return r[1];
  return -1;
}

/** First index in sorted `items` with pos ≥ p. */
function lowerBound(items: FocusItem[], p: number): number {
  let lo = 0;
  let hi = items.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (items[m].pos < p) lo = m + 1;
    else hi = m;
  }
  return lo;
}

type Next = { kind: "item"; item: FocusItem } | { kind: "gap"; pos: number; section: string } | { kind: "end" };

export class FocusSession {
  readonly view: View;
  /** The session the core captured (id, start, zone). */
  readonly arg: FocusSessionArg;
  order: FocusOrder;
  readonly walks = new Map<FocusOrder, OrderWalk>();
  /** Shared across orders. */
  readonly decided = new Map<string, Decision>();
  readonly skipped = new Set<string>();
  /** Decisions in order (Z goes back to them). */
  private history: string[] = [];
  /** Every item seen in any order (row and signals for the shell). */
  private seen = new Map<string, FocusItem>();
  phase: FocusPhase = "loading";
  /** Rust refused the view or the read failed. */
  error: string | null = null;
  /** The first page's `total`: the progress whole. */
  startTotal = 0;
  /** A position the walk waits for (a gap being fetched) and its section. */
  waitingAt: { pos: number; section: string } | null = null;
  /** §9.1: shown at most once per session; where the walk resumes after it. */
  checkpointShown = false;
  /** The user went on from the card (↵ into the backlog, or the skipped ones). */
  private checkpointPassed = false;
  private afterCheckpoint: FocusItem | null = null;
  /** Active time (gaps over IDLE_MS left out) and decision times (pace). */
  activeMs = 0;
  decisionTimes: number[] = [];
  private lastActive: number;
  /** Z undid a conversation not loaded in the current order: the store loads it by id. */
  returning: string | null = null;
  /** Ids decided per section (in the order they were decided in). */
  private decidedSection = new Map<string, string>();

  constructor(view: View, arg: FocusSessionArg, order: FocusOrder) {
    this.view = view;
    this.arg = arg;
    this.order = order;
    this.lastActive = arg.t0;
    this.walks.set(order, newWalk(order));
  }

  get walk(): OrderWalk {
    let w = this.walks.get(this.order);
    if (!w) {
      w = newWalk(this.order);
      this.walks.set(this.order, w);
    }
    return w;
  }

  /** The loaded ids of the current order (the next page's `skip`). */
  seenIds(): string[] {
    return this.walk.items.map((i) => i.row.id);
  }

  /** A page arrived for `order` (the decided ids it was asked with). */
  append(q: FocusQueue, order: FocusOrder = this.order, reqDecided: Iterable<string> = this.decided.keys()): void {
    const w = this.walks.get(order) ?? newWalk(order);
    this.walks.set(order, w);
    const first = w.sections.length === 0 && w.items.length === 0;
    for (const it of q.items) {
      if (w.byPos.has(it.pos)) continue;
      w.byPos.set(it.pos, it);
      w.posById.set(it.row.id, it.pos);
      this.seen.set(it.row.id, it);
    }
    w.items = [...w.byPos.values()].sort((a, b) => a.pos - b.pos);
    w.covered = cover(w.covered, q.span[0], q.span[1]);
    // Rows asked for by id (`include`) sit outside the span: each covers its own position.
    for (const it of q.items) if (it.pos < q.span[0] || it.pos >= q.span[1]) w.covered = cover(w.covered, it.pos, it.pos + 1);
    w.sections = q.sections;
    w.length = q.sections.length ? q.sections[q.sections.length - 1].start + q.sections[q.sections.length - 1].total : 0;
    w.partial = q.partial;
    w.baseTotal = q.total;
    w.reqDecided = new Set(reqDecided);
    if (this.startTotal === 0 && first) this.startTotal = q.total + this.decided.size;
    if (order !== this.order) return;
    // Z brought back one that was not loaded in this order: it is current once it is here.
    if (this.returning && w.posById.has(this.returning) && !this.decided.has(this.returning)) {
      w.cursorId = this.returning;
      this.returning = null;
      this.skipped.delete(w.cursorId);
      this.phase = "walking";
      this.waitingAt = null;
      this.afterCheckpoint = null;
      return;
    }
    if (this.phase === "loading" || this.phase === "fetching") {
      const cont = this.phase === "fetching";
      const from = cont ? (this.waitingAt?.pos ?? 0) : this.resumeFrom(w);
      this.seek(from, false, cont);
    }
  }

  fail(message: string): void {
    this.error = message;
    this.phase = "ended";
  }

  /** Where an order's walk resumes: its saved cursor if still undecided, else the first
   *  undecided after it, else the first undecided. */
  private resumeFrom(w: OrderWalk): number {
    if (w.cursorId) {
      const p = w.posById.get(w.cursorId);
      if (p !== undefined) return p;
    }
    return 0;
  }

  get current(): FocusItem | null {
    if (this.phase !== "walking") return null;
    const id = this.walk.cursorId;
    if (!id) return null;
    const p = this.walk.posById.get(id);
    return p === undefined ? null : (this.walk.byPos.get(p) ?? null);
  }

  get currentId(): string | null {
    return this.current?.row.id ?? null;
  }

  has(id: string): boolean {
    return this.seen.has(id);
  }

  row(id: string): ThreadRow | undefined {
    return this.seen.get(id)?.row;
  }

  signals(id: string): FocusSignals | undefined {
    return this.seen.get(id)?.signals;
  }

  item(id: string): FocusItem | undefined {
    return this.seen.get(id);
  }

  /** The section of `id` in the current order (when loaded there). */
  sectionOf(id: string, w: OrderWalk = this.walk): string | null {
    const p = w.posById.get(id);
    return p === undefined ? null : (w.byPos.get(p)?.section ?? null);
  }

  private sectionAt(w: OrderWalk, pos: number): FocusSection | undefined {
    return w.sections.find((s) => pos >= s.start && pos < s.start + s.total);
  }

  private inTail(w: OrderWalk, it: FocusItem): boolean {
    const t = w.tails.get(it.section);
    return t !== undefined && it.pos >= t;
  }

  /** The first walkable position at or after `p` in the current order. */
  private next(p: number, includeSkipped = false): Next {
    const w = this.walk;
    let pos = Math.max(0, p);
    while (pos < w.length) {
      const end = coveredTo(w.covered, pos);
      if (end < 0) {
        const sec = this.sectionAt(w, pos);
        if (!sec) return { kind: "end" };
        // The unloaded rest of a section `]` skipped: past it.
        const tail = w.tails.get(sec.id);
        if (!includeSkipped && tail !== undefined && pos >= tail) {
          pos = sec.start + sec.total;
          continue;
        }
        return { kind: "gap", pos, section: sec.id };
      }
      for (let i = lowerBound(w.items, pos); i < w.items.length && w.items[i].pos < end; i++) {
        const it = w.items[i];
        if (this.decided.has(it.row.id)) continue;
        if (!includeSkipped && (this.skipped.has(it.row.id) || this.inTail(w, it))) continue;
        return { kind: "item", item: it };
      }
      pos = end;
    }
    return { kind: "end" };
  }

  /** Put the walk on the first walkable position at or after `p`; past the end, it wraps to
   *  the first walkable one before `p` (rows behind the cursor are never stranded). */
  private seek(p: number, includeSkipped = false, mayCheckpoint = false): void {
    const w = this.walk;
    const prev = this.current;
    let n = this.next(p, includeSkipped);
    if (n.kind === "end" && p > 0) n = this.next(0, includeSkipped);
    if (n.kind === "item") {
      if (mayCheckpoint && this.shouldCheckpoint(prev, n.item)) {
        this.checkpointShown = true;
        this.afterCheckpoint = n.item;
        w.cursorId = null;
        this.waitingAt = null;
        this.phase = "checkpoint";
        return;
      }
      w.cursorId = n.item.row.id;
      this.waitingAt = null;
      this.phase = "walking";
    } else if (n.kind === "gap") {
      this.waitingAt = { pos: n.pos, section: n.section };
      this.phase = "fetching";
    } else {
      this.waitingAt = null;
      this.phase = "ended";
    }
  }

  /** §9.1: Smart, the walk leaves sections 1-3 for the backlog, one of them was decided in
   *  this session, once. */
  private shouldCheckpoint(prev: FocusItem | null, next: FocusItem): boolean {
    if (this.order !== "smart" || this.checkpointShown || EARLY_SECTIONS.has(next.section) || next.section === "back" || next.section === "pile") return false;
    if (prev && !EARLY_SECTIONS.has(prev.section)) return false;
    if (this.sectionsLeftAhead(EARLY_SECTIONS) > 0) return false;
    for (const s of this.decidedSection.values()) if (EARLY_SECTIONS.has(s)) return true;
    return false;
  }

  /** Undecided, unskipped conversations of these sections still to come in the walk. */
  private sectionsLeftAhead(ids: Set<string>): number {
    let n = 0;
    for (const s of this.walk.sections) {
      if (!ids.has(s.id)) continue;
      n += Math.max(0, this.sectionLeft(s.id) - this.sectionSkipped(s.id));
    }
    return n;
  }

  /** Move to the next walkable conversation after the current one. */
  private advance(fromPos?: number): void {
    const w = this.walk;
    const cur = this.current;
    const p = fromPos ?? (cur ? cur.pos + 1 : 0);
    // The checkpoint compares against the conversation being left.
    const prevId = w.cursorId;
    this.seek(p, false, true);
    if (this.phase !== "walking" && this.phase !== "checkpoint") w.cursorId = prevId;
  }

  /** Conversations left to decide (skipped ones included); the same in every order. */
  left(): number {
    const w = this.walk;
    let n = w.baseTotal;
    for (const id of this.decided.keys()) if (!w.reqDecided.has(id)) n--;
    for (const id of w.reqDecided) if (!this.decided.has(id)) n++;
    return Math.max(0, n);
  }

  /** What is left in a section of the current order (decisions counted at once, locally). */
  sectionLeft(id: string): number {
    const w = this.walk;
    const s = w.sections.find((x) => x.id === id);
    if (!s) return 0;
    let n = s.left;
    for (const d of this.decided.keys()) if (!w.reqDecided.has(d) && this.sectionOf(d, w) === id) n--;
    for (const d of w.reqDecided) if (!this.decided.has(d) && this.sectionOf(d, w) === id) n++;
    return Math.max(0, n);
  }

  /** Undecided loaded conversations of a section in the current order. */
  private loadedUndecided(id: string): number {
    let n = 0;
    for (const it of this.walk.items) if (it.section === id && !this.decided.has(it.row.id)) n++;
    return n;
  }

  /** Skipped conversations of a section (ids, and the unloaded rest `]` passed). */
  sectionSkipped(id: string): number {
    const w = this.walk;
    let n = 0;
    for (const it of w.items) if (it.section === id && !this.decided.has(it.row.id) && (this.skipped.has(it.row.id) || this.inTail(w, it))) n++;
    if (w.tails.has(id)) n += Math.max(0, this.sectionLeft(id) - this.loadedUndecided(id));
    return n;
  }

  /** Every skipped conversation of the current order's walk. */
  skippedCount(): number {
    const w = this.walk;
    let n = 0;
    for (const it of w.items) if (!this.decided.has(it.row.id) && (this.skipped.has(it.row.id) || this.inTail(w, it))) n++;
    for (const id of w.tails.keys()) n += Math.max(0, this.sectionLeft(id) - this.loadedUndecided(id));
    // Skipped in another order and not loaded here.
    for (const id of this.skipped) if (!w.posById.has(id) && !this.decided.has(id)) n++;
    return n;
  }

  /** The current section (the walk's, or the one it waits for). */
  currentSection(): FocusSection | null {
    const w = this.walk;
    const cur = this.current;
    const id = cur?.section ?? this.waitingAt?.section ?? (this.phase === "checkpoint" ? this.afterCheckpoint?.section : null);
    return (id && w.sections.find((s) => s.id === id)) || null;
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

  /** Decided in this session in sections 1-3 (Smart). */
  decidedEarly(): number {
    let n = 0;
    for (const [id, s] of this.decidedSection) if (this.decided.has(id) && EARLY_SECTIONS.has(s)) n++;
    return n;
  }

  /** A decision on `id` (any conversation of the session); the next one opens when it was the
   *  current one. False when `id` is not part of the walk. */
  decide(id: string, kind: Decision, now = Date.now()): boolean {
    if (!this.seen.has(id) || this.decided.has(id)) return false;
    const wasCurrent = this.currentId === id;
    this.decided.set(id, kind);
    this.skipped.delete(id);
    this.history.push(id);
    const sec = this.sectionOf(id) ?? this.seen.get(id)?.section;
    if (sec) this.decidedSection.set(id, sec);
    const gap = now - this.lastActive;
    if (gap > 0 && gap <= IDLE_MS) this.activeMs += gap;
    this.lastActive = now;
    this.decisionTimes.push(now);
    if (this.decisionTimes.length > 40) this.decisionTimes.shift();
    if (wasCurrent) this.advance();
    return true;
  }

  /** J: leave the current one as it is (still left) and go on. On the checkpoint: go on. */
  skip(): boolean {
    if (this.phase === "checkpoint") return this.continueAfterCheckpoint();
    const id = this.currentId;
    if (!id) return false;
    this.skipped.add(id);
    this.lastActive = Date.now();
    this.advance();
    return true;
  }

  /** K: back to the previous undecided conversation (skipped ones included). */
  back(): boolean {
    const w = this.walk;
    const cur = this.current;
    const from = cur ? cur.pos : this.phase === "checkpoint" && this.afterCheckpoint ? this.afterCheckpoint.pos : w.length;
    for (let i = lowerBound(w.items, from) - 1; i >= 0; i--) {
      const it = w.items[i];
      if (!this.decided.has(it.row.id)) {
        w.cursorId = it.row.id;
        this.phase = "walking";
        this.waitingAt = null;
        return true;
      }
    }
    return false;
  }

  /** `]`: the rest of the current section counts as skipped (as if J went through it), and
   *  the walk goes to the next section's first conversation. */
  nextSection(): boolean {
    if (this.phase !== "walking" && this.phase !== "fetching") return false;
    const w = this.walk;
    const sec = this.currentSection();
    if (!sec) return false;
    const idx = w.sections.indexOf(sec);
    const cur = this.current;
    this.skipRest(sec, cur ? cur.pos : (this.waitingAt?.pos ?? sec.start));
    const nextSec = w.sections[idx + 1];
    this.lastActive = Date.now();
    this.seek(nextSec ? nextSec.start : w.length);
    return true;
  }

  /** Mark a section's conversations from `from` on as skipped. */
  private skipRest(sec: FocusSection, from: number): void {
    const w = this.walk;
    for (const it of w.items) if (it.section === sec.id && it.pos >= from && !this.decided.has(it.row.id)) this.skipped.add(it.row.id);
    const end = sec.start + sec.total;
    // Where loading of this section stopped: the unloaded rest is a tail.
    let loadedTo = from;
    while (loadedTo < end) {
      const e = coveredTo(w.covered, loadedTo);
      if (e < 0) break;
      loadedTo = e;
    }
    if (loadedTo < end) w.tails.set(sec.id, Math.min(w.tails.get(sec.id) ?? Infinity, loadedTo));
  }

  /** `[`: the first undecided conversation of the previous non-empty section. */
  prevSection(): boolean {
    if (this.phase === "loading") return false;
    const w = this.walk;
    const sec = this.currentSection() ?? w.sections[w.sections.length - 1] ?? null;
    if (!sec) return false;
    let idx = w.sections.indexOf(sec);
    if (this.phase === "ended") idx = w.sections.length;
    for (let j = idx - 1; j >= 0; j--) {
      const s = w.sections[j];
      if (this.sectionLeft(s.id) === 0) continue;
      this.jumpTo(s.id);
      return true;
    }
    return false;
  }

  /** Go to a section's first undecided conversation (its skipped ones walk again). A jump
   *  forward counts the sections passed over as skipped. */
  jumpTo(id: string): boolean {
    const w = this.walk;
    const target = w.sections.find((s) => s.id === id);
    if (!target) return false;
    const cur = this.currentSection();
    if (cur && cur.start < target.start && (this.phase === "walking" || this.phase === "fetching")) {
      const c = this.current;
      for (const s of w.sections) {
        if (s.start >= cur.start && s.start < target.start) this.skipRest(s, s === cur && c ? c.pos : s.start);
      }
    }
    for (const it of w.items) if (it.section === id) this.skipped.delete(it.row.id);
    w.tails.delete(id);
    this.lastActive = Date.now();
    this.seek(target.start);
    return true;
  }

  /** Checkpoint ↵ / J: carry on into the backlog. */
  continueAfterCheckpoint(): boolean {
    if (this.phase !== "checkpoint") return false;
    const next = this.afterCheckpoint;
    this.afterCheckpoint = null;
    this.checkpointPassed = true;
    if (!next) {
      this.phase = "ended";
      return true;
    }
    this.seek(next.pos);
    return true;
  }

  /** Skipped conversations in sections 1-3 (the checkpoint offers them first). */
  earlySkipped(): number {
    let n = 0;
    for (const s of this.walk.sections) if (EARLY_SECTIONS.has(s.id)) n += this.sectionSkipped(s.id);
    return n;
  }

  /** The checkpoint's next section (where ↵ continues). */
  checkpointNext(): FocusSection | null {
    const id = this.afterCheckpoint?.section;
    return (id && this.walk.sections.find((s) => s.id === id)) || null;
  }

  /** Z undid these conversations' decision: the first one is current again. `stay`: the
   *  decision was taken back without the user asking (a send that failed later): the walk stays
   *  where it is and they wait with the skipped ones (K or the end card reaches them). */
  undecide(ids: string[], opts: { stay?: boolean } = {}): boolean {
    const undone = ids.filter((id) => this.decided.has(id));
    if (!undone.length) return false;
    // Z on the card (or before going on from it) brings back a row of sections 1-3: deciding it
    // again earns the card again (§9.1). Once the walk went on past it, it stays shown.
    if (!this.checkpointPassed && undone.some((id) => EARLY_SECTIONS.has(this.decidedSection.get(id) ?? ""))) this.checkpointShown = false;
    for (const id of undone) {
      this.decided.delete(id);
      this.decidedSection.delete(id);
      this.history = this.history.filter((h) => h !== id);
      if (opts.stay && id !== this.currentId) this.skipped.add(id);
    }
    if (this.decisionTimes.length) this.decisionTimes.pop();
    if (opts.stay) return true;
    const w = this.walk;
    const back = undone.map((id) => w.posById.get(id)).filter((p): p is number => p !== undefined);
    if (!back.length) {
      // Decided in another order and never loaded in this one: the store asks for it by id.
      this.returning = undone.find((id) => this.seen.has(id)) ?? null;
      return true;
    }
    const p = Math.min(...back);
    const it = w.byPos.get(p)!;
    this.skipped.delete(it.row.id);
    w.cursorId = it.row.id;
    this.phase = "walking";
    this.waitingAt = null;
    this.afterCheckpoint = null;
    return true;
  }

  /** The id of the newest decision (Z in focus returns to it). */
  lastDecided(): string | null {
    return this.history[this.history.length - 1] ?? null;
  }

  /** End card's / checkpoint's ↵ with skipped ones: walk them again from the first. On the
   *  checkpoint only sections 1-3's are taken back. */
  revisitSkipped(): boolean {
    const w = this.walk;
    const early = this.phase === "checkpoint";
    if (early ? this.earlySkipped() === 0 : this.skippedCount() === 0 && this.left() === 0) return false;
    for (const it of w.items) if (!early || EARLY_SECTIONS.has(it.section)) this.skipped.delete(it.row.id);
    if (!early) this.skipped.clear();
    for (const id of [...w.tails.keys()]) if (!early || EARLY_SECTIONS.has(id)) w.tails.delete(id);
    if (early) {
      this.checkpointShown = true;
      this.checkpointPassed = true;
    }
    this.afterCheckpoint = null;
    this.seek(0);
    return this.phase === "walking" || this.phase === "fetching";
  }

  /** Save this order's cursor and switch to another (the walk's state is shared). Every order
   *  keeps its own cursor (§3.2, I3): a return resumes on that order's conversation, and an
   *  order never visited starts at its first undecided one (I4), never on the conversation the
   *  other order happened to show. True when the order has no page yet (the store asks). */
  reorder(order: FocusOrder): boolean {
    if (order === this.order) return false;
    const w = this.walk;
    const cur = this.current;
    if (cur) w.cursorId = cur.row.id;
    else if (this.phase === "checkpoint" && this.afterCheckpoint) w.cursorId = this.afterCheckpoint.row.id;
    this.order = order;
    const nw = this.walk;
    this.afterCheckpoint = null;
    this.waitingAt = null;
    if (!nw.sections.length) {
      this.phase = "loading";
      return true;
    }
    this.seek(this.resumeFrom(nw));
    return false;
  }

  /** Whether the current order's section counts miss decisions made elsewhere: decided ids its
   *  last page did not know of and that are not loaded here (their section in this order is
   *  unknown until Rust says). The store then asks for a one-row page to refresh the counts. */
  sectionsStale(): boolean {
    const w = this.walk;
    if (!w.sections.length) return false;
    for (const id of this.decided.keys()) if (!w.reqDecided.has(id) && !w.posById.has(id)) return true;
    return false;
  }

  /** Conversations decided in a section (by the section they were decided in). */
  decidedIn(section: string): number {
    let n = 0;
    for (const [id, s] of this.decidedSection) if (s === section && this.decided.has(id)) n++;
    return n;
  }

  /** Where each other loaded order would resume (warmed, so a click on it paints from cache). */
  otherHeads(): string[] {
    const out: string[] = [];
    for (const [o, w] of this.walks) {
      if (o === this.order || !w.sections.length) continue;
      const p = this.resumeFrom(w);
      for (let i = lowerBound(w.items, p); i < w.items.length; i++) {
        const it = w.items[i];
        if (!this.decided.has(it.row.id) && !this.skipped.has(it.row.id)) {
          out.push(it.row.id);
          break;
        }
      }
    }
    return out;
  }

  /** Ids to warm next (the conversation after the current one and two more). */
  ahead(n = 3): string[] {
    const cur = this.current;
    if (!cur) return [];
    const out: string[] = [];
    const w = this.walk;
    for (let i = lowerBound(w.items, cur.pos + 1); i < w.items.length && out.length < n; i++) {
      const it = w.items[i];
      if (!this.decided.has(it.row.id) && !this.skipped.has(it.row.id) && !this.inTail(w, it)) out.push(it.row.id);
    }
    return out;
  }

  /** Loaded walkable conversations ahead of the current one (prefetch decides on it), and
   *  the section of the first unloaded position ahead (null: none). */
  lookahead(n: number): { count: number; gap: string | null } {
    const cur = this.current;
    let p = cur ? cur.pos + 1 : (this.waitingAt?.pos ?? 0);
    let count = 0;
    while (count < n) {
      const nx = this.next(p);
      if (nx.kind === "item") {
        count++;
        p = nx.item.pos + 1;
      } else return { count, gap: nx.kind === "gap" ? nx.section : null };
    }
    return { count, gap: null };
  }

  /** The first conversations of the next section (warmed when the current one is nearly done). */
  nextSectionHead(n = 3): string[] {
    const w = this.walk;
    const sec = this.currentSection();
    if (!sec) return [];
    const nextSec = w.sections[w.sections.indexOf(sec) + 1];
    if (!nextSec) return [];
    const out: string[] = [];
    for (let i = lowerBound(w.items, nextSec.start); i < w.items.length && out.length < n && w.items[i].section === nextSec.id; i++) {
      if (!this.decided.has(w.items[i].row.id)) out.push(w.items[i].row.id);
    }
    return out;
  }

  /** Whether the next section's first page is loaded. */
  nextSectionLoaded(): string | null {
    const w = this.walk;
    const sec = this.currentSection();
    if (!sec) return null;
    const nextSec = w.sections[w.sections.indexOf(sec) + 1];
    if (!nextSec) return null;
    return coveredTo(w.covered, nextSec.start) < 0 ? nextSec.id : null;
  }
}

/** Waiting time for a chip: "3 d", "5 h", "20 min". */
export function waitFor(secs: number): string {
  if (secs >= 86_400) return `${Math.floor(secs / 86_400)} d`;
  if (secs >= 3600) return `${Math.floor(secs / 3600)} h`;
  return `${Math.max(1, Math.floor(secs / 60))} min`;
}

/** The "why" chips of a conversation (§4.3): up to three reasons, from captured signals only;
 *  an unknown signal (null) is never shown. The batch chip comes on its own. */
export function signalChips(s: FocusSignals | undefined, section?: string): string[] {
  if (!s) return [];
  const out: string[] = [];
  const waitingOnYou = s.person === true && s.waiting && (s.direct === true || s.ask);
  if (section?.startsWith("m:") && waitingOnYou) out.push(`Still waiting on you · ${waitFor(s.waitingSecs)}`);
  else if (s.waiting && s.person === true) out.push(`Waiting ${waitFor(s.waitingSecs)}`);
  if (s.direct === true) out.push("To you");
  if (s.ask) out.push("Asks you (AI)");
  if (s.known) out.push("You’ve written to them");
  if (s.person === false) out.push("Automated");
  return out.slice(0, 3);
}

/** The batch chip: "GitHub · 3 of 12". */
export function batchChip(it: FocusItem | null | undefined): string | null {
  return it?.batch ? `${it.batch.label} · ${it.batch.index + 1} of ${it.batch.size}` : null;
}
