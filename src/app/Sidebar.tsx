// The sidebar (docs/sidebar-redesign.md): three calm groups of views, Labels and Accounts as
// closed folds, one attention slot for anything wrong, and the brand at the bottom as the
// collapse toggle. Collapsed (or in a narrow window) it is an icon rail whose folds open as
// flyouts. Every count comes from data the UI already holds; nothing here touches the network.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { Mailbox, View } from "../lib/api";
import { accountColor, accountInitials, accountShortName, ROLE_VIEWS, viewKey, type ViewGroup } from "../lib/format";
import { buildLabelTree, hasLabels, isLabelMailbox, isParent, labelKeys, type LabelNode } from "../lib/labelTree";
import { displayKeys, keymap } from "../lib/keys";
import { sidebarCollapsedNow, toggleSidebar, useSettings } from "../features/settings/store";
import { NARROW_QUERY, onRailChange, railMode } from "../features/settings/layout";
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

/** An account's own folders, in the order mail moves, under Peregrine's names. */
const FOLDER_ROLES: [string, string][] = [
  ["sent", "Sent"],
  ["drafts", "Drafts"],
  ["all", "All mail"],
  ["archive", "Archive"],
  ["trash", "Trash"],
  ["spam", "Spam"],
];

function narrowWindow(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(NARROW_QUERY).matches;
}

/** ⌘\, the palette's "Toggle sidebar" and the brand button. A narrow window keeps the rail
 *  whatever the setting, so the toggle declines there (and says why) instead of silently changing
 *  what a wider window will show; a failed save is rolled back by the store and reported here. */
