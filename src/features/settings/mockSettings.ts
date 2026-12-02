// Browser mock for the M6 settings commands (installed from src/lib/mock.ts):
// settings_get_all / settings_set (same validation as the Rust registry, via schema.ts),
// settings_reveal_file, identity_save / identity_delete / identity_set_default,
// from_rules_list / from_rule_set / from_rule_remove. Values persist in localStorage
// (`pg.mock.settings`) so a reload keeps them. The compose mock reads identities and
// From rules through `settingsMock`, so edits show up in the composer.
//
// Also signatures_import / signatures_import_status (Gmail signature import): the Google
// account's own identity gets a sample "Gmail" signature unless it was edited here (same
// rules as src-tauri/src/gmailsig), with `signatures:import` events.
//
// Knobs: ?settingswarn=1 pretends settings.json had invalid entries at launch.
//        ?gmailsig=disabled|offline|refused makes the Gmail import fail that way.

import { DEFAULTS, normalizeAddress, normalizeDomain, validateSetting, type SettingKey, type SettingsValues } from "./schema";
import type { SignatureImportStatus } from "./signatureImport";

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
  /** Gmail import per account: last imported signature per identity id, outcome. */
  gmail?: Record<string, { lastImportedAt: number | null; error: { code: string; message: string } | null; imported: Record<string, string>; differs: string[]; updated: number }>;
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
  /** Other mocks' writes to a setting (the reading mock's image allow / block lists). */
  set<K extends SettingKey>(k: K, v: SettingsValues[K]) {
    (p.values as Record<string, unknown>)[k] = v;
    save();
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

const GMAIL_ERRORS: Record<string, { code: string; message: string }> = {
  disabled: { code: "gmail-api-disabled", message: "Enable the Gmail API in your Google Cloud project (APIs & Services → Library → Gmail API), then Refresh." },
  offline: { code: "offline", message: "Offline: couldn't reach Gmail. Refresh when you're back online." },
  refused: { code: "token-refused", message: "Google refused this account's sign-in. Re-authenticate it in Settings → Accounts, then Refresh." },
};

export function installSettingsMock(d: {
  register: Register;
  latency: (lo: number, hi: number) => Promise<void>;
  accountEmails: () => string[];
  accounts?: () => { id: string; email: string; displayName: string; provider: string }[];
  emit?: (event: string, payload: unknown) => void;
  params: URLSearchParams;
}): void {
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

  // ── Gmail signature import ──
  const running = new Set<string>();
  const google = () => (d.accounts?.() ?? []).filter((a) => a.provider === "google");
  const gstate = (id: string) => (p.gmail ??= {})[id] ?? { lastImportedAt: null, error: null, imported: {}, differs: [], updated: 0 };
  const edited = (i: MockIdent, last: string | undefined) => (last === undefined ? i.signatureHtml.trim() !== "" : i.signatureHtml !== last);
  const status = (accountId: string): SignatureImportStatus => {
    const st = gstate(accountId);
    const own = idents().filter((i) => i.accountId === accountId);
    return {
      accountId,
      state: running.has(accountId) ? "running" : st.error ? "error" : st.lastImportedAt ? "ok" : "never",
      lastImportedAt: st.lastImportedAt,
      lastAttemptAt: st.lastImportedAt,
      error: st.error,
      // Only identities Gmail has (an import record), like the Rust side.
      editedLocally: own.filter((i) => st.imported[i.id] !== undefined && edited(i, st.imported[i.id])).map((i) => i.email),
      gmailDiffers: own.filter((i) => st.differs.includes(i.id)).map((i) => i.email),
      updated: st.updated,
      created: 0,
    };
  };
  d.register("signatures_import_status", async () => {
    await d.latency(1, 4);
    return google().map((a) => status(a.id));
  });
  d.register("signatures_import", async ({ accountId, overwrite }) => {
    const acc = google().find((a) => a.id === accountId);
    if (!acc) throw notFound("Not a Google account (or it was removed).");
    if (running.has(acc.id)) throw { code: "busy", message: "Already importing from Gmail." };
    running.add(acc.id);
    d.emit?.("signatures:import", status(acc.id));
    await d.latency(400, 900);
    running.delete(acc.id);
    const st = gstate(acc.id);
    const fail = GMAIL_ERRORS[d.params.get("gmailsig") ?? ""];
    if (fail) {
      p.gmail![acc.id] = { ...st, error: fail };
      save();
      d.emit?.("signatures:import", status(acc.id));
      throw fail;
    }
    const own = idents().find((i) => i.accountId === acc.id && i.email.toLowerCase() === acc.email.toLowerCase());
    const gmail = `<div><b>${acc.displayName}</b><br><span style="color:#5f6368">${acc.email}</span></div>`;
    let updated = 0;
    const differs: string[] = [];
    const imported = { ...st.imported };
    if (own) {
      if (own.signatureHtml === gmail) imported[own.id] = gmail;
      else if (overwrite || !edited(own, st.imported[own.id])) {
        const alias = p.aliases.find((a) => a.id === own.id);
        if (alias) alias.signatureHtml = gmail;
        else p.edits[own.id] = { name: own.name, signatureHtml: gmail };
        imported[own.id] = gmail;
        updated = 1;
      } else {
        differs.push(own.id);
        imported[own.id] ??= "";
      }
    }
    p.gmail![acc.id] = { lastImportedAt: Math.floor(Date.now() / 1000), error: null, imported, differs, updated };
    save();
    const s = status(acc.id);
    d.emit?.("signatures:import", s);
    return s;
  });

  const w = typeof window === "undefined" ? undefined : (window as unknown as { __peregrineMock?: Record<string, unknown> }).__peregrineMock;
  if (w)
    w.resetSettings = () => {
      localStorage.removeItem(KEY);
      location.reload();
    };
}
