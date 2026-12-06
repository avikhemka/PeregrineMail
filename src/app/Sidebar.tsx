// The sidebar (docs/sidebar-redesign.md): three calm groups of views, Labels and Accounts as
// closed folds, one attention slot for anything wrong, and the brand at the bottom as the
// collapse toggle. Collapsed (or in a narrow window) it is an icon rail whose folds open as
// flyouts. Every count comes from data the UI already holds; nothing here touches the network.

import { TodayLine } from "../features/delight/Today";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type FocusEvent, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { Mailbox, View } from "../lib/api";
import { accountColor, accountInitials, accountShortName, ROLE_VIEWS, viewKey, type ViewGroup } from "../lib/format";
import { buildLabelTree, hasLabels, isLabelMailbox, isParent, labelKeys, type LabelNode } from "../lib/labelTree";
import { displayKeys, keymap } from "../lib/keys";
import { sidebarCollapsedNow, toggleSidebar, useSettings } from "../features/settings/store";
import { NARROW_QUERY, narrowNow, onRailChange, railMode } from "../features/settings/layout";
import { showToast } from "./toasts";
import { useCommand } from "./keyboard";
import { ReauthAlert } from "../features/accounts/ReauthAlert";
import type { AccountLive } from "./data";
import { IconChevron, IconLabel, IconMore, IconPlus, IconSidebar, IconWarn, Mark, RoleIcon } from "./icons";
import { headerStatus, offlineStatus, percent } from "../lib/syncStatus";
import { pruneFolds, useFolds, type Folds } from "./sidebarFolds";

export { NARROW_QUERY };

/** A non-mail view in the unified list (Scheduled). Shown in `group` at its place in the
 *  sidebar order while `present`; otherwise it waits under More. Its key and palette entry
 *  work either way. */
export interface SidebarExtra {
  id: string;
  title: string;
  /** Keymap command that opens it (the tooltip shows its current keys). */
  cmd: string;
  group: ViewGroup;
  present: boolean;
  active: boolean;
  count?: number;
  /** The count is a problem (a failed send): danger tone. */
  danger?: boolean;
  /** Second tooltip line. */
  note?: string;
  onClick: () => void;
}

interface Props {
  view: View;
  onView: (v: View) => void;
  accounts: AccountLive[];
  mailboxes: Mailbox[];
  onAddAccount: () => void;
  /** Settings → Accounts (an account that can't sync). */
  onOpenAccounts?: () => void;
  extras?: SidebarExtra[];
  /** ⌘\ toggles the sidebar; off while a modal owns the screen (the palette runs it after closing). */
  keysEnabled?: boolean;
  /** Think later (docs/focus-mode.md §5): conversations on the pile, and the unread parked ones
   *  (still in the server inbox's unread count, but not in Peregrine's inbox). */
  thinkLater?: { count: number; parkedUnread: number; parkedUnreadBy?: (accountId: string) => number };
}

/** The sidebar order of every view, extras included (an extra not listed goes last in its group). */
const ORDER = ["inbox", "thinklater", "snoozed", "starred", "drafts", "scheduled", "sent", "all", "trash", "spam"];

/** An account's own folders, in the order mail moves, under Peregrine's names. Each entry is
 *  one row: the first role the account has wins (Archive or All mail, never both). */
const FOLDER_ROLES: [string[], string][] = [
  [["sent"], "Sent"],
  [["drafts"], "Drafts"],
  [["archive", "all"], "Archive"],
  [["trash"], "Trash"],
  [["spam"], "Spam"],
];

/** The folder rows an account shows (its Inbox first in a flyout). */
export function accountFolderRows(own: readonly Mailbox[], withInbox: boolean): [Mailbox, string][] {
  const out: [Mailbox, string][] = [];
  if (withInbox) {
    const inbox = own.find((m) => m.role === "inbox");
    if (inbox) out.push([inbox, "Inbox"]);
  }
  for (const [roles, name] of FOLDER_ROLES) {
    for (const role of roles) {
      const m = own.find((x) => x.role === role);
      if (m) {
        out.push([m, role === "all" ? "All mail" : name]);
        break;
      }
    }
  }
  return out;
}

/** ⌘\, the palette's "Toggle sidebar" and the brand button. A narrow window keeps the rail
 *  whatever the setting, so the toggle declines there (and says why) instead of silently changing
 *  what a wider window will show; a failed save is rolled back by the store and reported here. */
export function runToggleSidebar(): void {
  if (narrowNow()) {
    showToast({ key: "sidebar", text: "The window is too narrow for the full sidebar", detail: "Widen it to expand or collapse the sidebar." });
    return;
  }
  void toggleSidebar().then((r) => {
    if (!r.ok) showToast({ key: "sidebar", tone: "danger", text: "Couldn’t save the sidebar layout", detail: r.reason });
  });
}

/** Tooltip label for a rail/sidebar item: name and, when there is one, the full count (the
 *  rail's badge is capped at "99+" and is not hoverable). The keys come from `data-cmd`. */
export function itemTitle(title: string, count?: string): string {
  return [title, count].filter(Boolean).join("  ·  ");
}

/** Unread badge text on the icon rail: three characters at most. */
export function railCount(n: number): string {
  return n > 99 ? "99+" : String(n);
}

/** The expanded sidebar's count text. */
export function fullCount(n: number): string {
  return n > 9999 ? "9,999+" : n.toLocaleString();
}

// ── sync state ─────────────────────────────────────────────────────────────

const STATE_TEXT: Record<string, string> = {
  starting: "Starting…",
  syncing: "Syncing",
  idle: "Up to date",
  offline: "Offline — will retry",
  "needs-auth": "Needs sign-in",
  error: "Sync error",
  stopped: "Stopped",
};

/** What the sidebar remembers about first syncs. `synced`: accounts that have finished a sync
 *  on this machine (persisted), so an account that is simply empty never reads as downloading
 *  again. `latched`: accounts seen mid-first-sync this session, so the download runs to the end
 *  of the header sync, not just to the first counted message. */
export interface FirstSyncMemory {
  synced: Set<string>;
  latched: Set<string>;
}

const SYNCED_KEY = "pg.sidebar.synced";

export function firstSyncMemory(): FirstSyncMemory {
  let synced = new Set<string>();
  try {
    const v: unknown = JSON.parse(localStorage.getItem(SYNCED_KEY) ?? "[]");
    if (Array.isArray(v)) synced = new Set(v.filter((x): x is string => typeof x === "string").slice(0, 200));
  } catch {
    /* unreadable: judged from the counts alone */
  }
  return { synced, latched: new Set() };
}

/** An account's first sync: still starting or syncing, never synced to the end on this machine,
 *  and either already seen downloading or with no mail counted yet. With no mailboxes loaded at
 *  all there is nothing to judge by (boot), so nothing is a first sync. */
