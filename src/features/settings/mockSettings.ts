// Browser mock for the M6 settings commands (installed from src/lib/mock.ts):
// settings_get_all / settings_set (same validation as the Rust registry, via schema.ts),
// settings_reveal_file, identity_save / identity_delete / identity_set_default,
// from_rules_list / from_rule_set / from_rule_remove. Values persist in localStorage
// (`pg.mock.settings`) so a reload keeps them. The compose mock reads identities and
// From rules through `settingsMock`, so edits show up in the composer.
//
// Knobs: ?settingswarn=1 pretends settings.json had invalid entries at launch.

import { DEFAULTS, normalizeAddress, normalizeDomain, validateSetting, type SettingKey, type SettingsValues } from "./schema";

export interface MockIdent {
  id: string;
  accountId: string;
  email: string;
  name: string;
  signatureHtml: string;
  isDefault: boolean;
  accountDefault: boolean;
}

interface Persisted {
  values: Partial<SettingsValues>;
  edits: Record<string, { name: string; signatureHtml: string }>;
  aliases: MockIdent[];
  deleted: string[];
  rules: Record<string, string> | null; // domain → identity email
}

const KEY = "pg.mock.settings";

function load(): Persisted {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) return { values: {}, edits: {}, aliases: [], deleted: [], rules: null, ...JSON.parse(raw) };
  } catch {
    /* ignore */
  }
  return { values: {}, edits: {}, aliases: [], deleted: [], rules: null };
}

const p: Persisted = load();
const save = () => {
  try {
    localStorage.setItem(KEY, JSON.stringify(p));
  } catch {
    /* ignore */
  }
};

let baseIdentities: () => MockIdent[] = () => [];
let seedRules: Record<string, string> = {};

const rules = () => p.rules ?? seedRules;

/** What compose's mock uses. */
export const settingsMock = {
  setIdentitySource(f: () => MockIdent[]) {
    baseIdentities = f;
  },
  seedRules(r: Record<string, string>) {
    seedRules = r;
  },
  value<K extends SettingKey>(k: K): SettingsValues[K] {
    return (p.values[k] ?? DEFAULTS[k]) as SettingsValues[K];
  },
  /** Base identities with edits, aliases, deletions and the default applied; default first. */
  identities(base: MockIdent[]): MockIdent[] {
    const all = [...base, ...p.aliases]
      .filter((i) => !p.deleted.includes(i.id))
      .map((i) => ({ ...i, ...(p.edits[i.id] ?? {}) }));
    const def = p.values["compose.defaultIdentityId"];
    if (def && all.some((i) => i.id === def)) {
      for (const i of all) i.isDefault = i.id === def;
      all.sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
    }
    return all;
  },
  /** CMP-4 rule identity email for a recipient domain (subdomains match). */
  ruleEmail(domain: string): string | null {
    const r = rules();
    let d = domain.toLowerCase();
    for (;;) {
      if (r[d]) return r[d];
      const i = d.indexOf(".");
      if (i < 0 || d.indexOf(".", i + 1) < 0) return null;
      d = d.slice(i + 1);
    }
  },
};

type Register = (cmd: string, h: (args: Record<string, unknown>) => unknown) => void;

const invalid = (message: string) => ({ code: "invalid", message });
const notFound = (message: string) => ({ code: "not-found", message });

