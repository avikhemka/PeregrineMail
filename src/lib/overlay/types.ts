// Engine task payloads, mirroring docs/engine-protocol.md §3.3-3.5.
// Only the tasks the triage overlay sends are modelled here.

export type TaskStatus = "local" | "remote" | "complete" | "cancelled";

/** `error` as the engine writes it (SyncException.cpp:73-81). */
export interface TaskError {
  what?: string;
  key?: string;
  debuginfo?: string;
  retryable?: boolean;
  offline?: boolean;
}

/** messageId → copies the engine moved, written into ChangeFolderTask during its local phase.
 *  `bits`: 1 = unread, 2 = starred, 4 = draft. */
export type UndoPlacements = Record<string, { folderId: string; bits: number }[]>;

/** Envelope keys common to every task (§3.3). `aid` is the account id. */
export interface TaskEnvelope {
  id: string;
  aid: string;
  status: "local";
  v: 0;
  metadata: [];
  source: "peregrine";
  canBeUndone?: boolean;
  isUndo?: boolean;
}

/** Exactly one of the two target keys (§3.5: the engine branches on key presence). */
export type MailTarget =
  | { threadIds: string[]; messageIds?: never }
  | { messageIds: string[]; threadIds?: never };

export interface FolderJSON {
  __cls: "Folder";
  id: string;
  aid: string;
  path: string;
  role?: string;
}

/** Labels need string `path` and `role` (`""` when none) or the task fails. */
export interface LabelJSON {
  __cls: "Label";
  id: string;
  aid: string;
  path: string;
  role: string;
}

export type ChangeUnreadTask = TaskEnvelope & MailTarget & { __cls: "ChangeUnreadTask"; unread: boolean };
export type ChangeStarredTask = TaskEnvelope & MailTarget & { __cls: "ChangeStarredTask"; starred: boolean };
export type ChangeFolderTask = TaskEnvelope &
  MailTarget & {
    __cls: "ChangeFolderTask";
    folder: FolderJSON;
    sourceFolderIds?: string[];
    restorePlacements?: UndoPlacements;
  };
/** Gmail only; thread-scoped only. */
export type ChangeLabelsTask = TaskEnvelope & {
  __cls: "ChangeLabelsTask";
  threadIds: string[];
  messageIds?: never;
  labelsToAdd: LabelJSON[];
  labelsToRemove: LabelJSON[];
};

export type TaskPayload = ChangeUnreadTask | ChangeStarredTask | ChangeFolderTask | ChangeLabelsTask;

/** A `Task` persist delta, reduced to what the overlay needs. */
export interface TaskUpdate {
  id: string;
  aid?: string;
  status: TaskStatus;
  error?: TaskError | null;
  undoPlacements?: UndoPlacements;
}

/** ACT-4 select all: which threads of a Rust-side selection a task template applies to
 *  (src-tauri/src/db/bulk.rs `BulkFilter`). Every condition must hold. */
export interface BulkFilter {
  /** Only threads earlier tasks of the selection targeted (template or chunk ids). */
  tasks?: string[];
  /** Minus the threads of these tasks (chunks that failed). */
  exceptTasks?: string[];
  /** State at selection time. */
  unread?: boolean;
  starred?: boolean;
  /** Folder / label ids the thread had (all) / lacked (all) at selection time. */
  has?: string[];
  lacks?: string[];
}

/** Per-account counts of a selection (`bulk_select`). */
export interface BulkAccount {
  accountId: string;
  count: number;
  unread: number;
  starred: number;
}

/**
 * ⌘A over a view larger than the loaded rows: the selection lives in Rust (`handle`). The
 * overlay patches the rows of the origin view by predicate (not excluded, not newer than
 * `cutoff`), so pages loaded later are patched too, without the ids ever reaching the UI.
 */
export interface BulkScope {
  handle: string;
  /** viewKey() of the view the selection was made in. */
  viewKey: string;
  /** Rows unchecked after ⌘A (X). */
  skip: ReadonlySet<string>;
  /** lastMessageAt of the newest row at ⌘A: newer rows arrived later and are not in it. */
  cutoff: number;
  accounts: readonly BulkAccount[];
  /** Every account of the selection (not narrowed to one, as a move is): a removal then
   *  empties the whole origin view, rows not loaded included. */
  whole?: boolean;
}

/** A task plus the thread rows it affects (for message-scoped tasks: the owning thread). */
export interface PlannedTask {
  task: TaskPayload;
  threadIds: string[];
  /** A bulk template: Rust fills in `threadIds` from the selection (and splits it into tasks
   *  `id.0`, `id.1`… of at most MAX_TASK_TARGETS threads). `threadIds` above are the
   *  loaded rows it covers (for the overlay index only). In filters a template id means all
   *  of its threads, a chunk id (`id.k`) that chunk's. */
  bulk?: { handle: string; filter: BulkFilter; skip: string[] };
}

/** Task id `id.k` (chunk k of a bulk template) → `id`. */
export function baseTaskId(id: string): string {
  const i = id.lastIndexOf(".");
  return i > 0 && /^\d+$/.test(id.slice(i + 1)) ? id.slice(0, i) : id;
}

/** Ids of the `parts` tasks a bulk template became (`id.0`, `id.1`, …). */
export function chunkIds(id: string, parts: number): string[] {
  const out: string[] = [];
  for (let k = 0; k < parts; k++) out.push(`${id}.${k}`);
  return out;
}

/** A view resolved to what removal/insert rules compare against. */
export interface ResolvedView {
  /** `role:<role>` or `mb:<mailboxId>`. */
  key: string;
  role: string | null;
  mailboxId: string | null;
  /** True for the unified role views (`{kind:"role"}`). */
  unified: boolean;
}

export class OverlayError extends Error {
  constructor(
    readonly code:
      | "unsupported"
      | "no-inbox-label"
      | "no-archive-folder"
      | "no-trash-folder"
      | "no-spam-folder"
      | "unknown-account"
      | "empty",
    message: string,
  ) {
    super(message);
    this.name = "OverlayError";
  }
}
