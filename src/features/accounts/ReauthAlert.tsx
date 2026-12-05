// ACC-5: the "Sign in again" control for an account that needs sign-in (the sidebar's attention
// slot, docs/sidebar-redesign.md §2.6), and the
// hook that wires it to the shared re-auth state.

import type { AccountSummary } from "../../lib/api";
import { useAppData } from "../../app/data";
import { showToast } from "../../app/toasts";
import { cancelReauth, reauthDeps, startReauth, useReauth, type ReauthState } from "./reauth";

/** Start / cancel re-auth for one account, with the app's reload and toast. */
export function useReauthActions(account: Pick<AccountSummary, "id" | "provider" | "email">) {
  const { reloadAccounts } = useAppData();
  const state = useReauth(account.id);
  const deps = reauthDeps(reloadAccounts, (a) => showToast({ text: `Signed in to ${a.email}`, ttl: 2400 }));
  const start = () => void startReauth(account, deps);
  const cancel = () => void cancelReauth(deps);
  return { state, start, cancel };
}

/** Presentational: the alert text plus its one action (start, or cancel while waiting). */
export function ReauthAlertView({
  email,
  state,
  onStart,
  onCancel,
  password = false,
  name,
}: {
  email: string;
  state: ReauthState;
  onStart: () => void;
  onCancel: () => void;
  /** ACC-9: an IMAP/SMTP password account (re-auth = enter the password again). */
  password?: boolean;
  /** The account's short name: the sidebar's attention slot says whose sign-in it is. */
  name?: string;
}) {
  const waiting = state?.phase === "waiting" || state?.phase === "password";
  return (
    <div className="sb-acc-alert" role="alert">
      <span className="sb-acc-alert-text">
        {state?.phase === "password"
          ? "Enter the password…"
          : waiting
            ? "Finish signing in in your browser…"
            : name
              ? password
                ? `${name}: the server refused the password`
                : `${name} needs sign-in`
              : password
                ? "Sync is paused: the server refused the password."
                : "Sync is paused until you sign in again."}
      </span>
      {waiting ? (
        <button className="sb-acc-alert-btn" onClick={onCancel} data-tip={password ? "Close the password prompt" : "Stop waiting for the browser sign-in"}>
          Cancel
        </button>
      ) : (
        <button
          className="sb-acc-alert-btn sb-acc-alert-btn--go"
          onClick={onStart}
          data-tip={password ? `Asks for the password of ${email} and checks it with the server` : `Opens the provider’s sign-in for ${email} in your browser`}
        >
          {password ? "Enter password" : "Sign in again"}
        </button>
      )}
      {state?.phase === "error" && <span className="sb-acc-alert-err">{state.message}</span>}
    </div>
  );
}

export function ReauthAlert({ account, name }: { account: Pick<AccountSummary, "id" | "provider" | "email">; name?: string }) {
  const { state, start, cancel } = useReauthActions(account);
  return <ReauthAlertView email={account.email} state={state} onStart={start} onCancel={cancel} password={account.provider === "imap"} name={name} />;
}
