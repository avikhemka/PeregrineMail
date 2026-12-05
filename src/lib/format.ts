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

/** Sidebar group of a view (docs/sidebar-redesign.md §2): daily work first, then the records
 *  of mail, then the rare ones folded under More. */
export type ViewGroup = "work" | "records" | "more";

/** Role views in sidebar order; `cmd` is the keymap command that goes there (its tooltip shows
 *  the command's current keys, remaps included). `note` is a second tooltip line that says how
 *  a view differs from the ones like it. The palette and `viewTitle` read the same array. */
export const ROLE_VIEWS: { role: Role; title: string; cmd: string; group: ViewGroup; note?: string }[] = [
  { role: "inbox", title: "Inbox", cmd: "go.inbox", group: "work" },
  { role: "thinklater", title: "Think later", cmd: "go.thinkLater", group: "work", note: "Parked with no date. Back when you choose." },
  { role: "snoozed", title: "Reminders", cmd: "go.snoozed", group: "work", note: "Snoozed or reminded. Back at the time you picked." },
  { role: "starred", title: "Starred", cmd: "go.starred", group: "records" },
  { role: "drafts", title: "Drafts", cmd: "go.drafts", group: "records" },
  { role: "sent", title: "Sent", cmd: "go.sent", group: "records" },
  { role: "all", title: "All mail", cmd: "go.all", group: "records" },
  { role: "trash", title: "Trash", cmd: "go.trash", group: "more" },
  { role: "spam", title: "Spam", cmd: "go.spam", group: "more" },
];

/**
 * A short name for an account in the sidebar: its domain when no other account shares it
 * ("northwind.dev"), else the part before the @ when that is unique ("sam"), else the full
 * address. The full name and address stay in the tooltip.
 */
export function accountShortName(account: Pick<AccountSummary, "id" | "email">, all: readonly Pick<AccountSummary, "id" | "email">[]): string {
  const email = account.email.trim();
  const at = email.lastIndexOf("@");
  if (at <= 0) return email;
  const local = email.slice(0, at).toLowerCase();
  const domain = email.slice(at + 1).toLowerCase();
  const others = all.filter((a) => a.id !== account.id).map((a) => a.email.trim().toLowerCase());
  if (domain && !others.some((o) => o.slice(o.lastIndexOf("@") + 1) === domain)) return email.slice(at + 1);
  if (!others.some((o) => o.slice(0, o.lastIndexOf("@")) === local)) return email.slice(0, at);
  return email;
}

/** The rail's account initials: the short name's first letter, or its first two when another
 *  account starts with the same letter. */
export function accountInitials(accounts: readonly Pick<AccountSummary, "id" | "email">[]): Map<string, string> {
  const names = accounts.map((a) => [a.id, accountShortName(a, accounts)] as const);
  const first = (s: string) => (s.match(/[\p{L}\p{N}]/u)?.[0] ?? s[0] ?? "?").toUpperCase();
  const out = new Map<string, string>();
  for (const [id, name] of names) {
    const f = first(name);
    const clash = names.some(([o, n]) => o !== id && first(n) === f);
    const letters = name.replace(/[^\p{L}\p{N}]/gu, "");
    out.set(id, clash && letters.length > 1 ? f + letters[1].toLowerCase() : f);
  }
  return out;
}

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