export function runToggleSidebar(): void {
  if (narrowWindow()) {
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

/** An account's first sync: still starting or syncing, with no mail counted yet. */
export function isFirstSync(account: Pick<AccountLive, "id" | "state">, mailboxes: readonly Mailbox[]): boolean {
  if (account.state !== "starting" && account.state !== "syncing") return false;
  let total = 0;
  for (const m of mailboxes) if (m.accountId === account.id) total += m.total;
  return total === 0;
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
export function attentionItems(accounts: readonly AccountLive[], mailboxes: readonly Mailbox[]): Attention[] {
  const out: Attention[] = [];
  for (const a of accounts) if (a.state === "needs-auth") out.push({ kind: "auth", account: a });
  for (const a of accounts) if (a.state === "error" || a.state === "stopped") out.push({ kind: "error", account: a });
  if (accounts.length && accounts.every((a) => a.state === "offline")) out.push({ kind: "offline" });
  for (const a of accounts)
    if (isFirstSync(a, mailboxes)) out.push({ kind: "first", account: a, pct: a.progress ? percent(a.progress.fraction) : 0 });
  return out;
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

export function Sidebar({ view, onView, accounts, mailboxes, onAddAccount, onOpenAccounts, extras = [], keysEnabled = true, thinkLater }: Props) {
  const collapsed = sidebarCollapsedNow(useSettings());
  const rail = useRail();
  const chord = useChord();
  useKeymapVersion();
  useCommand("layout.toggleSidebar", runToggleSidebar, keysEnabled);
  const folds = useFolds();
  const [fly, setFly] = useState<Fly | null>(null);
  const navRef = useRef<HTMLElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const [overflow, setOverflow] = useState(false);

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
    const out: (RowSpec & { group: ViewGroup })[] = ROLE_VIEWS.map((r) => {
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
      });
    const rank = (id: string) => {
      const i = ORDER.indexOf(id);
      return i === -1 ? ORDER.length : i;
    };
    return out.sort((a, b) => rank(a.id) - rank(b.id));
  }, [inboxUnread, thinkLater?.count, current, extras, onView]);

  const work = rows.filter((r) => r.group === "work");
  const records = rows.filter((r) => r.group === "records");
  // Under More, the folded roles first, then an extra waiting there (Scheduled while empty).
  const more = [...rows.filter((r) => r.group === "more" && !extras.some((x) => x.id === r.id)), ...rows.filter((r) => r.group === "more" && extras.some((x) => x.id === r.id))];
  const moreActive = more.find((r) => r.active);

  const shortNames = useMemo(() => new Map(accounts.map((a) => [a.id, accountShortName(a, accounts)])), [accounts]);
  const initials = useMemo(() => accountInitials(accounts), [accounts]);
  const labelsPresent = useMemo(() => hasLabels(mailboxes), [mailboxes]);
  const activeMailbox = current.startsWith("mailbox:") ? mailboxes.find((m) => m.id === current.slice(8)) : undefined;
  const activeLabel = activeMailbox && isLabelMailbox(activeMailbox) ? activeMailbox : undefined;
  const activeAccountMb = activeMailbox && !activeLabel ? activeMailbox : undefined;
  const attention = useMemo(() => attentionItems(accounts, mailboxes), [accounts, mailboxes]);

  // Prune fold ids for accounts and labels that are gone (only once there is data to judge by).
  useEffect(() => {
    if (!accounts.length || !mailboxes.length) return;
    folds.replace(pruneFolds(folds.open, new Set(accounts.map((a) => a.id)), labelKeys(mailboxes)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accounts, mailboxes]);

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
  const closeFly = useCallback((refocus: boolean) => {
    setFly((f) => {
      if (f && refocus) requestAnimationFrame(() => f.anchor.isConnected && f.anchor.focus());
      return null;
    });
  }, []);

  /** A row chosen in a flyout: run it, close, and give focus back to the trigger after a key
   *  (a pointer click leaves focus where it was, so the list keys keep working). */
  const choose = (run: (e: { detail: number }) => void) => (e: { detail: number }) => {
    run(e);
    closeFly(e.detail === 0);
    if (e.detail !== 0 && navRef.current?.contains(document.activeElement)) (document.activeElement as HTMLElement).blur();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => navKey(e, { folds, fly, openFly, closeFly });

  const sidebarLabel = (title: string, extra: ReactNode) => (
    <span className="sb-label">
      {title}
      {extra}
    </span>
  );

  // ── Labels and accounts bodies (shared by the folds and the flyouts) ──
  const labelTree = (inFly: boolean) => (
    <LabelTree
      mailboxes={mailboxes}
      folds={folds}
      current={current}
      onView={inFly ? (v) => choose(() => onView(v)) : (v) => () => onView(v)}
      shortNames={shortNames}
      accounts={accounts}
    />
  );
  const accountFolders = (a: AccountLive, inFly: boolean) => {
    const own = mailboxes.filter((m) => m.accountId === a.id);
    const list = FOLDER_ROLES.map(([role, name]) => [own.find((m) => m.role === role), name] as const).filter((x): x is [Mailbox, string] => !!x[0]);
    const inbox = own.find((m) => m.role === "inbox");
    const items = inFly && inbox ? [[inbox, "Inbox"] as const, ...list] : list;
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

  const accountCount = (a: AccountLive) => {
    if (!thinkLater?.parkedUnreadBy) return 0;
    const inbox = mailboxes.find((m) => m.accountId === a.id && m.role === "inbox");
    return Math.max(0, (inbox?.unread ?? 0) - thinkLater.parkedUnreadBy(a.id));
  };
  const accountTip = (a: AccountLive) => `${a.displayName} <${a.email}>\n${syncText(a)}`;

  // ── the rail's items that open flyouts ──
  const flyTrigger = (id: string) => ({ "data-flyout": id, "aria-haspopup": "menu" as const, "aria-expanded": fly?.id === id });

  const moreRow = rail ? (
    <li className="sb-fold" data-fold="more">
      <button
        className={`sb-item sb-fold-head${moreActive ? " is-active" : ""}`}
        onClick={(e) => openFly("more", e.currentTarget)}
        data-tip={moreActive ? `More  ·  ${moreActive.title}` : "More"}
        aria-label={moreActive ? `More, ${moreActive.title}` : "More"}
        aria-current={moreActive ? "page" : undefined}
        {...flyTrigger("more")}
      >
        <IconMore className="sb-icon" />
        <span className="sb-label">More</span>
        <span className="sb-end">
          <Count n={more.reduce((n, r) => n + (r.tone === "danger" ? r.count : 0), 0)} what="need you" tone="danger" />
        </span>
      </button>
    </li>
  ) : (
    <li className="sb-fold" data-fold="more">
      <button
        className={`sb-item sb-fold-head sb-more${moreActive && !folds.isOpen("more") ? " is-active" : ""}${more.some((r) => goKey(r.cmd)) ? " has-key" : ""}`}
        onClick={() => folds.toggle("more")}
        data-tip={`${folds.isOpen("more") ? "Hide" : "Show"} ${more.map((r) => r.title).join(", ").replace(/, ([^,]*)$/, " and $1")}`}
        aria-label={moreActive && !folds.isOpen("more") ? `More, ${moreActive.title}` : "More"}
        aria-expanded={folds.isOpen("more")}
        aria-controls={bodyId("more")}
        aria-current={moreActive && !folds.isOpen("more") ? "page" : undefined}
        data-fold-id="more"
        data-body={bodyId("more")}
      >
        <IconMore className="sb-icon" />
        {sidebarLabel("More", moreActive && !folds.isOpen("more") ? <span className="sb-fold-active"> · {moreActive.title}</span> : null)}
        <span className="sb-end">
          {!folds.isOpen("more") && more.some((r) => r.tone === "danger" && r.count > 0) && <Count n={more.reduce((n, r) => n + (r.tone === "danger" ? r.count : 0), 0)} what="need you" tone="danger" />}
          {!folds.isOpen("more") && <kbd className="sb-key">{more.map((r) => goKey(r.cmd)).filter(Boolean).join(" ")}</kbd>}
        </span>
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
      const glyph = syncGlyph(a.state, isFirstSync(a, mailboxes));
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
      tip="Your accounts and their folders"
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
            const first = isFirstSync(a, mailboxes);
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
                    <SyncIndicator account={a} firstSync={first} />
                    <span className="sb-end">
                      <Count n={n} what="unread" deep />
                    </span>
                  </button>
                  <button
                    className="sb-acc-fold"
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
  const attentionText = (x: Attention) =>
    x.kind === "auth"
      ? `${shortNames.get(x.account.id)} needs sign-in`
      : x.kind === "error"
        ? `${shortNames.get(x.account.id)} can’t sync`
        : x.kind === "offline"
          ? "Offline. Will retry."
          : `Downloading ${shortNames.get(x.account.id)} · ${x.pct}%`;
  const attentionTip = attention.map((x) => (x.kind === "error" || x.kind === "auth" ? `${attentionText(x)}: ${syncText(x.account)}` : attentionText(x))).join("\n");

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
                <span>{attentionText(x)}</span>
              </button>
            ) : x.kind === "offline" ? (
              <div key="off" className="sb-status-line is-muted" role="status">
                {attentionText(x)}
              </div>
            ) : (
              <div key={`f${x.account.id}`} className="sb-status-line sb-status-progress" role="status">
                <span>{attentionText(x)}</span>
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
      {attention.length > 0 && rail && (
        <button
          className={`sb-attn${attention.some((x) => x.kind === "auth" || x.kind === "error") ? " is-danger" : ""}`}
          data-tip={attentionTip}
          aria-label={attentionTip.split("\n")[0]}
          onClick={(e) => {
            const x = attention.find((y) => y.kind !== "offline") as { account?: AccountLive } | undefined;
            const trigger = x?.account ? navRef.current?.querySelector<HTMLElement>(`[data-flyout="acc:${CSS.escape(x.account.id)}"]`) : null;
            if (trigger) openFly(`acc:${x!.account!.id}`, trigger);
            else (e.currentTarget as HTMLElement).blur();
          }}
        >
          <IconWarn size={18} />
        </button>
      )}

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
            <Mark size={18} color="currentColor" />
          </span>
          <span className="sb-wordmark">Peregrine</span>
          <span className="sb-toggle-glyph">
            <IconSidebar collapsed={collapsed} size={14} />
          </span>
        </button>
        <span className="sb-foot-mark" data-tip="Peregrine" aria-hidden="true">
          <Mark size={22} color="currentColor" />
        </span>
      </div>

      {fly &&
        rail &&
        typeof document !== "undefined" &&
        createPortal(
          <Flyout fly={fly} onClose={closeFly} title={fly.id === "more" ? "More" : fly.id === "labels" ? "Labels" : flyAccount ? (shortNames.get(flyAccount.id) ?? "") : ""}>
            {fly.id === "more" ? (
              <ul className="sb-list">
                {more.map((r) => (
                  <ViewRow key={r.id} r={{ ...r, onClick: choose(r.onClick) }} />
                ))}
              </ul>
            ) : fly.id === "labels" ? (
              labelTree(true)
            ) : flyAccount ? (
              <ul className="sb-list">{accountFolders(flyAccount, true)}</ul>
            ) : null}
          </Flyout>,
          document.body,
        )}
    </nav>
  );
}

function leafName(m: Mailbox): string {
  const p = m.path || m.name;
  return p.split("/").pop() || p;
}

/** A fold head (Labels, Accounts) and its body. */
function FoldHead({ id, title, folds, active, tip, after, children }: { id: string; title: string; folds: Folds; active: string | null; tip: string; after?: ReactNode; children: ReactNode }) {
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
      {tree.map((n) => (
        <LabelItem key={n.key} n={n} folds={folds} current={current} onView={onView} shortNames={shortNames} colors={colors} />
      ))}
    </ul>
  );
}

const INDENT = 14;
const MAX_DEPTH = 4;

function LabelItem({
  n,
  folds,
  current,
  onView,
  shortNames,
  colors,
}: {
  n: LabelNode;
  folds: Folds;
  current: string;
  onView: (v: View) => (e: { detail: number }) => void;
  shortNames: Map<string, string>;
  colors: Map<string, string>;
}) {
  const id = `label:${n.key}`;
  const parent = isParent(n);
  const open = parent && folds.isOpen(id);
  const single = n.mailboxes.length === 1 ? n.mailboxes[0] : undefined;
  const active = !!single && current === `mailbox:${single.id}`;
  const shared = n.mailboxes.length > 1;
  const count = open ? n.unread : n.unreadDeep;
  const body = bodyId(id);
  const depth = Math.min(n.depth, MAX_DEPTH);
  const tip = shared
    ? `${n.path} · ${n.mailboxes.length} accounts${n.unread > 0 ? ` · ${n.unread.toLocaleString()} unread` : ""}`
    : single
      ? `${n.path} · ${single.total.toLocaleString()} conversations${single.unread > 0 ? ` · ${single.unread.toLocaleString()} unread` : ""}`
      : n.path;
  const toggle = () => folds.toggle(id);
  return (
    <li role="treeitem" aria-level={n.depth + 1} aria-expanded={parent ? open : undefined} aria-selected={active}>
      <button
        className={`sb-item sb-labelrow${active ? " is-active" : ""}`}
        style={{ paddingLeft: 10 + depth * INDENT }}
        data-path={n.path}
        onClick={single ? onView({ kind: "mailbox", id: single.id }) : toggle}
        data-tip={tip}
        aria-label={n.name}
        aria-current={active ? "page" : undefined}
        data-fold-id={parent ? id : undefined}
        data-body={parent ? body : undefined}
      >
        <span
          className="sb-twisty"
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
                <li key={m.id} role="treeitem" aria-level={n.depth + 2} aria-selected={on}>
                  <button
                    className={`sb-item sb-labelrow sb-labelrow--acc${on ? " is-active" : ""}`}
                    style={{ paddingLeft: 10 + Math.min(n.depth + 1, MAX_DEPTH) * INDENT }}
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
            <LabelItem key={c.key} n={c} folds={folds} current={current} onView={onView} shortNames={shortNames} colors={colors} />
          ))}
        </ul>
      )}
    </li>
  );
}

