// Optimistic overlay store (PRD §7.3, ACT-2/3/5). Pure TypeScript: no React, no Tauri, no timers.
//
// Lifecycle of one entry (one per engine task):
//   dispatched ─(Task delta remote|complete, or mail:changed naming its thread)→ acked
//   acked      ─(Task delta complete, no error)→ settled ─(a projection as of a later version)→ dropped
//   any        ─(Task complete with error | cancelled)→ reverted + notice
//   dispatched ─(no ack within ackTimeoutMs)→ "still working" notice; patch and undo history kept
//              ─(no ack within hardTimeoutMs)→ patch dropped (the list shows what the DB has);
//                the undo record stays, and a late ack is handled like a timely one
//
// Undo of a folder move needs the engine's undoPlacements (first Task delta). An undo issued
// before that delta is held and dispatched when it arrives (takeReady()).
//
// No-flicker rule: `version` increases on every dispatch and every reconcile event. Callers capture
// `overlay.version` before issuing a query and pass it as `asOf` to project(). Once acked, an entry
// records `ackVersion` (the engine has committed the change locally, so any query issued after it
// sees it). A patch is applied while `asOf < ackVersion` (the rows predate the engine change) and
// skipped once `asOf >= ackVersion` (the rows already show it). A settled entry is deleted the first
// time it is projected with `asOf >= ackVersion`. So a confirmation that arrives before the requery
// never reverts the view: the stale rows keep getting the patch until fresh rows replace them.

import type { MailChangedEvent, ThreadRow, View } from "../api";
import type { Action, SentRecord } from "./actions";
import type { ActionContext } from "./context";
import type { PlannedTask, TaskError, TaskUpdate, UndoPlacements } from "./types";

export type OverlayEvent = { kind: "task"; task: TaskUpdate } | { kind: "mail"; event: MailChangedEvent };

export interface Notice {
  /** `slow`: no ack yet; nothing was reverted and the task may still run. */
  kind: "failed" | "slow";
  taskId: string;
  threadIds: string[];
  action: Action;
  message: string;
  error?: TaskError | null;
  /** Flag actions only: tasks the overlay queued to put the engine's local copy back
   *  (the engine reverts folder moves itself but leaves flags until its next scan). Send them. */
  compensation?: PlannedTask[];
}

export interface OverlayOptions {
  ctx: ActionContext;
  now?: () => number;
  newId?: () => string;
  /** Tell the user the engine is slow after this many ms without an ack. Default 10 s. */
  ackTimeoutMs?: number;
  /** Stop showing the patch of an action never acknowledged after this many ms. Default 2 min. */
  hardTimeoutMs?: number;
  /** Undo history length. Default 20. */
  undoLimit?: number;
}

export interface ProjectWindow {
  /** Offset of `rows` within the full list. Default 0. */
  offset?: number;
  /** `rows` reaches the end of the list. Default true. */
  atEnd?: boolean;
}

interface UndoRecord {
  action: Action;
  planned: PlannedTask[];
  placements: Map<string, UndoPlacements>;
  failed: Set<string>;
  /** Tasks the engine reported on (a Task delta past the queue): undoPlacements are final. */
  seen: Set<string>;
}

interface Entry {
  taskId: string;
  accountId: string;
  action: Action;
  threadIds: string[];
  createdAt: number;
  ackVersion: number | null;
  settled: boolean;
  undone: boolean;
  /** The "still working" notice went out. */
  warned: boolean;
  record: UndoRecord;
  planned: PlannedTask;
}

const defaultId = () => globalThis.crypto.randomUUID();

export class Overlay {
  private ctx: ActionContext;
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly ackTimeoutMs: number;
  private readonly hardTimeoutMs: number;
  private readonly undoLimit: number;

  private entries = new Map<string, Entry>();
  private records = new Map<string, UndoRecord>(); // taskId → record (outlives entries)
  private undoStack: UndoRecord[] = [];
  /** Undos waiting for their original's undoPlacements. */
  private deferred: UndoRecord[] = [];
  private ready: { action: Action; planned: PlannedTask[] }[] = [];
  private listeners = new Set<() => void>();
  private _version = 0;

  // Projection index, rebuilt lazily after mutations.
  private dirty = true;
  private byThread = new Map<string, Entry[]>();
  private insertable: string[] = [];

