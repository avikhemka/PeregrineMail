// Micro-batching of engine tasks (speed plan, bulk refinement): E E E within ~150 ms becomes
// one ChangeLabelsTask (one per kind and account), not three. Pure TypeScript; timers injected.
//
// Rules:
//  * Only thread-scoped tasks merge, and only into the newest task waiting to be sent when it
//    is the same change (every key but `id` and `threadIds` equal: class, account, labels,
//    folder, flag value, undo bit). A different task in between ends the run, so the engine
//    still sees changes in the order they were made (E, Z, E on one thread stays three tasks).
//  * A merged ("wire") task keeps the id of its first member. Task deltas for it are fanned
//    out to every member (members()), so each action keeps its own overlay entry and undo.
//    undoPlacements cover every message of the wire task; an undo of one member restores only
//    its own threads (the engine looks placements up per message).
//  * The window is a trailing debounce of `windowMs` (default 150) capped at `maxWaitMs`
//    (default 600) after the first task, so a long burst still goes out.
//  * windowMs = 0 sends synchronously (no batching).

import type { TaskQueueResult } from "../api";
import { MAX_TASK_TARGETS } from "./actions";
import type { TaskPayload } from "./types";

export interface BatcherOptions {
  send(tasks: TaskPayload[]): Promise<TaskQueueResult[]>;
  windowMs?: number;
  maxWaitMs?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (h: unknown) => void;
}

interface Wire {
  task: TaskPayload;
  /** Ids of the tasks merged into it, first = wire id. */
  members: string[];
  sig: string | null;
}

interface Pending {
  ids: string[];
  resolve: (r: TaskQueueResult[]) => void;
  reject: (e: unknown) => void;
}

/** Same change, any targets: everything but id and threadIds. Null: never merges. */
export function mergeKey(t: TaskPayload): string | null {
  if (!("threadIds" in t) || !Array.isArray(t.threadIds) || "messageIds" in t) return null;
  if (t.__cls === "ChangeFolderTask" && t.restorePlacements) return null; // undo of a move: own placements
  const { id: _id, threadIds: _t, ...rest } = t as TaskPayload & { threadIds: string[] };
  return stableStringify(rest);
}

/** JSON with object keys sorted at every level (nested folder / label ids included). */
function stableStringify(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o).filter((k) => o[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`).join(",")}}`;
}

const MEMBERS_KEPT = 4000;

export class TaskBatcher {
  private wires: Wire[] = [];
  private pending: Pending[] = [];
  private timer: unknown = null;
  private firstAt = 0;
  private readonly windowMs: number;
  private readonly maxWaitMs: number;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (h: unknown) => void;
  /** wire id → member ids (only for merged wires), insertion-ordered for trimming. */
  private fan = new Map<string, string[]>();

  constructor(private opts: BatcherOptions) {
    this.windowMs = opts.windowMs ?? 150;
    this.maxWaitMs = Math.max(this.windowMs, opts.maxWaitMs ?? 600);
    this.now = opts.now ?? Date.now;
    this.setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = opts.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  }

  /** Tasks waiting for the window. */
  get waiting(): number {
    return this.wires.length;
  }

  /** Queue tasks; resolves with one result per task (in order) once they were sent. */
  add(tasks: TaskPayload[]): Promise<TaskQueueResult[]> {
    if (tasks.length === 0) return Promise.resolve([]);
    const p = new Promise<TaskQueueResult[]>((resolve, reject) => this.pending.push({ ids: tasks.map((t) => t.id), resolve, reject }));
    for (const t of tasks) this.push(t);
    if (this.windowMs <= 0) this.flush();
    else this.arm();
    return p;
  }

  /** Ids a Task delta for `id` is about: the members of a merged task, else `id` itself. */
  members(id: string): string[] {
    return this.fan.get(id) ?? [id];
  }

  /** Send now. Resolves (never rejects) once what was waiting has been handed to `send`'s
   *  promise and it settled, so a caller can order later sends after it. */
  flush(): Promise<void> {
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
    const wires = this.wires;
    const pending = this.pending;
    this.wires = [];
    this.pending = [];
    if (wires.length === 0) return Promise.resolve();
    const byMember = new Map<string, number>();
    wires.forEach((w, i) => {
      for (const m of w.members) byMember.set(m, i);
      if (w.members.length > 1) this.fan.set(w.task.id, w.members);
    });
    while (this.fan.size > MEMBERS_KEPT) this.fan.delete(this.fan.keys().next().value!);
    const fail = (e: unknown) => pending.forEach((p) => p.reject(e));
    let sent: Promise<TaskQueueResult[]>;
    try {
      sent = this.opts.send(wires.map((w) => w.task));
    } catch (e) {
      fail(e);
      return Promise.resolve();
    }
    const done = sent.then((results) => {
      for (const p of pending) {
        p.resolve(
          p.ids.map((id) => {
            const r = results[byMember.get(id)!];
            return r ? { ...r, id } : { id, accountId: null, accepted: false, error: { code: "engine-not-running", message: "no result" } };
          }),
        );
      }
    }, fail);
    return done.then(
      () => undefined,
      () => undefined,
    );
  }

  private push(t: TaskPayload): void {
    const sig = mergeKey(t);
    const last = this.wires[this.wires.length - 1];
    if (sig !== null && last && last.sig === sig) {
      const into = (last.task as { threadIds: string[] }).threadIds;
      const add = (t as { threadIds: string[] }).threadIds.filter((x) => !into.includes(x));
      if (into.length + add.length <= MAX_TASK_TARGETS) {
        (last.task as { threadIds: string[] }).threadIds = [...into, ...add];
        last.members.push(t.id);
        return;
      }
    }
    // Copy: the wire task's threadIds grow; the caller's task (an overlay record) must not.
    const task = sig === null ? t : ({ ...t, threadIds: [...(t as { threadIds: string[] }).threadIds] } as TaskPayload);
    if (this.wires.length === 0) this.firstAt = this.now();
    this.wires.push({ task, members: [t.id], sig });
  }

  private arm(): void {
    if (this.timer !== null) this.clearTimer(this.timer);
    const wait = Math.max(0, Math.min(this.windowMs, this.firstAt + this.maxWaitMs - this.now()));
    this.timer = this.setTimer(() => {
      this.timer = null;
      this.flush();
    }, wait);
  }
}
