// M6 settings bridge (src-tauri/src/settings/commands.rs; docs/m1-design.md "M6 Settings").

import { inTauri, type Identity } from "../../lib/api";
import type { SettingKey, SettingsSnapshot, SettingsValues } from "./schema";

async function backend() {
  if (inTauri) {
    const core = await import("@tauri-apps/api/core");
    return { invoke: <T,>(cmd: string, args?: Record<string, unknown>) => core.invoke<T>(cmd, args) };
  }
  return (await import("../../lib/mock")).mockBackend;
}

const call = async <T,>(cmd: string, args?: Record<string, unknown>) => (await backend()).invoke<T>(cmd, args);

export interface FromRule {
  domain: string;
  identityId: string;
}

export interface IdentityInput {
  /** Absent = add an alias to `accountId`. */
  id?: string;
  accountId: string;
  email?: string;
  name: string;
  signatureHtml: string;
}

export const settingsApi = {
  getAll: () => call<SettingsSnapshot>("settings_get_all"),
  /** Validated per key; resolves to the stored (normalised) value. Rejects `{code: "invalid", message}`. */
  set: <K extends SettingKey>(key: K, value: SettingsValues[K]) => call<SettingsValues[K]>("settings_set", { key, value }),
  revealFile: () => call<void>("settings_reveal_file"),
  identitySave: (identity: IdentityInput) => call<Identity>("identity_save", { identity }),
  identityDelete: (id: string) => call<void>("identity_delete", { id }),
  identitySetDefault: (id: string) => call<void>("identity_set_default", { id }),
  fromRulesList: () => call<FromRule[]>("from_rules_list"),
  fromRuleSet: (domain: string, identityId: string) => call<FromRule>("from_rule_set", { domain, identityId }),
  fromRuleRemove: (domain: string) => call<boolean>("from_rule_remove", { domain }),
};

export function errorText(e: unknown): string {
  if (e && typeof e === "object" && "message" in e) return String((e as { message: unknown }).message);
  return String(e);
}
