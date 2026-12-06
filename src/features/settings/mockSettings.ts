// Browser mock for the M6 settings commands (installed from src/lib/mock.ts):
// settings_get_all / settings_set (same validation as the Rust registry, via schema.ts),
// settings_reveal_file, identity_save / identity_delete / identity_set_default,
// from_rules_list / from_rule_set / from_rule_remove. Values persist in localStorage
// (`pg.mock.settings`) so a reload keeps them. The compose mock reads identities and
// From rules through `settingsMock`, so edits show up in the composer.
//
// Signature library: signatures_list / signature_save / signature_duplicate /
// signature_delete / identity_set_signatures. On first use every seeded identity signature
// becomes a saved one (identical HTML shared), like migration 5 in the app DB.
//
// Also signatures_import / signatures_import_status (Gmail signature import): the Google
// account's own address gets a sample "Gmail · <address>" saved signature, assigned only when
// the identity has none chosen, and replaced only when not edited here (same rules as
// src-tauri/src/gmailsig), with `signatures:import` events.
//
// Knobs: ?settingswarn=1 pretends settings.json had invalid entries at launch.
//        ?gmailsig=disabled|offline|refused makes the Gmail import fail that way.
//        ?settingsfail=<key> makes every write to that key fail.
//        ?pane=right starts with the reading pane on (docs/reading-pane.md); ?panedwell=1 sets its
//        mark-as-read delay (seconds, or "open"); ?panew=420 its list width. Stored values win.

import { DEFAULTS, normalizeAddress, normalizeDomain, validateSetting, type SettingKey, type SettingsValues } from "./schema";
import type { SignatureImportStatus } from "./signatureImport";
import type { Signature } from "./api";

export interface MockIdent {
  id: string;
  accountId: string;
  email: string;
  name: string;
  /** Seed (base identities): becomes a saved signature on first use. Resolved on output. */
  signatureHtml: string;
  replySignatureHtml?: string;
  signatureId?: string | null;
  replySignatureId?: string | null;
  replySameAsNew?: boolean;
  isDefault: boolean;
  accountDefault: boolean;
}

type MockSig = Omit<Signature, "usedBy">;
/** `new`: undefined = never chosen, null = none, else an id. `reply`: "same" | null (none) | id. */
type Assign = { new?: string | null; reply: string | null };