  constructor(opts: OverlayOptions) {
    this.ctx = opts.ctx;
    this.now = opts.now ?? Date.now;
    this.newId = opts.newId ?? defaultId;
    this.ackTimeoutMs = opts.ackTimeoutMs ?? 10_000;
    this.hardTimeoutMs = Math.max(this.ackTimeoutMs, opts.hardTimeoutMs ?? 120_000);
    this.undoLimit = opts.undoLimit ?? 20;
  }

  /** Data version. Capture before issuing a query; pass as `asOf` to project(). */
  get version(): number {
    return this._version;
  }
  get pendingCount(): number {
    return this.entries.size;
  }
  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }
  /** Labels of the undo history, newest last. */
  get history(): string[] {
    return this.undoStack.map((r) => r.action.label);
  }

  setContext(ctx: ActionContext): void {
    this.ctx = ctx;
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Registers the action's patches and returns the tasks to send to the engine (in order).
   *  Throws OverlayError (and changes nothing) if the tasks can't be built. */
  dispatch(action: Action, opts: { undoable?: boolean } = {}): PlannedTask[] {
    const planned = action.toTasks(this.newId);
    const record: UndoRecord = { action, planned, placements: new Map(), failed: new Set(), seen: new Set() };
    const at = this.now();
    for (const p of planned) {
      this.entries.set(p.task.id, {
        taskId: p.task.id,
        accountId: p.task.aid,
        action,
        threadIds: p.threadIds,
        createdAt: at,
        ackVersion: null,
        settled: false,
        undone: false,
        warned: false,
        record,
        planned: p,
      });
      this.records.set(p.task.id, record);
    }
    if (opts.undoable !== false && planned.length > 0) {
      this.undoStack.push(record);
      while (this.undoStack.length > this.undoLimit) this.forget(this.undoStack.shift()!);
    }
    this.changed();
    return planned;
  }

  /** Undo the newest action in the history: enqueue its inverse. Returns the tasks to send
   *  (`action` null and no tasks when the undo waits for the original's undoPlacements; the
   *  inverse then comes out of takeReady() once the Task delta arrives). */
  undo(): { action: Action | null; undone: Action; planned: PlannedTask[] } | null {
    while (this.undoStack.length > 0) {
      const record = this.undoStack.pop()!;
      if (record.planned.every((p) => record.failed.has(p.task.id))) {
        this.forget(record);
        continue;
      }
      for (const p of record.planned) {
        const e = this.entries.get(p.task.id);
        if (e) e.undone = true; // its patch stops; a later failure of the original is moot
      }
      this.dirty = true;
      if (!this.undoReady(record)) {
        this.deferred.push(record);
        this.changed();
        return { action: null, undone: record.action, planned: [] };
      }
      this.forget(record);
      const r = this.runUndo(record);
      return { action: r.action, undone: record.action, planned: r.planned };
    }
    return null;
  }

  /** True while an undo waits for the engine. */
  get undoPending(): boolean {
    return this.deferred.length > 0;
  }

  /** Inverses of held undos that became ready (send them). */
  takeReady(): { action: Action; planned: PlannedTask[] }[] {
    const out = this.ready;
    this.ready = [];
    return out;
  }

  /** Every folder move of the record has reported (or failed): its undoPlacements are known. */
  private undoReady(record: UndoRecord): boolean {
    return record.planned.every(
      (p) =>
        p.task.__cls !== "ChangeFolderTask" ||
        record.failed.has(p.task.id) ||
        record.placements.has(p.task.id) ||
        record.seen.has(p.task.id),
    );
  }

  private runUndo(record: UndoRecord): { action: Action; planned: PlannedTask[] } {
    const sent: SentRecord = { planned: record.planned, placements: record.placements, failed: record.failed };
    const inverse = record.action.inverse(sent);
    const planned = this.dispatch(inverse, { undoable: false });
    return { action: inverse, planned };
  }

  private flushDeferred(): void {
    if (this.deferred.length === 0) return;
    const still: UndoRecord[] = [];
    for (const record of this.deferred) {
      if (record.planned.every((p) => record.failed.has(p.task.id))) {
        this.forget(record);
        continue; // nothing happened, nothing to undo
      }
      if (!this.undoReady(record)) {
        still.push(record);
        continue;
      }
      this.forget(record);
      try {
        this.ready.push(this.runUndo(record));
      } catch {
        /* nothing left to undo */
      }
    }
    this.deferred = still;
  }

  reconcile(ev: OverlayEvent): Notice[] {
    this._version++;
    const notices: Notice[] = [];
    if (ev.kind === "mail") {
      const ids = new Set(ev.event.threadIds);
      if (ids.size > 0) {
        for (const e of this.entries.values()) {
          if (e.ackVersion === null && e.accountId === ev.event.accountId && e.threadIds.some((t) => ids.has(t))) {
            e.ackVersion = this._version;
          }
        }
      }
    } else {
      this.onTask(ev.task, notices);
      this.flushDeferred();
    }
    this.changed(false);
    return notices;
  }

  /**
   * Entries the engine has not acknowledged: past ackTimeoutMs one "slow" notice (nothing is
   * reverted: the task is still queued in the engine and may yet run); past hardTimeoutMs the
   * patch is dropped so the list shows the DB as it is. The undo record stays either way.
   * Call at nextDeadline().
   */
  tick(): Notice[] {
    const now = this.now();
    const notices: Notice[] = [];
    let changed = false;
    for (const e of [...this.entries.values()]) {
      if (e.ackVersion !== null) continue;
      const age = now - e.createdAt;
      if (age >= this.hardTimeoutMs) {
        this.remove(e);
        changed = true;
      } else if (age >= this.ackTimeoutMs && !e.warned) {
        e.warned = true;
        if (!e.undone && !notices.some((n) => n.action === e.action)) {
          notices.push({
            kind: "slow",
            taskId: e.taskId,
            threadIds: e.threadIds,
            action: e.action,
            message: `${e.action.label}: still waiting for the mail engine. It will finish when the engine catches up.`,
          });
        }
      }
    }
    if (changed) {
      this._version++;
      this.changed(false);
    }
    return notices;
  }

  /** Earliest time tick() has work to do, or null. */
  nextDeadline(): number | null {
    let min: number | null = null;
    for (const e of this.entries.values()) {
      if (e.ackVersion !== null) continue;
      const d = e.createdAt + (e.warned ? this.hardTimeoutMs : this.ackTimeoutMs);
      if (min === null || d < min) min = d;
    }
    return min;
  }

  /** Pending patches on top of `rows` (a query result for `view`, issued at version `asOf`).
   *  O(rows + pending threads). Returns `rows` itself when nothing changes. */
  project(rows: readonly ThreadRow[], view: View, asOf: number, win: ProjectWindow = {}): readonly ThreadRow[] {
    this.gc(asOf);
    if (this.entries.size === 0) return rows;
    if (this.dirty) this.reindex();
    const rv = this.ctx.resolveView(view);
    let out: ThreadRow[] | null = null;
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const list = this.byThread.get(row.id);
      const next = list ? this.fold(row, row.id, list, rv, asOf) : row;
      if (next !== row && out === null) out = rows.slice(0, i);
      if (out !== null && next !== null) out.push(next);
    }
    if (this.insertable.length > 0) {
      const inserts = this.inserts(rows, rv, asOf, win);
      if (inserts.length > 0) out = merge(out ?? rows.slice(), inserts);
    }
    return out ?? rows;
  }

  // --- internals ---

  private onTask(u: TaskUpdate, notices: Notice[]): void {
    const record = this.records.get(u.id);
    if (record && u.undoPlacements) record.placements.set(u.id, u.undoPlacements);
    if (record && (u.undoPlacements || u.status !== "local")) record.seen.add(u.id);
    const e = this.entries.get(u.id);
    if (!e) {
      // Patch already dropped (hard timeout) but the engine got to it after all: it did
      // happen, so undo may include it.
      if (record && u.status === "complete" && !u.error) record.failed.delete(u.id);
      if (record && (u.status === "cancelled" || (u.status === "complete" && u.error))) record.failed.add(u.id);
      return;
    }
    if (u.status === "local") return; // queued; local phase not committed yet
    if (u.status === "cancelled") {
      record?.failed.add(u.id);
      this.remove(e);
      return;
    }
    if (u.status === "complete" && u.error) {
      this.fail(e, notices, "failed", u.error);
      return;
    }
    if (e.ackVersion === null) e.ackVersion = this._version;
    if (u.status === "complete") e.settled = true;
  }

  private fail(e: Entry, notices: Notice[], kind: "failed", error: TaskError | null): void {
    e.record.failed.add(e.taskId);
    this.remove(e);
    if (e.record.planned.every((p) => e.record.failed.has(p.task.id))) {
      const i = this.undoStack.indexOf(e.record);
      if (i >= 0) this.undoStack.splice(i, 1);
    }
    if (e.undone) return;
    const notice: Notice = {
      kind,
      taskId: e.taskId,
      threadIds: e.threadIds,
      action: e.action,
      error,
      message: failureMessage(e.action, error),
    };
    if (e.action.kind === "unread" || e.action.kind === "star") {
      const back = e.action.inverse({ planned: [e.planned], placements: new Map(), failed: new Set() });
      notice.compensation = this.dispatch(back, { undoable: false });
    }
    notices.push(notice);
  }

  private remove(e: Entry): void {
    this.entries.delete(e.taskId);
    this.dirty = true;
  }

  private forget(record: UndoRecord): void {
    for (const p of record.planned) if (!this.entries.has(p.task.id)) this.records.delete(p.task.id);
  }

  private gc(asOf: number): void {
    for (const e of this.entries.values()) {
      if (e.settled && e.ackVersion !== null && e.ackVersion <= asOf) {
        this.entries.delete(e.taskId);
        if (!this.undoStack.includes(e.record)) this.records.delete(e.taskId);
        this.dirty = true;
      }
    }
  }

  private reindex(): void {
    this.byThread.clear();
    const insertable = new Set<string>();
    for (const e of this.entries.values()) {
      for (const t of e.threadIds) {
        const list = this.byThread.get(t);
        if (list) list.push(e);
        else this.byThread.set(t, [e]);
        if (e.action.snapshots.has(t)) insertable.add(t);
      }
    }
    this.insertable = [...insertable];
    this.dirty = false;
  }

  private fold(row: ThreadRow | null, id: string, list: Entry[], rv: ReturnType<ActionContext["resolveView"]>, asOf: number) {
    let cur = row;
    for (const e of list) {
      if (e.undone) continue; // its inverse (if anything moved) carries the display now
      if (e.ackVersion !== null && e.ackVersion <= asOf) continue; // rows already reflect it
      cur = e.action.apply(cur, id, rv);
    }
    return cur;
  }

  private inserts(rows: readonly ThreadRow[], rv: ReturnType<ActionContext["resolveView"]>, asOf: number, win: ProjectWindow): ThreadRow[] {
    const present = new Set<string>();
    for (const r of rows) present.add(r.id);
    const offset = win.offset ?? 0;
    const atEnd = win.atEnd ?? true;
    const first = rows[0]?.lastMessageAt;
    const last = rows[rows.length - 1]?.lastMessageAt;
    const out: ThreadRow[] = [];
    for (const id of this.insertable) {
      if (present.has(id)) continue;
      const r = this.fold(null, id, this.byThread.get(id)!, rv, asOf);
      if (!r) continue;
      if (offset > 0 && (first === undefined || r.lastMessageAt > first)) continue; // belongs to an earlier page
      if (!atEnd && (last === undefined || r.lastMessageAt < last)) continue; // belongs to a later page
      out.push(r);
    }
    return out;
  }

  private changed(bump = true): void {
    if (bump) this._version++;
    this.dirty = true;
    for (const fn of this.listeners) fn();
  }
}

/** Merge inserted rows into a list sorted by lastMessageAt desc (ties: id asc). */
function merge(rows: ThreadRow[], inserts: ThreadRow[]): ThreadRow[] {
  const before = (a: ThreadRow, b: ThreadRow) =>
    a.lastMessageAt > b.lastMessageAt || (a.lastMessageAt === b.lastMessageAt && a.id < b.id);
  inserts.sort((a, b) => (before(a, b) ? -1 : 1));
  const out: ThreadRow[] = [];
  let i = 0;
  let j = 0;
  while (i < rows.length || j < inserts.length) {
    if (j >= inserts.length || (i < rows.length && !before(inserts[j], rows[i]))) out.push(rows[i++]);
    else out.push(inserts[j++]);
  }
  return out;
}

function failureMessage(action: Action, error: TaskError | null): string {
  const why = error?.what || error?.key || "the server rejected it";
  if (error?.offline) return `${action.label}: failed while offline, so it was undone.`;
  return `${action.label}: failed (${why}), so it was undone.`;
}

export function createOverlay(opts: OverlayOptions): Overlay {
  return new Overlay(opts);
}
