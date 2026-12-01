// ACC-9: the "Other (IMAP/SMTP)" form logic, its submit through the browser mock, and the
// password re-auth. Rendered on the server (no DOM), like the other onboarding tests.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import {
  cleartextWarning,
  defaultPort,
  emptyImapForm,
  guessHosts,
  hostOk,
  imapHasErrors,
  toImapInput,
  validateImapForm,
  withEmail,
  withSecurity,
  type ImapField,
  type ImapForm,
} from "./imap";
import { mockBackend } from "../../lib/mock";
import { providerLabel, type AccountSummary, type ImapAccountInput } from "../../lib/api";
import { _resetReauth, cancelReauth, reauthState, startReauth, submitReauthPassword, type ReauthDeps } from "../accounts/reauth";
import { PasswordPromptView } from "../accounts/PasswordPrompt";
import { AddAccount, ImapSetup } from "./Onboarding";
import { providerName } from "./logic";

const filled = (over: Partial<ImapForm> = {}): ImapForm => ({
  ...withEmail(emptyImapForm, "owner@example.org", new Set()),
  password: "pw",
  ...over,
});

describe("ACC-9 form logic", () => {
  it("guesses imap./smtp.<domain> locally and stops once a host is typed", () => {
    expect(guessHosts("Owner@Example.ORG")).toEqual({ imapHost: "imap.example.org", smtpHost: "smtp.example.org" });
    expect(guessHosts("owner")).toBeNull();
    expect(guessHosts("owner@localhost")).toBeNull();
    const edited = new Set<ImapField>();
    let f = withEmail(emptyImapForm, "a@one.test", edited);
    expect([f.imapHost, f.smtpHost]).toEqual(["imap.one.test", "smtp.one.test"]);
    edited.add("imapHost");
    f = withEmail({ ...f, imapHost: "mail.custom.test" }, "a@two.test", edited);
    expect([f.imapHost, f.smtpHost]).toEqual(["mail.custom.test", "smtp.two.test"]);
    // Defaults are the standard ports.
    expect([emptyImapForm.imapPort, emptyImapForm.imapSecurity, emptyImapForm.smtpPort, emptyImapForm.smtpSecurity]).toEqual(["993", "ssl", "587", "starttls"]);
  });

  it("moves a standard port along with the security, but keeps a custom one", () => {
    expect(withSecurity(emptyImapForm, "imap", "starttls").imapPort).toBe("143");
    expect(withSecurity(emptyImapForm, "smtp", "ssl").smtpPort).toBe("465");
    expect(withSecurity(emptyImapForm, "smtp", "none").smtpPort).toBe("25");
    expect(withSecurity({ ...emptyImapForm, imapPort: "1143" }, "imap", "starttls").imapPort).toBe("1143");
    expect(defaultPort("imap", "none")).toBe(143);
  });

  it("validates every field like the Rust side", () => {
    expect(validateImapForm(filled())).toEqual({});
    const e = validateImapForm({ ...emptyImapForm, imapHost: "https://mail.x", smtpHost: "smtp x", imapPort: "0", smtpPort: "70000" });
    expect(Object.keys(e).sort()).toEqual(["email", "imapHost", "imapPort", "password", "smtpHost", "smtpPort"]);
    expect(imapHasErrors(e)).toBe(true);
    expect(validateImapForm(filled({ email: "a@b" })).email).toMatch(/email address/);
    expect(validateImapForm(filled({ password: "a\nb" })).password).toMatch(/line break/);
    expect(hostOk("127.0.0.1") && hostOk("[::1]") && hostOk("localhost")).toBe(true);
    expect(hostOk("-x.test") || hostOk("x.test.") || hostOk("")).toBe(false);
  });

  it("builds the command input: trimmed, lower-case hosts, user names default to the address", () => {
    const i = toImapInput(filled({ email: " owner@example.org ", imapHost: " IMAP.Example.org ", smtpUsername: " smtp-user ", password: " p w " }));
    expect(i).toEqual({
      email: "owner@example.org",
      displayName: "",
      server: {
        imapHost: "imap.example.org",
        imapPort: 993,
        imapSecurity: "ssl",
        imapUsername: "owner@example.org",
        smtpHost: "smtp.example.org",
        smtpPort: 587,
        smtpSecurity: "starttls",
        smtpUsername: "smtp-user",
      },
      password: " p w ",
    } satisfies ImapAccountInput);
  });

  it("warns about cleartext", () => {
    expect(cleartextWarning(filled())).toBeNull();
    expect(cleartextWarning(filled({ smtpSecurity: "none" }))).toMatch(/^SMTP without encryption/);
  });
});

