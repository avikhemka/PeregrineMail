// App-wide data: accounts (with live sync state) and mailboxes. Both refresh
// from backend events only — no polling.

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api, type AccountStateEvent, type AccountSummary, type BodyProgress, type Mailbox, type SyncProgress } from "../lib/api";
import { bootData } from "../lib/boot";
import { nextFrame } from "../lib/frame";
import { changeScope } from "../features/threads/changeScope";
import { COUNT_RETRY_MS, CountGate, countsClock } from "../features/threads/optimisticCounts";

/** Q3: a folder-status-only change (sync progress) refetches the sidebar at most this often. */
const LAZY_MAILBOXES_MS = 2000;

export interface AccountLive extends AccountSummary {
  progress: SyncProgress | null;
  /** The offline body download (secondary to `state`; see lib/syncStatus.ts). */
  bodies?: BodyProgress | null;
}

/** An `account:state` event applied to an account. */
function applyEvent(a: AccountSummary, e: AccountStateEvent): AccountLive {
  return { ...a, state: e.state, detail: e.detail, progress: e.progress, bodies: e.bodies ?? null };
}

interface AppData {
  accounts: AccountLive[] | null; // null while loading
  accountsError: string | null;
  mailboxes: Mailbox[];
  /** Overlay version captured before `mailboxes` was read (P2 optimistic counts). */
  mailboxesAsOf: number;
  myEmails: Set<string>;
  reloadAccounts: () => Promise<void>;
}

const Ctx = createContext<AppData | null>(null);

const NO_EMAILS: ReadonlySet<string> = new Set();

/** His own addresses (lower case); empty outside the provider (tests, previews). */
export function useMyEmails(): ReadonlySet<string> {
  return useContext(Ctx)?.myEmails ?? NO_EMAILS;
}

export function useAppData(): AppData {
  const v = useContext(Ctx);
  if (!v) throw new Error("useAppData outside AppDataProvider");
  return v;
}

/** Run `fn` at most once per animation frame (coalesces event bursts). P6: a timer while the
 *  window is hidden, so lists stay current behind it (lib/frame.ts). */
export function useFrameCoalesced(fn: () => void): () => void {
  const ref = useRef(fn);
  ref.current = fn;
  const pending = useRef(false);
  return useCallback(() => {
    if (pending.current) return;
    pending.current = true;
    nextFrame(() => {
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
    const held = prev?.find((p) => p.id === a.id);
    return ev ? applyEvent(a, ev) : { ...a, progress: held?.progress ?? null, bodies: held?.bodies ?? null };
  });
}

export function AppDataProvider({ children }: { children: ReactNode }) {
  // B4: the first render has what `bootstrap` read (src/lib/boot.ts); the effect below still
  // listens, then reloads, so nothing that changed since is missed.
  const [accounts, setAccounts] = useState<AccountLive[] | null>(
    () => bootData()?.accounts.map((a) => ({ ...a, progress: null })) ?? null,
  );
  const [accountsError, setAccountsError] = useState<string | null>(null);
  // B4: seeded from the boot read; asOf 0 (older than any action, so every pending one applies).
  const [mb, setMb] = useState<{ list: Mailbox[]; asOf: number }>(() => ({
    list: bootData()?.mailboxes ?? [],
    asOf: 0,
  }));
  const mailboxes = mb.list;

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

  const gate = useRef<CountGate>(null);
  const mbLoaded = useRef(false);
  const retry = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reloadMailboxes = useCallback(async () => {
    try {
      const asOf = countsClock();
      const list = await api.mailboxesList();
      // P2: a read that may already include an unconfirmed action is not shown (no double count).
      // The first read is always shown (there is nothing older to keep).
      if ((gate.current ??= new CountGate()).accept(asOf) || !mbLoaded.current) {
        mbLoaded.current = true;
        setMb({ list, asOf });
      }
      else if (!retry.current)
        retry.current = setTimeout(() => {
          retry.current = null;
          reloadMailboxesRef.current();
        }, COUNT_RETRY_MS);
    } catch {
      /* sidebar keeps the last good list */
    }
  }, []);
  const reloadMailboxesSoon = useFrameCoalesced(reloadMailboxes);
  const reloadMailboxesRef = useRef(reloadMailboxesSoon);
  reloadMailboxesRef.current = reloadMailboxesSoon;
  const lazyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reloadMailboxesLazy = useCallback(() => {
    if (lazyTimer.current) return;
    lazyTimer.current = setTimeout(() => {
      lazyTimer.current = null;
      reloadMailboxesSoon();
    }, LAZY_MAILBOXES_MS);
  }, [reloadMailboxesSoon]);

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
            a.id === e.accountId ? applyEvent(a, e) : a,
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
    void api
      .onMailChanged((e) => {
        const m = changeScope(e).mailboxes;
        if (m === "now") reloadMailboxesSoon();
        else if (m === "lazy") reloadMailboxesLazy();
      })
      .then((u) => (dead ? u() : (un2 = u)));
    return () => {
      dead = true;
      if (lazyTimer.current) clearTimeout(lazyTimer.current);
      lazyTimer.current = null;
      un1?.();
      un2?.();
    };
  }, [reloadAccounts, reloadMailboxes, reloadMailboxesSoon, reloadMailboxesLazy]);

  // Keyed on the addresses, not the account objects: sync progress replaces those many times a
  // second, and a new set would re-render every list row (Q3).
  const emailsKey = (accounts ?? []).map((a) => a.email.toLowerCase()).join("\n");
  const myEmails = useMemo(() => new Set(emailsKey ? emailsKey.split("\n") : []), [emailsKey]);

  const value = useMemo<AppData>(
    () => ({ accounts, accountsError, mailboxes, mailboxesAsOf: mb.asOf, myEmails, reloadAccounts }),
    [accounts, accountsError, mailboxes, mb.asOf, myEmails, reloadAccounts],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