export function isFirstSync(account: Pick<AccountLive, "id" | "state">, mailboxes: readonly Mailbox[], mem?: FirstSyncMemory): boolean {
  if (account.state !== "starting" && account.state !== "syncing") return false;
  if (mem?.synced.has(account.id)) return false;
  if (mem?.latched.has(account.id)) return true;
  if (!mailboxes.length) return false;
  let total = 0;
  for (const m of mailboxes) if (m.accountId === account.id) total += m.total;
  return total === 0;
}

/** Updates the memory from the accounts' current states: an account that reaches Up to date has
 *  synced; one in its first sync stays in it until then (offline or an error in between too). */
export function noteFirstSyncs(accounts: readonly AccountLive[], mailboxes: readonly Mailbox[], mem: FirstSyncMemory): void {
  let changed = false;
  for (const a of accounts) {
    if (a.state === "idle") {
      mem.latched.delete(a.id);
      if (!mem.synced.has(a.id)) {
        mem.synced.add(a.id);
        changed = true;
      }
    } else if (!mem.latched.has(a.id) && isFirstSync(a, mailboxes, mem)) mem.latched.add(a.id);
  }
  if (!changed) return;
  try {
    localStorage.setItem(SYNCED_KEY, JSON.stringify([...mem.synced].slice(-200)));
  } catch {
    /* a convenience */
  }
}

/** The status line of an account's tooltip (what the old spinner said). */
export function syncText(account: AccountLive): string {
  let text = headerStatus(account.state, account.progress, STATE_TEXT);
  if (account.detail) text += ` — ${account.detail}`;
  const offline = offlineStatus(account.state, account.bodies);
  if (offline) text += `\n${offline}`;
  return text;
}

/** Which glyph an account shows: none for a healthy sync (routine syncing included). */
export function syncGlyph(state: AccountLive["state"], firstSync: boolean): "danger" | "ring" | "spin" | null {
  if (state === "needs-auth" || state === "error") return "danger";
  if (state === "offline" || state === "stopped") return "ring";
  if (firstSync) return "spin";
  return null;
}

export function SyncIndicator({ account, firstSync = false }: { account: AccountLive; firstSync?: boolean }) {
  const glyph = syncGlyph(account.state, firstSync);
  if (!glyph) return null;
  const text = syncText(account);
  return (
    <span className={`sync sync--${account.state}${glyph === "spin" ? " sync--first" : ""}`} data-tip={text} role="status" aria-label={text}>
      <span className="sync-glyph" />
    </span>
  );
}

// ── attention slot ─────────────────────────────────────────────────────────

export type Attention =
  | { kind: "auth"; account: AccountLive }
  | { kind: "error"; account: AccountLive }
  | { kind: "offline" }
  | { kind: "first"; account: AccountLive; pct: number };

/** What the attention slot shows, most severe first (§2.6). Empty when all is well. */
export function attentionItems(accounts: readonly AccountLive[], mailboxes: readonly Mailbox[], mem?: FirstSyncMemory): Attention[] {
  const out: Attention[] = [];
  for (const a of accounts) if (a.state === "needs-auth") out.push({ kind: "auth", account: a });
  for (const a of accounts) if (a.state === "error" || a.state === "stopped") out.push({ kind: "error", account: a });
  if (accounts.length && accounts.every((a) => a.state === "offline")) out.push({ kind: "offline" });
  for (const a of accounts)
    if (isFirstSync(a, mailboxes, mem)) out.push({ kind: "first", account: a, pct: a.progress ? percent(a.progress.fraction) : 0 });
  return out;
}

/** The attention tooltip's line for one item: the short text, then the account's own detail
 *  (never the state's words twice). */
export function attentionLine(x: Attention, short: (id: string) => string): string {
  if (x.kind === "offline") return "Offline. Will retry.";
  const name = short(x.account.id);
  if (x.kind === "first") return `Downloading ${name} · ${x.pct}%`;
  const head = x.kind === "auth" ? `${name} needs sign-in` : `${name} can’t sync`;
  return x.account.detail ? `${head}: ${x.account.detail}` : head;
}

// ── small hooks ────────────────────────────────────────────────────────────

/** "collapsed" | "narrow" while the rail is on screen. */
export function useRail(): "collapsed" | "narrow" | null {
  return useSyncExternalStore(onRailChange, railMode, railMode);
}

/** The pending key sequence ("g") while it waits for its second key. */
function useChord(): string | null {
  const [seq, setSeq] = useState<string | null>(null);
  useEffect(() => keymap.onPendingChange(setSeq), []);
  useEffect(() => {
    if (!seq) return;
    const t = setTimeout(() => setSeq(null), keymap.sequenceTimeout);
    return () => clearTimeout(t);
  }, [seq]);
  return seq;
}

/** The second key of a command's `g X` binding ("I" for go.inbox), remaps included. */
export function goKey(cmd: string): string | null {
  const seq = keymap.keysFor(cmd).find((k) => {
    const parts = k.split(" ");
    return parts.length === 2 && parts[0] === "g";
  });
  return seq ? displayKeys(seq.split(" ")[1]).join("") : null;
}

function useKeymapVersion(): number {
  const [v, setV] = useState(0);
  useEffect(() => keymap.onChange(() => setV((x) => x + 1)), []);
  return v;
}

/** A DOM-safe id for a fold body. */
function bodyId(id: string): string {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (Math.imul(31, h) + id.charCodeAt(i)) | 0;
  return `sbf-${id.replace(/[^a-z0-9]/gi, "").slice(0, 24)}-${(h >>> 0).toString(36)}`;
}

// ── rows ───────────────────────────────────────────────────────────────────

type Tone = "accent" | "neutral" | "danger";

interface RowSpec {
  id: string;
  title: string;
  cmd: string;
  note?: string;
  count: number;
  what: string;
  tone: Tone;
  active: boolean;
  /** `detail` is 0 for a key press (Enter / Space), as on a DOM click. */
  onClick: (e: { detail: number }) => void;
}

function Count({ n, what, tone, deep }: { n: number; what?: string; tone?: Tone; deep?: boolean }) {
  if (n <= 0) return null;
  return (
    <span className={`sb-count${tone ? ` sb-count--${tone}` : ""}${deep ? " sb-count--deep" : ""}`} data-short={railCount(n)} data-tip={what ? `${n.toLocaleString()} ${what}` : undefined}>
      {fullCount(n)}
    </span>
  );
}

function Key({ k }: { k: string | null }) {
  return k ? <kbd className="sb-key">{k}</kbd> : null;
}

