import { Fragment, useMemo, useState } from "react";
import type { Mailbox, View } from "../lib/api";
import { accountColor, ROLE_VIEWS, viewKey } from "../lib/format";
import { sidebarCollapsedNow, toggleSidebar, useSettings } from "../features/settings/store";
import { showToast } from "./toasts";
import { useCommand } from "./keyboard";
import { ReauthAlert } from "../features/accounts/ReauthAlert";
import type { AccountLive } from "./data";
import { IconChevron, IconLabel, IconPlus, IconSidebar, Mark, RoleIcon } from "./icons";
import { headerStatus, offlineStatus } from "../lib/syncStatus";

/** A non-mail view in the unified list (M4: Scheduled), shown after the role named in `after`. */
export interface SidebarExtra {
  id: string;
  title: string;
  /** Keymap command that opens it (the tooltip shows its current keys). */
  cmd: string;
  after: string;
  active: boolean;
  count?: number;
  onClick: () => void;
}

interface Props {
  view: View;
  onView: (v: View) => void;
  accounts: AccountLive[];
  mailboxes: Mailbox[];
  onAddAccount: () => void;
  extras?: SidebarExtra[];
  /** ⌘\ toggles the sidebar; off while a modal owns the screen (the palette runs it after closing). */
  keysEnabled?: boolean;
  /** Think later (docs/focus-mode.md §5): conversations on the pile, and the unread parked ones
   *  (still in the server inbox's unread count, but not in Peregrine's inbox). */
  thinkLater?: { count: number; parkedUnread: number };
}

const ROLE_ORDER = ["inbox", "sent", "drafts", "all", "archive", "trash", "spam"];

/** At this width the shell always shows the rail (app.css), so the toggle has nothing to change. */
export const NARROW_QUERY = "(max-width: 860px)";

function narrowWindow(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(NARROW_QUERY).matches;
}

