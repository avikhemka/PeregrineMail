// First-run onboarding and the reusable "add account" panel. Owner: W2.
// Welcome → OAuth client setup → sign in (Google / Microsoft) → done.
import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { api, inTauri, type AccountSummary, type OAuthConfig, type Provider } from "../../lib/api";
import {
  errorCode,
  errorMessage,
  formFromConfig,
  hasErrors,
  providerConfigured,
  providerName,
  stateLabel,
  stateTone,
  toConfigInput,
  upsertAccount,
  validateForm,
  GOOGLE_TESTING_CAVEAT,
  SETUP_DETAIL_DOC,
  SETUP_DOC,
  SETUP_STEP,
  type ClientForm,
} from "./logic";
import "./onboarding.css";

function SetupRef({ step, section }: { step: number; section: number }) {
  return (
    <>
      Steps: <code>{SETUP_DOC}</code> → Setup, step {step} (details: <code>{SETUP_DETAIL_DOC}</code> §{section}).
    </>
  );
}

function openExternal(url: string) {
  if (inTauri) {
    import("@tauri-apps/plugin-opener").then((m) => m.openUrl(url)).catch(() => {});
  } else {
    window.open(url, "_blank", "noopener,noreferrer");
  }
}

function ExtLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a
      href={href}
      onClick={(e) => {
        e.preventDefault();
        openExternal(href);
      }}
    >
      {children}
    </a>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// OAuth client setup form
// ─────────────────────────────────────────────────────────────────────────────

interface ClientSetupProps {
  config: OAuthConfig | null;
  onSaved: (cfg: OAuthConfig) => void;
  submitLabel?: string;
  onBack?: () => void;
}

function Field(props: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  type?: "text" | "password";
  error?: string;
  warning?: string;
  autoFocus?: boolean;
  hint?: ReactNode;
}) {
  const id = useId();
  const msgId = `${id}-msg`;
  const msg = props.error ?? props.warning;
  return (
    <div className="ob-field">
      <label htmlFor={id}>{props.label}</label>
      <input
        id={id}
        type={props.type ?? "text"}
        value={props.value}
        placeholder={props.placeholder}
        onChange={(e) => props.onChange(e.target.value)}
        autoFocus={props.autoFocus}
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="off"
        spellCheck={false}
        aria-invalid={!!props.error}
        aria-describedby={msg ? msgId : undefined}
        className="selectable"
      />
      {msg ? (
        <div id={msgId} className={props.error ? "ob-msg ob-msg-error" : "ob-msg ob-msg-warn"}>
          {msg}
        </div>
      ) : props.hint ? (
        <div className="ob-msg">{props.hint}</div>
      ) : null}
    </div>
  );
}