function ViewRow({ r }: { r: RowSpec }) {
  const head = itemTitle(r.title, r.count > 0 ? `${r.count.toLocaleString()} ${r.what}` : undefined);
  const k = goKey(r.cmd);
  return (
    <li>
      <button
        className={`sb-item${r.active ? " is-active" : ""}${k ? " has-key" : ""}`}
        onClick={r.onClick}
        data-tip={r.note ? `${head}\n${r.note}` : head}
        data-cmd={r.cmd}
        // The rail hides the label: the accessible name must not depend on it.
        aria-label={head}
        aria-current={r.active ? "page" : undefined}
        data-view={r.id}
      >
        <RoleIcon role={r.id} className="sb-icon" />
        <span className="sb-label">{r.title}</span>
        <span className="sb-end">
          <Count n={r.count} what={r.what} tone={r.tone} />
          <Key k={k} />
        </span>
      </button>
    </li>
  );
}

// ── the sidebar ────────────────────────────────────────────────────────────

type Fly = { id: string; anchor: HTMLElement };

declare global {
  interface Window {
    /** Dev builds only: each Sidebar render's cost, render start to its layout effect, ms (bench).
     *  An upper bound: other components rendered in the same commit are included. */
    __pgSidebarRender?: number[];
    /** Dev builds only: the Sidebar subtree's render alone (start to its last child), ms. */
    __pgSidebarRenderOnly?: number[];
  }
}

const NO_EXTRAS: SidebarExtra[] = [];

/** Dev builds only: rendered last inside the sidebar, so its render marks the end of the
 *  sidebar subtree's render (__pgSidebarRenderOnly). */
function RenderEnd({ t0 }: { t0: number }) {
  if (import.meta.env.DEV && typeof window !== "undefined" && t0) {
    const a = (window.__pgSidebarRenderOnly ??= []);
    a.push(performance.now() - t0);
    if (a.length > 500) a.shift();
  }
  return null;
}

/** "Trash, Spam and Scheduled". */
function listTitles(rows: readonly { title: string }[]): string {
  return rows
    .map((r) => r.title)
    .join(", ")
    .replace(/, ([^,]*)$/, " and $1");
}

/** The second line of More's tooltip: each folded view and its keys ("Trash G #"). */
function moreKeysLine(rows: readonly { title: string; cmd: string }[]): string {
  return rows
    .map((r) => {
      const k = goKey(r.cmd);
      return k ? `${r.title} G ${k}` : r.title;
    })
    .join("  ·  ");
}