/** ⌘\, the palette's "Toggle sidebar" and the toggle button. A narrow window keeps the rail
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

export function Sidebar({ view, onView, accounts, mailboxes, onAddAccount, extras = [], keysEnabled = true, thinkLater }: Props) {
  const collapsed = sidebarCollapsedNow(useSettings());
  useCommand("layout.toggleSidebar", runToggleSidebar, keysEnabled);
  const toggleTitle = collapsed ? "Expand sidebar" : "Collapse sidebar";
  // A split is a tab of the inbox; an extra (Scheduled) replaces the view highlight.
  const current = extras.some((x) => x.active) ? "" : view.kind === "split" ? "role:inbox" : viewKey(view);
  const parkedUnread = thinkLater?.parkedUnread ?? 0;
  const inboxUnread = useMemo(
    () => Math.max(0, mailboxes.filter((m) => m.role === "inbox").reduce((n, m) => n + m.unread, 0) - parkedUnread),
    [mailboxes, parkedUnread],
  );

  return (
    <nav className="sb" aria-label="Mailboxes">
      <div className="sb-top" data-tauri-drag-region>
        <span className="sb-brand" data-tauri-drag-region data-tip="Peregrine">
          <Mark size={20} />
        </span>
        <button
          className="sb-toggle"
          // A pointer click must not leave focus here, or the next Space would toggle again.
          onMouseDown={(e) => e.preventDefault()}
          onClick={runToggleSidebar}
          data-tip={toggleTitle}
          data-cmd="layout.toggleSidebar"
          aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
          aria-expanded={!collapsed}
        >
          <IconSidebar collapsed={collapsed} />
        </button>
      </div>

      <div className="sb-scroll scroll">
        <ul className="sb-list">
          {ROLE_VIEWS.map((r) => {
            const key = `role:${r.role}`;
            const count = r.role === "inbox" ? inboxUnread : r.role === "thinklater" ? (thinkLater?.count ?? 0) : 0;
            const what = r.role === "thinklater" ? "to think about" : "unread";
            return (
              <Fragment key={r.role}>
              <li>
                <button
                  className={`sb-item${current === key ? " is-active" : ""}`}
                  onClick={() => onView({ kind: "role", role: r.role })}
                  data-tip={itemTitle(r.title, count > 0 ? `${count.toLocaleString()} ${what}` : undefined)}
                  data-cmd={r.cmd}
                  // The rail hides the label: the accessible name must not depend on it.
                  aria-label={itemTitle(r.title, count > 0 ? `${count.toLocaleString()} ${what}` : undefined)}
                  aria-current={current === key ? "page" : undefined}
                >
                  <RoleIcon role={r.role} className="sb-icon" />
                  <span className="sb-label">{r.title}</span>
                  {count > 0 && (
                    <span className="sb-count" data-short={railCount(count)} data-tip={`${count.toLocaleString()} ${what}`}>
                      {count > 9999 ? "9999+" : count.toLocaleString()}
                    </span>
                  )}
                </button>
              </li>
              {extras.filter((x) => x.after === r.role).map((x) => (
                <li key={x.id}>
                  <button
                    className={`sb-item${x.active ? " is-active" : ""}`}
                    onClick={x.onClick}
                    data-tip={itemTitle(x.title, x.count ? `${x.count.toLocaleString()} waiting` : undefined)}
                    data-cmd={x.cmd}
                    aria-label={itemTitle(x.title, x.count ? `${x.count.toLocaleString()} waiting` : undefined)}
                    aria-current={x.active ? "page" : undefined}
                  >
                    <RoleIcon role={x.id} className="sb-icon" />
                    <span className="sb-label">{x.title}</span>
                    {!!x.count && (
                      <span className="sb-count" data-short={railCount(x.count)} data-tip={`${x.count.toLocaleString()} waiting`}>
                        {x.count.toLocaleString()}
                      </span>
                    )}
                  </button>
                </li>
              ))}
              </Fragment>
            );
          })}
        </ul>

        <div className="sb-section">
          <div className="sb-heading">Accounts</div>
          {accounts.map((a) => (
            <AccountGroup
              key={a.id}
              account={a}
              mailboxes={mailboxes.filter((m) => m.accountId === a.id)}
              current={current}
              onView={onView}
            />
          ))}
          <button className="sb-item sb-add" onClick={onAddAccount} data-tip="Add a Google or Microsoft account" aria-label="Add account">
            <IconPlus className="sb-icon" />
            <span className="sb-label">Add account</span>
          </button>
        </div>
      </div>
    </nav>
  );
}

const STATE_TEXT: Record<string, string> = {
  starting: "Starting…",
  syncing: "Syncing",
  idle: "Up to date",
  offline: "Offline — will retry",
  "needs-auth": "Needs sign-in",
  error: "Sync error",
  stopped: "Stopped",
};

export function SyncIndicator({ account }: { account: AccountLive }) {
  // The glyph follows header sync only; the offline body download is in the tooltip.
  let text = headerStatus(account.state, account.progress, STATE_TEXT);
  if (account.detail) text += ` — ${account.detail}`;
  const offline = offlineStatus(account.state, account.bodies);
  if (offline) text += `\n${offline}`;
  return (
    <span className={`sync sync--${account.state}`} data-tip={text} role="status" aria-label={text}>
      <span className="sync-glyph" />
    </span>
  );
}

function AccountGroup({
  account,
  mailboxes,
  current,
  onView,
}: {
  account: AccountLive;
  mailboxes: Mailbox[];
  current: string;
  onView: (v: View) => void;
}) {
  const [open, setOpen] = useState(false);
  const sorted = useMemo(() => {
    const rank = (m: Mailbox) => {
      const i = m.role ? ROLE_ORDER.indexOf(m.role) : -1;
      return i === -1 ? 100 : i;
    };
    return [...mailboxes].sort((a, b) => rank(a) - rank(b) || a.path.localeCompare(b.path));
  }, [mailboxes]);
  const unread = mailboxes.find((m) => m.role === "inbox")?.unread ?? 0;

  return (
    <div className={`sb-acc${open ? " is-open" : ""}`}>
      <button
        className="sb-item sb-acc-head"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        data-tip={`${account.displayName} <${account.email}>`}
        aria-label={account.email}
      >
        <span className="sb-acc-dot" style={{ ["--acc" as string]: accountColor(account.color) }} />
        <span className="sb-label sb-acc-email">{account.email}</span>
        <SyncIndicator account={account} />
        <IconChevron open={open} size={12} className="sb-chev" />
      </button>
      {account.state === "needs-auth" && <ReauthAlert account={account} />}
      {open && (
        <ul className="sb-list sb-sub">
          {sorted.length === 0 && <li className="sb-empty">No mailboxes yet</li>}
          {sorted.map((m) => {
            const key = `mailbox:${m.id}`;
            const depth = m.role ? 0 : m.path.split("/").length - 1;
            const leaf = m.name.split("/").pop() ?? m.name;
            return (
              <li key={m.id}>
                <button
                  className={`sb-item sb-subitem${current === key ? " is-active" : ""}`}
                  style={{ paddingLeft: `calc(var(--s-5) + ${depth * 12}px)` }}
                  onClick={() => onView({ kind: "mailbox", id: m.id })}
                  data-tip={`${m.path} · ${m.total.toLocaleString()} conversations${m.unread > 0 && m.role !== "spam" && m.role !== "trash" ? ` · ${m.unread.toLocaleString()} unread` : ""}`}
                  aria-label={`${m.path}${m.unread > 0 && m.role !== "spam" && m.role !== "trash" ? `, ${m.unread.toLocaleString()} unread` : ""}`}
                  aria-current={current === key ? "page" : undefined}
                >
                  {m.role ? <RoleIcon role={m.role} size={14} className="sb-icon" /> : <IconLabel size={14} className="sb-icon" />}
                  <span className="sb-label">{leaf}</span>
                  {m.unread > 0 && m.role !== "spam" && m.role !== "trash" && (
                    <span className="sb-count" data-short={railCount(m.unread)}>{m.unread.toLocaleString()}</span>
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {!open && unread > 0 && <span className="visually-hidden">{unread} unread</span>}
    </div>
  );
}
