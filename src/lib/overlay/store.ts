// Optimistic overlay store (PRD §7.3, ACT-2/3/5). Pure TypeScript: no React, no Tauri, no timers.
//
// Lifecycle of one entry (one per engine task):
//   dispatched ─(Task delta remote|complete, or mail:changed naming its thread while no earlier
//              unsettled entry is on that thread)→ acked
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
//
// Bulk entries (ACT-4 select all; PlannedTask.bulk): one entry per task template. Rust splits it
// into `parts` engine tasks `id.0`, `id.1`… (setParts() once bulk_queue answers); Task deltas are
// mapped back by that suffix. The entry is acked once every live part is, settled once every
// live part completed, and failed (reverted) on the first failed part. Besides its loaded
// targets, a bulk entry patches every row of its origin view that belongs to the selection
// (Action.applyScoped): rows loaded after the action are patched too.
//
// Holds (hold()): a patch with no task, shown while a bulk selection is still being resolved
// (E pressed right after ⌘A). Not pending work, not undoable; released by the caller.

import type { MailChangedEvent, ThreadRow, View } from "../api";
import type { Action, SentRecord } from "./actions";
import type { ActionContext } from "./context";
import { baseTaskId, chunkIds, type PlannedTask, type TaskError, type TaskUpdate, type UndoPlacements } from "./types";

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
  /** Collect settled entries only up to this version (default `asOf`). A caller projecting
   *  several pages read at different versions passes the oldest, so projecting a newer page
   *  never drops an entry an older page still needs. */
  gcAsOf?: number;
}

interface UndoRecord {
  action: Action;
  planned: PlannedTask[];
  placements: Map<string, UndoPlacements>;
  failed: Set<string>;
  /** Tasks the engine reported on (a Task delta past the queue): undoPlacements are final. */
  seen: Set<string>;
  /** Bulk templates: template id → engine tasks it became. */
  parts: Map<string, number>;
  /** Bulk entries removed after a failed part: later parts are still tracked (compensation). */
  removedBulk?: Map<string, Entry>;
  /** When it was dispatched (the clock of `now`). */
  at?: number;
}

/** A bulk entry's parts (engine tasks `id.0`, `id.1`, …). */
interface BulkParts {
  /** null until bulk_queue answered. */
  parts: number | null;
  acked: Set<string>;
  done: Set<string>;
  failed: Set<string>;
  /** Failed flag parts whose local flags were put back (or are waiting for `parts`). */
  compensated: Set<string>;
  toCompensate: Set<string>;
}

/** P2: a thread whose pending patches a count read at some version does not show yet. */
export interface CountPatch {
  threadId: string;
  accountId: string;
  /** The view the first of its patches was made in. */
  origin: View;
  /** The row before its pending patches (as the count read it). */
  before: ThreadRow;
  /** The row in `view` with the pending patches applied; null = it left `view`. */
  after(view: View): ThreadRow | null;
  /** When the engine committed the last of them (null: not yet). Counts read at or after it
   *  already show the change. Live: follows the engine after the patch was taken. */
  readonly ackVersion: number | null;
  /** Every one of them completed without error (live). */
  readonly settled: boolean;
}

/** One pending change, for the sync indicator. */
export interface PendingInfo {
  taskId: string;
  accountId: string;
  action: Action;
  /** Conversations it touches (a bulk template: the account's share of the selection). */
  count: number;
  /** "queued": not confirmed by the engine yet; "applied": committed locally, the server
   *  round trip is still running. */
  state: "queued" | "applied";
  since: number;
  /** Past the ack timeout (the old "still working" notice). */
  slow: boolean;
  undone: boolean;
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
  /** B8: the core holds the task until the account's engine is up (tasks_queue said
   *  `held`). No hard timeout until its first Task delta: it is waiting, not lost. */
  engineHeld?: boolean;
  record: UndoRecord;
  planned: PlannedTask;
  bulk?: BulkParts;
  /** A hold (no task): display only. */
  hold?: boolean;
  /** viewKey a hold empties (see clearsView). */
  holdView?: string;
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
  /** Compensation tasks for failed bulk flag parts (no notice of their own). */
  private comp: PlannedTask[][] = [];
  private listeners = new Set<() => void>();
  private _version = 0;

