// Setting keys (docs/m1-design.md "M6 Settings"), defaults and client-side validation.
// Mirrors src-tauri/src/settings/registry.rs: the backend is the judge, this gives instant
// inline feedback in the form and drives the browser mock.

export type Theme = "system" | "light" | "dark";
export type ImagePolicy = "block" | "allow";
/** ACC-7: how much mail keeps its body on this Mac: "all", or the newest N days. */
export type BodyWindow = "all" | number;
/** The choices the Settings panel offers (any 1–73000 is valid, e.g. from settings.json). */
export const BODY_WINDOW_CHOICES: [BodyWindow, string][] = [
  ["all", "All mail"],
  [365, "1 year"],
  [180, "6 months"],
  [90, "90 days"],
  [30, "30 days"],
];

export interface Snippet {
  id: string;
  name: string;
  trigger: string;
  body: string;
}

export interface SettingsValues {
  undoSendSeconds: number;
  sendLateThresholdMinutes: number;
  "compose.sendAndMarkDone": boolean;
  "compose.defaultIdentityId": string | null;
  internalDomains: string[];
  "reading.remoteImages": ImagePolicy;
  "reading.imageAllowSenders": string[];
  "notify.enabled": boolean;
  "notify.splits": string[];
  "compose.snippets": Snippet[];
  "appearance.theme": Theme;
  "app.launchAtLogin": boolean;
  "sync.bodyWindowDays": BodyWindow;
  "keys.bindings": Record<string, string[]>;
  "ai.provider": "openrouter" | "anthropic";
  "ai.defaultModel": string | null;
  "ai.anthropic.defaultModel": string | null;
  "ai.accountEnabled": Record<string, boolean>;
}

export type SettingKey = keyof SettingsValues;

export const DEFAULTS: SettingsValues = {
  undoSendSeconds: 10,
  sendLateThresholdMinutes: 60,
  "compose.sendAndMarkDone": true,
  "compose.defaultIdentityId": null,
  internalDomains: ["msinp.com", "msi.com.np"],
  "reading.remoteImages": "block",
  "reading.imageAllowSenders": [],
  "notify.enabled": true,
  "notify.splits": ["important"],
  "compose.snippets": [],
  "appearance.theme": "system",
  "app.launchAtLogin": false,
  "sync.bodyWindowDays": "all",
  "keys.bindings": {},
  "ai.provider": "openrouter",
  "ai.defaultModel": null,
  "ai.anthropic.defaultModel": null,
  "ai.accountEnabled": {},
};

/** `settings_get_all` result. */
export interface SettingsSnapshot {
  values: Partial<SettingsValues> & Record<string, unknown>;
  defaults: Partial<SettingsValues> & Record<string, unknown>;
  /** Absolute path of settings.json. */
  path: string;
  /** Problems found importing settings.json at launch. */
  warnings: string[];
}

export type Check<T> = { ok: true; value: T } | { ok: false; reason: string };

const ok = <T,>(value: T): Check<T> => ({ ok: true, value });
const bad = <T,>(reason: string): Check<T> => ({ ok: false, reason });

/** `b.com`, `@B.com.` → `b.com`; null when not a dotted hostname. */
export function normalizeDomain(s: string): string | null {
  const d = s.trim().replace(/^@+/, "").replace(/\.+$/, "").toLowerCase();
  if (d.length > 253 || !d.includes(".")) return null;
  const labelOk = (l: string) => l.length > 0 && l.length <= 63 && /^[a-z0-9-]+$/.test(l) && !l.startsWith("-") && !l.endsWith("-");
  return d.split(".").every(labelOk) ? d : null;
}

/** `Name@Host.com` → `name@host.com`; null unless it's an address. */
export function normalizeAddress(s: string): string | null {
  const t = s.trim().toLowerCase();
  const at = t.lastIndexOf("@");
  if (at <= 0) return null;
  const local = t.slice(0, at);
  const dom = normalizeDomain(t.slice(at + 1));
  if (!dom || /\s/.test(local)) return null;
  return `${local}@${dom}`;
}

