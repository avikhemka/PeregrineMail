// ACC-9: pure logic of the "Other (IMAP/SMTP)" form: state, local server guesses, validation
// (mirrors src-tauri/src/accounts/imap.rs `validate`), and the command input.
// Autodiscovery is local guessing only (imap.<domain>, smtp.<domain>, standard ports): no
// lookup service and no network request.
import type { ImapAccountInput, ServerSecurity } from "../../lib/api";

export interface ImapForm {
  email: string;
  displayName: string;
  imapHost: string;
  /** Text, as typed. */
  imapPort: string;
  imapSecurity: ServerSecurity;
  /** Empty means "same as the email address". */
  imapUsername: string;
  smtpHost: string;
  smtpPort: string;
  smtpSecurity: ServerSecurity;
  smtpUsername: string;
  password: string;
}

export type ImapField = keyof ImapForm;

export const emptyImapForm: ImapForm = {
  email: "",
  displayName: "",
  imapHost: "",
  imapPort: "993",
  imapSecurity: "ssl",
  imapUsername: "",
  smtpHost: "",
  smtpPort: "587",
  smtpSecurity: "starttls",
  smtpUsername: "",
  password: "",
};

export const securityLabel: Record<ServerSecurity, string> = {
  ssl: "SSL/TLS",
  starttls: "STARTTLS",
  none: "None (unencrypted)",
};

/** The standard port for a protocol and security. */
export function defaultPort(kind: "imap" | "smtp", security: ServerSecurity): number {
  if (kind === "imap") return security === "ssl" ? 993 : 143;
  return security === "ssl" ? 465 : security === "starttls" ? 587 : 25;
}

const STANDARD_PORTS = { imap: ["993", "143"], smtp: ["465", "587", "25"] } as const;

/** Security changed: move the port along when it was still a standard one. */
export function withSecurity(form: ImapForm, kind: "imap" | "smtp", security: ServerSecurity): ImapForm {
  const portKey = kind === "imap" ? "imapPort" : "smtpPort";
  const port = form[portKey].trim();
  const standard = port === "" || (STANDARD_PORTS[kind] as readonly string[]).includes(port);
  return {
    ...form,
    [kind === "imap" ? "imapSecurity" : "smtpSecurity"]: security,
    [portKey]: standard ? String(defaultPort(kind, security)) : form[portKey],
  };
}

export function domainOf(email: string): string | null {
  const at = email.trim().lastIndexOf("@");
  if (at < 1) return null;
  const d = email.trim().slice(at + 1).toLowerCase();
  return /^[a-z0-9.-]+\.[a-z0-9-]+$/.test(d) ? d : null;
}

/** Local guesses for an address: imap.<domain> and smtp.<domain>. Nothing is looked up. */
export function guessHosts(email: string): { imapHost: string; smtpHost: string } | null {
  const d = domainOf(email);
  return d ? { imapHost: `imap.${d}`, smtpHost: `smtp.${d}` } : null;
}

/**
 * The email changed: fill the host fields with the local guesses, unless the user typed a
 * host themselves (`edited`). User names left empty follow the email address.
 */
export function withEmail(form: ImapForm, email: string, edited: ReadonlySet<ImapField>): ImapForm {
  const next = { ...form, email };
  const g = guessHosts(email);
  if (!edited.has("imapHost")) next.imapHost = g?.imapHost ?? "";
  if (!edited.has("smtpHost")) next.smtpHost = g?.smtpHost ?? "";
  return next;
}

export type ImapErrors = Partial<Record<ImapField, string>>;

const EMAIL = /^[^@\s]+@[^@\s]+$/;
const HOST = /^[A-Za-z0-9_](?:[A-Za-z0-9._-]*[A-Za-z0-9_])?$/;
const IPV6 = /^\[[0-9A-Fa-f:.]+\]$/;

export function emailOk(email: string): boolean {
  if (!EMAIL.test(email)) return false;
  const domain = email.slice(email.indexOf("@") + 1);
  return domain.includes(".") && !domain.startsWith(".") && !domain.endsWith(".");
}

export function hostOk(host: string): boolean {
  return host.length > 0 && host.length <= 253 && (HOST.test(host) || IPV6.test(host)) && !host.startsWith("-");
}

function portOf(s: string): number | null {
  const t = s.trim();
  if (!/^\d{1,5}$/.test(t)) return null;
  const n = Number(t);
  return n >= 1 && n <= 65535 ? n : null;
}

/** Blocking problems, keyed by field. Empty object = ready to submit. */
export function validateImapForm(form: ImapForm): ImapErrors {
  const e: ImapErrors = {};
  const email = form.email.trim();
  if (!email) e.email = "Enter the email address.";
  else if (!emailOk(email)) e.email = "That doesn't look like an email address.";
  if (form.displayName.trim().length > 200) e.displayName = "Use a shorter name.";
  for (const [k, what] of [["imapHost", "IMAP"], ["smtpHost", "SMTP"]] as const) {
    const h = form[k].trim();
    if (!h) e[k] = `Enter the ${what} server.`;
    else if (!hostOk(h)) e[k] = "Use a host name such as mail.example.com (no https:// or spaces).";
  }
  for (const k of ["imapPort", "smtpPort"] as const) if (portOf(form[k]) === null) e[k] = "Use a port from 1 to 65535.";
  for (const k of ["imapUsername", "smtpUsername"] as const)
    if (/[\u0000-\u001f\u007f]/.test(form[k])) e[k] = "The user name contains an invalid character.";
  if (!form.password) e.password = "Enter the password.";
  else if (/[\r\n\0]/.test(form.password)) e.password = "The password contains a line break or NUL character.";
  return e;
}

export function imapHasErrors(e: ImapErrors): boolean {
  return Object.keys(e).length > 0;
}

/** The `imap_account_add` input. Empty user names become the email address. */
export function toImapInput(form: ImapForm): ImapAccountInput {
  const email = form.email.trim();
  return {
    email,
    displayName: form.displayName.trim(),
    server: {
      imapHost: form.imapHost.trim().toLowerCase(),
      imapPort: portOf(form.imapPort) ?? 0,
      imapSecurity: form.imapSecurity,
      imapUsername: form.imapUsername.trim() || email,
      smtpHost: form.smtpHost.trim().toLowerCase(),
      smtpPort: portOf(form.smtpPort) ?? 0,
      smtpSecurity: form.smtpSecurity,
      smtpUsername: form.smtpUsername.trim() || email,
    },
    password: form.password,
  };
}

/** Warning (not blocking) for a cleartext connection: the password would cross the network unencrypted. */
export function cleartextWarning(form: ImapForm): string | null {
  const plain = [form.imapSecurity === "none" && "IMAP", form.smtpSecurity === "none" && "SMTP"].filter(Boolean);
  return plain.length ? `${plain.join(" and ")} without encryption sends your password in the clear. Use it only for a server on this Mac or your own network.` : null;
}
