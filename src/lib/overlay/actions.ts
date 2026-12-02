// Triage action model (ACT-1). Each action knows:
//   apply(row, threadId, view)  optimistic projection of one thread row in a view
//                               (null = the row leaves that view; apply(null, ...) may
//                               re-insert a snapshot, which is how undo brings rows back)
//   toTasks(newId)              engine task payloads, one per account (and scope/value)
//   inverse(sent)               the action that undoes it, given what was actually sent
//
// Provider rules follow docs/engine-protocol.md §3.5 and §6:
//   Gmail archive        ChangeLabelsTask removing the inbox label (and the label being viewed)
//   M365 archive         ChangeFolderTask to the `archive` folder, sourceFolderIds = view's folder
//   Trash / Spam         ChangeFolderTask to the trash/spam Folder (every copy moves) on both
//   Move to label        Gmail: ChangeLabelsTask add label + remove inbox
//   Move to folder       ChangeFolderTask (M365 always; Gmail for All Mail/Trash/Spam)
//   ChangeLabels         Gmail only, thread-scoped only
// Thread-scoped tasks carry only `threadIds`; message-scoped tasks carry only `messageIds`.

import type { Mailbox, ThreadRow, View } from "../api";
import { folderJSON, labelJSON, type ActionContext } from "./context";
import {
  OverlayError,
  chunkIds,
  type BulkFilter,
  type BulkScope,
  type ChangeFolderTask,
  type ChangeLabelsTask,
  type FolderJSON,
  type LabelJSON,
  type MailTarget,
  type PlannedTask,
  type ResolvedView,
  type TaskEnvelope,
  type TaskPayload,
  type UndoPlacements,
} from "./types";

export type ActionKind = "archive" | "trash" | "spam" | "unread" | "star" | "move" | "labels" | "restore";

export interface Target {
  accountId: string;
  threadId: string;
  /** Present for message-scoped actions (e.g. one message in the thread view). */
  messageIds?: string[];
}

export interface MessageSelection {
  accountId: string;
  threadId: string;
  messageIds: string[];
}

/** ACT-4 ⌘A over a view larger than the loaded rows: every row of the Rust-side selection
 *  (`bulk`), of which `loaded` are the ones the list holds (shown, snapshotted for undo). */
export interface BulkSelection {
  readonly bulk: BulkScope;
  readonly loaded: readonly ThreadRow[];
}

export type Selection = readonly ThreadRow[] | readonly MessageSelection[] | BulkSelection;

export function isBulk(sel: Selection): sel is BulkSelection {
  return !Array.isArray(sel);
}

/** Conversations in a bulk selection (the Rust count, minus rows unchecked after ⌘A). */
export function bulkCount(scope: BulkScope): number {
  return Math.max(0, scope.accounts.reduce((n, a) => n + a.count, 0) - scope.skip.size);
}

/** What dispatch actually sent, plus what the engine reported back. */
export interface SentRecord {
  planned: readonly PlannedTask[];
  /** taskId → undoPlacements from the first Task delta (ChangeFolderTask only). */
  placements: ReadonlyMap<string, UndoPlacements>;
  /** Tasks that failed; their effects are not undone. Bulk templates: chunk ids. */
  failed: ReadonlySet<string>;
  /** Bulk templates: template id → number of engine tasks it became (bulk_queue). */
  parts?: ReadonlyMap<string, number>;
}

export interface Action {
  readonly kind: ActionKind;
  readonly label: string;
  /** The view the action was taken in. */
  readonly origin: View;
  readonly targets: readonly Target[];
  /** Rows as they were when the action was created (used for undo re-insertion and priors). */
  readonly snapshots: ReadonlyMap<string, ThreadRow>;
  /** Conversations it applies to (a bulk action: the whole selection). */
  readonly count: number;
  /** Set on an action over a Rust-side selection (ACT-4 select all). */
  readonly bulk?: BulkScope;
  apply(row: ThreadRow | null, threadId: string, view: ResolvedView): ThreadRow | null;
  /** Bulk actions: the patch for a row of the selection that is not one of `targets` (a row
   *  of the origin view loaded after the action; the overlay checks it is in the selection). */
  applyScoped?(row: ThreadRow, view: ResolvedView): ThreadRow | null;
  toTasks(newId: () => string): PlannedTask[];
  inverse(sent: SentRecord): Action;
}

/** Views a "move out" never takes a row out of (it is still there after the move). */
const STAYS_IN = new Set(["all", "archive", "starred", "sent", "drafts"]);

function isMessageSel(sel: Selection): sel is readonly MessageSelection[] {
  return Array.isArray(sel) && sel.length > 0 && "messageIds" in sel[0];
}

