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

/** A task plus the thread rows it affects (for message-scoped tasks: the owning thread). */
export interface PlannedTask {
  task: TaskPayload;
  threadIds: string[];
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