// ── flyout (rail) ──────────────────────────────────────────────────────────

function Flyout({ fly, onClose, title, children }: { fly: Fly; onClose: (refocus: boolean) => void; title: string; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  // Placed beside its trigger before paint, then focus goes to its first row (a hidden
  // element cannot take focus, so both happen in the same layout effect).
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = fly.anchor.getBoundingClientRect();
    const top = Math.max(8, Math.min(r.top, window.innerHeight - el.offsetHeight - 8));
    el.style.left = `${Math.round(r.right + 6)}px`;
    el.style.top = `${Math.round(top)}px`;
    el.style.visibility = "visible";
    el.querySelector<HTMLElement>(".sb-item")?.focus();
  }, [fly]);
  useEffect(() => {
    const down = (e: PointerEvent) => {
      const t = e.target as Node;
      if (ref.current?.contains(t) || fly.anchor.contains(t)) return;
      onClose(false);
    };
    document.addEventListener("pointerdown", down, true);
    return () => document.removeEventListener("pointerdown", down, true);
  }, [fly, onClose]);
  return (
    <div
      ref={ref}
      className="sb-flyout"
      role="menu"
      aria-label={title}
      data-for={fly.id}
      style={{ visibility: "hidden" }}
      onMouseDown={(e) => {
        if ((e.target as Element).closest("button")) e.preventDefault();
      }}
    >
      {title && <div className="sb-flyout-title">{title}</div>}
      {children}
    </div>
  );
}

// ── keys inside the sidebar (§8.2) ──────────────────────────────────────────

const ROW_SEL = ".sb-item, .sb-toggle";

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
