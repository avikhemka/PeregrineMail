// The sidebar's Labels tree (docs/sidebar-redesign.md §2.4): every mailbox with no role, from
// every account, merged by path (case-insensitive) into one real tree. A parent the server
// does not list ("Projects" for "Projects/Atlas") is synthesised as a node that only folds.
// Pure and cheap: the sidebar builds it only while Labels (or its rail flyout) is open.

import type { Mailbox } from "./api";

/** Gmail's container for its system folders: never a label. */
const CONTAINERS = new Set(["[gmail]", "[google mail]"]);

/** Provider system folders that hold no mail worth a sidebar row (Exchange / Outlook, iCloud).
 *  Matched on the first path segment, so their children go too. They stay in the palette. */
export const HIDDEN_FOLDERS = new Set([
  "conversation history",
  "sync issues",
  "rss feeds",
  "rss subscriptions",
  "outbox",
  "notes",
  "journal",
  "tasks",
  "calendar",
  "contacts",
]);

export interface LabelNode {
  /** Lowercased full path: the merge key and the fold id (`label:<key>`). */
  key: string;
  /** This level's name, as first seen. */
  name: string;
  /** The full path, as first seen ("Projects/Atlas"). */
  path: string;
  depth: number;
  /** The real mailboxes at exactly this path: none (synthesised), one, or one per account. */
  mailboxes: Mailbox[];
  children: LabelNode[];
  /** Unread in this node's own mailboxes. */
  unread: number;
  /** Unread in this node and every descendant (shown while it is folded). */
  unreadDeep: number;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function segments(m: Mailbox): string[] {
  return (m.path || m.name).split("/").filter((s) => s.length > 0);
}

/** True for a mailbox that belongs in Labels: no role, not a Gmail container, not a hidden
 *  provider folder. */
export function isLabelMailbox(m: Mailbox): boolean {
  if (m.role) return false;
  const segs = segments(m);
  if (!segs.length) return false;
  const top = segs[0].toLowerCase();
  return !CONTAINERS.has(top) && !HIDDEN_FOLDERS.has(top);
}

/** Unread that counts: none for Trash / Spam-like roles (labels have none). */
const unreadOf = (m: Mailbox) => Math.max(0, m.unread);

export function buildLabelTree(mailboxes: readonly Mailbox[]): LabelNode[] {
  const root: LabelNode = { key: "", name: "", path: "", depth: -1, mailboxes: [], children: [], unread: 0, unreadDeep: 0 };
  const index = new Map<string, LabelNode>();
  for (const m of mailboxes) {
    if (!isLabelMailbox(m)) continue;
    const segs = segments(m);
    let parent = root;
    for (let i = 0; i < segs.length; i++) {
      const path = segs.slice(0, i + 1).join("/");
      const key = path.toLowerCase();
      let node = index.get(key);
      if (!node) {
        node = { key, name: segs[i], path, depth: i, mailboxes: [], children: [], unread: 0, unreadDeep: 0 };
        index.set(key, node);
        parent.children.push(node);
      }
      parent = node;
    }
    parent.mailboxes.push(m);
    parent.unread += unreadOf(m);
  }
  const finish = (n: LabelNode): number => {
    n.children.sort((a, b) => collator.compare(a.name, b.name));
    let deep = n.unread;
    for (const c of n.children) deep += finish(c);
    n.unreadDeep = deep;
    return deep;
  };
  finish(root);
  return root.children;
}

/** True when any mailbox would show in Labels (the fold is absent otherwise). */
export function hasLabels(mailboxes: readonly Mailbox[]): boolean {
  return mailboxes.some(isLabelMailbox);
}

/** Every node key in the tree (for pruning stale fold ids). */
export function labelKeys(mailboxes: readonly Mailbox[]): Set<string> {
  const out = new Set<string>();
  for (const m of mailboxes) {
    if (!isLabelMailbox(m)) continue;
    const segs = segments(m);
    for (let i = 1; i <= segs.length; i++) out.add(segs.slice(0, i).join("/").toLowerCase());
  }
  return out;
}

/** A node is a parent (it folds) when it has sub-labels or lives in more than one account. */
export function isParent(n: LabelNode): boolean {
  return n.children.length > 0 || n.mailboxes.length > 1;
}
