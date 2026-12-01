// ACC-5: one-step re-authentication of an existing account, wherever "needs sign-in" shows
// (sidebar alert, the sync summary in the title bar, Settings › Accounts). One sign-in runs
// at a time (a new one cancels the old in the backend too); every surface reads the same
// state, so the button that started it and the others agree.
// ACC-9: an IMAP/SMTP password account has no browser step: its re-auth asks for the password
// (phase "password", shown by PasswordPrompt) and checks it with the server before storing it.

import { useSyncExternalStore } from "react";
import { api, type AccountSummary, type Provider } from "../../lib/api";

export type ReauthState =
  | { accountId: string; phase: "waiting" }
  | { accountId: string; phase: "error"; code: string; message: string }
  /** ACC-9: waiting for the user to type the password; `checking` while the server check runs. */
  | { accountId: string; phase: "password"; checking: boolean; error?: string }
  | null;

export interface ReauthDeps {
  signIn: (provider: Provider, accountId: string) => Promise<AccountSummary>;
  /** ACC-9: check and store a new password for a password account. */
  updatePassword: (accountId: string, password: string) => Promise<AccountSummary>;
  cancel: () => Promise<void>;
  /** Refresh the account list (state, details) after a successful sign-in. */
  reload: () => Promise<void> | void;
  /** Tell the user it worked. */
  done: (a: AccountSummary) => void;
}

let state: ReauthState = null;
/** Counts sign-ins started: only the newest one may change the state when it settles. */
let attempt = 0;
const subs = new Set<() => void>();

function set(next: ReauthState) {
  state = next;
  for (const f of subs) f();
}

export function reauthState(): ReauthState {
  return state;
}

function errorOf(e: unknown): { code: string; message: string } {
  const o = (e && typeof e === "object" ? e : {}) as { code?: unknown; message?: unknown };
  return {
    code: typeof o.code === "string" ? o.code : "error",
    message: typeof o.message === "string" ? o.message : String(e),
  };
}

/**
 * Re-authenticate `account` in the browser. The backend asks the provider for that address
 * (login_hint) and refuses a different mailbox (`oauth-wrong-account`), so nothing is added
 * by mistake. Cancelling is silent; any other failure stays on that account until the next try.
 * Resolves true when the account signed in again.
 */
export async function startReauth(account: Pick<AccountSummary, "id" | "provider">, deps: ReauthDeps): Promise<boolean> {
  const mine = ++attempt;
  settlePassword(false);
  if (account.provider === "imap") {
    set({ accountId: account.id, phase: "password", checking: false });
    return new Promise<boolean>((resolve) => {
      passwordWait = { accountId: account.id, deps, resolve };
    });
  }
  set({ accountId: account.id, phase: "waiting" });
  try {
    const signed = await deps.signIn(account.provider, account.id);
    if (attempt === mine) set(null);
    deps.done(signed);
    // The sign-in worked even if the list refresh fails (account:state events follow anyway).
    try {
      await deps.reload();
    } catch {
      /* ignore */
    }
    return true;
  } catch (e) {
    const err = errorOf(e);
    // A newer sign-in (another account, or this one started again from another surface)
    // superseded this one: leave its state alone.
    if (attempt !== mine) return false;
    set(err.code === "oauth-cancelled" ? null : { accountId: account.id, phase: "error", ...err });
    return false;
  }
}

/** The password prompt in progress (ACC-9): resolves its `startReauth`. */
let passwordWait: { accountId: string; deps: ReauthDeps; resolve: (ok: boolean) => void } | null = null;

function settlePassword(ok: boolean) {
  const w = passwordWait;
  passwordWait = null;
  w?.resolve(ok);
}

/**
 * ACC-9: the user typed the password of the account being re-authenticated. The server
 * checks it first; a refusal keeps the prompt open with the reason. Resolves true when stored.
 */
export async function submitReauthPassword(password: string): Promise<boolean> {
  const w = passwordWait;
  if (!w || state?.phase !== "password" || state.checking) return false;
  set({ accountId: w.accountId, phase: "password", checking: true });
  try {
    const a = await w.deps.updatePassword(w.accountId, password);
    if (passwordWait !== w) return false;
    set(null);
    settlePassword(true);
    w.deps.done(a);
    try {
      await w.deps.reload();
    } catch {
      /* ignore */
    }
    return true;
  } catch (e) {
    if (passwordWait !== w) return false;
    set({ accountId: w.accountId, phase: "password", checking: false, error: errorOf(e).message });
    return false;
  }
}

/** Cancel the sign-in in progress (its `startReauth` then resolves false, quietly). */
export async function cancelReauth(deps: Pick<ReauthDeps, "cancel">): Promise<void> {
  if (state?.phase === "password") {
    settlePassword(false);
    set(null);
    return;
  }
  try {
    await deps.cancel();
  } finally {
    if (state?.phase === "waiting") set(null);
  }
}

export function dismissReauthError(accountId: string) {
  if (state?.accountId === accountId && state.phase === "error") set(null);
}

/** The re-auth state of one account (null when nothing is going on for it). */
export function useReauth(accountId: string): ReauthState {
  return useSyncExternalStore(
    (f) => {
      subs.add(f);
      return () => subs.delete(f);
    },
    () => (state?.accountId === accountId ? state : null),
    () => (state?.accountId === accountId ? state : null),
  );
}

/** The re-auth in progress or failed, whichever account it is for. */
export function useReauthAny(): ReauthState {
  return useSyncExternalStore(
    (f) => {
      subs.add(f);
      return () => subs.delete(f);
    },
    () => state,
    () => state,
  );
}

/** Production wiring of the deps (Tauri, or the browser mock). */
export function reauthDeps(reload: () => Promise<void> | void, done: (a: AccountSummary) => void): ReauthDeps {
  return {
    signIn: (provider, accountId) => api.oauthSignIn(provider, accountId),
    updatePassword: (accountId, password) => api.imapPasswordUpdate(accountId, password),
    cancel: () => api.oauthCancel(),
    reload,
    done,
  };
}

/**
 * What the title-bar sync warning does when clicked: with exactly one account needing
 * attention and that one needing sign-in, re-auth it directly; otherwise open
 * Settings › Accounts, where each account has its own button.
 */
export function summaryAction(
  accounts: Pick<AccountSummary, "id" | "provider" | "state">[],
): { kind: "reauth"; account: Pick<AccountSummary, "id" | "provider"> } | { kind: "settings" } | null {
  const bad = accounts.filter((a) => a.state === "needs-auth" || a.state === "error");
  if (!bad.length) return null;
  if (bad.length === 1 && bad[0].state === "needs-auth") return { kind: "reauth", account: bad[0] };
  return { kind: "settings" };
}

/** Test hook: forget any state. */
export function _resetReauth() {
  attempt++;
  settlePassword(false);
  set(null);
}
