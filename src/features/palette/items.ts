// What the command palette lists (NAV-3): every registered command (with its shortcut),
// folders and labels per account, splits, contacts (compose to) and recent searches (SRC-5).
// Pure builders; Palette.tsx renders and runs them.

import type { AccountSummary, Mailbox, Participant, SplitSummary, View } from "../../lib/api";
import { sendCommandTitle, type CommandInfo } from "../../lib/keys";
import type { SectionId } from "../settings/registry";
import type { Rankable } from "./fuzzy";

export type ItemKind = "command" | "mailbox" | "split" | "contact" | "recent" | "search";

export interface PaletteItem extends Rankable {
  kind: ItemKind;
  /** Short tag shown at the left ("Go to", "Label", "Person"). */
  tag: string;
  /** Secondary text at the right (account address, email). */
  detail?: string;
  /** CSS colour of an account dot. */
  color?: string;
  /** Shortcut sequences ("g i"). */
  keys?: string[];
  /** Mailbox role for its icon. */
  role?: string | null;
  action: PaletteAction;
}

export type PaletteAction =
  | { kind: "command"; id: string }
  | { kind: "view"; view: View }
  | { kind: "compose"; to: Participant }
  | { kind: "search"; query: string }
  | { kind: "reauth"; accountId: string }
  | { kind: "setting"; section: SectionId; row: string };

/** Words that should find a command without being in its title. */
const ALIASES: Record<string, string> = {
  "go.all": "done archive everything",
  "go.inbox": "home",
  "go.trash": "bin",
  "go.spam": "junk",
  "go.sent": "outbox",
  "triage.archive": "archive done e",
  "triage.trash": "delete remove bin",
  "triage.unread": "read mark",
  "triage.star": "flag favourite favorite",
  "triage.move": "folder label tag",
  "triage.spam": "junk",
  "compose.new": "new message write email",
  "compose.replyAll": "respond",
  "compose.reply": "respond answer",
  "search.open": "find filter",
  "thread.find": "search page text",
  "select.all": "everything",
  "nav.back": "close escape",
  "ai.ask": "question answer ai search",
  "composer.signature": "sign-off footer",
  "go.insights": "stats progress time saved",
  // Remind me (docs/remind-me.md §7): the old words still find it.
  "snooze.open": "snooze later remind follow up defer",
  "snooze.cancel": "unsnooze",
  "go.snoozed": "snoozed snooze follow ups",
};

/** Commands the palette never lists (opening itself; `remind.open`, an alias of H's "Remind me…"). */
const HIDDEN_COMMANDS = new Set(["palette.open", "remind.open"]);

/** `sendDone`: Settings → Compose → "Send and mark done" (⌘↵ marks a reply done). */
export function commandItems(cmds: readonly CommandInfo[], sendDone = true): PaletteItem[] {
  return cmds
    .filter((c) => !HIDDEN_COMMANDS.has(c.id))
    .map((c) => ({
      key: `cmd:${c.id}`,
      kind: "command",
      title: sendCommandTitle(c.id, c.title, sendDone),
      keywords: [ALIASES[c.id], c.group, c.id.replace(/[._]/g, " ")].filter(Boolean).join(" "),
      tag: c.group ?? "Command",
      keys: c.keys,
      weight: 1,
      action: { kind: "command", id: c.id },
    }));
}

/** "Settings: Undo send" for each Settings row marked for the palette: opens Settings on that row. */
export function settingItems(rows: readonly { id: string; label: string; section: SectionId; keywords?: string[]; palette?: boolean }[]): PaletteItem[] {
  return rows
    .filter((r) => r.palette)
    .map((r) => ({
      key: `setting:${r.id}`,
      kind: "command",
      title: `Settings: ${r.label}`,
      keywords: ["settings preferences", ...(r.keywords ?? [])].join(" "),
      tag: "Settings",
      weight: 0.96,
      action: { kind: "setting", section: r.section, row: r.id },
    }));
}

