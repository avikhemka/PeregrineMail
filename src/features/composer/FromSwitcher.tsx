// CMP-2: From switcher (⌘⇧F). Every identity across all accounts, default first.

import { useEffect, useRef, useState } from "react";
import { providerLabel, type AccountSummary } from "../../lib/api";
import { accountColor } from "../../lib/format";
import { IconCheck } from "../../app/icons";
import { composeApi, identityKey, type Identity } from "./api-compose";
import { switcherOrder } from "./model";

let cached: Identity[] | null = null;
let loading: Promise<Identity[]> | null = null;

export function loadIdentities(): Promise<Identity[]> {
  loading ??= composeApi.identitiesList().then(
    (ids) => (cached = switcherOrder(ids)),
    (e) => {
      loading = null;
      throw e;
    },
  );
  return loading;
}
export const peekIdentities = () => cached;
/** Identities were edited (settings, SET-1): drop the cache and reload. */
export function invalidateIdentities(): Promise<Identity[]> {
  loading = null;
  return loadIdentities();
}

/** The set of accounts changed (one added after onboarding, one removed): the From list
 *  must follow, or a new mailbox never shows in the ⌘⇧F switcher until a restart. */
export function useIdentitiesFollowAccounts(accountIds: string[]) {
  const key = [...accountIds].sort().join("\u0000");
  const prev = useRef<string | null>(null);
  useEffect(() => {
    if (prev.current !== null && prev.current !== key) void invalidateIdentities().catch(() => {});
    prev.current = key;
  }, [key]);
}

export function useIdentities(): Identity[] | null {
  const [ids, setIds] = useState(cached);
  useEffect(() => {
    if (!cached) loadIdentities().then(setIds, () => setIds([]));
  }, []);
  return ids;
}

export function FromSwitcher({
  identities,
  current,
  accounts,
  onPick,
  onClose,
}: {
  identities: Identity[] | null;
  current: Identity | null;
  accounts: Map<string, AccountSummary>;
  onPick: (i: Identity) => void;
  /** "escape": the owner closed it (focus goes back); "blur": focus already went elsewhere. */
  onClose: (how: "escape" | "blur") => void;
}) {
  const list = identities ?? [];
  const popRef = useRef<HTMLDivElement>(null);
  useEffect(() => popRef.current?.focus(), []);
  const [active, setActive] = useState(() => Math.max(0, list.findIndex((i) => i.email === current?.email)));

  return (
    <div
      className="from-pop"
      role="listbox"
      aria-label="Send from"
      tabIndex={-1}
      ref={popRef}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) onClose("blur");
      }}
      onKeyDown={(e) => {
        if (e.key === "ArrowDown" || (e.ctrlKey && e.key === "n")) setActive((a) => Math.min(list.length - 1, a + 1));
        else if (e.key === "ArrowUp" || (e.ctrlKey && e.key === "p")) setActive((a) => Math.max(0, a - 1));
        else if (e.key === "Enter" && list[active]) onPick(list[active]);
        else if (/^[1-9]$/.test(e.key) && list[Number(e.key) - 1]) onPick(list[Number(e.key) - 1]);
        else if (e.key === "Escape") onClose("escape");
        else return;
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      <div className="from-pop-head">Send from</div>
      {identities === null && <div className="from-pop-empty">Loading your addresses…</div>}
      {identities !== null && list.length === 0 && <div className="from-pop-empty">No sending addresses. Add an account first.</div>}
      {list.map((i, n) => {
        const acc = accounts.get(i.accountId);
        const isCur = !!current && (current.id === i.id || identityKey(current) === identityKey(i));
        return (
          <div
            key={i.id}
            role="option"
            aria-selected={n === active}
            className={`from-opt${n === active ? " is-active" : ""}`}
            onMouseMove={() => setActive(n)}
            onMouseDown={(e) => {
              e.preventDefault();
              onPick(i);
            }}
            data-tip={`${i.name} <${i.email}>${acc ? ` · ${providerLabel(acc.provider)} account ${acc.email}` : ""}`}
          >
            <span className="acc-dot" style={{ ["--acc" as string]: accountColor(acc?.color) }} />
            <span className="from-opt-name">{i.name}</span>
            <span className="from-opt-email">{i.email}</span>
            {i.isDefault ? (
              <span className="from-opt-tag" data-tip="Used when no rule picks another address">default</span>
            ) : (
              <span />
            )}
            <span className="from-opt-check">{isCur && <IconCheck size={13} />}</span>
            {n < 9 && <kbd className="from-opt-key">{n + 1}</kbd>}
          </div>
        );
      })}
    </div>
  );
}
