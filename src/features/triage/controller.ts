// Triage controller (ACT-1..5): glue between the pure overlay engine
// (src/lib/overlay) and the bridge.
//
//   run(action)  overlay.dispatch → screen repaints (subscribers) → api.tasksQueue
//   events       task:update → reconcile(task); mail:changed → reconcile(mail)
//   timeouts     one timer, armed at overlay.nextDeadline() after every change ("slow" notice;
//                nothing is reverted while the engine may still run the task)
//   failures     Notice → onNotice (toast) + compensation tasks queued
//   held undo    an undo issued before the original's undoPlacements is sent when they arrive
//   batching     tasks go through a TaskBatcher (`batchMs`, 150 in the app): E E E within the
//                window is one engine task per kind and account; Task deltas fan out to members
//   bulk         templates of a select-all action (PlannedTask.bulk) go to `bulkQueue` (Rust
//                expands them over the selection); the result tells the overlay their parts
//
// No React and no polling; injectable `send`/`listen` for tests.

import type { BulkQueued, MailChangedEvent, TaskQueueResult, TaskUpdateEvent, View } from "../../lib/api";
import {
  TaskBatcher,
  createActionContext,
  createActions,
  createOverlay,
  type Action,
  type BulkFilter,
  type Actions,
  type Notice,
  type Overlay,
  type PlannedTask,
  type TaskPayload,
} from "../../lib/overlay";
import type { AccountSummary, Mailbox } from "../../lib/api";

export interface TriageDeps {
  send(tasks: TaskPayload[]): Promise<TaskQueueResult[]>;
  /** Select-all templates (bulk_queue). Without it, bulk actions are refused. */
  bulkQueue?(handle: string, skip: string[], templates: { task: TaskPayload; filter: BulkFilter }[]): Promise<BulkQueued[]>;
  /** Micro-batch window in ms (0 / unset: send at once). */
  batchMs?: number;
  onTaskUpdate(cb: (e: TaskUpdateEvent) => void): Promise<() => void>;
  onMailChanged(cb: (e: MailChangedEvent) => void): Promise<() => void>;
  onNotice(n: Notice): void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (h: unknown) => void;
}

export class TriageController {
  readonly overlay: Overlay;
  actions: Actions;
  private readonly batcher: TaskBatcher;
  /** Select-all queues in flight: later sends wait for them, so the engine sees tasks in the
   *  order the actions were made (bulk_queue expands on a worker before it writes). */
  private bulkInFlight = 0;
  private bulkTail: Promise<void> = Promise.resolve();
  /** Actions run with `quiet`: their notices (slow, failed) are not reported. */
  private readonly quiet = new WeakSet<Action>();
  private timer: unknown = null;
  private timerAt: number | null = null;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (h: unknown) => void;

  constructor(
    private deps: TriageDeps,
    accounts: readonly Pick<AccountSummary, "id" | "provider">[] = [],
    mailboxes: readonly Mailbox[] = [],
  ) {
    const ctx = createActionContext(accounts, mailboxes);
    this.now = deps.now ?? Date.now;
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
    this.overlay = createOverlay({ ctx, now: this.now });
    this.actions = createActions(ctx);
    this.batcher = new TaskBatcher({
      send: (tasks) => deps.send(tasks),
      windowMs: deps.batchMs ?? 0,
      now: this.now,
      setTimer: this.setTimer,
      clearTimer: this.clearTimer,
    });
  }

  /** Send batched tasks now (window closing, app quitting). */
  flush(): void {
    void this.batcher.flush();
  }

  /** Show `action` with no task behind it until the returned release is called. */
  hold(action: Action, opts: { view?: View } = {}): () => void {
    return this.overlay.hold(action, opts);
  }

  setContext(accounts: readonly Pick<AccountSummary, "id" | "provider">[], mailboxes: readonly Mailbox[]): void {
    const ctx = createActionContext(accounts, mailboxes);
    this.overlay.setContext(ctx);
    this.actions = createActions(ctx);
  }

  /** Subscribe to bridge events. Returns the unsubscribe function. */
  start(): () => void {
    let dead = false;
    const uns: (() => void)[] = [];
    const keep = (p: Promise<() => void>) => void p.then((u) => (dead ? u() : uns.push(u)));
    keep(
      this.deps.onTaskUpdate((e) => {
        // A merged task reports for every action in it.
        const notices: Notice[] = [];
        for (const id of this.batcher.members(e.id)) {
          notices.push(
            ...this.overlay.reconcile({
              kind: "task",
              task: { id, aid: e.aid, status: e.status, error: e.error, undoPlacements: e.undoPlacements },
            }),
          );
        }
        this.handle(notices);
      }),
    );
    keep(this.deps.onMailChanged((e) => this.handle(this.overlay.reconcile({ kind: "mail", event: e }))));
    return () => {
      dead = true;
      uns.forEach((u) => u());
      if (this.timer !== null) this.clearTimer(this.timer);
      this.timer = null;
      this.timerAt = null;
    };
  }

  /** Apply on screen now (synchronously), then queue. Throws OverlayError if it can't be built.
   *  `undoable: false` keeps it out of Z's history (P1 mark read on open: U puts it back).
   *  `quiet`: something the user did not ask for (P1): a refusal or failure still puts it
   *  back on screen (and compensates), but raises no notice (no toast, no sync-indicator row). */
  run(action: Action, opts: { undoable?: boolean; quiet?: boolean } = {}): PlannedTask[] {
    if (opts.quiet) this.quiet.add(action);
    const planned = this.overlay.dispatch(action, { undoable: opts.undoable });
    this.queue(planned, action);
    return planned;
  }