/** ACC-5: "Sign in again: <email>" for every account that needs sign-in, listed first. */
export function reauthItems(accounts: readonly AccountSummary[], color: (a: AccountSummary) => string): PaletteItem[] {
  return accounts
    .filter((a) => a.state === "needs-auth")
    .map((a) => ({
      key: `reauth:${a.id}`,
      kind: "command",
      title: a.provider === "imap" ? `Enter password again: ${a.email}` : `Sign in again: ${a.email}`,
      keywords: "account reauthenticate re-auth login log in needs sign-in sync paused token password",
      tag: "Account",
      color: color(a),
      weight: 1.05,
      action: { kind: "reauth", accountId: a.id },
    }));
}

const HIDDEN_ROLES = new Set(["starred"]); // Gmail's always-empty [Gmail]/Starred label; unified Starred covers it

/** Folders and labels of every account. Role mailboxes are named "Inbox · a@b.com" style. */
export function mailboxItems(mailboxes: readonly Mailbox[], accounts: readonly AccountSummary[], color: (a: AccountSummary) => string): PaletteItem[] {
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const multi = accounts.length > 1;
  const out: PaletteItem[] = [];
  for (const m of mailboxes) {
    if (m.role && HIDDEN_ROLES.has(m.role) && m.kind === "label") continue;
    if (m.path === "Peregrine" || m.path.startsWith("Peregrine/")) continue;
    const acc = byId.get(m.accountId);
    const path = m.path.replace(/^(\[Gmail\]\/|INBOX[/.])/i, "");
    const title = m.role ? m.name : path;
    out.push({
      key: `mb:${m.id}`,
      kind: "mailbox",
      title,
      keywords: `${m.path} ${m.role ?? ""} ${acc?.email ?? ""} ${m.kind}`,
      tag: m.role ? "Mailbox" : m.kind === "label" ? "Label" : "Folder",
      detail: multi || !m.role ? acc?.email : undefined,
      color: acc ? color(acc) : undefined,
      role: m.role ?? (m.kind === "label" ? "label" : null),
      // a role mailbox of one account ranks under the unified "Go to Inbox"
      weight: m.role ? 0.9 : 0.97,
      action: { kind: "view", view: { kind: "mailbox", id: m.id } },
    });
  }
  return out;
}

export function splitItems(splits: readonly SplitSummary[] | null): PaletteItem[] {
  if (!splits || !splits.some((s) => s.id !== "other")) return [];
  return splits.map((s) => ({
    key: `split:${s.id}`,
    kind: "split",
    title: s.name,
    keywords: "split inbox tab",
    tag: "Split",
    detail: s.unread ? `${s.unread} unread` : undefined,
    weight: 0.98,
    action: { kind: "view", view: { kind: "split", id: s.id } },
  }));
}

export function contactItems(people: readonly Participant[]): PaletteItem[] {
  return people.map((p) => ({
    key: `contact:${p.email.toLowerCase()}`,
    kind: "contact",
    title: p.name?.trim() || p.email,
    keywords: `${p.email} write email compose to`,
    tag: "Write to",
    detail: p.name?.trim() ? p.email : undefined,
    weight: 0.86,
    action: { kind: "compose", to: p },
  }));
}

export function recentItems(queries: readonly string[]): PaletteItem[] {
  return queries.map((q) => ({
    key: `recent:${q}`,
    kind: "recent",
    title: q,
    keywords: "recent search",
    tag: "Recent search",
    weight: 0.9,
    action: { kind: "search", query: q },
  }));
}

/** The always-available last resort: search mail for what was typed. */
export function searchItem(query: string): PaletteItem {
  return {
    key: "search:typed",
    kind: "search",
    title: query.trim() ? `Search mail for “${query.trim()}”` : "Search mail",
    tag: "Search",
    keys: ["/"],
    action: { kind: "search", query: query.trim() },
  };
}

/** Looks like a search query (operators or quotes) rather than a command name. */
export function looksLikeQuery(q: string): boolean {
  return /(^|\s)-?(from|to|subject|in|label|is|has|before|after):/i.test(q) || q.includes('"');
}
