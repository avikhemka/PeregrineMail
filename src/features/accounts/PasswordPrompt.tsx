// ACC-9: re-auth of an IMAP/SMTP password account. Shown while the shared re-auth state is in
// phase "password" (started from the sidebar alert, the title-bar warning, the palette or
// Settings › Accounts). The server checks the password before it replaces the stored one.

import { useEffect, useRef, useState, type FormEvent } from "react";
import type { AccountSummary } from "../../lib/api";
import { isImeKey } from "../../lib/keys";
import { cancelReauth, submitReauthPassword, useReauthAny } from "./reauth";
import "./accounts.css";

const noCancel = { cancel: async () => {} };

export function PasswordPromptView({
  email,
  checking,
  error,
  onSubmit,
  onCancel,
}: {
  email: string;
  checking: boolean;
  error?: string;
  onSubmit: (password: string) => void;
  onCancel: () => void;
}) {
  const [pw, setPw] = useState("");
  const input = useRef<HTMLInputElement>(null);
  // The field is read-only while the server checks (not disabled: a disabled field drops focus
  // to the page, and keys typed while waiting would reach the list behind the scrim); after a
  // refusal, back to it, selected.
  useEffect(() => {
    if (!checking) input.current?.select();
  }, [checking]);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (pw && !checking) onSubmit(pw);
  };
  return (
    <div className="modal-scrim pw-scrim" onMouseDown={(e) => e.target === e.currentTarget && !checking && onCancel()}>
      <form
        className="modal pw-modal"
        role="dialog"
        aria-label={`Password for ${email}`}
        aria-busy={checking}
        onSubmit={submit}
        // Keys typed in the dialog are its own; none reaches the app's shortcuts. Esc cancels
        // (not while the server checks; an IME's Esc only cancels its candidate).
        onKeyDown={(e) => {
          e.stopPropagation();
          // A held ↵ submits once: its repeats never send the same refused password again
          // (several failed logins in a row can lock the account on some servers).
          if (e.key === "Enter" && e.repeat) return e.preventDefault();
          if (e.key !== "Escape" || isImeKey(e.nativeEvent)) return;
          e.preventDefault();
          if (!checking) onCancel();
        }}
      >
        <div className="modal-head">
          <h2>Password for {email}</h2>
        </div>
        <p className="pw-help">The server refused the stored password. Enter the current one; it is checked with the server, then kept in the macOS Keychain.</p>
        <input
          ref={input}
          className="pw-input selectable"
          type="password"
          value={pw}
          autoFocus
          readOnly={checking}
          aria-label="Password"
          aria-invalid={!!error}
          onChange={(e) => setPw(e.target.value)}
        />
        {error && (
          <p className="pw-error" role="alert">
            {error}
          </p>
        )}
        <div className="pw-actions">
          {checking && <span className="pw-help" role="status">Checking with the server…</span>}
          <button type="button" className="pw-btn" onClick={onCancel} disabled={checking}>
            Cancel <kbd>Esc</kbd>
          </button>
          <button type="submit" className="pw-btn pw-btn--go" disabled={checking || !pw}>
            Save password <kbd>↵</kbd>
          </button>
        </div>
      </form>
    </div>
  );
}

export function PasswordPrompt({ accounts }: { accounts: readonly Pick<AccountSummary, "id" | "email">[] }) {
  const s = useReauthAny();
  const open = s?.phase === "password";
  if (!open) return null;
  const email = accounts.find((a) => a.id === s.accountId)?.email ?? s.accountId;
  return (
    <PasswordPromptView
      key={s.accountId}
      email={email}
      checking={s.checking}
      error={s.error}
      onSubmit={(pw) => void submitReauthPassword(pw)}
      onCancel={() => void cancelReauth(noCancel)}
    />
  );
}
