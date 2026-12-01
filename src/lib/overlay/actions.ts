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

export type Selection = readonly ThreadRow[] | readonly MessageSelection[];

/** What dispatch actually sent, plus what the engine reported back. */
export interface SentRecord {
  planned: readonly PlannedTask[];
  /** taskId → undoPlacements from the first Task delta (ChangeFolderTask only). */
  placements: ReadonlyMap<string, UndoPlacements>;
  /** Tasks that failed; their effects are not undone. */
  failed: ReadonlySet<string>;
}

export interface Action {
  readonly kind: ActionKind;
  readonly label: string;
  /** The view the action was taken in. */
  readonly origin: View;
  readonly targets: readonly Target[];
  /** Rows as they were when the action was created (used for undo re-insertion and priors). */
  readonly snapshots: ReadonlyMap<string, ThreadRow>;
  apply(row: ThreadRow | null, threadId: string, view: ResolvedView): ThreadRow | null;
  toTasks(newId: () => string): PlannedTask[];
  inverse(sent: SentRecord): Action;
}

/** Views a "move out" never takes a row out of (it is still there after the move). */
const STAYS_IN = new Set(["all", "archive", "starred", "sent", "drafts"]);

function isMessageSel(sel: Selection): sel is readonly MessageSelection[] {
  return sel.length > 0 && "messageIds" in sel[0];
}

