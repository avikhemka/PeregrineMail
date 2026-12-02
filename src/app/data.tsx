// App-wide data: accounts (with live sync state) and mailboxes. Both refresh
// from backend events only — no polling.

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api, type AccountStateEvent, type AccountSummary, type Mailbox, type SyncProgress } from "../lib/api";
import { bootData } from "../lib/boot";

export interface AccountLive extends AccountSummary {
  progress: SyncProgress | null;
}

interface AppData {
  accounts: AccountLive[] | null; // null while loading
  accountsError: string | null;
  mailboxes: Mailbox[];
  myEmails: Set<string>;
  reloadAccounts: () => Promise<void>;
}

const Ctx = createContext<AppData | null>(null);

export function useAppData(): AppData {
  const v = useContext(Ctx);
  if (!v) throw new Error("useAppData outside AppDataProvider");
  return v;
}

/** Run `fn` at most once per animation frame (coalesces event bursts). */
export function useFrameCoalesced(fn: () => void): () => void {
  const ref = useRef(fn);
  ref.current = fn;
  const pending = useRef(false);
  return useCallback(() => {
    if (pending.current) return;
    pending.current = true;
    requestAnimationFrame(() => {
      pending.current = false;
      ref.current();
    });
  }, []);
}

function errText(e: unknown): string {
  if (e && typeof e === "object" && "message" in e) return String((e as { message: unknown }).message);
  return String(e);
}

/** The listed accounts, with the newest state event seen for each (newer than the list, or
 *  as new) on top, and the progress already held. */
export function mergeAccounts(
  list: AccountSummary[],
  prev: AccountLive[] | null,
  events: Map<string, AccountStateEvent>,
): AccountLive[] {
  return list.map((a) => {
    const ev = events.get(a.id);
    const progress = prev?.find((p) => p.id === a.id)?.progress ?? null;
    return ev ? { ...a, state: ev.state, detail: ev.detail, progress: ev.progress } : { ...a, progress };
  });
}

export function AppDataProvider({ children }: { children: ReactNode }) {
  // B4: the first render has what `bootstrap` read (src/lib/boot.ts); the effect below still
  // listens, then reloads, so nothing that changed since is missed.
  const [accounts, setAccounts] = useState<AccountLive[] | null>(
    () => bootData()?.accounts.map((a) => ({ ...a, progress: null })) ?? null,
  );
  const [accountsError, setAccountsError] = useState<string | null>(null);
  const [mailboxes, setMailboxes] = useState<Mailbox[]>(() => bootData()?.mailboxes ?? []);

  // account:state events that arrive before the list (or for an account the
  // list doesn't have yet), or while an accounts_list call is in flight, are kept, latest
  // per account, and applied on top of the list: events and invoke replies travel on
  // different channels, so the reply may carry an older state than an event already seen
  // (B4 seeds the list at mount, so the launch reload is always such a race).
  const early = useRef(new Map<string, AccountStateEvent>());
  const loading = useRef(0);

  const reloadAccounts = useCallback(async () => {
    loading.current++;
    try {
      const list = await api.accountsList();
      // Taken now, not inside the updater (React may run it later, or twice).
      const events = new Map<string, AccountStateEvent>();
      for (const a of list) {
        const ev = early.current.get(a.id);
        if (ev) {
          events.set(a.id, ev);
          early.current.delete(a.id);
        }
      }
      setAccounts((prev) => mergeAccounts(list, prev, events));
      setAccountsError(null);
    } catch (e) {
      setAccountsError(errText(e));
      setAccounts((prev) => prev ?? []);
    } finally {
      loading.current--;
    }
  }, []);

  const reloadMailboxes = useCallback(async () => {
    try {
      setMailboxes(await api.mailboxesList());
    } catch {
      /* sidebar keeps the last good list */
    }
  }, []);
  const reloadMailboxesSoon = useFrameCoalesced(reloadMailboxes);

  useEffect(() => {
    let un1: (() => void) | undefined;
    let un2: (() => void) | undefined;
    let dead = false;
    // Listen first, then load, so no transition falls between the two.
    void api
      .onAccountState((e) => {
        // Kept while a reload is in flight (see `early`), and applied now as well.
        if (loading.current > 0) early.current.set(e.accountId, e);
        setAccounts((prev) => {
          if (!prev || !prev.some((a) => a.id === e.accountId)) {
            early.current.set(e.accountId, e);
            // An account we don't know yet (just added): refetch the list.
            if (prev) void reloadAccounts();
            return prev;
          }
          return prev.map((a) =>
            a.id === e.accountId ? { ...a, state: e.state, detail: e.detail, progress: e.progress } : a,
          );
        });
      })
      .then(
        (u) => {
          if (dead) return u();
          un1 = u;
          void reloadAccounts();
        },
        () => void reloadAccounts(),
      );
    void reloadMailboxes();
    void api.onMailChanged(() => reloadMailboxesSoon()).then((u) => (dead ? u() : (un2 = u)));
    return () => {
      dead = true;
      un1?.();
      un2?.();
    };
  }, [reloadAccounts, reloadMailboxes, reloadMailboxesSoon]);

  const myEmails = useMemo(
    () => new Set((accounts ?? []).map((a) => a.email.toLowerCase())),
    [accounts],
  );

  const value = useMemo<AppData>(
    () => ({ accounts, accountsError, mailboxes, myEmails, reloadAccounts }),
    [accounts, accountsError, mailboxes, myEmails, reloadAccounts],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