function normalize(sel: Selection): { targets: Target[]; snapshots: Map<string, ThreadRow>; bulk?: BulkScope; count: number } {
  const snapshots = new Map<string, ThreadRow>();
  if (isBulk(sel)) {
    const n = bulkCount(sel.bulk);
    if (n === 0) throw new OverlayError("empty", "Nothing selected.");
    const targets: Target[] = [];
    for (const r of sel.loaded) {
      if (snapshots.has(r.id) || sel.bulk.skip.has(r.id)) continue;
      snapshots.set(r.id, r);
      targets.push({ accountId: r.accountId, threadId: r.id });
    }
    return { targets, snapshots, bulk: sel.bulk, count: n };
  }
  if (sel.length === 0) throw new OverlayError("empty", "Nothing selected.");
  if (isMessageSel(sel)) {
    const byThread = new Map<string, Target>();
    for (const m of sel) {
      const t = byThread.get(m.threadId);
      if (t) t.messageIds!.push(...m.messageIds);
      else byThread.set(m.threadId, { accountId: m.accountId, threadId: m.threadId, messageIds: [...m.messageIds] });
    }
    return { targets: [...byThread.values()], snapshots, count: byThread.size };
  }
  const targets: Target[] = [];
  for (const r of sel as readonly ThreadRow[]) {
    if (snapshots.has(r.id)) continue;
    snapshots.set(r.id, r);
    targets.push({ accountId: r.accountId, threadId: r.id });
  }
  return { targets, snapshots, count: targets.length };
}

/** One template per account of a bulk selection that has rows; `plan` gets a stand-in group
 *  (the account, no thread) and its tasks become templates Rust fills in. */
function bulkTemplates(
  scope: BulkScope,
  targets: readonly Target[],
  accounts: readonly string[],
  plan: (group: Target[]) => PlannedTask | PlannedTask[],
  filter: (aid: string) => BulkFilter = () => ({}),
): PlannedTask[] {
  const out: PlannedTask[] = [];
  const skip = [...scope.skip];
  for (const aid of accounts) {
    const loaded = targets.filter((t) => t.accountId === aid).map((t) => t.threadId);
    const ps = plan([{ accountId: aid, threadId: "" }]);
    for (const p of Array.isArray(ps) ? ps : [ps]) {
      (p.task as { threadIds?: string[] }).threadIds = [];
      out.push({ task: p.task, threadIds: loaded, bulk: { handle: scope.handle, filter: filter(aid), skip } });
    }
  }
  return out;
}

/** Accounts of a bulk selection with rows in it. */
function bulkAccounts(scope: BulkScope): string[] {
  return scope.accounts.filter((a) => a.count > 0).map((a) => a.accountId);
}

function envelope(newId: () => string, aid: string, isUndo: boolean): TaskEnvelope {
  const e: TaskEnvelope = { id: newId(), aid, status: "local", v: 0, metadata: [], source: "peregrine", canBeUndone: true };
  if (isUndo) e.isUndo = true;
  return e;
}

function mailTarget(group: readonly Target[]): MailTarget {
  if (group[0].messageIds) return { messageIds: group.flatMap((t) => t.messageIds!) };
  return { threadIds: group.map((t) => t.threadId) };
}

/** Most threads in one engine task: a select-all over a whole view (ACT-4) is split into
 *  tasks of this size, so no single stdin line to the engine is megabytes long. */
export const MAX_TASK_TARGETS = 500;

/** Group targets by account and scope (thread vs message), keeping order; groups larger
 *  than MAX_TASK_TARGETS are split. */
function groupTargets(targets: readonly Target[], extra?: (t: Target) => string): Target[][] {
  const groups = new Map<string, Target[]>();
  for (const t of targets) {
    const k = `${t.accountId}|${t.messageIds ? "m" : "t"}|${extra ? extra(t) : ""}`;
    const g = groups.get(k);
    if (g) g.push(t);
    else groups.set(k, [t]);
  }
  const out: Target[][] = [];
  for (const g of groups.values()) {
    for (let i = 0; i < g.length; i += MAX_TASK_TARGETS) out.push(g.slice(i, i + MAX_TASK_TARGETS));
  }
  return out;
}

function plural(n: number, what = "conversation"): string {
  return n === 1 ? `1 ${what}` : `${n} ${what}s`;
}

export interface Actions {
  archive(sel: Selection, origin: View): Action;
  trash(sel: Selection, origin: View): Action;
  spam(sel: Selection, origin: View): Action;
  /** Sets unread on every target. */
  setUnread(sel: Selection, origin: View, unread: boolean): Action;
  /** ACT-1 `U`: all unread → mark read, otherwise mark unread. */
  toggleUnread(rows: readonly ThreadRow[] | BulkSelection, origin: View): Action;
  setStarred(sel: Selection, origin: View, starred: boolean): Action;
  /** ACT-1 `S`: all starred → unstar, otherwise star. */
  toggleStar(rows: readonly ThreadRow[] | BulkSelection, origin: View): Action;
  moveTo(sel: Selection, origin: View, dest: Mailbox): Action;
  /** Gmail only. */
  changeLabels(rows: readonly ThreadRow[] | BulkSelection, origin: View, add: readonly Mailbox[], remove: readonly Mailbox[]): Action;
}

