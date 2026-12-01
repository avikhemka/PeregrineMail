// Account/mailbox lookups the action model needs to build provider-specific tasks.

import type { Mailbox, Provider, View } from "../api";
import type { FolderJSON, LabelJSON, ResolvedView } from "./types";

export interface ActionContext {
  provider(accountId: string): Provider | undefined;
  /** First mailbox of `accountId` with that role (and kind, when given). */
  byRole(accountId: string, role: string, kind?: Mailbox["kind"]): Mailbox | undefined;
  byId(id: string): Mailbox | undefined;
  resolveView(view: View): ResolvedView;
}

export function viewKey(view: View): string {
  return view.kind === "role" ? `role:${view.role}` : view.kind === "split" ? `split:${view.id}` : `mb:${view.id}`;
}

export function createActionContext(
  accounts: readonly { id: string; provider: Provider }[],
  mailboxes: readonly Mailbox[],
): ActionContext {
  const providers = new Map(accounts.map((a) => [a.id, a.provider] as const));
  const byId = new Map(mailboxes.map((m) => [m.id, m] as const));
  const roles = new Map<string, Mailbox[]>();
  for (const m of mailboxes) {
    if (!m.role) continue;
    const k = `${m.accountId}\u0000${m.role}`;
    const list = roles.get(k);
    if (list) list.push(m);
    else roles.set(k, [m]);
  }
  return {
    provider: (id) => providers.get(id),
    byRole: (aid, role, kind) => roles.get(`${aid}\u0000${role}`)?.find((m) => !kind || m.kind === kind),
    byId: (id) => byId.get(id),
    resolveView(view) {
      if (view.kind === "role") return { key: viewKey(view), role: view.role, mailboxId: null, unified: true };
      // A split is a slice of the unified inbox: actions behave as they do in the inbox.
      if (view.kind === "split") return { key: viewKey(view), role: "inbox", mailboxId: null, unified: true };
      return { key: viewKey(view), role: byId.get(view.id)?.role ?? null, mailboxId: view.id, unified: false };
    },
  };
}

export function folderJSON(m: Mailbox): FolderJSON {
  const f: FolderJSON = { __cls: "Folder", id: m.id, aid: m.accountId, path: m.path };
  if (m.role) f.role = m.role;
  return f;
}

export function labelJSON(m: Mailbox): LabelJSON {
  return { __cls: "Label", id: m.id, aid: m.accountId, path: m.path, role: m.role ?? "" };
}