  /** ACT-3: undo the newest action. Returns what was undone, or null when history is empty.
   *  `action` is null while the undo waits for the engine (it is sent once it can be built). */
  undo(): { undone: Action; action: Action | null } | null {
    const r = this.overlay.undo();
    if (!r) return null;
    if (r.action) this.queue(r.planned, r.action);
    return { undone: r.undone, action: r.action };
  }

  get canUndo(): boolean {
    return this.overlay.canUndo;
  }

  /**
   * Send planned tasks. A task the bridge refuses never reached the engine, so
   * its patch is dropped silently (`cancelled`: no compensation to send) and,
   * for user actions, one notice explains why. Compensation tasks (action null)
   * that are refused just drop: retrying them could loop forever.
   */
  private queue(all: PlannedTask[], action: Action | null): void {
    this.arm();
    if (all.length === 0) return;
    const bulk = all.filter((p) => p.bulk);
    const planned = bulk.length ? all.filter((p) => !p.bulk) : all;
    if (bulk.length) this.queueBulk(bulk, action);
    if (planned.length === 0) return;
    const tasks = planned.map((p) => p.task);
    const refuse = (ids: string[], what: string) => {
      if (!ids.length) return;
      for (const id of ids) this.overlay.reconcile({ kind: "task", task: { id, status: "cancelled" } });
      const notices: Notice[] = [];
      if (action) {
        const refused = planned.filter((p) => ids.includes(p.task.id));
        notices.push({
          kind: "failed",
          taskId: refused[0].task.id,
          threadIds: refused.flatMap((p) => p.threadIds),
          action,
          error: { what },
          message: `${action.label}: failed (${what}), so it was undone.`,
        });
      }
      this.handle(notices);
    };
    const sent = this.bulkInFlight > 0 ? this.bulkTail.then(() => this.batcher.add(tasks)) : this.batcher.add(tasks);
    sent.then(
      (results) => {
        const held = results.flatMap((r, i) => (r.accepted && r.held ? [tasks[i].id] : []));
        if (held.length) this.overlay.markHeld(held);
        const bad = results.map((r, i) => (r.accepted ? null : { id: tasks[i].id, r })).filter((x) => x !== null);
        const what = bad[0]?.r.error?.message ?? bad[0]?.r.error?.code ?? "the mail engine refused it";
        refuse(bad.map((b) => b.id), what);
      },
      (err: unknown) => {
        const what = err && typeof err === "object" && "message" in err ? String((err as { message: unknown }).message) : String(err);
        refuse(tasks.map((t) => t.id), what);
      },
    );
  }

  /** Bulk templates (one action: one selection). Earlier batched tasks go out first. */
  private queueBulk(planned: PlannedTask[], action: Action | null): void {
    const { handle, skip } = planned[0].bulk!;
    const fail = (what: string) => {
      for (const p of planned) this.overlay.reconcile({ kind: "task", task: { id: p.task.id, status: "cancelled" } });
      const notices: Notice[] = [];
      if (action) {
        notices.push({
          kind: "failed",
          taskId: planned[0].task.id,
          threadIds: planned.flatMap((p) => p.threadIds),
          action,
          error: { what },
          message: `${action.label}: failed (${what}), so it was undone.`,
        });
      }
      this.handle(notices);
    };
    if (!this.deps.bulkQueue) {
      fail("select all is not available");
      return;
    }
    const bulkQueue = this.deps.bulkQueue.bind(this.deps);
    // Earlier tasks (batched, or a select-all still expanding) reach the engine first.
    const before = Promise.all([this.batcher.flush(), this.bulkTail]);
    const run = before.then(() =>
      bulkQueue(
        handle,
        skip,
        planned.map((p) => ({ task: p.task, filter: p.bulk!.filter })),
      ),
    );
    this.bulkInFlight++;
    this.bulkTail = run.then(
      () => void this.bulkInFlight--,
      () => void this.bulkInFlight--,
    );
    run
      .then(
        (results) => {
          const notices: Notice[] = [];
          const held = results.filter((r) => r.held).map((r) => r.id);
          if (held.length) this.overlay.markHeld(held);
          for (const r of results) {
            notices.push(...this.overlay.setParts(r.id, r.parts, r.rejected.map((x) => ({ id: x.id, error: { what: x.error?.message ?? x.error?.code } }))));
          }
          this.handle(notices);
        },
        (err: unknown) => fail(err && typeof err === "object" && "message" in err ? String((err as { message: unknown }).message) : String(err)),
      );
  }

  private handle(notices: Notice[]): void {
    for (const r of this.overlay.takeReady()) this.queue(r.planned, r.action);
    for (const c of this.overlay.takeCompensation()) this.queue(c, null);
    for (const n of notices) {
      if (n.compensation?.length) this.queue(n.compensation, null);
      if (!this.quiet.has(n.action)) this.deps.onNotice(n);
    }
    this.arm();
  }

  /** One timer at the earliest ack deadline (tick() has no timers of its own). */
  private arm(): void {
    const at = this.overlay.nextDeadline();
    if (at === this.timerAt) return;
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
    this.timerAt = at;
    if (at === null) return;
    this.timer = this.setTimer(() => {
      this.timer = null;
      this.timerAt = null;
      this.handle(this.overlay.tick());
    }, Math.max(0, at - this.now()));
  }
}

/** "Archived 1 conversation" → "Archived"; "Moved 1 conversation to X" → "Moved to X". */
export function shortLabel(label: string): string {
  return label.replace(/ 1 conversation\b/, "").replace(/^Undo: /, "");
}