  // Projection index, rebuilt lazily after mutations.
  private dirty = true;
  private byThread = new Map<string, Entry[]>();
  private insertable: string[] = [];
  /** Bulk entries (and holds over a selection) with a scoped patch. */
  private scoped: Entry[] = [];
  private holdSeq = 0;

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
    let n = 0;
    for (const e of this.entries.values()) if (!e.hold) n++;
    return n;
  }
  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }
  /** The action Z would undo now (null: none). */
  get newestAction(): Action | null {
    return this.undoStack[this.undoStack.length - 1]?.action ?? null;
  }
  /** When the action Z would undo now was taken (0: none). */
  get newestAt(): number {
    return this.undoStack[this.undoStack.length - 1]?.at ?? 0;
  }
  /** `action` is still in the undo history (not undone, not dropped, not past the limit). */
  hasUndo(action: Action): boolean {
    return this.undoStack.some((r) => r.action === action);
  }
  /** Take `action` out of the undo history without undoing it (it was put right another way). */
  dropUndo(action: Action): void {
    const i = this.undoStack.findIndex((r) => r.action === action);
    if (i < 0) return;
    const [r] = this.undoStack.splice(i, 1);
    this.forget(r);
    this.changed(false);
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
    const at = this.now();
    const record: UndoRecord = { action, planned, placements: new Map(), failed: new Set(), seen: new Set(), parts: new Map(), at };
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
        bulk: p.bulk ? { parts: null, acked: new Set(), done: new Set(), failed: new Set(), compensated: new Set(), toCompensate: new Set() } : undefined,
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

  /**
   * Show `action` on screen with no task behind it (a bulk action whose selection is still
   * loading). Returns the release function; call it before dispatching the real action.
   */
  hold(action: Action, opts: { view?: View } = {}): () => void {
    const planned = { task: { id: `hold:${++this.holdSeq}`, aid: "" } as PlannedTask["task"], threadIds: action.targets.map((t) => t.threadId) };
    const record: UndoRecord = { action, planned: [planned], placements: new Map(), failed: new Set(), seen: new Set(), parts: new Map() };
    const e: Entry = {
      taskId: planned.task.id,
      accountId: "",
      action,
      threadIds: planned.threadIds,
      createdAt: this.now(),
      ackVersion: null,
      settled: false,
      undone: false,
      warned: true,
      record,
      planned,
      hold: true,
    };
    // A removal over a whole view (E right after ⌘A): the rows not loaded go too.
    if (opts.view) {
      const rv = this.ctx.resolveView(opts.view);
      const first = action.targets.find((t) => action.snapshots.has(t.threadId));
      if (first && action.apply(action.snapshots.get(first.threadId)!, first.threadId, rv) === null) e.holdView = rv.key;
    }
    this.entries.set(e.taskId, e);
    this.changed();
    let done = false;
    return () => {
      if (done) return;
      done = true;
      if (this.entries.get(e.taskId) === e) {
        this.entries.delete(e.taskId);
        this.changed();
      }
    };
  }

  /**
   * bulk_queue answered for template `id`: it became `parts` engine tasks, `rejected` of which
   * never reached the engine (treated as cancelled). No parts: nothing matched, nothing to wait for.
   */
  setParts(id: string, parts: number, rejected: { id: string; error?: TaskError | null }[] = []): Notice[] {
    const record = this.records.get(id);
    record?.parts.set(id, parts);
    const notices: Notice[] = [];
    this._version++;
    const gone = record?.removedBulk?.get(id);
    if (gone?.bulk && !this.entries.has(id)) {
      // A part failed before bulk_queue answered: the patch is gone; settle the bookkeeping.
      gone.bulk.parts = parts;
      for (const r of rejected) this.partFailed(gone, r.id, notices, r.error ?? { what: "the mail engine refused it" }, { ran: false });
      if (parts > 0 && chunkIds(id, parts).every((c) => gone.bulk!.failed.has(c))) gone.record.failed.add(id);
      this.compensate(gone);
    }
    const e = this.entries.get(id);
    if (e?.bulk) {
      e.bulk.parts = parts;
      if (parts === 0) {
        e.ackVersion = this._version;
        e.settled = true;
        record?.seen.add(id);
      } else {
        for (const r of rejected) this.partFailed(e, r.id, notices, r.error ?? { what: "the mail engine refused it" }, { ran: false });
        if (this.entries.has(id)) this.bulkProgress(e);
      }
    }
    this.flushDeferred();
    this.changed(false);
    return notices;
  }

  /** Undo the newest action in the history: enqueue its inverse. Returns the tasks to send
   *  (`action` null and no tasks when the undo waits for the original's undoPlacements; the
   *  inverse then comes out of takeReady() once the Task delta arrives). */
  undo(): { action: Action | null; undone: Action; planned: PlannedTask[] } | null {
    while (this.undoStack.length > 0) {
      const record = this.undoStack.pop()!;
      if (allFailed(record)) {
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

  /** Compensation tasks for failed bulk flag parts that became ready (send them). */
  takeCompensation(): PlannedTask[][] {
    const out = this.comp;
    this.comp = [];
    return out;
  }

  /** The inverse can be built: every bulk template knows its parts (bulk_queue answered) and
   *  every folder move has reported (or failed), so its undoPlacements are known. */
  private undoReady(record: UndoRecord): boolean {
    const reported = (id: string) => record.failed.has(id) || record.placements.has(id) || record.seen.has(id);
    return record.planned.every((p) => {
      if (record.failed.has(p.task.id)) return true;
      if (p.bulk) {
        const parts = record.parts.get(p.task.id);
        if (parts === undefined) return false; // bulk_queue has not answered: liveChunks would see 0
        return p.task.__cls !== "ChangeFolderTask" || chunkIds(p.task.id, parts).every(reported);
      }
      return p.task.__cls !== "ChangeFolderTask" || reported(p.task.id);
    });
  }

  private runUndo(record: UndoRecord): { action: Action; planned: PlannedTask[] } {
    const sent: SentRecord = { planned: record.planned, placements: record.placements, failed: record.failed, parts: record.parts };
    const inverse = record.action.inverse(sent);
    const planned = this.dispatch(inverse, { undoable: false });
    return { action: inverse, planned };
  }

  private flushDeferred(): void {
    if (this.deferred.length === 0) return;
    const still: UndoRecord[] = [];
    for (const record of this.deferred) {
      if (allFailed(record)) {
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
        // A mail:changed is evidence for the OLDEST unfinished change on a thread only. A later
        // change on the same thread (U pressed again, Z after E) may still be in the batcher or
        // queued behind it in the engine: acking it here would make the next requery skip its
        // patch and show the DB without it (the row flips back, a restored row vanishes). Such
        // entries wait for their own Task delta, which always comes. Entries iterate in dispatch order.
        const busy = new Set<string>();
        for (const e of this.entries.values()) {
          if (e.hold || e.accountId !== ev.event.accountId) continue;
          // Bulk entries are acked by their Task deltas only (a mail:changed naming one loaded
          // row says nothing about the other parts).
          if (!e.bulk && e.ackVersion === null && e.threadIds.some((t) => ids.has(t)) && !e.threadIds.some((t) => busy.has(t))) {
            e.ackVersion = this._version;
          }
          if (!e.settled) for (const t of e.threadIds) busy.add(t);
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
      if (e.ackVersion !== null || e.hold) continue;
      const age = now - e.createdAt;
      if (age >= this.hardTimeoutMs && !e.engineHeld) {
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
      if (e.ackVersion !== null || e.hold) continue;
      if (e.warned && e.engineHeld) continue; // waits for the engine, however long
      const d = e.createdAt + (e.warned ? this.hardTimeoutMs : this.ackTimeoutMs);
      if (min === null || d < min) min = d;
    }
    return min;
  }

  /** Pending patches on top of `rows` (a query result for `view`, issued at version `asOf`).
   *  O(rows + pending threads). Returns `rows` itself when nothing changes. */
  project(rows: readonly ThreadRow[], view: View, asOf: number, win: ProjectWindow = {}): readonly ThreadRow[] {
    this.gc(Math.min(asOf, win.gcAsOf ?? asOf));
    if (this.entries.size === 0) return rows;
    if (this.dirty) this.reindex();
    const rv = this.ctx.resolveView(view);
    let out: ThreadRow[] | null = null;
    const scoped = this.scoped.length ? this.scoped.filter((e) => e.action.bulk!.viewKey === rv.key && !(e.ackVersion !== null && e.ackVersion <= asOf)) : this.scoped;
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const list = this.byThread.get(row.id);
      let next: ThreadRow | null = list ? this.fold(row, row.id, list, rv, asOf) : row;
      if (scoped.length && next) next = this.foldScoped(next, list, scoped, rv);
      if (next !== row && out === null) out = rows.slice(0, i);
      if (out !== null && next !== null) out.push(next);
    }
    if (this.insertable.length > 0) {
      const inserts = this.inserts(rows, rv, asOf, win);
      if (inserts.length > 0) out = merge(out ?? rows.slice(), inserts);
    }
    return out ?? rows;
  }

  /**
   * A pending select-all change takes every row of `view` out, rows not loaded included (the
   * list then shows the view's real count at once instead of placeholder rows until the
   * engine confirms). Also true for a hold over a whole view (holdView).
   */
  clearsView(view: View): boolean {
    if (this.entries.size === 0) return false;
    if (this.dirty) this.reindex();
    const rv = this.ctx.resolveView(view);
    for (const e of this.entries.values()) {
      if (e.hold && e.holdView === rv.key) return true;
    }
    for (const e of this.scoped) {
      const scope = e.action.bulk!;
      if (e.undone || e.ackVersion !== null || !scope.whole || scope.viewKey !== rv.key) continue;
      if (e.action.applyScoped!(stubRow("", e.accountId), rv) === null) return true;
    }
    return false;
  }

  /** Pending changes (not yet confirmed by the server), oldest first. */
  pending(): PendingInfo[] {
    const out: PendingInfo[] = [];
    const now = this.now();
    for (const e of this.entries.values()) {
      if (e.hold || e.settled) continue;
      const scope = e.action.bulk;
      const count = scope && e.bulk ? (scope.accounts.find((a) => a.accountId === e.accountId)?.count ?? e.threadIds.length) : e.threadIds.length;
      out.push({
        taskId: e.taskId,
        accountId: e.accountId,
        action: e.action,
        count,
        state: e.ackVersion === null ? "queued" : "applied",
        since: e.createdAt,
        slow: e.ackVersion === null && now - e.createdAt >= this.ackTimeoutMs,
        undone: e.undone,
      });
    }
    return out;
  }

  /**
   * ACT-4: what a new select-all in `view` must leave out because a pending change already took
   * it out of the view: thread ids (ordinary entries) and bulk selection handles.
   */
  hiddenIn(view: View): { ids: string[]; handles: string[] } {
    if (this.dirty) this.reindex();
    const rv = this.ctx.resolveView(view);
    const ids: string[] = [];
    for (const [id, list] of this.byThread) {
      const e0 = list[0];
      const stub = e0.action.snapshots.get(id) ?? stubRow(id, e0.accountId);
      if (this.fold(stub, id, list, rv, -1) === null) ids.push(id);
    }
    const handles = new Set<string>();
    for (const e of this.scoped) {
      const scope = e.action.bulk!;
      // An undone removal no longer hides its rows (fold() skips it too).
      if (e.hold || e.undone || handles.has(scope.handle)) continue;
      if (e.action.applyScoped?.(stubRow("", e.accountId), rv) === null) handles.add(scope.handle);
    }
    return { ids, handles: [...handles] };
  }

  /**
   * P2 optimistic counts: threads with patches a count read at `asOf` (overlay version captured
   * before the read) does not reflect yet. Bulk selections and holds are left out (their counts
   * follow the engine).
   */
  countPatches(asOf: number): CountPatch[] {
    if (this.entries.size === 0) return [];
    if (this.dirty) this.reindex();
    const out: CountPatch[] = [];
    for (const [id, list] of this.byThread) {
      const live = list.filter((e) => !e.hold && !e.bulk && !e.action.bulk && !(e.ackVersion !== null && e.ackVersion <= asOf));
      if (!live.length) continue;
      const first = live[0];
      const before = first.action.snapshots.get(id);
      if (!before) continue;
      const ctx = this.ctx;
      out.push({
        threadId: id,
        accountId: before.accountId,
        origin: first.action.origin,
        before,
        after: (view) => this.fold(before, id, live, ctx.resolveView(view), asOf),
        get ackVersion() {
          let ack: number | null = 0;
          for (const e of live) ack = ack === null || e.ackVersion === null ? null : Math.max(ack, e.ackVersion);
          return ack;
        },
        get settled() {
          return live.every((e) => e.settled && !e.undone);
        },
      });
    }
    return out;
  }

  // --- internals ---

  /** Bulk patches for a row of the origin view: rows of the selection the action has no
   *  per-row patch for (loaded after it ran). */
  private foldScoped(row: ThreadRow, list: Entry[] | undefined, scoped: Entry[], rv: ResolvedViewT): ThreadRow | null {
    let cur: ThreadRow | null = row;
    for (const e of scoped) {
      if (!cur) break;
      const scope = e.action.bulk!;
      if (e.undone || !e.action.applyScoped || list?.includes(e)) continue;
      if (row.lastMessageAt > scope.cutoff || scope.skip.has(row.id)) continue;
      if (!e.hold && row.accountId !== e.accountId) continue;
      if (e.hold && !scope.accounts.some((a) => a.accountId === row.accountId)) continue;
      cur = e.action.applyScoped(cur, rv);
    }
    return cur;
  }

  /** The entry (and record) a Task delta is about: its own id, or chunk `id.k` of a bulk one. */
  private entryOf(id: string): { e: Entry | undefined; record: UndoRecord | undefined } {
    const e = this.entries.get(id);
    if (e) return { e, record: this.records.get(id) };
    const base = baseTaskId(id);
    if (base === id) return { e: undefined, record: this.records.get(id) };
    const b = this.entries.get(base);
    return { e: b?.bulk ? b : undefined, record: this.records.get(base) };
  }

  /**
   * B8: tasks the core holds until the account's engine is up (starting, migrating, restart
   * backoff). They keep their patch past the hard timeout; their first Task delta (the engine
   * has them) restarts the clock, and a held task that fails comes back as a failed Task.
   */
  markHeld(taskIds: readonly string[]): void {
    let changed = false;
    for (const id of taskIds) {
      const e = this.entries.get(id) ?? this.entryOf(id).e;
      if (e && !e.engineHeld && e.ackVersion === null) {
        e.engineHeld = true;
        changed = true;
      }
    }
    if (changed) this.changed(false);
  }

  private onTask(u: TaskUpdate, notices: Notice[]): void {
    const { e, record } = this.entryOf(u.id);
    if (e?.engineHeld) {
      // The engine has it now: the usual timeouts run from here.
      e.engineHeld = false;
      e.createdAt = this.now();
    }
    if (record && u.undoPlacements) record.placements.set(u.id, u.undoPlacements);
    if (record && (u.undoPlacements || u.status !== "local")) record.seen.add(u.id);
    if (e?.bulk) {
      this.onBulkTask(e, u, notices);
      return;
    }
    if (!e && record?.removedBulk && (u.status === "cancelled" || (u.status === "complete" && u.error))) {
      const gone = record.removedBulk.get(baseTaskId(u.id));
      if (gone && baseTaskId(u.id) !== u.id) {
        this.partFailed(gone, u.id, notices, u.error ?? null, { cancelled: u.status === "cancelled" });
        return;
      }
    }
    if (!e) {
      // Patch already dropped (hard timeout) but the engine got to it after all: it did
      // happen, so undo may include it.
      if (record && u.status === "complete" && !u.error) record.failed.delete(u.id);
      if (record && (u.status === "cancelled" || (u.status === "complete" && u.error))) {
        // Failed after its patch timed out (rows already back): still say so, once per
        // action, unless it was undone meanwhile. Cancelled is ours (no notice).
        const live = this.undoStack.includes(record);
        if (u.status === "complete" && live && !record.failed.has(u.id) && !notices.some((n) => n.action === record.action)) {
          notices.push({
            kind: "failed",
            taskId: u.id,
            threadIds: record.planned.find((p) => p.task.id === u.id)?.threadIds ?? [],
            action: record.action,
            error: u.error ?? null,
            message: failureMessage(record.action, u.error ?? null),
          });
        }
        record.failed.add(u.id);
      }
      // A bulk template whose every part has now failed failed as a whole.
      const base = baseTaskId(u.id);
      const parts = record?.parts.get(base);
      if (record && base !== u.id && parts) {
        if (chunkIds(base, parts).every((c) => record.failed.has(c))) record.failed.add(base);
        else record.failed.delete(base);
      }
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

  private onBulkTask(e: Entry, u: TaskUpdate, notices: Notice[]): void {
    const b = e.bulk!;
    if (u.status === "local") return;
    if (u.status === "cancelled" || (u.status === "complete" && u.error)) {
      this.partFailed(e, u.id, notices, u.status === "cancelled" ? null : (u.error ?? null), { cancelled: u.status === "cancelled" });
      return;
    }
    b.acked.add(u.id);
    if (u.status === "complete") b.done.add(u.id);
    this.bulkProgress(e);
  }

  /** Ack / settle a bulk entry once every live part has. */
  private bulkProgress(e: Entry): void {
    const b = e.bulk!;
    if (b.parts === null) return;
    const live = chunkIds(e.taskId, b.parts).filter((c) => !b.failed.has(c));
    if (e.ackVersion === null && live.every((c) => b.acked.has(c))) e.ackVersion = this._version;
    if (live.every((c) => b.done.has(c))) e.settled = true;
  }

  /** One part of a bulk entry failed: the whole patch goes (the list shows the DB, where the
   *  other parts may have landed); one notice. */
  /** `cancelled`: dropped quietly (never ran, no notice). `ran: false`: refused before the
   *  engine had it (a notice, but no local flags to put back). */
  private partFailed(e: Entry, chunk: string, notices: Notice[], error: TaskError | null, opts: { cancelled?: boolean; ran?: boolean } = {}): void {
    const cancelled = opts.cancelled ?? false;
    const b = e.bulk!;
    b.failed.add(chunk);
    e.record.failed.add(chunk);
    if (b.parts !== null && chunkIds(e.taskId, b.parts).every((c) => b.failed.has(c))) e.record.failed.add(e.taskId);
    if (allFailed(e.record)) {
      const i = this.undoStack.indexOf(e.record);
      if (i >= 0) this.undoStack.splice(i, 1);
    }
    // A cancelled part never ran: nothing to put back. A failed flag part ran locally.
    if (!cancelled && opts.ran !== false) b.toCompensate.add(chunk);
    const first = this.entries.get(e.taskId) === e;
    if (first) {
      this.remove(e);
      (e.record.removedBulk ??= new Map()).set(e.taskId, e); // keep tracking later parts
    }
    this.compensate(e);
    if (!first || e.undone || cancelled) return;
    notices.push({ kind: "failed", taskId: chunk, threadIds: e.threadIds, action: e.action, error, message: failureMessage(e.action, error) });
  }

  /** Put the engine's local flags back for every failed part of a bulk flag change (the
   *  engine leaves flags until its next scan). Needs `parts`; waits for setParts otherwise. */
  private compensate(e: Entry): void {
    const b = e.bulk!;
    if (e.undone || b.parts === null || (e.action.kind !== "unread" && e.action.kind !== "star")) return;
    const due = [...b.toCompensate].filter((c) => !b.compensated.has(c));
    if (due.length === 0) return;
    for (const c of due) b.compensated.add(c);
    const live = new Set(due);
    const others = new Set(chunkIds(e.taskId, b.parts).filter((c) => !live.has(c)));
    try {
      const back = e.action.inverse({ planned: [e.planned], placements: new Map(), failed: others, parts: new Map([[e.taskId, b.parts]]) });
      this.comp.push(this.dispatch(back, { undoable: false }));
    } catch {
      /* nothing to put back */
    }
  }

  private fail(e: Entry, notices: Notice[], kind: "failed", error: TaskError | null): void {
    e.record.failed.add(e.taskId);
    this.remove(e);
    if (allFailed(e.record)) {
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
    this.scoped = [];
    const insertable = new Set<string>();
    for (const e of this.entries.values()) {
      if (e.action.bulk && e.action.applyScoped) this.scoped.push(e);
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

  private fold(row: ThreadRow | null, id: string, list: Entry[], rv: ResolvedViewT, asOf: number) {
    let cur = row;
    for (const e of list) {
      if (e.undone) continue; // its inverse (if anything moved) carries the display now
      if (e.ackVersion !== null && e.ackVersion <= asOf) continue; // rows already reflect it
      cur = e.action.apply(cur, id, rv);
    }
    return cur;
  }

  private inserts(rows: readonly ThreadRow[], rv: ResolvedViewT, asOf: number, win: ProjectWindow): ThreadRow[] {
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

type ResolvedViewT = ReturnType<ActionContext["resolveView"]>;

/** Every task of the record failed (bulk templates: every part). */
function allFailed(record: UndoRecord): boolean {
  return record.planned.every((p) => record.failed.has(p.task.id));
}

function stubRow(id: string, accountId: string): ThreadRow {
  return { id, accountId, subject: "", snippet: "", participants: [], messageCount: 0, unread: false, starred: false, hasAttachments: false, lastMessageAt: 0 };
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