export function ClientSetup({ config, onSaved, submitLabel = "Save and continue", onBack }: ClientSetupProps) {
  const [form, setForm] = useState<ClientForm>(() => formFromConfig(config));
  const [touched, setTouched] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const secretSaved = !!config?.googleSecretSet;
  const v = validateForm(form, secretSaved);
  const set = (k: keyof ClientForm) => (val: string) => setForm((f) => ({ ...f, [k]: val }));
  const show = (k: keyof ClientForm) => (touched ? v.errors[k] : undefined);

  useEffect(() => {
    setForm(formFromConfig(config));
  }, [config]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setTouched(true);
    if (hasErrors(v) || saving) return;
    setSaving(true);
    setSaveError(null);
    try {
      await api.oauthConfigSet(toConfigInput(form));
      onSaved(await api.oauthConfigGet());
    } catch (err) {
      setSaveError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="ob-form" onSubmit={submit} noValidate>
      <fieldset className="ob-fieldset">
        <legend>Google Workspace</legend>
        <p className="ob-help">
          A <em>Desktop app</em> OAuth client from <ExtLink href="https://console.cloud.google.com/auth/clients">Google Cloud</ExtLink>.{" "}
          <SetupRef step={SETUP_STEP.google} section={1} />
        </p>
        <p className="ob-help">{GOOGLE_TESTING_CAVEAT}</p>
        <Field
          label="Client ID"
          value={form.googleClientId}
          onChange={set("googleClientId")}
          placeholder="….apps.googleusercontent.com"
          error={show("googleClientId")}
          warning={v.warnings.googleClientId}
          autoFocus
        />
        <Field
          label="Client secret"
          type="password"
          value={form.googleClientSecret}
          onChange={set("googleClientSecret")}
          placeholder={secretSaved ? "Saved in Keychain (type to replace)" : "Stored in the macOS Keychain"}
          error={show("googleClientSecret")}
        />
      </fieldset>

      <fieldset className="ob-fieldset">
        <legend>Microsoft 365</legend>
        <p className="ob-help">
          A public-client app in <ExtLink href="https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade">Entra ID</ExtLink>{" "}
          with redirect <code>http://localhost</code>. <SetupRef step={SETUP_STEP.microsoft} section={2} />
        </p>
        <Field
          label="Application (client) ID"
          value={form.microsoftClientId}
          onChange={set("microsoftClientId")}
          placeholder="00000000-0000-0000-0000-000000000000"
          error={show("microsoftClientId")}
          warning={v.warnings.microsoftClientId}
        />
        <Field
          label="Directory (tenant) ID"
          value={form.microsoftTenant}
          onChange={set("microsoftTenant")}
          placeholder="organizations"
          error={show("microsoftTenant")}
          hint="Required for single-tenant apps. Leave empty for multi-tenant."
        />
      </fieldset>

      {touched && v.errors.form ? <div className="ob-alert" role="alert">{v.errors.form}</div> : null}
      {saveError ? <div className="ob-alert" role="alert">{saveError}</div> : null}

      <div className="ob-actions">
        {onBack ? (
          <button type="button" className="ob-btn" onClick={onBack}>
            Back
          </button>
        ) : null}
        <button type="submit" className="ob-btn ob-btn-primary" disabled={saving}>
          {saving ? "Saving…" : submitLabel} <kbd>↵</kbd>
        </button>
      </div>
    </form>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Add account panel
// ─────────────────────────────────────────────────────────────────────────────

export interface AddAccountProps {
  /** Called after each successful sign-in. */
  onAdded?: (account: AccountSummary) => void;
  /** Called when the user asks to edit the OAuth clients. Without it, the form opens inline. */
  onEditClients?: () => void;
  /** Accounts to show initially (defaults to accounts_list). */
  accounts?: AccountSummary[];
}

type Pending = { provider: Provider; seq: number } | null;

export function AddAccount({ onAdded, onEditClients, accounts: initial }: AddAccountProps) {
  const [config, setConfig] = useState<OAuthConfig | null>(null);
  const [accounts, setAccounts] = useState<AccountSummary[]>(initial ?? []);
  const [pending, setPending] = useState<Pending>(null);
  const [error, setError] = useState<{ provider: Provider; message: string } | null>(null);
  const [editing, setEditing] = useState(false);
  const seq = useRef(0);
  const [progress, setProgress] = useState<Record<string, number>>({});

  useEffect(() => {
    let live = true;
    api.oauthConfigGet().then((c) => live && setConfig(c)).catch((e) => live && setError({ provider: "google", message: errorMessage(e) }));
    if (!initial) api.accountsList().then((a) => live && setAccounts(a)).catch(() => {});
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `accounts` seeds state once
  }, []);

  useEffect(() => {
    let un: (() => void) | undefined;
    let live = true;
    api
      .onAccountState((e) => {
        setProgress((p) => {
          const next = { ...p };
          if (e.progress) next[e.accountId] = e.progress.fraction;
          else delete next[e.accountId];
          return next;
        });
        setAccounts((list) => list.map((a) => (a.id === e.accountId ? { ...a, state: e.state, detail: e.detail } : a)));
      })
      .then((u) => (live ? (un = u) : u()));
    return () => {
      live = false;
      un?.();
    };
  }, []);

  const signIn = useCallback(
    async (provider: Provider) => {
      const mine = ++seq.current;
      setPending({ provider, seq: mine });
      setError(null);
      try {
        const acct = await api.oauthSignIn(provider);
        if (seq.current !== mine) return;
        setAccounts((l) => upsertAccount(l, acct));
        onAdded?.(acct);
      } catch (e) {
        // A newer sign-in superseded this one, or the user cancelled: not an error to show.
        if (seq.current !== mine || errorCode(e) === "oauth-cancelled") return;
        setError({ provider, message: errorMessage(e) });
      } finally {
        if (seq.current === mine) setPending(null);
      }
    },
    [onAdded],
  );

  const cancel = useCallback(() => {
    seq.current++;
    setPending(null);
    api.oauthCancel().catch(() => {});
  }, []);

  useEffect(() => {
    if (!pending) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        cancel();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [pending, cancel]);

  const editClients = () => (onEditClients ? onEditClients() : setEditing(true));
  const firstReady = (["google", "microsoft"] as const).find((p) => providerConfigured(config, p));

  // Keyboard-first: when focus has nowhere to be (initial load, or the focused button was just
  // replaced), put it on the current primary action (Sign in, or Cancel while waiting).
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const active = document.activeElement;
    if (active && active !== document.body && document.contains(active)) return;
    root.current?.querySelector<HTMLElement>("[data-autofocus]")?.focus();
  });

  if (editing) {
    return (
      <div className="ob-panel">
        <ClientSetup
          config={config}
          submitLabel="Save"
          onBack={() => setEditing(false)}
          onSaved={(c) => {
            setConfig(c);
            setEditing(false);
          }}
        />
      </div>
    );
  }

  return (
    <div className="ob-panel" ref={root}>
      <div className="ob-providers">
        {(["google", "microsoft"] as const).map((p) => {
          const configured = providerConfigured(config, p);
          const waiting = pending?.provider === p;
          return (
            <div key={p} className="ob-provider" data-waiting={waiting || undefined}>
              <div className="ob-provider-main">
                <div className="ob-provider-name">{providerName[p]}</div>
                {waiting ? (
                  <div className="ob-provider-status" role="status" aria-live="polite">
                    <span className="ob-spinner" aria-hidden /> Waiting for browser… finish signing in there.
                  </div>
                ) : !configured && config ? (
                  <div className="ob-provider-status">OAuth client not set up.</div>
                ) : null}
              </div>
              {waiting ? (
                <button type="button" className="ob-btn" onClick={cancel} data-autofocus>
                  Cancel <kbd>esc</kbd>
                </button>
              ) : configured ? (
                <button
                  type="button"
                  className="ob-btn ob-btn-primary"
                  onClick={() => signIn(p)}
                  data-autofocus={(!pending && firstReady === p) || undefined}
                >
                  Sign in
                </button>
              ) : (
                <button type="button" className="ob-btn" onClick={editClients} disabled={!config}>
                  Set up
                </button>
              )}
            </div>
          );
        })}
      </div>

      {error ? (
        <div className="ob-alert" role="alert">
          <strong>{providerName[error.provider]} sign-in failed.</strong>
          <div className="ob-alert-body selectable">{error.message}</div>
        </div>
      ) : null}

      {accounts.length > 0 ? (
        <ul className="ob-accounts" aria-label="Added accounts">
          {accounts.map((a) => {
            const frac = progress[a.id];
            return (
              <li key={a.id} className="ob-account">
                <span className="ob-dot" style={{ background: `var(--${a.color || "account-1"})` }} aria-hidden />
                <span className="ob-account-id">
                  <span className="ob-account-email">{a.email}</span>
                  {a.displayName ? <span className="ob-account-name">{a.displayName}</span> : null}
                </span>
                <span className={`ob-state ob-tone-${stateTone(a.state)}`} title={a.detail ?? undefined}>
                  {stateLabel[a.state]}
                  {a.state === "syncing" && frac != null ? ` ${Math.round(frac * 100)}%` : ""}
                </span>
              </li>
            );
          })}
        </ul>
      ) : null}

      {config && (providerConfigured(config, "google") || providerConfigured(config, "microsoft")) ? (
        <button type="button" className="ob-link" onClick={editClients}>
          Edit OAuth clients
        </button>
      ) : null}
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// First-run flow
// ─────────────────────────────────────────────────────────────────────────────

type Step = "welcome" | "clients" | "accounts";

export default function Onboarding({ onDone }: { onDone: () => void }) {
  const [step, setStep] = useState<Step>("welcome");
  const [config, setConfig] = useState<OAuthConfig | null>(null);
  const [added, setAdded] = useState<AccountSummary[]>([]);
  const [existing, setExisting] = useState<AccountSummary[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    api.oauthConfigGet().then(setConfig).catch((e) => setLoadError(errorMessage(e)));
    api.accountsList().then(setExisting).catch(() => setExisting([]));
  }, []);

  const doneBtn = useRef<HTMLButtonElement>(null);

  const anyConfigured = providerConfigured(config, "google") || providerConfigured(config, "microsoft");
  const accountCount = (existing?.length ?? 0) + added.filter((a) => !existing?.some((x) => x.id === a.id)).length;

  // On the accounts step, Enter anywhere outside a control continues (focus may be on <body>
  // after the sign-in button is replaced).
  useEffect(() => {
    if (step !== "accounts") return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Enter" || e.defaultPrevented || accountCount === 0) return;
      const t = e.target as HTMLElement | null;
      if (t && t.closest("button, a, input, textarea, select")) return;
      e.preventDefault();
      onDone();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [step, accountCount, onDone]);

  return (
    <div className="ob-root">
      <main className="ob-card" aria-labelledby="ob-title">
        <ol className="ob-steps" aria-label="Steps">
          {(["welcome", "clients", "accounts"] as const).map((s, i) => (
            <li key={s} aria-current={s === step ? "step" : undefined}>
              {i + 1}. {s === "welcome" ? "Welcome" : s === "clients" ? "OAuth clients" : "Accounts"}
            </li>
          ))}
        </ol>

        {step === "welcome" ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              setStep(anyConfigured ? "accounts" : "clients");
            }}
          >
            <h1 id="ob-title" className="ob-title">Peregrine</h1>
            <p className="ob-lede">
              A fast, keyboard-first client for your Google Workspace and Microsoft 365 mail. Mail syncs to
              this Mac; tokens stay in the Keychain; nothing else leaves the machine.
            </p>
            <p className="ob-lede">
              You will need your own OAuth client for each provider (a few minutes in each admin console), then
              sign in once per mailbox in the browser.
            </p>
            {loadError ? <div className="ob-alert" role="alert">{loadError}</div> : null}
            <div className="ob-actions">
              <button type="submit" className="ob-btn ob-btn-primary" autoFocus>
                Get started <kbd>↵</kbd>
              </button>
            </div>
          </form>
        ) : null}

        {step === "clients" ? (
          <>
            <h1 id="ob-title" className="ob-title">OAuth clients</h1>
            <p className="ob-lede">
              Client IDs are saved in Peregrine's settings; the Google client secret goes to the macOS Keychain.
            </p>
            <ClientSetup
              config={config}
              onBack={() => setStep("welcome")}
              onSaved={(c) => {
                setConfig(c);
                setStep("accounts");
              }}
            />
          </>
        ) : null}

        {step === "accounts" ? (
          <>
            <h1 id="ob-title" className="ob-title">Add your mailboxes</h1>
            <p className="ob-lede">
              Each sign-in opens your browser. Grant every permission asked for; Peregrine needs full mail access to
              sync.
            </p>
            {existing ? (
              <AddAccount
                accounts={existing}
                onEditClients={() => setStep("clients")}
                onAdded={(a) => {
                  setAdded((l) => upsertAccount(l, a));
                  requestAnimationFrame(() => doneBtn.current?.focus());
                }}
              />
            ) : null}
            <form
              className="ob-actions"
              onSubmit={(e) => {
                e.preventDefault();
                if (accountCount > 0) onDone();
              }}
            >
              <button type="button" className="ob-btn" onClick={() => setStep("clients")}>
                Back
              </button>
              <button ref={doneBtn} type="submit" className="ob-btn ob-btn-primary" disabled={accountCount === 0}>
                Open inbox <kbd>↵</kbd>
              </button>
            </form>
          </>
        ) : null}
      </main>
    </div>
  );
}