function normalize(sel: Selection): { targets: Target[]; snapshots: Map<string, ThreadRow> } {
  const snapshots = new Map<string, ThreadRow>();
  if (sel.length === 0) throw new OverlayError("empty", "Nothing selected.");
  if (isMessageSel(sel)) {
    const byThread = new Map<string, Target>();
    for (const m of sel) {
      const t = byThread.get(m.threadId);
      if (t) t.messageIds!.push(...m.messageIds);
      else byThread.set(m.threadId, { accountId: m.accountId, threadId: m.threadId, messageIds: [...m.messageIds] });
    }
    return { targets: [...byThread.values()], snapshots };
  }
  const targets: Target[] = [];
  for (const r of sel as readonly ThreadRow[]) {
    if (snapshots.has(r.id)) continue;
    snapshots.set(r.id, r);
    targets.push({ accountId: r.accountId, threadId: r.id });
  }
  return { targets, snapshots };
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

/** Group targets by account and scope (thread vs message), keeping order. */
function groupTargets(targets: readonly Target[], extra?: (t: Target) => string): Target[][] {
  const groups = new Map<string, Target[]>();
  for (const t of targets) {
    const k = `${t.accountId}|${t.messageIds ? "m" : "t"}|${extra ? extra(t) : ""}`;
    const g = groups.get(k);
    if (g) g.push(t);
    else groups.set(k, [t]);
  }
  return [...groups.values()];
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
  toggleUnread(rows: readonly ThreadRow[], origin: View): Action;
  setStarred(sel: Selection, origin: View, starred: boolean): Action;
  /** ACT-1 `S`: all starred → unstar, otherwise star. */
  toggleStar(rows: readonly ThreadRow[], origin: View): Action;
  moveTo(sel: Selection, origin: View, dest: Mailbox): Action;
  /** Gmail only. */
  changeLabels(rows: readonly ThreadRow[], origin: View, add: readonly Mailbox[], remove: readonly Mailbox[]): Action;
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
    plan(group: Target[], newId: () => string, origin: ResolvedView): PlannedTask;
    remove(view: ResolvedView, origin: ResolvedView): boolean;
    insert?(view: ResolvedView): boolean;
  }

  function moveAction(sel: Selection, originView: View, spec: MoveSpec): Action {
    const { targets, snapshots } = normalize(sel);
    const byThread = new Map(targets.map((t) => [t.threadId, t] as const));
    const origin = ctx.resolveView(originView);
    const action: Action = {
      kind: spec.kind,
      label: spec.label,
      origin: originView,
      targets,
      snapshots,
      apply(row, threadId, view) {
        const t = byThread.get(threadId);
        if (!t || t.messageIds) return row; // message-scoped moves don't change the thread row
        if (row === null) return spec.insert?.(view) ? (snapshots.get(threadId) ?? null) : null;
        if (spec.insert?.(view)) return row;
        return spec.remove(view, origin) ? null : row;
      },
      toTasks: (newId) => groupTargets(targets).map((g) => spec.plan(g, newId, origin)),
      inverse: (sent) => restoreAction(action, sent),
    };
    return action;
  }

  function flagAction(
    flag: "unread" | "starred",
    sel: Selection,
    originView: View,
    values: (t: Target) => boolean,
    label: string,
    isUndo = false,
  ): Action {
    const { targets, snapshots } = normalize(sel);
    const byThread = new Map(targets.map((t) => [t.threadId, { t, v: values(t) }] as const));
    const cls = flag === "unread" ? "ChangeUnreadTask" : "ChangeStarredTask";
    const action: Action = {
      kind: flag === "unread" ? "unread" : "star",
      label,
      origin: originView,
      targets,
      snapshots,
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
        return groupTargets(targets, (t) => String(byThread.get(t.threadId)!.v)).map((g) => {
          const v = byThread.get(g[0].threadId)!.v;
          const env = envelope(newId, g[0].accountId, isUndo);
          const task = (
            flag === "unread"
              ? { __cls: cls, ...env, ...mailTarget(g), unread: v }
              : { __cls: cls, ...env, ...mailTarget(g), starred: v }
          ) as TaskPayload;
          return { task, threadIds: g.map((t) => t.threadId) };
        });
      },
      inverse(sent) {
        // Back to each thread's prior value (mixed selections restore per thread), only for
        // threads whose task did not fail.
        const live = new Set(sent.planned.filter((p) => !sent.failed.has(p.task.id)).flatMap((p) => p.threadIds));
        const kept = (isMessageSel(sel)
          ? sel.filter((m) => live.has(m.threadId))
          : (sel as readonly ThreadRow[]).filter((r) => live.has(r.id))) as Selection;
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

  /** Inverse of any folder/label move: swap labels, or restorePlacements for folder moves. */
  function restoreAction(original: Action, sent: SentRecord): Action {
    const live = sent.planned.filter((p) => !sent.failed.has(p.task.id));
    const insertIds = new Set<string>();
    const insertRoles = new Set<string>();
    const removeIds = new Set<string>();
    const removeRoles = new Set<string>();
    const addMb = (ids: Set<string>, roles: Set<string>, id: string, role?: string | null) => {
      ids.add(id);
      if (role) roles.add(role);
    };
    for (const { task } of live) {
      if (task.__cls === "ChangeLabelsTask") {
        task.labelsToRemove.forEach((l) => addMb(insertIds, insertRoles, l.id, l.role));
        task.labelsToAdd.forEach((l) => addMb(removeIds, removeRoles, l.id, l.role));
      } else if (task.__cls === "ChangeFolderTask") {
        addMb(removeIds, removeRoles, task.folder.id, task.folder.role);
        for (const id of task.sourceFolderIds ?? []) addMb(insertIds, insertRoles, id, ctx.byId(id)?.role);
        for (const copies of Object.values(sent.placements.get(task.id) ?? {})) {
          for (const c of copies) addMb(insertIds, insertRoles, c.folderId, ctx.byId(c.folderId)?.role);
        }
      }
    }
    const originKey = ctx.resolveView(original.origin).key;
    const inserts = (v: ResolvedView) =>
      v.key === originKey ||
      (v.mailboxId !== null && insertIds.has(v.mailboxId)) ||
      (v.unified && v.role !== null && insertRoles.has(v.role));
    const removes = (v: ResolvedView) =>
      (v.mailboxId !== null && removeIds.has(v.mailboxId)) || (v.unified && v.role !== null && removeRoles.has(v.role));

    const threads = new Set(live.flatMap((p) => p.threadIds));
    const targets = original.targets.filter((t) => threads.has(t.threadId));
    const byThread = new Map(targets.map((t) => [t.threadId, t] as const));
    const snapshots = original.snapshots;

    const action: Action = {
      kind: "restore",
      label: `Undo: ${original.label}`,
      origin: original.origin,
      targets,
      snapshots,
      apply(row, threadId, view) {
        const t = byThread.get(threadId);
        if (!t || t.messageIds) return row;
        if (row === null) return inserts(view) ? (snapshots.get(threadId) ?? null) : null;
        return removes(view) && !inserts(view) ? null : row;
      },
      toTasks(newId) {
        const out: PlannedTask[] = [];
        for (const { task, threadIds } of live) {
          if (task.__cls === "ChangeLabelsTask") {
            out.push({
              task: {
                ...task,
                ...envelope(newId, task.aid, true),
                labelsToAdd: task.labelsToRemove,
                labelsToRemove: task.labelsToAdd,
              },
              threadIds,
            });
            continue;
          }
          if (task.__cls !== "ChangeFolderTask") continue;
          const target: MailTarget = task.threadIds ? { threadIds: task.threadIds } : { messageIds: task.messageIds! };
          const placements = sent.placements.get(task.id);
          const firstFolder = placements && Object.values(placements).find((c) => c.length > 0)?.[0]?.folderId;
          if (placements && firstFolder) {
            const m = ctx.byId(firstFolder);
            const folder: FolderJSON = m ? folderJSON(m) : { __cls: "Folder", id: firstFolder, aid: task.aid, path: "" };
            out.push({
              task: {
                __cls: "ChangeFolderTask",
                ...envelope(newId, task.aid, true),
                ...target,
                folder,
                sourceFolderIds: [task.folder.id],
                restorePlacements: placements,
              },
              threadIds,
            });
            continue;
          }
          // undoPlacements never arrived: one task per original source folder (§3.5 fallback).
          let sources = (task.sourceFolderIds ?? []).map((id) => ctx.byId(id)).filter((m): m is Mailbox => !!m);
          if (sources.length === 0) {
            const fb =
              ctx.provider(task.aid) === "google"
                ? ctx.byRole(task.aid, "all", "folder")
                : ctx.byRole(task.aid, "inbox", "folder");
            sources = fb ? [fb] : [];
          }
          for (const src of sources) {
            out.push({
              task: {
                __cls: "ChangeFolderTask",
                ...envelope(newId, task.aid, true),
                ...target,
                folder: folderJSON(src),
                sourceFolderIds: [task.folder.id],
              },
              threadIds,
            });
          }
        }
        return out;
      },
      inverse: (s) => restoreAction(action, s),
    };
    return action;
  }

  const trashLike = (role: "trash" | "spam", code: OverlayError["code"]) => (sel: Selection, origin: View) => {
    const n = normalize(sel).targets.length;
    return moveAction(sel, origin, {
      kind: role,
      label: role === "trash" ? `Trashed ${plural(n)}` : `Marked ${plural(n)} as spam`,
      plan: (g, newId) => folderTask(newId, g, need(ctx.byRole(g[0].accountId, role, "folder"), code, `${role} folder`), undefined),
      remove: (v) => v.role !== role,
    });
  };

  const actions: Actions = {
    archive(sel, origin) {
      const n = normalize(sel).targets.length;
      return moveAction(sel, origin, {
        kind: "archive",
        label: `Archived ${plural(n)}`,
        plan(g, newId, o) {
          const aid = g[0].accountId;
          if (provider(aid) === "google") {
            const inbox = need(ctx.byRole(aid, "inbox"), "no-inbox-label", "inbox label");
            const remove = [labelJSON(inbox)];
            const viewed = viewedLabel(o, aid, [inbox.id]);
            if (viewed) remove.push(labelJSON(viewed));
            return labelsTask(newId, g, [], remove);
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
      const n = normalize(sel).targets.length;
      return flagAction("unread", sel, origin, () => unread, `Marked ${plural(n)} ${unread ? "unread" : "read"}`);
    },
    toggleUnread(rows, origin) {
      return actions.setUnread(rows, origin, !rows.every((r) => r.unread));
    },
    setStarred(sel, origin, starred) {
      const n = normalize(sel).targets.length;
      return flagAction("starred", sel, origin, () => starred, `${starred ? "Starred" : "Unstarred"} ${plural(n)}`);
    },
    toggleStar(rows, origin) {
      return actions.setStarred(rows, origin, !rows.every((r) => r.starred));
    },
    moveTo(sel, origin, dest) {
      if (dest.role === "trash") return actions.trash(sel, origin);
      if (dest.role === "spam") return actions.spam(sel, origin);
      const n = normalize(sel).targets.length;
      return moveAction(sel, origin, {
        kind: "move",
        label: `Moved ${plural(n)} to ${dest.name}`,
        plan(g, newId, o) {
          const aid = g[0].accountId;
          if (aid !== dest.accountId) {
            throw new OverlayError("unsupported", `${dest.name} belongs to another account.`);
          }
          if (provider(aid) === "google" && dest.kind === "label") {
            const inbox = ctx.byRole(aid, "inbox");
            const remove = inbox && inbox.id !== dest.id ? [labelJSON(inbox)] : [];
            const viewed = viewedLabel(o, aid, [dest.id, ...remove.map((l) => l.id)]);
            if (viewed) remove.push(labelJSON(viewed));
            return labelsTask(newId, g, [labelJSON(dest)], remove);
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
        label: `Changed labels on ${plural(rows.length)}`,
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