describe("ACC-9 UI", () => {
  it("offers Other (IMAP/SMTP) next to the OAuth providers", () => {
    const html = renderToStaticMarkup(<AddAccount accounts={[]} />);
    expect(html).toContain("Google Workspace");
    expect(html).toContain("Other (IMAP/SMTP)");
    expect(providerName.imap).toBe("Other (IMAP/SMTP)");
    expect(providerLabel("imap")).toBe("IMAP/SMTP");
  });

  it("renders the form with every field", () => {
    const html = renderToStaticMarkup(<ImapSetup onAdded={() => {}} onBack={() => {}} />);
    for (const t of ["Email address", "Your name", "Password", "Incoming (IMAP)", "Outgoing (SMTP)", "User name", "SSL/TLS", "STARTTLS", "Add account"])
      expect(html).toContain(t);
    expect(html).toContain('type="password"');
    expect(html).toContain('value="993"');
    expect(html).toContain('value="587"');
  });
});

describe("ACC-9 submit (browser mock)", () => {
  const add = (input: ImapAccountInput) => mockBackend.invoke<AccountSummary>("imap_account_add", { input });

  it("adds a password account after the server check", async () => {
    const a = await add(toImapInput(filled({ displayName: "Owner" })));
    expect(a.provider).toBe("imap");
    expect(a.email).toBe("owner@example.org");
    const list = await mockBackend.invoke<AccountSummary[]>("accounts_list");
    expect(list.some((x) => x.id === a.id && x.provider === "imap")).toBe(true);
    const mbs = await mockBackend.invoke<{ accountId: string; kind: string; role: string | null }[]>("mailboxes_list");
    const mine = mbs.filter((m) => m.accountId === a.id);
    expect(mine.every((m) => m.kind === "folder")).toBe(true);
    expect(mine.map((m) => m.role)).toEqual(expect.arrayContaining(["inbox", "sent", "trash", "archive"]));
  });

  it("reports server-check failures against a field", async () => {
    await expect(add(toImapInput(filled({ password: "wrong" })))).rejects.toMatchObject({ code: "imap-test-failed", field: "password" });
    await expect(add(toImapInput(filled({ imapHost: "bad.example.org" })))).rejects.toMatchObject({ field: "imapHost" });
    await expect(add(toImapInput(filled({ password: "" })))).rejects.toMatchObject({ code: "invalid", field: "password" });
  });

  it("refuses a mailbox that is already signed in (one account per mailbox)", async () => {
    const list = await mockBackend.invoke<AccountSummary[]>("accounts_list");
    const signedIn = list.find((x) => x.provider !== "imap")!;
    await expect(add(toImapInput(filled({ email: signedIn.email.toUpperCase() })))).rejects.toMatchObject({ code: "invalid", field: "email" });
  });
});

describe("ACC-9 password re-auth", () => {
  beforeEach(() => _resetReauth());
  const deps = (update: ReauthDeps["updatePassword"]) => {
    const d = { signIn: vi.fn(), cancel: vi.fn(async () => {}), updatePassword: vi.fn(update), reload: vi.fn(), done: vi.fn() };
    return d;
  };
  const acct = { id: "acc-i", provider: "imap" as const };

  it("asks for the password instead of opening a browser, keeps the prompt on a refusal, stores on success", async () => {
    const d = deps(async (_id, pw) => {
      if (pw === "wrong") throw { code: "imap-test-failed", message: "refused" };
      return { id: "acc-i", provider: "imap", email: "o@x.test", displayName: "", color: "account-3", state: "starting", detail: null };
    });
    const p = startReauth(acct, d);
    expect(d.signIn).not.toHaveBeenCalled();
    expect(reauthState()).toEqual({ accountId: "acc-i", phase: "password", checking: false });
    expect(await submitReauthPassword("wrong")).toBe(false);
    expect(reauthState()).toEqual({ accountId: "acc-i", phase: "password", checking: false, error: "refused" });
    expect(await submitReauthPassword("right")).toBe(true);
    expect(d.updatePassword).toHaveBeenLastCalledWith("acc-i", "right");
    expect(await p).toBe(true);
    expect(reauthState()).toBeNull();
    expect(d.done).toHaveBeenCalledTimes(1);
  });

  it("cancel closes the prompt and resolves false", async () => {
    const d = deps(async () => {
      throw new Error("not called");
    });
    const p = startReauth(acct, d);
    await cancelReauth(d);
    expect(await p).toBe(false);
    expect(reauthState()).toBeNull();
    expect(d.cancel).not.toHaveBeenCalled();
  });

  it("the prompt shows the account, the error and the checking state", () => {
    const html = renderToStaticMarkup(<PasswordPromptView email="o@x.test" checking error="refused" onSubmit={() => {}} onCancel={() => {}} />);
    expect(html).toContain("Password for o@x.test");
    expect(html).toContain("refused");
    expect(html).toContain("Checking with the server");
  });

  it("the mock re-auth refuses a wrong password and accepts a new one", async () => {
    const a = await mockBackend.invoke<AccountSummary>("imap_account_add", { input: toImapInput(filled({ email: "re@example.org" })) });
    await expect(mockBackend.invoke("imap_password_update", { accountId: a.id, password: "wrong" })).rejects.toMatchObject({ field: "password" });
    await expect(mockBackend.invoke("imap_password_update", { accountId: a.id, password: "new" })).resolves.toMatchObject({ id: a.id });
  });
});
