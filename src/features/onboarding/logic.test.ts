import { describe, expect, it } from "vitest";
import type { AccountSummary } from "../../lib/api";
import {
  emptyForm,
  errorMessage,
  formFromConfig,
  hasErrors,
  providerConfigured,
  stateTone,
  toConfigInput,
  upsertAccount,
  validateForm,
} from "./logic";

const GID = "123-abc.apps.googleusercontent.com";
const MID = "0b1c2d3e-1111-2222-3333-444455556666";

describe("validateForm", () => {
  it("requires at least one provider", () => {
    const v = validateForm(emptyForm, false);
    expect(v.errors.form).toBeTruthy();
    expect(hasErrors(v)).toBe(true);
  });

  it("google needs a secret unless one is saved", () => {
    const f = { ...emptyForm, googleClientId: GID };
    expect(validateForm(f, false).errors.googleClientSecret).toBeTruthy();
    const saved = validateForm(f, true);
    expect(hasErrors(saved)).toBe(false);
    expect(saved.googleReady).toBe(true);
    expect(validateForm({ ...f, googleClientSecret: "s" }, false).googleReady).toBe(true);
  });

  it("warns, but does not block, on unusual ids", () => {
    const v = validateForm({ ...emptyForm, googleClientId: "abc", googleClientSecret: "s", microsoftClientId: "x" }, false);
    expect(v.warnings.googleClientId).toBeTruthy();
    expect(v.warnings.microsoftClientId).toBeTruthy();
    expect(hasErrors(v)).toBe(false);
  });

  it("microsoft alone is enough; tenant is validated", () => {
    const ok = validateForm({ ...emptyForm, microsoftClientId: MID, microsoftTenant: "contoso.onmicrosoft.com" }, false);
    expect(hasErrors(ok)).toBe(false);
    expect(ok.microsoftReady).toBe(true);
    expect(ok.googleReady).toBe(false);
    const bad = validateForm({ ...emptyForm, microsoftClientId: MID, microsoftTenant: "evil.com/x" }, false);
    expect(bad.errors.microsoftTenant).toBeTruthy();
    expect(validateForm({ ...emptyForm, microsoftTenant: "t" }, false).errors.microsoftClientId).toBeTruthy();
  });

  it("rejects ids with spaces", () => {
    expect(validateForm({ ...emptyForm, googleClientId: "a b", googleClientSecret: "s" }, false).errors.googleClientId).toBeTruthy();
  });
});

describe("toConfigInput", () => {
  it("trims, and only sends the secret when typed", () => {
    expect(toConfigInput({ ...emptyForm, googleClientId: ` ${GID} `, microsoftTenant: " t " })).toEqual({
      googleClientId: GID,
      microsoftClientId: "",
      microsoftTenant: "t",
    });
    expect(toConfigInput({ ...emptyForm, googleClientSecret: " s " }).googleClientSecret).toBe("s");
  });

  it("round-trips from config without the secret", () => {
    const f = formFromConfig({ googleClientId: GID, googleSecretSet: true, microsoftClientId: null, microsoftTenant: null });
    expect(f).toEqual({ ...emptyForm, googleClientId: GID });
  });
});

describe("helpers", () => {
  it("providerConfigured", () => {
    const cfg = { googleClientId: GID, googleSecretSet: false, microsoftClientId: MID, microsoftTenant: null };
    expect(providerConfigured(cfg, "google")).toBe(false);
    expect(providerConfigured({ ...cfg, googleSecretSet: true }, "google")).toBe(true);
    expect(providerConfigured(cfg, "microsoft")).toBe(true);
    expect(providerConfigured(null, "microsoft")).toBe(false);
  });

  it("errorMessage handles CmdError, Error and strings", () => {
    expect(errorMessage({ code: "x", message: "m" })).toBe("m");
    expect(errorMessage(new Error("e"))).toBe("e");
    expect(errorMessage("s")).toBe("s");
  });

  it("upsertAccount replaces by id and keeps order", () => {
    const a = { id: "a", state: "starting" } as AccountSummary;
    const b = { id: "b", state: "starting" } as AccountSummary;
    const list = upsertAccount(upsertAccount([], a), b);
    const next = upsertAccount(list, { ...a, state: "idle" });
    expect(next.map((x) => x.id)).toEqual(["a", "b"]);
    expect(next[0].state).toBe("idle");
  });

  it("stateTone", () => {
    expect(stateTone("idle")).toBe("ok");
    expect(stateTone("needs-auth")).toBe("danger");
  });
});
