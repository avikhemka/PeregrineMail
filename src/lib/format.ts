import type { AccountSummary, Mailbox, Participant, Role, View } from "./api";

/** CSS colour for an account's `color` field ("account-3" → var(--account-3)). */
export function accountColor(color: string | undefined): string {
  if (color && /^account-[1-6]$/.test(color)) return `var(--${color})`;
  if (color && /^(#|rgb|hsl|oklch)/.test(color)) return color;
  return "var(--account-1)";
}

function firstName(p: Participant): string {
  const n = p.name?.trim();
  if (n) return n.split(/\s+/)[0];
  return p.email.split("@")[0];
}

export function displayName(p: Participant): string {
  return p.name?.trim() || p.email;
}

/**
 * Row sender label: one person → full name; several → first names
 * ("Ana, me, Ben"); "me" for the user's own addresses.
 */
export function participantsLabel(ps: Participant[], mine: Set<string>): string {
  if (ps.length === 0) return "(no sender)";
  const isMe = (p: Participant) => mine.has(p.email.toLowerCase());
  if (ps.length === 1) return isMe(ps[0]) ? "me" : displayName(ps[0]);
  const names = ps.slice(0, 3).map((p) => (isMe(p) ? "me" : firstName(p)));
  return names.join(", ") + (ps.length > 3 ? ` +${ps.length - 3}` : "");
}

/** Role views in sidebar order; `cmd` is the keymap command that goes there (its tooltip shows
 *  the command's current keys, remaps included). */
export const ROLE_VIEWS: { role: Role; title: string; cmd: string }[] = [
  { role: "inbox", title: "Inbox", cmd: "go.inbox" },
  { role: "starred", title: "Starred", cmd: "go.starred" },
  { role: "thinklater", title: "Think later", cmd: "go.thinkLater" },
  { role: "snoozed", title: "Reminders", cmd: "go.snoozed" },
  { role: "sent", title: "Sent", cmd: "go.sent" },
  { role: "drafts", title: "Drafts", cmd: "go.drafts" },
  { role: "all", title: "All mail", cmd: "go.all" },
  { role: "trash", title: "Trash", cmd: "go.trash" },
  { role: "spam", title: "Spam", cmd: "go.spam" },
];

export function viewKey(v: View): string {
  return v.kind === "role" ? `role:${v.role}` : `${v.kind}:${v.id}`;
}

export function viewTitle(v: View, mailboxes: Mailbox[]): string {
  if (v.kind === "role") return ROLE_VIEWS.find((r) => r.role === v.role)?.title ?? (v.role === "snoozed" ? "Reminders" : v.role);
  if (v.kind === "split") return "Inbox";
  const m = mailboxes.find((x) => x.id === v.id);
  return m ? (m.name.split("/").pop() ?? m.name) : "Mailbox";
}

export function viewAccount(v: View, mailboxes: Mailbox[], accounts: AccountSummary[]): AccountSummary | undefined {
  if (v.kind !== "mailbox") return undefined;
  const m = mailboxes.find((x) => x.id === v.id);
  return accounts.find((a) => a.id === m?.accountId);
}

export const plural = (n: number, one: string, many = `${one}s`) =>
  `${n.toLocaleString()} ${n === 1 ? one : many}`;
