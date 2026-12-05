// ACC-5: one-step re-authentication (shared state, wiring to oauthSignIn with the account
// id, wrong-account error, cancel) and the sidebar / title-bar entry points. Rendered on the
// server (no DOM): clicks are driven through the same handlers the buttons call.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { AccountSummary } from "../../lib/api";

const signIn = vi.fn();
const cancel = vi.fn(async () => {});
vi.mock("../../lib/api", async (orig) => ({
  ...(await orig<typeof import("../../lib/api")>()),
  api: {
    oauthSignIn: (...a: unknown[]) => signIn(...a),
    oauthCancel: () => cancel(),
  },
}));
const reload = vi.fn(async () => {});
vi.mock("../../app/data", () => ({ useAppData: () => ({ reloadAccounts: reload }) }));
vi.mock("../../app/toasts", () => ({ showToast: () => 1 }));

const { _resetReauth, cancelReauth, reauthDeps, reauthState, startReauth, summaryAction } = await import("./reauth");
const { ReauthAlertView } = await import("./ReauthAlert");
const { reauthItems } = await import("../palette/items");
const { Sidebar } = await import("../../app/Sidebar");

const acct = (over: Partial<AccountSummary> = {}): AccountSummary => ({
  id: "acc-g",
  provider: "google",
  email: "owner@example.com",
  displayName: "Owner",
  color: "account-1",
  state: "needs-auth",
  detail: null,
  ...over,
});

const deferred = <T,>() => {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

beforeEach(() => {
  _resetReauth();
  signIn.mockReset();
  cancel.mockClear();
  reload.mockClear();
});

describe("ACC-5 re-auth", () => {
  it("signs in again for that account (provider + id) and clears the state", async () => {
    const a = acct();
    signIn.mockResolvedValue({ ...a, state: "starting" });
    const done = vi.fn();
    const p = startReauth(a, reauthDeps(reload, done));
    expect(reauthState()).toEqual({ accountId: "acc-g", phase: "waiting" });
    expect(await p).toBe(true);
    expect(signIn).toHaveBeenCalledWith("google", "acc-g");
    expect(reauthState()).toBeNull();
    expect(reload).toHaveBeenCalledOnce();
    expect(done).toHaveBeenCalledWith(expect.objectContaining({ email: "owner@example.com" }));
  });

  it("a failed list refresh does not turn a good sign-in into a failure", async () => {
    signIn.mockResolvedValue(acct({ state: "starting" }));
    const done = vi.fn();
    const p = startReauth(acct(), reauthDeps(() => Promise.reject(new Error("busy")), done));
    expect(await p).toBe(true);
    expect(done).toHaveBeenCalledOnce();
    expect(reauthState()).toBeNull();
  });

  it("keeps the wrong-account error on that account and shows it", async () => {
    const msg = "Signed in as other@example.com, but this account is owner@example.com. Sign in with owner@example.com instead.";
    signIn.mockRejectedValue({ code: "oauth-wrong-account", message: msg });
    expect(await startReauth(acct(), reauthDeps(reload, () => {}))).toBe(false);
    expect(reauthState()).toEqual({ accountId: "acc-g", phase: "error", code: "oauth-wrong-account", message: msg });
    expect(reload).not.toHaveBeenCalled();
    const html = renderToStaticMarkup(<ReauthAlertView email="owner@example.com" state={reauthState()} onStart={() => {}} onCancel={() => {}} />);
    expect(html).toContain("Signed in as other@example.com");
    expect(html).toContain("Sign in again"); // can retry at once
  });

  it("cancel while waiting: backend cancelled, state cleared, no error", async () => {
    const d = deferred<AccountSummary>();
    signIn.mockReturnValue(d.promise);
    const deps = reauthDeps(reload, () => {});
    const p = startReauth(acct(), deps);
    const waiting = renderToStaticMarkup(<ReauthAlertView email="x" state={reauthState()} onStart={() => {}} onCancel={() => {}} />);
    expect(waiting).toContain("Cancel");
    expect(waiting).not.toContain("Sign in again");
    await cancelReauth(deps);
    expect(cancel).toHaveBeenCalledOnce();
    d.reject({ code: "oauth-cancelled", message: "Sign-in cancelled." });
    expect(await p).toBe(false);
    expect(reauthState()).toBeNull();
  });

  it("a newer sign-in for another account is not clobbered by the old one failing", async () => {
    const first = deferred<AccountSummary>();
    signIn.mockReturnValueOnce(first.promise).mockReturnValueOnce(new Promise(() => {}));
    const deps = reauthDeps(reload, () => {});
    const p1 = startReauth(acct(), deps);
    void startReauth(acct({ id: "acc-m", provider: "microsoft" }), deps);
    first.reject({ code: "oauth-cancelled", message: "superseded" });
    await p1;
    expect(reauthState()).toEqual({ accountId: "acc-m", phase: "waiting" });
  });

  it("the same account started again: the superseded attempt does not clear the new one", async () => {
    const first = deferred<AccountSummary>();
    signIn.mockReturnValueOnce(first.promise).mockReturnValueOnce(new Promise(() => {}));
    const deps = reauthDeps(reload, () => {});
    const p1 = startReauth(acct(), deps);
    void startReauth(acct(), deps);
    first.reject({ code: "oauth-cancelled", message: "superseded" });
    expect(await p1).toBe(false);
    expect(reauthState()).toEqual({ accountId: "acc-g", phase: "waiting" });
  });

  it("the palette lists Sign in again for accounts that need it, and only those", () => {
    const items = reauthItems([acct(), acct({ id: "ok", email: "fine@example.com", state: "idle" })], () => "red");
    expect(items.map((i) => [i.title, i.action])).toEqual([["Sign in again: owner@example.com", { kind: "reauth", accountId: "acc-g" }]]);
    expect(reauthItems([acct({ state: "error" })], () => "")).toEqual([]);
  });

  it("title-bar warning: one needs-auth account → re-auth it; otherwise Settings", () => {
    expect(summaryAction([acct({ state: "idle" })])).toBeNull();
    expect(summaryAction([acct(), acct({ id: "b", state: "idle" })])).toEqual({ kind: "reauth", account: expect.objectContaining({ id: "acc-g" }) });
    expect(summaryAction([acct(), acct({ id: "b" })])).toEqual({ kind: "settings" });
    expect(summaryAction([acct({ state: "error" })])).toEqual({ kind: "settings" });
  });

  it("the sidebar shows the Sign in again button under a needs-auth account only", () => {
    const render = (accounts: AccountSummary[]) =>
      renderToStaticMarkup(
        <Sidebar
          view={{ kind: "role", role: "inbox" }}
          onView={() => {}}
          accounts={accounts.map((a) => ({ ...a, progress: null }))}
          mailboxes={[]}
          onAddAccount={() => {}}
        />,
      );
    const bad = render([acct(), acct({ id: "ok", email: "fine@example.com", state: "idle" })]);
    expect(bad.match(/Sign in again/g)?.length).toBe(1);
    expect(bad).toContain("Opens the provider’s sign-in for owner@example.com");
    expect(render([acct({ state: "idle" })])).not.toContain("Sign in again");
    // In the attention slot above the footer, named by the account's short name (the local part: the domain is shared), whatever is
    // folded (the Accounts fold is closed by default).
    expect(bad).toMatch(/<div class="sb-status"><div class="sb-acc-alert" role="alert"><span class="sb-acc-alert-text">owner needs sign-in/);
  });
});