export function installSettingsMock(d: { register: Register; latency: (lo: number, hi: number) => Promise<void>; accountEmails: () => string[]; params: URLSearchParams }): void {
  // The compose mock hands in its list with the overlay already applied.
  const idents = () => baseIdentities();
  const warnings =
    d.params.get("settingswarn") === "1"
      ? ["undoSendSeconds must be between 0 and 30 seconds; kept the current value", "unknown setting “reading.fancyImages” ignored"]
      : [];

  d.register("settings_get_all", async () => {
    await d.latency(1, 4);
    const values: Record<string, unknown> = {};
    for (const k of Object.keys(DEFAULTS) as SettingKey[]) values[k] = settingsMock.value(k);
    return { values, defaults: { ...DEFAULTS }, path: "~/Library/Application Support/Peregrine/settings.json", warnings };
  });
  d.register("settings_set", async ({ key, value }) => {
    await d.latency(1, 6);
    const k = String(key) as SettingKey;
    if (!(k in DEFAULTS)) throw invalid(`Unknown setting “${k}”`);
    const c = validateSetting(k, value);
    if (!c.ok) throw invalid(`${k} ${c.reason}`);
    if (k === "compose.defaultIdentityId" && c.value && !idents().some((i) => i.id === c.value)) throw notFound(`No identity ${c.value}`);
    if (c.value === null) delete p.values[k];
    else (p.values as Record<string, unknown>)[k] = c.value;
    save();
    return c.value;
  });
  d.register("settings_reveal_file", async () => {});

  d.register("identity_save", async ({ identity }) => {
    await d.latency(2, 8);
    const inp = identity as { id?: string; accountId: string; email?: string; name: string; signatureHtml: string };
    if (inp.name.length > 200) throw invalid("Name is too long");
    if (inp.id) {
      const cur = idents().find((i) => i.id === inp.id);
      if (!cur) throw notFound(`No identity ${inp.id}`);
      const alias = p.aliases.find((a) => a.id === inp.id);
      if (alias) Object.assign(alias, { name: inp.name.trim(), signatureHtml: inp.signatureHtml });
      else p.edits[inp.id] = { name: inp.name.trim(), signatureHtml: inp.signatureHtml };
      save();
      return idents().find((i) => i.id === inp.id);
    }
    const email = normalizeAddress(inp.email ?? "");
    if (!email) throw invalid(`“${inp.email ?? ""}” is not an email address`);
    const acc = idents().filter((i) => i.accountId === inp.accountId);
    if (!acc.length) throw notFound(`No account ${inp.accountId}`);
    if (acc.some((i) => i.email.toLowerCase() === email)) throw invalid(`${email} is already an identity of this account`);
    const id = `id-alias-${Date.now().toString(36)}`;
    p.aliases.push({ id, accountId: inp.accountId, email, name: inp.name.trim(), signatureHtml: inp.signatureHtml, isDefault: false, accountDefault: false });
    save();
    return idents().find((i) => i.id === id);
  });
  d.register("identity_delete", async ({ id }) => {
    await d.latency(2, 6);
    const cur = idents().find((i) => i.id === id);
    if (!cur) throw notFound(`No identity ${String(id)}`);
    if (d.accountEmails().some((e) => e.toLowerCase() === cur.email.toLowerCase()))
      throw invalid("An account's own address can't be removed; remove the account instead");
    p.aliases = p.aliases.filter((a) => a.id !== id);
    p.deleted.push(String(id));
    if (p.values["compose.defaultIdentityId"] === id) delete p.values["compose.defaultIdentityId"];
    if (p.rules) for (const [dom, em] of Object.entries(p.rules)) if (em === cur.email) delete p.rules[dom];
    save();
  });
  d.register("identity_set_default", async ({ id }) => {
    await d.latency(1, 4);
    if (!idents().some((i) => i.id === id)) throw notFound(`No identity ${String(id)}`);
    p.values["compose.defaultIdentityId"] = String(id);
    save();
  });

  const ruleViews = () =>
    Object.entries(rules())
      .map(([domain, email]) => ({ domain, identityId: idents().find((i) => i.email.toLowerCase() === email.toLowerCase())?.id ?? "" }))
      .filter((r) => r.identityId)
      .sort((a, b) => a.domain.localeCompare(b.domain));
  d.register("from_rules_list", async () => {
    await d.latency(1, 4);
    return ruleViews();
  });
  d.register("from_rule_set", async ({ domain, identityId }) => {
    await d.latency(1, 5);
    const dom = normalizeDomain(String(domain));
    if (!dom) throw invalid(`“${String(domain)}” is not a domain`);
    const ident = idents().find((i) => i.id === identityId);
    if (!ident) throw notFound(`No identity ${String(identityId)}`);
    p.rules = { ...rules(), [dom]: ident.email };
    save();
    return { domain: dom, identityId: ident.id };
  });
  d.register("from_rule_remove", async ({ domain }) => {
    await d.latency(1, 4);
    const dom = normalizeDomain(String(domain)) ?? String(domain);
    const r = { ...rules() };
    const had = dom in r;
    delete r[dom];
    p.rules = r;
    save();
    return had;
  });

  const w = typeof window === "undefined" ? undefined : (window as unknown as { __peregrineMock?: Record<string, unknown> }).__peregrineMock;
  if (w)
    w.resetSettings = () => {
      localStorage.removeItem(KEY);
      location.reload();
    };
}