interface Persisted {
  values: Partial<SettingsValues>;
  edits: Record<string, { name: string; signatureHtml?: string }>;
  library?: MockSig[];
  assign?: Record<string, Assign>;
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
  /** Base identities with edits, aliases, deletions, the default and the signature library
   *  applied; default first. */
  identities(base: MockIdent[]): MockIdent[] {
    seedLibrary([...base, ...p.aliases]);
    const all = [...base, ...p.aliases]
      .filter((i) => !p.deleted.includes(i.id))
      .map((i) => resolve({ ...i, ...(p.edits[i.id] ? { name: p.edits[i.id].name } : {}) }));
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

// ── signature library ──
const lib = () => (p.library ??= []);
const assigns = () => (p.assign ??= {});
let sigSeq = 0;
const newSigId = () => `sig-${Date.now().toString(36)}-${(sigSeq++).toString(36)}`;

/** The saved signature with exactly this HTML, or a new manual one named `name`. */
function entryFor(html: string, name: string): string {
  const hit = lib().find((s) => s.html === html);
  if (hit) return hit.id;
  const s: MockSig = { id: newSigId(), name, html, source: "manual", updatedAt: Math.floor(Date.now() / 1000) };
  lib().push(s);
  return s.id;
}

/** A seeded signature's name: what an owner would call it, not the address it came from. */
function sigName(email: string): string {
  const d = email.split("@")[1] ?? "";
  if (d.startsWith("northwind")) return "Northwind";
  if (d.startsWith("larkhill")) return "Work";
  if (d.startsWith("rivera")) return "Personal";
  return email;
}

/** Migration 5: seeded signatures become saved ones, once per identity. */
function seedLibrary(list: MockIdent[]) {
  let changed = false;
  for (const i of list) {
    if (i.id in assigns()) continue;
    assigns()[i.id] = i.signatureHtml.trim() ? { new: entryFor(i.signatureHtml, sigName(i.email)), reply: "same" } : { reply: "same" };
    changed = true;
  }
  if (changed) save();
}

function resolve(i: MockIdent): MockIdent {
  const a = assigns()[i.id] ?? { reply: "same" };
  const html = (id: string | null | undefined) => (id ? (lib().find((s) => s.id === id)?.html ?? "") : "");
  const signatureId = a.new && lib().some((s) => s.id === a.new) ? a.new : null;
  const same = a.reply === "same";
  const replyId = !same && a.reply && lib().some((s) => s.id === a.reply) ? a.reply : null;
  return { ...i, signatureHtml: html(signatureId), replySignatureHtml: same ? html(signatureId) : html(replyId), signatureId, replySignatureId: replyId, replySameAsNew: same };
}

function sigView(s: MockSig): Signature {
  const usedBy = Object.entries(assigns())
    .filter(([id, a]) => !p.deleted.includes(id) && (a.new === s.id || a.reply === s.id))
    .map(([id]) => id);
  return { ...s, usedBy };
}

type Register = (cmd: string, h: (args: Record<string, unknown>) => unknown) => void;

const invalid = (message: string) => ({ code: "invalid", message });
const notFound = (message: string) => ({ code: "not-found", message });

const GMAIL_ERRORS: Record<string, { code: string; message: string }> = {
  disabled: { code: "gmail-api-disabled", message: "Enable the Gmail API in your Google Cloud project (APIs & Services → Library → Gmail API), then import again." },
  offline: { code: "offline", message: "Offline: couldn't reach Gmail. Import again when you're back online." },
  refused: { code: "token-refused", message: "Google refused this account's sign-in. Re-authenticate it in Settings → Accounts, then import again." },
};

export function installSettingsMock(d: {
  register: Register;
  latency: (lo: number, hi: number) => Promise<void>;
  accountEmails: () => string[];
  accounts?: () => { id: string; email: string; displayName: string; provider: string }[];
  emit?: (event: string, payload: unknown) => void;
  params: URLSearchParams;
}): void {
  // Reading pane knobs: a start state, never over a value the page itself saved.
  const knob = <K extends SettingKey>(param: string, key: K, parse: (raw: string) => unknown) => {
    const raw = d.params.get(param);
    if (raw === null || p.values[key] !== undefined) return;
    const c = validateSetting(key, parse(raw));
    if (c.ok) (p.values as Record<string, unknown>)[key] = c.value;
  };
  knob("pane", "layout.readingPane", (r) => r);
  knob("panedwell", "reading.paneMarkReadAfter", (r) => (r === "open" ? null : Number(r)));
  knob("panew", "layout.paneListWidth", (r) => Number(r));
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
    // ?settingsfail=<key>: writes to that key fail (the inline error state).
    if (d.params.get("settingsfail") === k) throw { code: "io", message: "Couldn’t save settings.json: the disk is full." };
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
    const inp = identity as { id?: string; accountId: string; email?: string; name: string; signatureHtml?: string };
    if (inp.name.length > 200) throw invalid("Name is too long");
    const legacySig = (id: string, email: string) => {
      if (inp.signatureHtml === undefined) return;
      assigns()[id] = inp.signatureHtml.trim() ? { new: entryFor(inp.signatureHtml, email), reply: "same" } : { new: null, reply: "same" };
    };
    if (inp.id) {
      const cur = idents().find((i) => i.id === inp.id);
      if (!cur) throw notFound(`No identity ${inp.id}`);
      const alias = p.aliases.find((a) => a.id === inp.id);
      if (alias) alias.name = inp.name.trim();
      else p.edits[inp.id] = { name: inp.name.trim() };
      legacySig(inp.id, cur.email);
      save();
      return idents().find((i) => i.id === inp.id);
    }
    const email = normalizeAddress(inp.email ?? "");
    if (!email) throw invalid(`“${inp.email ?? ""}” is not an email address`);
    const acc = idents().filter((i) => i.accountId === inp.accountId);
    if (!acc.length) throw notFound(`No account ${inp.accountId}`);
    if (acc.some((i) => i.email.toLowerCase() === email)) throw invalid(`${email} is already an identity of this account`);
    const id = `id-alias-${Date.now().toString(36)}`;
    p.aliases.push({ id, accountId: inp.accountId, email, name: inp.name.trim(), signatureHtml: "", isDefault: false, accountDefault: false });
    assigns()[id] = { reply: "same" };
    legacySig(id, email);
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

  d.register("signatures_list", async () => {
    await d.latency(1, 4);
    idents(); // seeds the library
    return [...lib()].sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase())).map(sigView);
  });
  d.register("signature_save", async ({ signature }) => {
    await d.latency(2, 8);
    const inp = signature as { id?: string; name?: string; html?: string };
    if (inp.html !== undefined && inp.html.length > 100_000) throw invalid("Signature is too long (100 KB max)");
    const name = inp.name === undefined ? undefined : inp.name.trim() || "Untitled signature";
    if (name && name.length > 200) throw invalid("Name is too long");
    const now = Math.floor(Date.now() / 1000);
    if (inp.id) {
      const cur = lib().find((s) => s.id === inp.id);
      if (!cur) throw notFound(`No signature ${inp.id}`);
      if (name !== undefined) cur.name = name;
      if (inp.html !== undefined) cur.html = inp.html.trim();
      cur.updatedAt = now;
      save();
      return sigView(cur);
    }
    const s: MockSig = { id: newSigId(), name: name ?? "Untitled signature", html: (inp.html ?? "").trim(), source: "manual", updatedAt: now };
    lib().push(s);
    save();
    return sigView(s);
  });
  d.register("signature_duplicate", async ({ id }) => {
    await d.latency(2, 6);
    const cur = lib().find((s) => s.id === id);
    if (!cur) throw notFound(`No signature ${String(id)}`);
    const s: MockSig = { ...cur, id: newSigId(), name: `${cur.name} copy`, source: "manual", updatedAt: Math.floor(Date.now() / 1000) };
    lib().push(s);
    save();
    return sigView(s);
  });
  d.register("signature_delete", async ({ id }) => {
    await d.latency(2, 6);
    const cur = lib().find((s) => s.id === id);
    if (!cur) throw notFound(`No signature ${String(id)}`);
    const users = sigView(cur).usedBy;
    for (const a of Object.values(assigns())) {
      if (a.new === id) a.new = null;
      if (a.reply === id) a.reply = null;
    }
    p.library = lib().filter((s) => s.id !== id);
    save();
    return users;
  });
  d.register("identity_set_signatures", async ({ id, signatureId, reply, keepNew }) => {
    await d.latency(2, 6);
    if (!idents().some((i) => i.id === id)) throw notFound(`No identity ${String(id)}`);
    const exists = (s: unknown) => typeof s === "string" && lib().some((x) => x.id === s);
    if (!keepNew && signatureId && !exists(signatureId)) throw notFound(`No signature ${String(signatureId)}`);
    const r = String(reply ?? "same");
    if (r !== "same" && r !== "none" && !exists(r)) throw notFound(`No signature ${r}`);
    const prev = assigns()[String(id)];
    assigns()[String(id)] = keepNew ? { ...prev, reply: r === "none" ? null : r } : { new: (signatureId as string | null) || null, reply: r === "none" ? null : r };
    save();
    return idents().find((i) => i.id === id);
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

  // ── Gmail signature import (into the library) ──
  const running = new Set<string>();
  const google = () => (d.accounts?.() ?? []).filter((a) => a.provider === "google");
  const gstate = (id: string) => (p.gmail ??= {})[id] ?? { lastImportedAt: null, error: null, imported: {}, differs: [], updated: 0 };
  const gmailEntry = (email: string) => lib().find((s) => s.source === `gmail:${email.toLowerCase()}`);
  const status = (accountId: string): SignatureImportStatus => {
    const st = gstate(accountId);
    const known = Object.keys(st.imported).filter((addr) => gmailEntry(addr));
    return {
      accountId,
      state: running.has(accountId) ? "running" : st.error ? "error" : st.lastImportedAt ? "ok" : "never",
      lastImportedAt: st.lastImportedAt,
      lastAttemptAt: st.lastImportedAt,
      error: st.error,
      // Only Gmail entries in the library (an import record), like the Rust side.
      editedLocally: known.filter((addr) => gmailEntry(addr)!.html !== st.imported[addr]),
      gmailDiffers: st.differs.filter((addr) => gmailEntry(addr)),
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
    const addr = acc.email.toLowerCase();
    const own = idents().find((i) => i.accountId === acc.id && i.email.toLowerCase() === addr);
    const gmail = `<div><b>${acc.displayName}</b><br><span style="color:#5f6368">${acc.email}</span></div>`;
    let updated = 0;
    const differs: string[] = [];
    const imported = { ...st.imported };
    let entry = gmailEntry(addr);
    if (!entry && imported[addr] !== undefined) {
      // deleted here: tombstone
    } else {
      const now = Math.floor(Date.now() / 1000);
      if (!entry) {
        entry = { id: newSigId(), name: `Gmail · ${addr}`, html: gmail, source: `gmail:${addr}`, updatedAt: now };
        lib().push(entry);
        imported[addr] = gmail;
        updated = 1;
      } else if (entry.html === gmail) imported[addr] = gmail;
      else if (overwrite || entry.html === imported[addr]) {
        entry.html = gmail;
        entry.updatedAt = now;
        imported[addr] = gmail;
        updated = 1;
      } else differs.push(addr);
      if (own && assigns()[own.id]?.new === undefined) assigns()[own.id] = { new: entry.id, reply: assigns()[own.id]?.reply ?? "same" };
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
