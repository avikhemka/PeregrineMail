// Pure onboarding logic (no React, no backend): form state, validation, error text.
import type { AccountSummary, CmdError, OAuthConfig, OAuthConfigInput, Provider, SyncState } from "../../lib/api";

export interface ClientForm {
  googleClientId: string;
  /** Typed secret; empty means "keep the one in the Keychain" when one is set. */
  googleClientSecret: string;
  microsoftClientId: string;
  microsoftTenant: string;
}

/** SETUP-10: where the one-time setup steps live (README "Setup", PRD §10). */
export const SETUP_DOC = "README.md";
export const SETUP_DETAIL_DOC = "docs/m0-runbook.md";
export const SETUP_STEP = { google: 1, microsoft: 2 } as const;
/** The PRD §10 caveat, shown next to the Google fields. */
export const GOOGLE_TESTING_CAVEAT =
  "Workspace: set the audience to Internal. A personal Gmail (External) app left in Testing mode has its sign-in expire after 7 days.";

export const emptyForm: ClientForm = {
  googleClientId: "",
  googleClientSecret: "",
  microsoftClientId: "",
  microsoftTenant: "",
};

export function formFromConfig(cfg: OAuthConfig | null): ClientForm {
  return {
    googleClientId: cfg?.googleClientId ?? "",
    googleClientSecret: "",
    microsoftClientId: cfg?.microsoftClientId ?? "",
    microsoftTenant: cfg?.microsoftTenant ?? "",
  };
}

export interface Validation {
  /** Blocking problems, keyed by field. */
  errors: Partial<Record<keyof ClientForm | "form", string>>;
  /** Non-blocking hints, keyed by field. */
  warnings: Partial<Record<keyof ClientForm, string>>;
  googleReady: boolean;
  microsoftReady: boolean;
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TENANT = /^[A-Za-z0-9-][A-Za-z0-9.-]*$/;

export function validateForm(form: ClientForm, secretSaved: boolean): Validation {
  const errors: Validation["errors"] = {};
  const warnings: Validation["warnings"] = {};
  const gId = form.googleClientId.trim();
  const gSecret = form.googleClientSecret.trim();
  const mId = form.microsoftClientId.trim();
  const tenant = form.microsoftTenant.trim();

  if (/\s/.test(gId)) errors.googleClientId = "Client ID cannot contain spaces.";
  else if (gId && !gId.endsWith(".apps.googleusercontent.com"))
    warnings.googleClientId = "Google client IDs normally end in .apps.googleusercontent.com.";
  if (gId && !gSecret && !secretSaved) errors.googleClientSecret = "Enter the Desktop client's secret.";
  if (!gId && gSecret) errors.googleClientId = "Enter the client ID that goes with this secret.";

  if (/\s/.test(mId)) errors.microsoftClientId = "Client ID cannot contain spaces.";
  else if (mId && !GUID.test(mId))
    warnings.microsoftClientId = "Entra application IDs normally look like 00000000-0000-0000-0000-000000000000.";
  if (tenant && (!TENANT.test(tenant) || tenant.length > 255))
    errors.microsoftTenant = "Use the Directory (tenant) ID, a domain such as contoso.onmicrosoft.com, or leave empty.";
  if (!mId && tenant) errors.microsoftClientId = "Enter the application ID for this tenant.";

  const googleReady = !!gId && (!!gSecret || secretSaved) && !errors.googleClientId && !errors.googleClientSecret;
  const microsoftReady = !!mId && !errors.microsoftClientId && !errors.microsoftTenant;
  if (!googleReady && !microsoftReady && Object.keys(errors).length === 0)
    errors.form = "Set up at least one provider to continue.";
  return { errors, warnings, googleReady, microsoftReady };
}

export function hasErrors(v: Validation): boolean {
  return Object.keys(v.errors).length > 0;
}

/** What to send to oauth_config_set. The secret is only sent when typed. Empty strings clear. */
export function toConfigInput(form: ClientForm): OAuthConfigInput {
  const input: OAuthConfigInput = {
    googleClientId: form.googleClientId.trim(),
    microsoftClientId: form.microsoftClientId.trim(),
    microsoftTenant: form.microsoftTenant.trim(),
  };
  const secret = form.googleClientSecret.trim();
  if (secret) input.googleClientSecret = secret;
  return input;
}

export function providerConfigured(cfg: OAuthConfig | null, p: Provider): boolean {
  if (!cfg) return false;
  if (p === "imap") return true; // ACC-9: a password, no OAuth client
  return p === "google" ? !!cfg.googleClientId && cfg.googleSecretSet : !!cfg.microsoftClientId;
}

export const providerName: Record<Provider, string> = {
  google: "Google Workspace",
  microsoft: "Microsoft 365",
  imap: "Other (IMAP/SMTP)",
};

export function isCmdError(e: unknown): e is CmdError {
  return typeof e === "object" && e !== null && "code" in e && "message" in e;
}

export function errorCode(e: unknown): string {
  return isCmdError(e) ? e.code : "internal";
}

export function errorMessage(e: unknown): string {
  if (isCmdError(e)) return e.message;
  if (e instanceof Error) return e.message;
  if (typeof e === "string") return e;
  return "Something went wrong.";
}

export const stateLabel: Record<SyncState, string> = {
  starting: "Starting",
  syncing: "Syncing",
  idle: "Up to date",
  offline: "Offline",
  "needs-auth": "Needs sign-in",
  error: "Error",
  stopped: "Not running",
};

export type StateTone = "ok" | "busy" | "warn" | "danger" | "muted";

export function stateTone(s: SyncState): StateTone {
  switch (s) {
    case "idle":
      return "ok";
    case "starting":
    case "syncing":
      return "busy";
    case "offline":
      return "warn";
    case "needs-auth":
    case "error":
      return "danger";
    default:
      return "muted";
  }
}

/** Insert or replace an account (by id), keeping order of first appearance. */
export function upsertAccount(list: AccountSummary[], a: AccountSummary): AccountSummary[] {
  const i = list.findIndex((x) => x.id === a.id);
  if (i < 0) return [...list, a];
  const next = list.slice();
  next[i] = a;
  return next;
}
