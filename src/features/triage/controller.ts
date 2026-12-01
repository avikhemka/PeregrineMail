// Triage controller (ACT-1..5): glue between the pure overlay engine
// (src/lib/overlay) and the bridge.
//
//   run(action)  overlay.dispatch → screen repaints (subscribers) → api.tasksQueue
//   events       task:update → reconcile(task); mail:changed → reconcile(mail)
//   timeouts     one timer, armed at overlay.nextDeadline() after every change ("slow" notice;
//                nothing is reverted while the engine may still run the task)
//   failures     Notice → onNotice (toast) + compensation tasks queued
//   held undo    an undo issued before the original's undoPlacements is sent when they arrive
//
// No React and no polling; injectable `send`/`listen` for tests.

import type { MailChangedEvent, TaskQueueResult, TaskUpdateEvent } from "../../lib/api";
import {
  createActionContext,
  createActions,
  createOverlay,
  type Action,
  type Actions,
  type Notice,
  type Overlay,
  type PlannedTask,
  type TaskPayload,
} from "../../lib/overlay";
import type { AccountSummary, Mailbox } from "../../lib/api";

export interface TriageDeps {
  send(tasks: TaskPayload[]): Promise<TaskQueueResult[]>;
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
      this.deps.onTaskUpdate((e) =>
        this.handle(
          this.overlay.reconcile({
            kind: "task",
            task: { id: e.id, aid: e.aid, status: e.status, error: e.error, undoPlacements: e.undoPlacements },
          }),
        ),
      ),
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

  /** Apply on screen now (synchronously), then queue. Throws OverlayError if it can't be built. */
  run(action: Action): PlannedTask[] {
    const planned = this.overlay.dispatch(action);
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
  private queue(planned: PlannedTask[], action: Action | null): void {
    this.arm();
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
    this.deps.send(tasks).then(
      (results) => {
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

  private handle(notices: Notice[]): void {
    for (const r of this.overlay.takeReady()) this.queue(r.planned, r.action);
    for (const n of notices) {
      if (n.compensation?.length) this.queue(n.compensation, null);
      this.deps.onNotice(n);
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