function SidebarImpl({ view, onView, accounts, mailboxes, onAddAccount, onOpenAccounts, extras = NO_EXTRAS, keysEnabled = true, thinkLater }: Props) {
  const t0 = import.meta.env.DEV ? performance.now() : 0;
  useLayoutEffect(() => {
    if (!import.meta.env.DEV || typeof window === "undefined") return;
    const a = (window.__pgSidebarRender ??= []);
    a.push(performance.now() - t0);
    if (a.length > 500) a.shift();
  });
  const collapsed = sidebarCollapsedNow(useSettings());
  const rail = useRail();
  const chord = useChord();
  useKeymapVersion();
  useCommand("layout.toggleSidebar", runToggleSidebar, keysEnabled);
  const folds = useFolds();
  const [fly, setFly] = useState<Fly | null>(null);
  const flyRef = useRef<Fly | null>(null);
  flyRef.current = fly;
  const navRef = useRef<HTMLElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const [overflow, setOverflow] = useState(false);
  const firstMem = useRef<FirstSyncMemory | null>(null);
  firstMem.current ??= firstSyncMemory();

  // A split is a tab of the inbox; an extra (Scheduled) replaces the view highlight.
  const extraActive = extras.some((x) => x.active);
  const current = extraActive ? "" : view.kind === "split" ? "role:inbox" : viewKey(view);
  const parkedUnread = thinkLater?.parkedUnread ?? 0;
  const inboxUnread = useMemo(
    () => Math.max(0, mailboxes.filter((m) => m.role === "inbox").reduce((n, m) => n + m.unread, 0) - parkedUnread),
    [mailboxes, parkedUnread],
  );

  // Every view row, in order, with its group (an extra not present waits under More).
  const rows = useMemo(() => {
    const out: (RowSpec & { group: ViewGroup; extra: boolean })[] = ROLE_VIEWS.map((r) => {
      const count = r.role === "inbox" ? inboxUnread : r.role === "thinklater" ? (thinkLater?.count ?? 0) : 0;
      return {
        id: r.role,
        title: r.title,
        cmd: r.cmd,
        note: r.note,
        count,
        what: r.role === "thinklater" ? "to think about" : "unread",
        tone: r.role === "inbox" ? "accent" : "neutral",
        active: current === `role:${r.role}`,
        onClick: () => onView({ kind: "role", role: r.role }),
        group: r.group,
        extra: false,
      };
    });
    for (const x of extras)
      out.push({
        id: x.id,
        title: x.title,
        cmd: x.cmd,
        note: x.note,
        count: x.count ?? 0,
        what: "waiting",
        tone: x.danger ? "danger" : "neutral",
        active: x.active,
        onClick: x.onClick,
        group: x.present ? x.group : "more",
        extra: true,
      });
    const rank = (id: string) => {
      const i = ORDER.indexOf(id);
      return i === -1 ? ORDER.length : i;
    };
    return out.sort((a, b) => rank(a.id) - rank(b.id));
  }, [inboxUnread, thinkLater?.count, current, extras, onView]);

  // One pass: the groups, and under More the folded roles first, then an extra waiting there
  // (Scheduled while empty).
  const { work, records, more } = useMemo(() => {
    const g = { work: [] as typeof rows, records: [] as typeof rows, more: [] as typeof rows };
    const moreExtras: typeof rows = [];
    for (const r of rows) {
      if (r.group === "work") g.work.push(r);
      else if (r.group === "records") g.records.push(r);
      else if (r.extra) moreExtras.push(r);
      else g.more.push(r);
    }
    g.more.push(...moreExtras);
    return g;
  }, [rows]);
  const moreActive = more.find((r) => r.active);
  const moreList = listTitles(more);

  const shortNames = useMemo(() => new Map(accounts.map((a) => [a.id, accountShortName(a, accounts)])), [accounts]);
  const shortOf = useCallback((id: string) => shortNames.get(id) ?? "", [shortNames]);
  const initials = useMemo(() => accountInitials(accounts), [accounts]);
  const labelsPresent = useMemo(() => hasLabels(mailboxes), [mailboxes]);
  const activeMailbox = current.startsWith("mailbox:") ? mailboxes.find((m) => m.id === current.slice(8)) : undefined;
  const activeLabel = activeMailbox && isLabelMailbox(activeMailbox) ? activeMailbox : undefined;
  const activeAccountMb = activeMailbox && !activeLabel ? activeMailbox : undefined;
  const firstSync = useMemo(() => {
    const mem = firstMem.current!;
    noteFirstSyncs(accounts, mailboxes, mem);
    return new Set(accounts.filter((a) => isFirstSync(a, mailboxes, mem)).map((a) => a.id));
  }, [accounts, mailboxes]);
  const attention = useMemo(() => attentionItems(accounts, mailboxes, firstMem.current!), [accounts, mailboxes]);

  // Prune fold ids for accounts and labels that are gone: only when some are stored, only when
  // the set of mailboxes changed (not on every count change), and labels only once every
  // account has its folders listed (a first sync or a transient empty read keeps them).
  const mailboxIds = useMemo(() => {
    let s = "";
    for (const m of mailboxes) s += `${m.id}\n`;
    return s;
  }, [mailboxes]);
  const accountIds = useMemo(() => accounts.map((a) => a.id).join("\n"), [accounts]);
  useEffect(() => {
    const open = folds.open;
    let any = false;
    for (const id of open) if (id.startsWith("acc:") || id.startsWith("label:")) any = true;
    if (!any || !accounts.length || !mailboxes.length) return;
    const listed = new Set<string>();
    for (const m of mailboxes) listed.add(m.accountId);
    const complete = accounts.every((a) => listed.has(a.id));
    folds.replace(pruneFolds(open, new Set(accounts.map((a) => a.id)), complete ? labelKeys(mailboxes) : null));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountIds, mailboxIds]);

  // The footer hairline: only while content is scrolled under it.
  useEffect(() => {
    const end = endRef.current;
    const root = scrollRef.current;
    if (!end || !root || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver((es) => setOverflow(!es[es.length - 1].isIntersecting), { root, threshold: 0 });
    io.observe(end);
    return () => io.disconnect();
  }, []);

  // Flyouts exist only on the rail.
  useEffect(() => {
    if (!rail) setFly(null);
  }, [rail]);

  const openFly = useCallback((id: string, anchor: HTMLElement) => setFly((f) => (f?.id === id ? null : { id, anchor })), []);
  /** Closes the flyout; after a key, focus goes back to its trigger at once (not a frame later,
   *  where a flyout opened in between would lose it). */
  const closeFly = useCallback((refocus: boolean) => {
    const f = flyRef.current;
    flyRef.current = null;
    setFly(null);
    if (f && refocus && f.anchor.isConnected) f.anchor.focus();
  }, []);

  /** A row chosen in a flyout: run it, close, and give focus back to the trigger after a key
   *  (a pointer click leaves focus where it was, so the list keys keep working). */
  const choose = (run: (e: { detail: number }) => void) => (e: { detail: number }) => {
    run(e);
    closeFly(e.detail === 0);
    if (e.detail !== 0 && navRef.current?.contains(document.activeElement)) (document.activeElement as HTMLElement).blur();
  };

  // A modal owns the keys: focus that slipped into the sidebar behind it (WebKit lets a fast Tab
  // past a dialog's trap for a moment) must not swallow its Esc.
  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => keysEnabled && navKey(e, { folds, fly, openFly, closeFly });

  const sidebarLabel = (title: string, extra: ReactNode) => (
    <span className="sb-label">
      {title}
      {extra}
    </span>
  );

  // ── Labels and accounts bodies (shared by the folds and the flyouts) ──
  const labelGo = useCallback((v: View) => () => onView(v), [onView]);
  const labelTree = (inFly: boolean) => (
    <LabelTree
      mailboxes={mailboxes}
      folds={folds}
      current={current}
      onView={inFly ? (v) => choose(() => onView(v)) : labelGo}
      shortNames={shortNames}
      accounts={accounts}
    />
  );
  const accountFolders = (a: AccountLive, inFly: boolean) => {
    const items = accountFolderRows(
      mailboxes.filter((m) => m.accountId === a.id),
      inFly,
    );
    if (!items.length) return <li className="sb-empty">No folders yet</li>;
    return items.map(([m, name]) => {
      const key = `mailbox:${m.id}`;
      const counted = m.unread > 0 && m.role !== "spam" && m.role !== "trash";
      const go = () => onView({ kind: "mailbox", id: m.id });
      return (
        <li key={m.id}>
          <button
            className={`sb-item sb-subitem${current === key ? " is-active" : ""}`}
            onClick={inFly ? choose(go) : go}
            data-tip={`${m.path} · ${m.total.toLocaleString()} conversations${counted ? ` · ${m.unread.toLocaleString()} unread` : ""}`}
            aria-label={`${name}${counted ? `, ${m.unread.toLocaleString()} unread` : ""}`}
            aria-current={current === key ? "page" : undefined}
          >
            <RoleIcon role={m.role} size={14} className="sb-icon" />
            <span className="sb-label">{name}</span>
            {inFly && m.role === "inbox" && <Count n={m.unread} what="unread" />}
          </button>
        </li>
      );
    });
  };
  /** The top of an account's flyout when something is wrong with it: the way to fix it. */
  const accountProblem = (a: AccountLive) => {
    if (a.state === "needs-auth") return <ReauthAlert account={a} name={shortOf(a.id)} />;
    if (a.state === "error" || a.state === "stopped")
      return (
        <button className="sb-status-line is-danger" onClick={choose(() => onOpenAccounts?.())} data-tip={`${syncText(a)}\nOpens Settings → Accounts`}>
          <IconWarn size={14} />
          <span>{shortOf(a.id)} can’t sync</span>
        </button>
      );
    if (a.state === "offline")
      return (
        <div className="sb-status-line is-muted" role="status">
          Offline. Will retry.
        </div>
      );
    if (firstSync.has(a.id)) {
      const pct = a.progress ? percent(a.progress.fraction) : 0;
      return (
        <div className="sb-status-line sb-status-progress" role="status">
          <span>Downloading · {pct}%</span>
          <span className="sb-status-bar" style={{ ["--pct" as string]: `${pct}%` }} />
        </div>
      );
    }
    return null;
  };

  const accountCount = (a: AccountLive) => {
    if (!thinkLater?.parkedUnreadBy) return 0;
    const inbox = mailboxes.find((m) => m.accountId === a.id && m.role === "inbox");
    return Math.max(0, (inbox?.unread ?? 0) - thinkLater.parkedUnreadBy(a.id));
  };
  const accountTip = (a: AccountLive) => `${a.displayName} <${a.email}>\n${syncText(a)}`;

  // ── the rail's items that open flyouts ──
  const flyTrigger = (id: string) => ({ "data-flyout": id, "aria-haspopup": "dialog" as const, "aria-expanded": fly?.id === id });
  const moreHasKey = more.some((r) => goKey(r.cmd));

  const moreRow = rail ? (
    <li className="sb-fold" data-fold="more">
      <button
        className={`sb-item sb-fold-head${moreActive ? " is-active" : ""}${moreHasKey ? " has-key" : ""}`}
        onClick={(e) => openFly("more", e.currentTarget)}
        data-tip={`${moreActive ? `More  ·  ${moreActive.title}` : `Show ${moreList}`}\n${moreKeysLine(more)}`}
        aria-label={moreActive ? `More, ${moreActive.title}` : "More"}
        aria-current={moreActive ? "page" : undefined}
        {...flyTrigger("more")}
      >
        <IconMore className="sb-icon" />
        <span className="sb-label">More</span>
      </button>
    </li>
  ) : (
    <li className="sb-fold" data-fold="more">
      <button
        className={`sb-item sb-fold-head sb-more${moreActive && !folds.isOpen("more") ? " is-active" : ""}${moreHasKey ? " has-key" : ""}`}
        onClick={() => folds.toggle("more")}
        data-tip={`${folds.isOpen("more") ? "Hide" : "Show"} ${moreList}\n${moreKeysLine(more)}`}
        aria-label={moreActive && !folds.isOpen("more") ? `More, ${moreActive.title}` : "More"}
        aria-expanded={folds.isOpen("more")}
        aria-controls={bodyId("more")}
        aria-current={moreActive && !folds.isOpen("more") ? "page" : undefined}
        data-fold-id="more"
        data-body={bodyId("more")}
      >
        <IconMore className="sb-icon" />
        {sidebarLabel("More", moreActive && !folds.isOpen("more") ? <span className="sb-fold-active"> · {moreActive.title}</span> : null)}
        <span className="sb-end">{!folds.isOpen("more") && <kbd className="sb-key">{more.map((r) => goKey(r.cmd)).filter(Boolean).join(" ")}</kbd>}</span>
      </button>
      {folds.isOpen("more") && (
        <ul className="sb-list sb-fold-body" id={bodyId("more")}>
          {more.map((r) => (
            <ViewRow key={r.id} r={r} />
          ))}
        </ul>
      )}
    </li>
  );

  const labelsFold = !labelsPresent ? null : rail ? (
    <li className="sb-fold" data-fold="labels">
      <button
        className={`sb-item sb-fold-head${activeLabel ? " is-active" : ""}`}
        onClick={(e) => openFly("labels", e.currentTarget)}
        data-tip={activeLabel ? `Labels  ·  ${leafName(activeLabel)}` : "Labels"}
        aria-label={activeLabel ? `Labels, ${leafName(activeLabel)}` : "Labels"}
        aria-current={activeLabel ? "page" : undefined}
        {...flyTrigger("labels")}
      >
        <IconLabel className="sb-icon" />
        <span className="sb-label">Labels</span>
      </button>
    </li>
  ) : (
    <FoldHead id="labels" title="Labels" folds={folds} active={activeLabel ? leafName(activeLabel) : null} tip="Labels from every account">
      {folds.isOpen("labels") && (
        <div className="sb-fold-body" id={bodyId("labels")}>
          {labelTree(false)}
        </div>
      )}
    </FoldHead>
  );

  // A closed Accounts fold still says when one of them is not syncing normally (§2.6, principle 5).
  const glyphs = accounts.map((a) => [a, syncGlyph(a.state, firstSync.has(a.id))] as const).filter((x) => x[1]);
  const worst = glyphs.some((x) => x[1] === "danger") ? "danger" : glyphs.some((x) => x[1] === "ring") ? "ring" : glyphs.length ? "spin" : null;

  const accountsBlock = !accounts.length ? (
    <li>
      <button className="sb-item sb-add sb-add--row" onClick={onAddAccount} data-tip="Add a Google or Microsoft account" aria-label="Add account">
        <IconPlus className="sb-icon" />
        <span className="sb-label">Add account</span>
      </button>
    </li>
  ) : rail ? (
    accounts.map((a) => {
      const id = `acc:${a.id}`;
      const glyph = syncGlyph(a.state, firstSync.has(a.id));
      const active = !!activeAccountMb && activeAccountMb.accountId === a.id;
      return (
        <li key={a.id} className="sb-acc">
          <button
            className={`sb-item sb-acc-head${active ? " is-active" : ""}${glyph ? ` sb-acc-head--${glyph}` : ""}`}
            onClick={(e) => openFly(id, e.currentTarget)}
            data-tip={accountTip(a)}
            aria-label={`${a.displayName} <${a.email}>`}
            aria-current={active ? "page" : undefined}
            {...flyTrigger(id)}
          >
            <span className="sb-acc-dot" style={{ ["--acc" as string]: accountColor(a.color) }}>
              <span className="sb-acc-initial">{initials.get(a.id)}</span>
            </span>
            <span className="sb-label">{shortNames.get(a.id)}</span>
          </button>
        </li>
      );
    })
  ) : (
    <FoldHead
      id="accounts"
      title="Accounts"
      folds={folds}
      active={activeAccountMb ? (shortNames.get(activeAccountMb.accountId) ?? null) : null}
      tip={glyphs.length ? `Your accounts and their folders\n${glyphs.map(([a]) => `${shortOf(a.id)}: ${syncText(a).split("\n")[0]}`).join("\n")}` : "Your accounts and their folders"}
      flag={!folds.isOpen("accounts") ? worst : null}
      after={
        <button className="sb-add" onClick={onAddAccount} data-tip="Add a Google or Microsoft account" aria-label="Add account">
          <IconPlus size={14} />
        </button>
      }
    >
      {folds.isOpen("accounts") && (
        <ul className="sb-list sb-fold-body" id={bodyId("accounts")}>
          {accounts.map((a) => {
            const id = `acc:${a.id}`;
            const open = folds.isOpen(id);
            const own = mailboxes.filter((m) => m.accountId === a.id);
            const inbox = own.find((m) => m.role === "inbox");
            const active = !!inbox && current === `mailbox:${inbox.id}`;
            const n = accountCount(a);
            const body = bodyId(id);
            return (
              <li key={a.id} className={`sb-acc${open ? " is-open" : ""}`}>
                <div className="sb-acc-row">
                  <button
                    className={`sb-item sb-acc-head${active ? " is-active" : ""}`}
                    onClick={() => (inbox ? onView({ kind: "mailbox", id: inbox.id }) : folds.toggle(id))}
                    data-tip={accountTip(a)}
                    aria-label={`${a.displayName} <${a.email}>`}
                    aria-current={active ? "page" : undefined}
                    data-fold-id={id}
                    data-body={body}
                  >
                    <span className="sb-acc-dot" style={{ ["--acc" as string]: accountColor(a.color) }} />
                    <span className="sb-label sb-acc-name">{shortNames.get(a.id)}</span>
                    <SyncIndicator account={a} firstSync={firstSync.has(a.id)} />
                    <span className="sb-end">
                      <Count n={n} what="unread" deep />
                    </span>
                  </button>
                  <button
                    className="sb-acc-fold"
                    // Arrows reach the folders from the row (→); Tab skips this hidden control.
                    tabIndex={-1}
                    onClick={() => folds.toggle(id)}
                    data-tip={open ? "Hide folders" : "Folders"}
                    aria-label={`${shortNames.get(a.id)} folders`}
                    aria-expanded={open}
                    aria-controls={body}
                  >
                    <IconChevron open={open} size={12} />
                  </button>
                </div>
                {open && (
                  <ul className="sb-list sb-sub sb-fold-body" id={body}>
                    {accountFolders(a, false)}
                  </ul>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </FoldHead>
  );

  // ── attention ──
  const shown = attention.length > 2 ? attention.slice(0, 1) : attention;
  const attentionTip = attention.map((x) => attentionLine(x, shortOf)).join("\n");
  const railAttn = attention.some((x) => x.kind === "auth" || x.kind === "error") ? "danger" : attention.some((x) => x.kind === "first") ? "first" : "offline";

  const flyAccount = fly?.id.startsWith("acc:") ? accounts.find((a) => `acc:${a.id}` === fly.id) : undefined;

  return (
    <nav
      className="sb"
      aria-label="Mailboxes"
      ref={navRef}
      data-chord={chord === "g" ? "g" : undefined}
      data-overflow={overflow ? "" : undefined}
      onKeyDown={onKeyDown}
      // A pointer click never moves focus into the sidebar: arrows and Space keep reaching the list.
      onMouseDown={(e) => {
        if (!(e.target as Element).closest("button, .sb-twisty")) return;
        e.preventDefault();
        // Keyboard focus left in the sidebar goes too: after a click, keys belong to the list.
        const a = document.activeElement as HTMLElement | null;
        if (a && e.currentTarget.contains(a)) a.blur();
      }}
    >
      <div className="sb-top" data-tauri-drag-region />

      <div className="sb-scroll scroll" ref={scrollRef}>
        <ul className="sb-list sb-group" data-group="work">
          {work.map((r) => (
            <ViewRow key={r.id} r={r} />
          ))}
        </ul>
        <div className="sb-sep" aria-hidden="true" />
        <ul className="sb-list sb-group" data-group="records">
          {records.map((r) => (
            <ViewRow key={r.id} r={r} />
          ))}
          {more.length > 0 && moreRow}
        </ul>
        <div className="sb-sep sb-sep--wide" aria-hidden="true" />
        <ul className="sb-list sb-group" data-group="places">
          {labelsFold}
          {accountsBlock}
        </ul>
        <div className="sb-scroll-end" ref={endRef} aria-hidden="true" />
      </div>

      {attention.length > 0 && !rail && (
        <div className="sb-status">
          {shown.map((x) =>
            x.kind === "auth" ? (
              <ReauthAlert key={`a${x.account.id}`} account={x.account} name={shortNames.get(x.account.id)} />
            ) : x.kind === "error" ? (
              <button key={`e${x.account.id}`} className="sb-status-line is-danger" onClick={onOpenAccounts} data-tip={`${syncText(x.account)}\nOpens Settings → Accounts`}>
                <IconWarn size={14} />
                <span>{shortOf(x.account.id)} can’t sync</span>
              </button>
            ) : x.kind === "offline" ? (
              <div key="off" className="sb-status-line is-muted" role="status">
                {attentionLine(x, shortOf)}
              </div>
            ) : (
              <div key={`f${x.account.id}`} className="sb-status-line sb-status-progress" role="status">
                <span>{attentionLine(x, shortOf)}</span>
                <span className="sb-status-bar" style={{ ["--pct" as string]: `${x.pct}%` }} />
              </div>
            ),
          )}
          {attention.length > 2 && (
            <button className="sb-status-line sb-status-more" onClick={() => folds.set("accounts", true)} data-tip={attentionTip}>
              +{attention.length - 1} more
            </button>
          )}
        </div>
      )}
      {attention.length > 0 &&
        rail &&
        (railAttn === "offline" ? (
          // All offline: nothing to open, so a status, not a button.
          <span className="sb-attn is-offline" role="status" data-tip={attentionTip} aria-label={attentionTip.split("\n")[0]}>
            <span className="sync sync--offline">
              <span className="sync-glyph" />
            </span>
          </span>
        ) : (
          <button
            className={`sb-attn${railAttn === "danger" ? " is-danger" : " is-progress"}`}
            data-tip={attentionTip}
            aria-label={attentionTip.split("\n")[0]}
            onClick={(e) => {
              const x = attention.find((y) => y.kind !== "offline") as { account?: AccountLive } | undefined;
              const trigger = x?.account ? navRef.current?.querySelector<HTMLElement>(`[data-flyout="acc:${CSS.escape(x.account.id)}"]`) : null;
              if (trigger) openFly(`acc:${x!.account!.id}`, trigger);
              else (e.currentTarget as HTMLElement).blur();
            }}
          >
            {railAttn === "danger" ? (
              <IconWarn size={18} />
            ) : (
              <span className="sync sync--syncing sync--first">
                <span className="sync-glyph" />
              </span>
            )}
          </button>
        ))}

      {!rail && <TodayLine />}
      <div className="sb-foot">
        <button
          className="sb-toggle"
          data-tip={collapsed ? "Expand sidebar" : "Collapse sidebar"}
          data-cmd="layout.toggleSidebar"
          aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
          aria-expanded={!collapsed}
          // A pointer click must not leave focus here, or the next Space would toggle again.
          onMouseDown={(e) => e.preventDefault()}
          onClick={runToggleSidebar}
        >
          <span className="sb-brand">
            <Mark size={20} color="currentColor" />
          </span>
          <span className="sb-wordmark">Peregrine</span>
          <span className="sb-toggle-glyph">
            <IconSidebar collapsed={collapsed} size={14} />
          </span>
        </button>
        <span className="sb-foot-mark" data-tip="Peregrine" aria-hidden="true">
          <Mark size={24} color="currentColor" />
        </span>
      </div>

      {fly &&
        rail &&
        typeof document !== "undefined" &&
        createPortal(
          <Flyout fly={fly} onClose={closeFly} scroller={scrollRef} title={fly.id === "more" ? "More" : fly.id === "labels" ? "Labels" : flyAccount ? (shortNames.get(flyAccount.id) ?? "") : ""}>
            {fly.id === "more" ? (
              <ul className="sb-list">
                {more.map((r) => (
                  <ViewRow key={r.id} r={{ ...r, onClick: choose(r.onClick) }} />
                ))}
              </ul>
            ) : fly.id === "labels" ? (
              labelTree(true)
            ) : flyAccount ? (
              <>
                {accountProblem(flyAccount)}
                <ul className="sb-list">{accountFolders(flyAccount, true)}</ul>
              </>
            ) : null}
          </Flyout>,
          document.body,
        )}
      {import.meta.env.DEV && <RenderEnd t0={t0} />}
    </nav>
  );
}

/** The sidebar. Memoised: the shell re-renders on every keypress, the sidebar only when what it
 *  shows changes (budgets: bench/ui/run.mjs, ui.sidebar_*). */
export const Sidebar = memo(SidebarImpl);

function leafName(m: Mailbox): string {
  const p = m.path || m.name;
  return p.split("/").pop() || p;
}

/** A fold head (Labels, Accounts) and its body. `flag`: a small dot on the closed head when
 *  something inside needs a look (an account not syncing normally). */
function FoldHead({
  id,
  title,
  folds,
  active,
  tip,
  after,
  flag,
  children,
}: {
  id: string;
  title: string;
  folds: Folds;
  active: string | null;
  tip: string;
  after?: ReactNode;
  flag?: "danger" | "ring" | "spin" | null;
  children: ReactNode;
}) {
  const open = folds.isOpen(id);
  const showActive = !open && !!active;
  return (
    <li className="sb-fold" data-fold={id}>
      <div className="sb-fold-row">
        <button
          className={`sb-item sb-fold-head${showActive ? " is-active" : ""}`}
          onClick={() => folds.toggle(id)}
          data-tip={showActive ? `${title}  ·  ${active}` : tip}
          aria-label={showActive ? `${title}, ${active}` : title}
          aria-expanded={open}
          aria-controls={bodyId(id)}
          aria-current={showActive ? "page" : undefined}
          data-fold-id={id}
          data-body={bodyId(id)}
        >
          <span className="sb-twisty" aria-hidden="true">
            <IconChevron size={10} />
          </span>
          <span className="sb-label">
            {title}
            {showActive && <span className="sb-fold-active"> · {active}</span>}
          </span>
          {flag && <span className={`sb-fold-flag sb-fold-flag--${flag}`} aria-hidden="true" />}
        </button>
        {after}
      </div>
      {children}
    </li>
  );
}

// ── Labels tree ────────────────────────────────────────────────────────────

function LabelTree({
  mailboxes,
  folds,
  current,
  onView,
  shortNames,
  accounts,
}: {
  mailboxes: Mailbox[];
  folds: Folds;
  current: string;
  onView: (v: View) => (e: { detail: number }) => void;
  shortNames: Map<string, string>;
  accounts: AccountLive[];
}) {
  const tree = useMemo(() => buildLabelTree(mailboxes), [mailboxes]);
  const colors = useMemo(() => new Map(accounts.map((a) => [a.id, accountColor(a.color)])), [accounts]);
  return (
    <ul className="sb-list sb-tree" role="tree" aria-label="Labels">
      {tree.map((n, i) => (
        <LabelItem key={n.key} n={n} first={i === 0} open={folds.open} toggle={folds.toggle} current={current} onView={onView} shortNames={shortNames} colors={colors} />
      ))}
    </ul>
  );
}

const INDENT = 14;
const MAX_DEPTH = 4;

/** One label (and, open, its children). Memoised: a re-render of the sidebar re-renders a label
 *  only when its node, the open folds, the current view or the callbacks changed. Only the
 *  tree's first row is a Tab stop; the arrows move inside it (§8.2). */
const LabelItem = memo(function LabelItem({
  n,
  first = false,
  open: openSet,
  toggle: toggleFold,
  current,
  onView,
  shortNames,
  colors,
}: {
  n: LabelNode;
  first?: boolean;
  open: ReadonlySet<string>;
  toggle: (id: string) => void;
  current: string;
  onView: (v: View) => (e: { detail: number }) => void;
  shortNames: Map<string, string>;
  colors: Map<string, string>;
}) {
  const id = `label:${n.key}`;
  const parent = isParent(n);
  const open = parent && openSet.has(id);
  const single = n.mailboxes.length === 1 ? n.mailboxes[0] : undefined;
  const active = !!single && current === `mailbox:${single.id}`;
  const shared = n.mailboxes.length > 1;
  const count = open ? n.unread : n.unreadDeep;
  const body = open ? bodyId(id) : undefined;
  const depth = Math.min(n.depth, MAX_DEPTH);
  const tip = shared
    ? `${n.path} · ${n.mailboxes.length} accounts${n.unread > 0 ? ` · ${n.unread.toLocaleString()} unread` : ""}`
    : single
      ? `${n.path} · ${single.total.toLocaleString()} conversations${single.unread > 0 ? ` · ${single.unread.toLocaleString()} unread` : ""}`
      : n.path;
  const toggle = () => toggleFold(id);
  return (
    <li role="none">
      <button
        className={`sb-item sb-labelrow${active ? " is-active" : ""}`}
        style={{ paddingLeft: 10 + depth * INDENT }}
        role="treeitem"
        tabIndex={first ? 0 : -1}
        aria-level={n.depth + 1}
        aria-expanded={parent ? open : undefined}
        aria-selected={active}
        aria-owns={body}
        data-path={n.path}
        onClick={single ? onView({ kind: "mailbox", id: single.id }) : toggle}
        data-tip={tip}
        aria-label={n.name}
        aria-current={active ? "page" : undefined}
        data-fold-id={parent ? id : undefined}
        data-body={parent ? bodyId(id) : undefined}
      >
        <span
          className={`sb-twisty${parent ? " is-parent" : ""}`}
          aria-hidden="true"
          onClick={
            parent
              ? (e) => {
                  e.stopPropagation();
                  toggle();
                }
              : undefined
          }
        >
          {parent && <IconChevron size={10} />}
        </span>
        <span className="sb-label">{n.name}</span>
        {shared && (
          <span className="sb-label-dots" aria-hidden="true">
            {n.mailboxes.slice(0, 3).map((m) => (
              <span key={m.id} className="sb-acc-dot" style={{ ["--acc" as string]: colors.get(m.accountId) }} />
            ))}
          </span>
        )}
        <span className="sb-end">
          <Count n={count} deep={!open && n.unreadDeep > n.unread} />
        </span>
      </button>
      {open && (
        <ul role="group" className="sb-list" id={body}>
          {shared &&
            n.mailboxes.map((m) => {
              const on = current === `mailbox:${m.id}`;
              return (
                <li key={m.id} role="none">
                  <button
                    className={`sb-item sb-labelrow sb-labelrow--acc${on ? " is-active" : ""}`}
                    style={{ paddingLeft: 10 + Math.min(n.depth + 1, MAX_DEPTH) * INDENT }}
                    role="treeitem"
                    tabIndex={-1}
                    aria-level={n.depth + 2}
                    aria-selected={on}
                    data-path={n.path}
                    onClick={onView({ kind: "mailbox", id: m.id })}
                    data-tip={`${shortNames.get(m.accountId) ?? ""} · ${m.path} · ${m.total.toLocaleString()} conversations${m.unread > 0 ? ` · ${m.unread.toLocaleString()} unread` : ""}`}
                    aria-label={`${n.name}, ${shortNames.get(m.accountId) ?? ""}`}
                    aria-current={on ? "page" : undefined}
                  >
                    <span className="sb-twisty" aria-hidden="true" />
                    <span className="sb-acc-dot" style={{ ["--acc" as string]: colors.get(m.accountId) }} />
                    <span className="sb-label">{shortNames.get(m.accountId)}</span>
                    <span className="sb-end">
                      <Count n={m.unread} />
                    </span>
                  </button>
                </li>
              );
            })}
          {n.children.map((c) => (
            <LabelItem key={c.key} n={c} open={openSet} toggle={toggleFold} current={current} onView={onView} shortNames={shortNames} colors={colors} />
          ))}
        </ul>
      )}
    </li>
  );
});

// ── flyout (rail) ──────────────────────────────────────────────────────────

/** Places a flyout beside its trigger, kept inside the window: its height is capped from the
 *  window (it scrolls inside past that) and its top moves up as it grows. */
export function placeFlyout(anchor: DOMRect, height: number, viewport: number): { top: number; maxHeight: number } {
  const maxHeight = Math.max(80, Math.min(Math.round(viewport * 0.7), viewport - 16));
  const h = Math.min(height, maxHeight);
  return { top: Math.round(Math.max(8, Math.min(anchor.top, viewport - h - 8))), maxHeight };
}

function Flyout({
  fly,
  onClose,
  title,
  scroller,
  children,
}: {
  fly: Fly;
  onClose: (refocus: boolean) => void;
  title: string;
  scroller: { current: HTMLElement | null };
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const place = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const r = fly.anchor.getBoundingClientRect();
    const p = placeFlyout(r, el.scrollHeight, window.innerHeight);
    el.style.maxHeight = `${p.maxHeight}px`;
    el.style.left = `${Math.round(r.right + 6)}px`;
    el.style.top = `${p.top}px`;
  }, [fly]);
  // Placed beside its trigger before paint, then focus goes to its first row (a hidden
  // element cannot take focus, so both happen in the same layout effect).
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    place();
    el.style.visibility = "visible";
    el.querySelector<HTMLElement>(ROW_SEL)?.focus();
  }, [fly, place]);
  // Placed again when its content grows (a label opened inside it), the window resizes or the
  // rail scrolls under it.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => place()) : null;
    ro?.observe(el);
    const inner = el.querySelector(".sb-flyout-body");
    if (inner) ro?.observe(inner);
    const sc = scroller.current;
    sc?.addEventListener("scroll", place, { passive: true });
    window.addEventListener("resize", place);
    return () => {
      ro?.disconnect();
      sc?.removeEventListener("scroll", place);
      window.removeEventListener("resize", place);
    };
  }, [place, scroller]);
  useEffect(() => {
    const down = (e: PointerEvent) => {
      const t = e.target as Node;
      if (ref.current?.contains(t) || fly.anchor.contains(t)) return;
      onClose(false);
    };
    document.addEventListener("pointerdown", down, true);
    return () => document.removeEventListener("pointerdown", down, true);
  }, [fly, onClose]);
  // Tab (or anything else) taking focus out of the flyout closes it.
  const onBlur = (e: FocusEvent<HTMLDivElement>) => {
    const to = e.relatedTarget as Node | null;
    if (to && (ref.current?.contains(to) || fly.anchor.contains(to))) return;
    setTimeout(() => {
      const a = document.activeElement;
      if (!ref.current || !document.hasFocus()) return;
      if (a && (ref.current.contains(a) || fly.anchor.contains(a))) return;
      onClose(false);
    }, 0);
  };
  return (
    <div
      ref={ref}
      className="sb-flyout"
      role="dialog"
      aria-label={title}
      data-for={fly.id}
      style={{ visibility: "hidden" }}
      onBlur={onBlur}
      onMouseDown={(e) => {
        if ((e.target as Element).closest("button")) e.preventDefault();
      }}
    >
      {title && <div className="sb-flyout-title">{title}</div>}
      <div className="sb-flyout-body">{children}</div>
    </div>
  );
}

// ── keys inside the sidebar (§8.2) ──────────────────────────────────────────

const ROW_SEL = ".sb-item, .sb-toggle, .sb-acc-alert-btn, button.sb-status-line";

function visibleRows(scope: Element): HTMLElement[] {
  return [...scope.querySelectorAll<HTMLElement>(ROW_SEL)].filter((el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden");
}

function parentRow(el: HTMLElement): HTMLElement | null {
  const body = el.parentElement?.closest<HTMLElement>(".sb-fold-body, ul[role=group]");
  if (!body?.id) return null;
  return document.querySelector<HTMLElement>(`[data-body="${body.id}"]`);
}

function navKey(e: KeyboardEvent<HTMLElement>, ctx: { folds: Folds; fly: Fly | null; openFly: (id: string, a: HTMLElement) => void; closeFly: (refocus: boolean) => void }): void {
  if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.nativeEvent.isComposing) return;
  const t = e.target as HTMLElement;
  const flyEl = t.closest<HTMLElement>(".sb-flyout");
  const scope = flyEl ?? t.closest<HTMLElement>("nav.sb");
  if (!scope) return;
  const row = t.closest<HTMLElement>(ROW_SEL);
  const done = () => {
    e.preventDefault();
    e.stopPropagation();
  };
  const focus = (el: HTMLElement | null | undefined) => {
    if (el) el.focus();
  };
  switch (e.key) {
    case "ArrowDown":
    case "ArrowUp":
    case "Home":
    case "End": {
      const rows = visibleRows(scope);
      if (!rows.length) return;
      const i = row ? rows.indexOf(row) : -1;
      const next =
        e.key === "Home" ? 0 : e.key === "End" ? rows.length - 1 : e.key === "ArrowDown" ? Math.min(rows.length - 1, i + 1) : Math.max(0, i === -1 ? 0 : i - 1);
      focus(rows[next]);
      return done();
    }
    case "ArrowRight": {
      if (!row) return;
      const fid = row.dataset.flyout;
      if (fid) {
        if (ctx.fly?.id !== fid) ctx.openFly(fid, row);
        return done();
      }
      const id = row.dataset.foldId;
      if (!id) return done();
      if (!ctx.folds.isOpen(id)) ctx.folds.set(id, true);
      else {
        const body = row.dataset.body ? document.getElementById(row.dataset.body) : null;
        focus(body ? visibleRows(body)[0] : null);
      }
      return done();
    }
    case "ArrowLeft": {
      if (flyEl) {
        ctx.closeFly(true);
        return done();
      }
      if (!row) return;
      const id = row.dataset.foldId;
      if (id && ctx.folds.isOpen(id)) ctx.folds.set(id, false);
      else focus(parentRow(row));
      return done();
    }
    case "Enter":
    case " ": {
      if (!t.closest("button")) return;
      t.closest<HTMLElement>("button")!.click();
      return done();
    }
    case "Escape": {
      if (flyEl || ctx.fly) ctx.closeFly(!!flyEl);
      else t.blur();
      return done();
    }
  }
}