function intRange(v: unknown, lo: number, hi: number, unit: string): Check<number> {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  if (typeof n !== "number" || !Number.isInteger(n)) return bad(`Use a whole number of ${unit}.`);
  if (n < lo || n > hi) return bad(`Between ${lo} and ${hi} ${unit}.`);
  return ok(n);
}

function list(v: unknown, norm: (s: string) => string | null, what: string): Check<string[]> {
  if (!Array.isArray(v)) return bad(`A list of ${what}s.`);
  const out: string[] = [];
  for (const item of v) {
    if (typeof item !== "string") return bad(`A list of ${what}s.`);
    const n = norm(item);
    if (!n) return bad(`“${item}” isn’t a valid ${what}.`);
    if (!out.includes(n)) out.push(n);
  }
  return ok(out);
}

/** Validate (and normalise) one value before it's sent. */
export function validateSetting<K extends SettingKey>(key: K, v: unknown): Check<SettingsValues[K]> {
  const c = validateAny(key, v);
  return c as Check<SettingsValues[K]>;
}

function validateAny(key: SettingKey, v: unknown): Check<unknown> {
  switch (key) {
    case "undoSendSeconds":
      return intRange(v, 0, 30, "seconds");
    case "sendLateThresholdMinutes":
      return intRange(v, 1, 10080, "minutes");
    case "compose.sendAndMarkDone":
    case "notify.enabled":
    case "app.launchAtLogin":
      return typeof v === "boolean" ? ok(v) : bad("On or off.");
    case "compose.defaultIdentityId":
    case "ai.defaultModel":
    case "ai.anthropic.defaultModel":
      if (v === null || (typeof v === "string" && !v.trim())) return ok(null);
      return typeof v === "string" ? ok(v.trim()) : bad("Text or nothing.");
    case "internalDomains":
      return list(v, normalizeDomain, "domain");
    case "reading.imageAllowSenders":
      return list(v, normalizeAddress, "email address");
    case "notify.splits":
      return list(v, (s) => (s.trim() ? s.trim() : null), "split");
    case "reading.remoteImages":
      return v === "block" || v === "allow" ? ok(v) : bad("Block or allow.");
    case "ai.provider":
      return v === "openrouter" || v === "anthropic" ? ok(v) : bad("OpenRouter or the Claude API (\"anthropic\").");
    case "appearance.theme":
      return v === "system" || v === "light" || v === "dark" ? ok(v) : bad("System, light or dark.");
    case "sync.bodyWindowDays":
      if (v === "all") return ok(v);
      return typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 73000
        ? ok(v)
        : bad("“all” or a whole number of days from 1 to 73000.");
    case "keys.bindings": {
      if (!v || typeof v !== "object" || Array.isArray(v)) return bad("An object of command → shortcuts.");
      const out: Record<string, string[]> = {};
      for (const [id, keys] of Object.entries(v as Record<string, unknown>)) {
        if (!/^[A-Za-z0-9._-]{1,64}$/.test(id)) return bad(`“${id}” isn’t a command id.`);
        if (!Array.isArray(keys) || keys.length > 4 || keys.some((k) => typeof k !== "string" || !k.trim() || k.length > 40))
          return bad(`${id}: up to 4 shortcuts like “mod+k”.`);
        out[id] = (keys as string[]).map((k) => k.trim().toLowerCase());
      }
      return ok(out);
    }
    case "ai.accountEnabled":
      if (!v || typeof v !== "object" || Array.isArray(v) || Object.values(v).some((x) => typeof x !== "boolean"))
        return bad("An object of account → on/off.");
      return ok(v);
    case "compose.snippets":
      if (!Array.isArray(v)) return bad("A list of snippets.");
      for (const s of v) {
        if (!s || typeof s !== "object" || ["id", "name", "trigger", "body"].some((f) => typeof (s as Record<string, unknown>)[f] !== "string"))
          return bad("Each snippet needs a name, trigger and text.");
      }
      return ok(v);
  }
  return bad(`Unknown setting “${key as string}”.`);
}

/** Parse a "one per line or comma-separated" text box into entries. */
export function splitEntries(text: string): string[] {
  return text
    .split(/[\s,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}