export function createActions(ctx: ActionContext): Actions {
  const provider = (aid: string) => {
    const p = ctx.provider(aid);
    if (!p) throw new OverlayError("unknown-account", `Unknown account ${aid}.`);
    return p;
  };
  const need = (m: Mailbox | undefined, code: OverlayError["code"], what: string): Mailbox => {
    if (!m) throw new OverlayError(code, `This account has no ${what}.`);
    return m;
  };

  /** sourceFolderIds for a move out of `origin` in account `aid` (undefined = every copy). */
  function sourceFolders(origin: ResolvedView, aid: string, destId: string): string[] | undefined {
    let m: Mailbox | undefined;
    if (origin.unified) {
      if (!origin.role || STAYS_IN.has(origin.role)) return undefined;
      m = ctx.byRole(aid, origin.role, "folder");
    } else if (origin.mailboxId) {
      m = ctx.byId(origin.mailboxId);
      if (m && (m.accountId !== aid || m.kind !== "folder")) m = undefined;
    }
    return m && m.id !== destId ? [m.id] : undefined;
  }

  /** The Gmail label being viewed, if it should also be removed when the thread leaves the view. */
  function viewedLabel(origin: ResolvedView, aid: string, except: string[]): Mailbox | undefined {
    if (origin.unified || !origin.mailboxId) return undefined;
    const m = ctx.byId(origin.mailboxId);
    if (!m || m.accountId !== aid || m.kind !== "label" || m.role === "inbox" || except.includes(m.id)) return undefined;
    return m;
  }

  function folderTask(newId: () => string, group: Target[], dest: Mailbox, sources: string[] | undefined): PlannedTask {
    const aid = group[0].accountId;
    const task: ChangeFolderTask = {
      __cls: "ChangeFolderTask",
      ...envelope(newId, aid, false),
      ...mailTarget(group),
      folder: folderJSON(dest),
    };
    if (sources && sources.length) task.sourceFolderIds = sources;
    return { task, threadIds: group.map((t) => t.threadId) };
  }

  function labelsTask(newId: () => string, group: Target[], add: LabelJSON[], remove: LabelJSON[]): PlannedTask {
    if (group[0].messageIds) {
      throw new OverlayError("unsupported", "Labels can only be changed on whole conversations.");
    }
    const aid = group[0].accountId;
    const task: ChangeLabelsTask = {
      __cls: "ChangeLabelsTask",
      ...envelope(newId, aid, false),
      threadIds: group.map((t) => t.threadId),
      labelsToAdd: add,
      labelsToRemove: remove,
    };
    return { task, threadIds: task.threadIds };
  }

  interface MoveSpec {
    kind: ActionKind;
    label: string;
    /** One group = one account and scope (and, on Gmail, the same Trash/Spam source). */
    plan(group: Target[], newId: () => string, origin: ResolvedView, first?: ThreadRow): PlannedTask | PlannedTask[];
    remove(view: ResolvedView, origin: ResolvedView): boolean;
    insert?(view: ResolvedView): boolean;
  }

  function moveAction(sel: Selection, originView: View, spec: MoveSpec): Action {
    const { targets, snapshots, bulk, count } = normalize(sel);
    const byThread = new Map(targets.map((t) => [t.threadId, t] as const));
    const origin = ctx.resolveView(originView);
    const scoped = (row: ThreadRow, view: ResolvedView) => (spec.insert?.(view) ? row : spec.remove(view, origin) ? null : row);
    const action: Action = {
      kind: spec.kind,
      label: spec.label,
      origin: originView,
      targets,
      snapshots,
      count,
      bulk,
      apply(row, threadId, view) {
        const t = byThread.get(threadId);
        if (!t || t.messageIds) return row; // message-scoped moves don't change the thread row
        if (row === null) return spec.insert?.(view) ? (snapshots.get(threadId) ?? null) : null;
        return scoped(row, view);
      },
      applyScoped: bulk ? scoped : undefined,
      toTasks: (newId) =>
        bulk
          ? bulkTemplates(bulk, targets, bulkAccounts(bulk), (g) => spec.plan(g, newId, origin))
          : groupTargets(targets, (t) => gmailBin(origin, t, snapshots.get(t.threadId))?.id ?? "").flatMap((g) =>
              spec.plan(g, newId, origin, snapshots.get(g[0].threadId)),
            ),
      inverse: (sent) => restoreAction(action, sent),
    };
    return action;
  }

  /**
   * Gmail: the Trash or Spam folder holding the thread, when the action starts there (the view,
   * or the row's categories for search results). Gmail keeps one placement per message (All
   * Mail, Spam or Trash), so leaving the bin is a ChangeFolderTask back to All Mail; a label
   * change alone would leave the message in Trash/Spam (engine-protocol §6).
   */
  function gmailBin(origin: ResolvedView, t: Target, snap?: ThreadRow): Mailbox | undefined {
    if (ctx.provider(t.accountId) !== "google") return undefined;
    for (const role of ["trash", "spam"]) {
      const f = ctx.byRole(t.accountId, role, "folder");
      if (!f) continue;
      if (origin.role === role && (origin.unified || origin.mailboxId === f.id)) return f;
      if (snap?.categoryIds?.includes(f.id)) return f;
    }
    return undefined;
  }

  /** Gmail: back to All Mail out of `bin` (Trash/Spam). */
  function outOfBin(newId: () => string, g: Target[], bin: Mailbox): PlannedTask {
    const all = need(ctx.byRole(g[0].accountId, "all", "folder"), "no-archive-folder", "All Mail folder");
    return folderTask(newId, g, all, [bin.id]);
  }

  /** Gmail archive: remove the inbox label (and the label being viewed). */
  function gmailArchive(newId: () => string, g: Target[], o: ResolvedView): PlannedTask {
    const aid = g[0].accountId;
    const inbox = need(ctx.byRole(aid, "inbox"), "no-inbox-label", "inbox label");
    const remove = [labelJSON(inbox)];
    const viewed = viewedLabel(o, aid, [inbox.id]);
    if (viewed) remove.push(labelJSON(viewed));
    return labelsTask(newId, g, [], remove);
  }

  function flagTask(flag: "unread" | "starred", newId: () => string, aid: string, isUndo: boolean, target: MailTarget, v: boolean): TaskPayload {
    const env = envelope(newId, aid, isUndo);
    const cls = flag === "unread" ? "ChangeUnreadTask" : "ChangeStarredTask";
    return (flag === "unread" ? { __cls: cls, ...env, ...target, unread: v } : { __cls: cls, ...env, ...target, starred: v }) as TaskPayload;
  }

  function flagAction(
    flag: "unread" | "starred",
    sel: Selection,
    originView: View,
    values: (t: Target) => boolean,
    label: string,
    isUndo = false,
  ): Action {
    const { targets, snapshots, bulk, count } = normalize(sel);
    const byThread = new Map(targets.map((t) => [t.threadId, { t, v: values(t) }] as const));
    // A bulk action sets one value on every thread (set / toggle over the selection).
    const bulkValue = bulk ? values({ accountId: "", threadId: "" }) : false;
    const action: Action = {
      kind: flag === "unread" ? "unread" : "star",
      label,
      origin: originView,
      targets,
      snapshots,
      count,
      bulk,
      applyScoped: bulk
        ? (row, view) => {
            if (flag === "starred" && view.role === "starred" && !bulkValue) return null;
            return row[flag] === bulkValue ? row : { ...row, [flag]: bulkValue };
          }
        : undefined,
      apply(row, threadId, view) {
        const e = byThread.get(threadId);
        if (!e) return row;
        const starredView = flag === "starred" && view.role === "starred";
        if (row === null) {
          // Undo of an unstar in the Starred view brings the row back.
          const snap = snapshots.get(threadId);
          return starredView && e.v && snap && !e.t.messageIds ? { ...snap, starred: true } : null;
        }
        // A message-level change only tells us the thread value when it is turned on
        // (thread unread/starred = any message unread/starred).
        if (e.t.messageIds && !e.v) return row;
        if (starredView && !e.v) return null;
        return row[flag] === e.v ? row : { ...row, [flag]: e.v };
      },
      toTasks(newId) {
        if (bulk) {
          return bulkTemplates(bulk, targets, bulkAccounts(bulk), (g) => ({
            task: flagTask(flag, newId, g[0].accountId, isUndo, { threadIds: [] }, bulkValue),
            threadIds: [],
          }));
        }
        return groupTargets(targets, (t) => String(byThread.get(t.threadId)!.v)).map((g) => {
          const v = byThread.get(g[0].threadId)!.v;
          return { task: flagTask(flag, newId, g[0].accountId, isUndo, mailTarget(g), v), threadIds: g.map((t) => t.threadId) };
        });
      },
      inverse(sent) {
        if (bulk) return bulkFlagRestore(action, flag, sent);
        // Back to each thread's prior value (mixed selections restore per thread), only for
        // threads whose task did not fail.
        const live = new Set(sent.planned.filter((p) => !sent.failed.has(p.task.id)).flatMap((p) => p.threadIds));
        const kept = (isMessageSel(sel)
          ? sel.filter((m) => live.has(m.threadId))
          : (sel as readonly ThreadRow[]).filter((r) => live.has(r.id))) as readonly ThreadRow[];
        const prior = (t: Target) => {
          const snap = snapshots.get(t.threadId);
          return snap && !t.messageIds ? snap[flag] : !byThread.get(t.threadId)!.v;
        };
        if (kept.length === 0) throw new OverlayError("empty", "Nothing to undo.");
        return flagAction(flag, kept, originView, prior, `Undo: ${label}`, true);
      },
    };
    return action;
  }

  /**
   * Inverse of any folder/label move, built from what actually changed:
   *   ChangeFolderTask  restorePlacements = the engine's undoPlacements (each copy goes home).
   *                     No undoPlacements in the Task delta means nothing moved: no task.
   *                     (Overlay.undo waits for that delta before calling this.)
   *   ChangeLabelsTask  per thread: re-add only the removed labels the thread had, remove only
   *                     the added labels it lacked (ThreadRow.categoryIds at action time). Without
   *                     that snapshot, inbox is re-added only when the action started in an
   *                     inbox view, so undo never puts mail in the Inbox it was never in.
   */
  function restoreAction(original: Action, sent: SentRecord): Action {
    if (original.bulk) return bulkRestore(original, original.bulk, sent);
    const live = sent.planned.filter((p) => !sent.failed.has(p.task.id));
    const insertIds = new Set<string>();
    const insertRoles = new Set<string>();
    const removeIds = new Set<string>();
    const removeRoles = new Set<string>();
    const addMb = (ids: Set<string>, roles: Set<string>, id: string, role?: string | null) => {
      ids.add(id);
      if (role) roles.add(role);
    };
    const origin = ctx.resolveView(original.origin);
    const originInbox = origin.role === "inbox";

    type Plan =
      | { kind: "labels"; aid: string; threadIds: string[]; add: LabelJSON[]; remove: LabelJSON[] }
      | { kind: "folder"; aid: string; threadIds: string[]; target: MailTarget; folder: FolderJSON; from: string; placements: UndoPlacements };
    const chunks: Plan[][] = [];
    for (const { task, threadIds } of live) {
      const plans: Plan[] = [];
      chunks.push(plans);
      if (task.__cls === "ChangeLabelsTask") {
        const groups = new Map<string, Plan & { kind: "labels" }>();
        for (const tid of task.threadIds) {
          const cats = original.snapshots.get(tid)?.categoryIds;
          const had = cats ? new Set(cats) : null;
          const add = task.labelsToRemove.filter((l) => (had ? had.has(l.id) : l.role !== "inbox" || originInbox));
          const remove = task.labelsToAdd.filter((l) => !had || !had.has(l.id));
          if (add.length === 0 && remove.length === 0) continue;
          const key = `${add.map((l) => l.id).join(",")}|${remove.map((l) => l.id).join(",")}`;
          const g = groups.get(key);
          if (g) g.threadIds.push(tid);
          else groups.set(key, { kind: "labels", aid: task.aid, threadIds: [tid], add, remove });
        }
        for (const g of groups.values()) {
          g.add.forEach((l) => addMb(insertIds, insertRoles, l.id, l.role));
          g.remove.forEach((l) => addMb(removeIds, removeRoles, l.id, l.role));
          plans.push(g);
        }
      } else if (task.__cls === "ChangeFolderTask") {
        const placements = sent.placements.get(task.id);
        const firstFolder = placements && Object.values(placements).find((c) => c.length > 0)?.[0]?.folderId;
        if (!placements || !firstFolder) continue; // nothing moved
        addMb(removeIds, removeRoles, task.folder.id, task.folder.role);
        for (const copies of Object.values(placements)) {
          for (const c of copies) addMb(insertIds, insertRoles, c.folderId, ctx.byId(c.folderId)?.role);
        }
        const m = ctx.byId(firstFolder);
        plans.push({
          kind: "folder",
          aid: task.aid,
          threadIds,
          target: task.threadIds ? { threadIds: task.threadIds } : { messageIds: task.messageIds! },
          folder: m ? folderJSON(m) : { __cls: "Folder", id: firstFolder, aid: task.aid, path: "" },
          from: task.folder.id,
          placements,
        });
      }
    }
    // The inverse runs the original's tasks in reverse order (out of Trash then a label comes
    // back as: label off, then back to Trash).
    const plans = chunks.reverse().flat();

    const originKey = origin.key;
    const inserts = (v: ResolvedView) =>
      v.key === originKey ||
      (v.mailboxId !== null && insertIds.has(v.mailboxId)) ||
      (v.unified && v.role !== null && insertRoles.has(v.role));
    const removes = (v: ResolvedView) =>
      (v.mailboxId !== null && removeIds.has(v.mailboxId)) || (v.unified && v.role !== null && removeRoles.has(v.role));

    const threads = new Set(plans.flatMap((p) => p.threadIds));
    const targets = original.targets.filter((t) => threads.has(t.threadId));
    const byThread = new Map(targets.map((t) => [t.threadId, t] as const));
    const snapshots = original.snapshots;

    const action: Action = {
      kind: "restore",
      label: `Undo: ${original.label}`,
      origin: original.origin,
      targets,
      snapshots,
      count: targets.length,
      apply(row, threadId, view) {
        const t = byThread.get(threadId);
        if (!t || t.messageIds) return row;
        if (row === null) return inserts(view) ? (snapshots.get(threadId) ?? null) : null;
        return removes(view) && !inserts(view) ? null : row;
      },
      toTasks(newId) {
        return plans.map((p): PlannedTask => {
          if (p.kind === "labels") {
            const task: ChangeLabelsTask = {
              __cls: "ChangeLabelsTask",
              ...envelope(newId, p.aid, true),
              threadIds: p.threadIds,
              labelsToAdd: p.add,
              labelsToRemove: p.remove,
            };
            return { task, threadIds: p.threadIds };
          }
          const task: ChangeFolderTask = {
            __cls: "ChangeFolderTask",
            ...envelope(newId, p.aid, true),
            ...p.target,
            folder: p.folder,
            sourceFolderIds: [p.from],
            restorePlacements: p.placements,
          };
          return { task, threadIds: p.threadIds };
        });
      },
      inverse: (s) => restoreAction(action, s),
    };
    return action;
  }

  /** The bulk chunks of template `p` that went through: null when none did. */
  function liveChunks(p: PlannedTask, sent: SentRecord): { chunks: string[]; failed: string[] } | null {
    const id = p.task.id;
    const parts = sent.parts?.get(id) ?? 0;
    if (sent.failed.has(id) || parts === 0) return null; // refused as a whole, or nothing matched
    const chunks = chunkIds(id, parts);
    const failed = chunks.filter((c) => sent.failed.has(c));
    return failed.length === parts ? null : { chunks, failed };
  }

  const noRedo = (): Action => {
    throw new OverlayError("unsupported", "An undo can't be undone.");
  };

  /**
   * Undo of a bulk move (select all). The selection's per-thread state stays in Rust, so the
   * inverse is a set of templates whose filters pick threads by what they had at ⌘A:
   *   ChangeLabelsTask  one template per combination of (removed labels the thread had,
   *                     added labels it lacked), filtered with has/lacks.
   *   ChangeFolderTask  one template per chunk with that chunk's undoPlacements.
   */
  function bulkRestore(original: Action, scope: BulkScope, sent: SentRecord): Action {
    const origin = ctx.resolveView(original.origin);
    const insertIds = new Set<string>();
    const insertRoles = new Set<string>();
    const removeIds = new Set<string>();
    const removeRoles = new Set<string>();
    const addMb = (ids: Set<string>, roles: Set<string>, id: string, role?: string | null) => {
      ids.add(id);
      if (role) roles.add(role);
    };
    type Tpl = { aid: string; loaded: string[]; make: (newId: () => string) => TaskPayload; filter: BulkFilter };
    const groups: Tpl[][] = [];
    for (const p of sent.planned) {
      if (!p.bulk) continue;
      const live = liveChunks(p, sent);
      if (!live) continue;
      const list: Tpl[] = [];
      groups.push(list);
      const { task } = p;
      const aid = task.aid;
      const loaded = p.threadIds;
      if (task.__cls === "ChangeLabelsTask") {
        const all = [...task.labelsToRemove.map((l) => ({ l, removed: true })), ...task.labelsToAdd.map((l) => ({ l, removed: false }))];
        if (all.length > 8) continue; // never built by the UI; 2^n templates
        for (let mask = 1; mask < 1 << all.length; mask++) {
          const add: LabelJSON[] = [];
          const remove: LabelJSON[] = [];
          const has: string[] = [];
          const lacks: string[] = [];
          all.forEach(({ l, removed }, i) => {
            const on = (mask >> i) & 1;
            // removed label: on = the thread had it (re-add); added label: on = it lacked it (take off)
            if (removed) (on ? (add.push(l), has) : lacks).push(l.id);
            else (on ? (remove.push(l), lacks) : has).push(l.id);
          });
          add.forEach((l) => addMb(insertIds, insertRoles, l.id, l.role));
          remove.forEach((l) => addMb(removeIds, removeRoles, l.id, l.role));
          list.push({
            aid,
            loaded,
            filter: { tasks: [task.id], exceptTasks: live.failed, has, lacks },
            make: (newId) => ({ __cls: "ChangeLabelsTask", ...envelope(newId, aid, true), threadIds: [], labelsToAdd: add, labelsToRemove: remove }) as ChangeLabelsTask,
          });
        }
      } else if (task.__cls === "ChangeFolderTask") {
        for (const c of live.chunks) {
          if (live.failed.includes(c)) continue;
          const placements = sent.placements.get(c);
          const firstFolder = placements && Object.values(placements).find((x) => x.length > 0)?.[0]?.folderId;
          if (!placements || !firstFolder) continue; // nothing moved
          addMb(removeIds, removeRoles, task.folder.id, task.folder.role);
          for (const copies of Object.values(placements)) {
            for (const x of copies) addMb(insertIds, insertRoles, x.folderId, ctx.byId(x.folderId)?.role);
          }
          const m = ctx.byId(firstFolder);
          const folder: FolderJSON = m ? folderJSON(m) : { __cls: "Folder", id: firstFolder, aid, path: "" };
          list.push({
            aid,
            loaded,
            filter: { tasks: [c] },
            make: (newId) =>
              ({
                __cls: "ChangeFolderTask",
                ...envelope(newId, aid, true),
                threadIds: [],
                folder,
                sourceFolderIds: [task.folder.id],
                restorePlacements: placements,
              }) as ChangeFolderTask,
          });
        }
      }
    }
    const tpls = groups.reverse().flat();
    const inserts = (v: ResolvedView) =>
      v.key === origin.key ||
      (v.mailboxId !== null && insertIds.has(v.mailboxId)) ||
      (v.unified && v.role !== null && insertRoles.has(v.role));
    const removes = (v: ResolvedView) =>
      (v.mailboxId !== null && removeIds.has(v.mailboxId)) || (v.unified && v.role !== null && removeRoles.has(v.role));
    const targets = original.targets;
    const byThread = new Set(targets.map((t) => t.threadId));
    const snapshots = original.snapshots;
    const skip = [...scope.skip];
    return {
      kind: "restore",
      label: `Undo: ${original.label}`,
      origin: original.origin,
      targets,
      snapshots,
      count: original.count,
      bulk: scope,
      apply(row, threadId, view) {
        if (!byThread.has(threadId)) return row;
        if (row === null) return inserts(view) ? (snapshots.get(threadId) ?? null) : null;
        return removes(view) && !inserts(view) ? null : row;
      },
      applyScoped: (row, view) => (removes(view) && !inserts(view) ? null : row),
      toTasks: (newId) => tpls.map((t) => ({ task: t.make(newId), threadIds: t.loaded, bulk: { handle: scope.handle, filter: t.filter, skip } })),
      inverse: noRedo,
    };
  }

  /** Undo of a bulk flag change: every thread back to its value at ⌘A (Rust filters by it). */
  function bulkFlagRestore(original: Action, flag: "unread" | "starred", sent: SentRecord): Action {
    const scope = original.bulk!;
    const tpls: { aid: string; loaded: string[]; v: boolean; filter: BulkFilter }[] = [];
    for (const p of sent.planned) {
      if (!p.bulk) continue;
      const live = liveChunks(p, sent);
      if (!live) continue;
      for (const v of [true, false]) {
        tpls.push({ aid: p.task.aid, loaded: p.threadIds, v, filter: { tasks: [p.task.id], exceptTasks: live.failed, [flag]: v } });
      }
    }
    if (tpls.length === 0) throw new OverlayError("empty", "Nothing to undo.");
    const targets = original.targets;
    const byThread = new Set(targets.map((t) => t.threadId));
    const snapshots = original.snapshots;
    const skip = [...scope.skip];
    return {
      kind: original.kind,
      label: `Undo: ${original.label}`,
      origin: original.origin,
      targets,
      snapshots,
      count: original.count,
      bulk: scope,
      apply(row, threadId, view) {
        const snap = snapshots.get(threadId);
        if (!byThread.has(threadId) || !snap) return row;
        const v = snap[flag];
        const starredView = flag === "starred" && view.role === "starred";
        if (row === null) return starredView && v ? { ...snap, starred: true } : null;
        if (starredView && !v) return null;
        return row[flag] === v ? row : { ...row, [flag]: v };
      },
      // Rows loaded later: each thread's prior value is only known in Rust; show the DB.
      toTasks: (newId) =>
        tpls.map((t) => ({ task: flagTask(flag, newId, t.aid, true, { threadIds: [] }, t.v), threadIds: t.loaded, bulk: { handle: scope.handle, filter: t.filter, skip } })),
      inverse: noRedo,
    };
  }

  const trashLike = (role: "trash" | "spam", code: OverlayError["code"]) => (sel: Selection, origin: View) => {
    const n = normalize(sel).count;
    return moveAction(sel, origin, {
      kind: role,
      label: role === "trash" ? `Trashed ${plural(n)}` : `Marked ${plural(n)} as spam`,
      plan: (g, newId) => folderTask(newId, g, need(ctx.byRole(g[0].accountId, role, "folder"), code, `${role} folder`), undefined),
      remove: (v) => v.role !== role,
    });
  };

  const actions: Actions = {
    archive(sel, origin) {
      const n = normalize(sel).count;
      return moveAction(sel, origin, {
        kind: "archive",
        label: `Archived ${plural(n)}`,
        plan(g, newId, o, first) {
          const aid = g[0].accountId;
          if (provider(aid) === "google") {
            const bin = gmailBin(o, g[0], first);
            return bin ? outOfBin(newId, g, bin) : gmailArchive(newId, g, o);
          }
          const dest = need(ctx.byRole(aid, "archive", "folder"), "no-archive-folder", "Archive folder");
          return folderTask(newId, g, dest, sourceFolders(o, aid, dest.id));
        },
        remove: (v, o) => v.role === "inbox" || (v.key === o.key && !STAYS_IN.has(o.role ?? "")),
      });
    },
    trash: trashLike("trash", "no-trash-folder"),
    spam: trashLike("spam", "no-spam-folder"),
    setUnread(sel, origin, unread) {
      const n = normalize(sel).count;
      return flagAction("unread", sel, origin, () => unread, `Marked ${plural(n)} ${unread ? "unread" : "read"}`);
    },
    toggleUnread(rows, origin) {
      const all = isBulk(rows) ? rows.bulk.accounts.every((a) => a.unread === a.count) : rows.every((r) => r.unread);
      return actions.setUnread(rows, origin, !all);
    },
    setStarred(sel, origin, starred) {
      const n = normalize(sel).count;
      return flagAction("starred", sel, origin, () => starred, `${starred ? "Starred" : "Unstarred"} ${plural(n)}`);
    },
    toggleStar(rows, origin) {
      const all = isBulk(rows) ? rows.bulk.accounts.every((a) => a.starred === a.count) : rows.every((r) => r.starred);
      return actions.setStarred(rows, origin, !all);
    },
    moveTo(sel, origin, dest) {
      if (dest.role === "trash") return actions.trash(sel, origin);
      if (dest.role === "spam") return actions.spam(sel, origin);
      const n = normalize(sel).count;
      return moveAction(sel, origin, {
        kind: "move",
        label: `Moved ${plural(n)} to ${dest.name}`,
        plan(g, newId, o, first) {
          const aid = g[0].accountId;
          if (aid !== dest.accountId) {
            throw new OverlayError("unsupported", `${dest.name} belongs to another account.`);
          }
          if (provider(aid) === "google") {
            const bin = gmailBin(o, g[0], first);
            if (bin) {
              // Out of Trash/Spam first; then the label (Inbox included) on the All Mail copy.
              const back = outOfBin(newId, g, bin);
              return dest.kind === "label" ? [back, labelsTask(newId, g, [labelJSON(dest)], [])] : back;
            }
            // Every Gmail message is already in All Mail: "move there" means archive.
            if (dest.role === "all") return gmailArchive(newId, g, o);
            if (dest.kind === "label") {
              const inbox = ctx.byRole(aid, "inbox");
              const remove = inbox && inbox.id !== dest.id ? [labelJSON(inbox)] : [];
              const viewed = viewedLabel(o, aid, [dest.id, ...remove.map((l) => l.id)]);
              if (viewed) remove.push(labelJSON(viewed));
              return labelsTask(newId, g, [labelJSON(dest)], remove);
            }
          }
          return folderTask(newId, g, dest, sourceFolders(o, aid, dest.id));
        },
        remove: (v, o) =>
          v.mailboxId !== dest.id &&
          ((v.key === o.key && !STAYS_IN.has(o.role ?? "")) ||
            (v.role === "inbox" && (o.role === "inbox" || dest.kind === "label"))),
        insert: (v) => v.mailboxId === dest.id,
      });
    },
    changeLabels(rows, origin, add, remove) {
      const addIds = new Set(add.map((m) => m.id));
      const removeIds = new Set(remove.map((m) => m.id));
      const addRoles = new Set(add.map((m) => m.role).filter((r): r is string => !!r));
      const removeRoles = new Set(remove.map((m) => m.role).filter((r): r is string => !!r));
      return moveAction(rows, origin, {
        kind: "labels",
        label: `Changed labels on ${plural(normalize(rows).count)}`,
        plan(g, newId) {
          const aid = g[0].accountId;
          if (provider(aid) !== "google") {
            throw new OverlayError("unsupported", "Labels are only available on Gmail accounts.");
          }
          const mine = (list: readonly Mailbox[]) => list.filter((m) => m.accountId === aid).map(labelJSON);
          return labelsTask(newId, g, mine(add), mine(remove));
        },
        remove: (v) => (v.mailboxId !== null && removeIds.has(v.mailboxId)) || (v.unified && v.role !== null && removeRoles.has(v.role)),
        insert: (v) => (v.mailboxId !== null && addIds.has(v.mailboxId)) || (v.unified && v.role !== null && addRoles.has(v.role)),
      });
    },
  };
  return actions;
}
