// Setting keys (docs/m1-design.md "M6 Settings"), defaults and client-side validation.
// Mirrors src-tauri/src/settings/registry.rs: the backend is the judge, this gives instant
// inline feedback in the form and drives the browser mock.

export type Theme = "system" | "light" | "dark";
/** READ-3: "trusted" = load for people you know (default), "block" = never, "allow" = always. */
export type ImagePolicy = "trusted" | "block" | "allow";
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

/** The per-job model keys of `ai.models` / `ai.anthropic.models` (mirrors `ai::jobs::Job`). */
export const AI_JOB_IDS: string[] = ["draft", "edit", "summarize", "ask", "style", "auto-summary", "auto-category", "translate"];

/** "Summary language" / "Translate to" choices in Settings → AI (any language name is valid,
 *  e.g. from settings.json; mirrors registry.rs `language`). */
export const AI_LANGUAGES: string[] = ["English", "Nepali", "Hindi", "Spanish", "French", "German", "Portuguese", "Italian", "Dutch", "Chinese", "Japanese", "Korean", "Arabic", "Russian"];

/** A language name: 2–40 letters, spaces, hyphens or brackets. */
export function validLanguage(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim().split(/\s+/).join(" ");
  return [...s].length >= 2 && [...s].length <= 40 && /^[\p{L} ()-]+$/u.test(s) ? s : null;
}

/** SPL-6 AI category (mirrors `AiCategory` in lib/api). */
export interface AiCategoryDef {
  id: string;
  name: string;
  description: string;
}

export const MAX_AI_CATEGORIES = 20;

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
  /** The message font recipients see (and the composer shows): ids of `BODY_FONTS`. */
  "compose.font": "arial" | "helvetica" | "system" | "verdana" | "georgia" | "mono";
  /** Message font size in px, 12–20. */
  "compose.fontSize": number;
  "compose.defaultIdentityId": string | null;
  internalDomains: string[];
  "reading.remoteImages": ImagePolicy;
  /** With "trusted": your organisation's domains count as people you know. */
  "reading.trustOrganization": boolean;
  /** With "trusted": people you've emailed at least `reading.trustFrequentMin` times. */
  "reading.trustFrequent": boolean;
  "reading.trustFrequentMin": number;
  "reading.imageAllowSenders": string[];
  /** "Never load images from": overrides every other rule. */
  "reading.imageBlockSenders": string[];
  /** P1: opening a conversation marks it read (default on). */
  "reading.markReadOnOpen": boolean;
  /** Reading pane: a conversation shown beside the list (not opened with ↵) counts as read after
   *  this many seconds on screen (0: at once); null: only when opened with ↵. */
  "reading.paneMarkReadAfter": PaneReadDelay;
  "notify.enabled": boolean;
  "notify.splits": string[];
  "compose.snippets": Snippet[];
  "appearance.theme": Theme;
  /** The sidebar collapsed to an icon rail (⌘B / ⌘\, palette "Toggle sidebar"). */
  "layout.sidebarCollapsed": boolean;
  /** Reading pane (docs/reading-pane.md): the conversation beside the list ("right") or not. */
  "layout.readingPane": ReadingPane;
  /** The reading pane's list column width in px (the divider sets it; double-click resets). */
  "layout.paneListWidth": number;
  "app.launchAtLogin": boolean;
  /** Global "New Email" shortcut (keymap syntax, e.g. "mod+alt+n"); null = none (default). */
  "app.newEmailHotkey": string | null;
  /** The version whose What's New was last seen (null = never launched with this setting). */
  "app.lastSeenVersion": string | null;
  /** After an update, a quiet "Updated to <v> · What's new" toast (default on). */
  "app.showWhatsNew": boolean;
  "sync.bodyWindowDays": BodyWindow;
  "keys.bindings": Record<string, string[]>;
  "ai.provider": "openrouter" | "anthropic";
  "ai.defaultModel": string | null;
  "ai.anthropic.defaultModel": string | null;
  /** Per-job models, {job: model id}; a job left out uses the provider's default model. */
  "ai.models": Record<string, string>;
  "ai.anthropic.models": Record<string, string>;
  "ai.accountEnabled": Record<string, boolean>;
  /** AI-6: writing-style notes per account (≤ 2,000 characters each). */
  "ai.styleProfiles": Record<string, string>;
  /** AI-6 "Write in my style": drafts use the notes and samples of your sent mail (default on). */
  "ai.useWritingStyle": boolean;
  /** Summaries (by hand and automatic) and Ask answers are written in this language (default English). */
  "ai.summaryLanguage": string;
  /** Translate (⇧T) translates into this language (default English). */
  "ai.translateTo": string;
  /** Offer to translate mail that is not in "Translate to" (detected locally; default on). */
  "ai.offerTranslation": boolean;
  /** AI-8 / SPL-6 automatic AI: off by default (AI-5). */
  "ai.auto.summaries": boolean;
  "ai.auto.categorize": boolean;
  "ai.auto.maxRequestsPerDay": number;
  "ai.auto.maxTokensPerDay": number;
  "ai.auto.pauseOnLowBattery": boolean;
  "ai.categories": AiCategoryDef[];
  /** Natural-language scheduling (0.2.11): read by the time parser (src/lib/when). "HH:MM". */
  "when.morning": string;
  "when.afternoon": string;
  "when.evening": string;
  "when.night": string;
  "when.workStart": string;
  "when.workEnd": string;
  "when.laterHours": number;
  "when.laterStepMinutes": number;
  "when.laterLimit": string;
  "when.dateOrder": "dmy" | "mdy";
  "when.weekStart": number;
  "when.weekendDay": number;
  "when.weekendTime": string;
  /** IANA zone days are named in; null = the Mac's zone. */
  "when.homeZone": string | null;
  /** Remind (SNZ-5): the mode a new reminder starts in. */
  "remind.defaultMode": RemindMode;
  /** Default reminders (Superhuman's Auto Reminders): off, or every message to someone outside my domains. */
  "remind.auto": "off" | "external";
  "remind.autoDays": number;
  "remind.weekdaysOnly": boolean;
  /** Focus mode's order (docs/focus-mode.md §6): signals first, or by date. */
  "focus.order": "smart" | "newest" | "oldest";
  /** Progress and celebration (docs/delight-and-focus.md §12): full, quiet (no motion) or off
   *  (nothing shown or recorded beyond navigation). */
  "delight.level": "full" | "quiet" | "off";
  /** What "time bought back" compares with: the mouse, keyboard shortcuts, or no estimate. */
  "delight.baseline": "mouse" | "shortcuts" | "none";
  /** The sidebar's "Today" line. */
  "delight.today": boolean;
  /** Insights (docs/insights.md §5.5): the page, its people lists, the Last week line, its range. */
  "insights.enabled": boolean;
  "insights.people": boolean;
  "insights.recap": boolean;
  "insights.range": "week" | "month" | "year" | "all";
  /** Where ⌘S / ⇧⌘S save attachments (docs/attachments.md §3.3); null = Downloads. */
  "attachments.saveFolder": string | null;
  /** Space previews attachments in Quick Look inside the app (docs/attachments.md §3.1); off opens
   *  them in their own app. Audio and video always open in their own app. */
  "attachments.quickLook": boolean;
}

export type RemindMode = "ifNoReply" | "regardless";
export type ReadingPane = "off" | "right";
export type PaneReadDelay = 0 | 1 | 2 | 5 | null;
export const PANE_READ_DELAYS: readonly PaneReadDelay[] = [0, 1, 2, 5, null];

export type SettingKey = keyof SettingsValues;

export const DEFAULTS: SettingsValues = {
  undoSendSeconds: 10,
  sendLateThresholdMinutes: 60,
  "compose.sendAndMarkDone": true,
  "compose.font": "arial",
  "compose.fontSize": 14,
  "compose.defaultIdentityId": null,
  internalDomains: ["msinp.com", "msi.com.np"],
  "reading.remoteImages": "trusted",
  "reading.trustOrganization": true,
  "reading.trustFrequent": true,
  "reading.trustFrequentMin": 2,
  "reading.imageAllowSenders": [],
  "reading.imageBlockSenders": [],
  "reading.markReadOnOpen": true,
  "reading.paneMarkReadAfter": 2,
  "notify.enabled": true,
  "notify.splits": ["important"],
  "compose.snippets": [],
  "appearance.theme": "system",
  "layout.sidebarCollapsed": false,
  "layout.readingPane": "off",
  "layout.paneListWidth": 380,
  "app.launchAtLogin": false,
  "app.newEmailHotkey": null,
  "app.lastSeenVersion": null,
  "app.showWhatsNew": true,
  "sync.bodyWindowDays": "all",
  "keys.bindings": {},
  "ai.provider": "openrouter",
  "ai.defaultModel": null,
  "ai.anthropic.defaultModel": null,
  "ai.models": {},
  "ai.anthropic.models": {},
  "ai.accountEnabled": {},
  "ai.styleProfiles": {},
  "ai.useWritingStyle": true,
  "ai.summaryLanguage": "English",
  "ai.translateTo": "English",
  "ai.offerTranslation": true,
  "ai.auto.summaries": false,
  "ai.auto.categorize": false,
  "ai.auto.maxRequestsPerDay": 200,
  "ai.auto.maxTokensPerDay": 300000,
  "ai.auto.pauseOnLowBattery": true,
  "ai.categories": [],
  "when.morning": "09:00",
  "when.afternoon": "14:00",
  "when.evening": "18:00",
  "when.night": "21:00",
  "when.workStart": "07:00",
  "when.workEnd": "20:00",
  "when.laterHours": 3,
  "when.laterStepMinutes": 15,
  "when.laterLimit": "22:00",
  "when.dateOrder": "dmy",
  "when.weekStart": 1,
  "when.weekendDay": 6,
  "when.weekendTime": "09:00",
  "when.homeZone": null,
  "remind.defaultMode": "ifNoReply",
  "remind.auto": "off",
  "remind.autoDays": 3,
  "remind.weekdaysOnly": true,
  "focus.order": "smart",
  "delight.level": "full",
  "delight.baseline": "mouse",
  "delight.today": true,
  "insights.enabled": true,
  "insights.people": true,
  "insights.recap": true,
  "insights.range": "month",
  "attachments.saveFolder": null,
  "attachments.quickLook": true,
};

/** "9:5" → null, "9:05" → "09:05": mirrors registry.rs `clock`. */
export function normalizeClock(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const m = /^(\d{1,2}):(\d{2})$/.exec(v.trim());
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return null;
  return `${m[1].padStart(2, "0")}:${m[2]}`;
}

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

const HOTKEY_MODS = ["mod", "ctrl", "alt", "shift"];
/** ⌘-only chords every Mac app owns: a global one would break them everywhere. */

/** `app.newEmailHotkey` (same rules as src-tauri/src/native/hotkey.rs `validate`). */
export function validateHotkey(v: unknown): Check<string | null> {
  if (v === null || (typeof v === "string" && !v.trim())) return ok(null);
  if (typeof v !== "string") return bad("A shortcut like ⌘⌥N, or none.");
  const s = v.trim().toLowerCase();
  if (/\s/.test(s)) return bad("One key combination, not a sequence.");
  const parts = s.split("+");
  const key = parts.pop() ?? "";
  if (parts.some((m) => !HOTKEY_MODS.includes(m))) return bad("Modifiers are ⌘, ⌃, ⌥ and ⇧.");
  // One modifier is never enough system-wide: ⌘N/⌘S/⌘⇧N are other apps' shortcuts, ⌥N types a
  // character, ⌃A/⌃N move the caret in every text field.
  if (parts.filter((m) => m === "mod" || m === "ctrl" || m === "alt").length < 2)
    return bad("Needs two of ⌘, ⌃ and ⌥, so it never takes a key you type or another app's shortcut.");
  if (!(/^[a-z0-9]$/.test(key) || key === "space")) return bad("End it with a letter, a digit or Space.");
  const mods = HOTKEY_MODS.filter((m) => parts.includes(m));
  return ok([...mods, key].join("+"));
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
    case "reading.markReadOnOpen":
    case "reading.trustOrganization":
    case "reading.trustFrequent":
    case "notify.enabled":
    case "app.launchAtLogin":
    case "app.showWhatsNew":
    case "layout.sidebarCollapsed":
    case "ai.auto.summaries":
    case "ai.auto.categorize":
    case "ai.auto.pauseOnLowBattery":
    case "ai.useWritingStyle":
    case "ai.offerTranslation":
      return typeof v === "boolean" ? ok(v) : bad("On or off.");
    case "app.newEmailHotkey":
      return validateHotkey(v);
    case "app.lastSeenVersion":
      if (v === null || (typeof v === "string" && !v.trim())) return ok(null);
      return typeof v === "string" && v.trim().length <= 40 ? ok(v.trim()) : bad("A version number or nothing.");
    case "compose.defaultIdentityId":
    case "ai.defaultModel":
    case "ai.anthropic.defaultModel":
      if (v === null || (typeof v === "string" && !v.trim())) return ok(null);
      return typeof v === "string" ? ok(v.trim()) : bad("Text or nothing.");
    case "internalDomains":
      return list(v, normalizeDomain, "domain");
    case "reading.imageAllowSenders":
    case "reading.imageBlockSenders":
      return list(v, normalizeAddress, "email address");
    case "reading.trustFrequentMin":
      return intRange(v, 1, 10, "messages");
    case "compose.font":
      return ["arial", "helvetica", "system", "verdana", "georgia", "mono"].includes(v as string) ? ok(v) : bad("Arial, Helvetica, System sans, Verdana, Georgia or Menlo.");
    case "compose.fontSize":
      return intRange(v, 12, 20, "px");
    case "notify.splits":
      return list(v, (s) => (s.trim() ? s.trim() : null), "split");
    case "reading.remoteImages":
      return v === "trusted" || v === "block" || v === "allow" ? ok(v) : bad("People you know, block or allow.");
    case "ai.summaryLanguage":
    case "ai.translateTo": {
      const l = validLanguage(v);
      return l ? ok(l) : bad("A language name, such as English.");
    }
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
    case "ai.auto.maxRequestsPerDay":
      return intRange(v, 1, 5000, "requests");
    case "ai.auto.maxTokensPerDay":
      return intRange(v, 1000, 10_000_000, "tokens");
    case "ai.categories":
      return validateCategories(v);
    case "ai.accountEnabled":
      if (!v || typeof v !== "object" || Array.isArray(v) || Object.values(v).some((x) => typeof x !== "boolean"))
        return bad("An object of account → on/off.");
      return ok(v);
    case "ai.models":
    case "ai.anthropic.models": {
      // Mirrors registry.rs `job_models`.
      if (!v || typeof v !== "object" || Array.isArray(v)) return bad("An object of job → model id.");
      const out: Record<string, string> = {};
      for (const [k, m] of Object.entries(v as Record<string, unknown>)) {
        if (!AI_JOB_IDS.includes(k)) return bad(`“${k}” isn’t an AI job (${AI_JOB_IDS.join(", ")}).`);
        if (m !== null && typeof m !== "string") return bad("An object of job → model id.");
        const x = (m ?? "").trim();
        if (x.length > 200) return bad(`${k}: model id too long.`);
        if (x) out[k] = x;
      }
      return ok(out);
    }
    case "ai.styleProfiles": {
      if (!v || typeof v !== "object" || Array.isArray(v)) return bad("An object of account → text.");
      const out: Record<string, string> = {};
      for (const [k, t] of Object.entries(v as Record<string, unknown>)) {
        if (typeof t !== "string") return bad("An object of account → text.");
        const x = t.trim();
        if ([...x].length > 2000) return bad("Each writing style can be at most 2000 characters.");
        if (x) out[k] = x;
      }
      return ok(out);
    }
    case "when.morning":
    case "when.afternoon":
    case "when.evening":
    case "when.night":
    case "when.workStart":
    case "when.workEnd":
    case "when.laterLimit":
    case "when.weekendTime": {
      const c = normalizeClock(v);
      return c ? ok(c) : bad("A time like 09:00.");
    }
    case "when.laterHours":
      return intRange(v, 1, 12, "hours");
    case "when.laterStepMinutes":
      return intRange(v, 1, 60, "minutes");
    case "when.dateOrder":
      return v === "dmy" || v === "mdy" ? ok(v) : bad("Day first (dmy) or month first (mdy).");
    case "when.weekStart":
    case "when.weekendDay":
      return intRange(v, 0, 6, "days");
    case "when.homeZone":
      if (v === null || (typeof v === "string" && !v.trim())) return ok(null);
      return typeof v === "string" && v.length <= 64 && /^[A-Za-z0-9/_+-]+$/.test(v.trim()) ? ok(v.trim()) : bad("A time zone like Asia/Kathmandu.");
    case "remind.defaultMode":
      return v === "ifNoReply" || v === "regardless" ? ok(v) : bad("If no reply or regardless.");
    case "remind.auto":
      return v === "off" || v === "external" ? ok(v) : bad("Off or outside my domains.");
    case "remind.autoDays":
      return intRange(v, 1, 7, "days");
    case "remind.weekdaysOnly":
      return typeof v === "boolean" ? ok(v) : bad("On or off.");
    case "layout.readingPane":
      return v === "off" || v === "right" ? ok(v) : bad("Off or right.");
    case "layout.paneListWidth":
      return intRange(v, 300, 1200, "px");
    case "reading.paneMarkReadAfter":
      return PANE_READ_DELAYS.includes(v as PaneReadDelay) ? ok(v) : bad("0, 1, 2 or 5 seconds, or null (only when opened).");
    case "focus.order":
      return v === "smart" || v === "newest" || v === "oldest" ? ok(v) : bad("Smart, newest first or oldest first.");
    case "delight.level":
      return v === "full" || v === "quiet" || v === "off" ? ok(v) : bad("Full, quiet or off.");
    case "delight.baseline":
      return v === "mouse" || v === "shortcuts" || v === "none" ? ok(v) : bad("Mouse, keyboard shortcuts or no estimate.");
    case "delight.today":
    case "insights.enabled":
    case "insights.people":
    case "insights.recap":
    case "attachments.quickLook":
      return typeof v === "boolean" ? ok(v) : bad("On or off.");
    case "insights.range":
      return v === "week" || v === "month" || v === "year" || v === "all" ? ok(v) : bad("Week, month, year or all.");
    case "attachments.saveFolder":
      if (v === null || (typeof v === "string" && !v.trim())) return ok(null);
      return typeof v === "string" && v.length <= 1024 && (v.trim().startsWith("/") || v.trim().startsWith("~/")) ? ok(v.trim()) : bad("A folder like ~/Documents/Invoices.");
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

/** "Receipts & invoices" → "receipts-invoices" (same rule as registry.rs `category_slug`). */
export function categorySlug(name: string): string {
  let s = "";
  for (const c of name.trim().toLowerCase()) {
    if (/[a-z0-9]/.test(c)) s += c;
    else if (s && !s.endsWith("-")) s += "-";
  }
  s = s.replace(/-+$/, "").slice(0, 40).replace(/-+$/, "");
  return !s || s === "none" ? `cat-${name.length}` : s;
}

/** A free id for a new category named `name`, unique among `taken`. */
export function newCategoryId(name: string, taken: string[]): string {
  const base = categorySlug(name || "category");
  if (!taken.includes(base)) return base;
  for (let i = 2; ; i++) {
    const id = `${base.slice(0, 36)}-${i}`;
    if (!taken.includes(id)) return id;
  }
}

/** Mirrors registry.rs `ai_categories`. */
export function validateCategories(v: unknown): Check<AiCategoryDef[]> {
  if (!Array.isArray(v)) return bad("A list of categories.");
  if (v.length > MAX_AI_CATEGORIES) return bad(`At most ${MAX_AI_CATEGORIES} categories.`);
  const out: AiCategoryDef[] = [];
  for (const [i, c] of v.entries()) {
    if (!c || typeof c !== "object") return bad(`Category ${i + 1} isn’t valid.`);
    const o = c as Record<string, unknown>;
    const name = typeof o.name === "string" ? o.name.trim() : "";
    if (!name || [...name].length > 40) return bad(`Category ${i + 1} needs a name of 1–40 characters.`);
    const description = typeof o.description === "string" ? o.description.trim() : "";
    if ([...description].length > 300) return bad(`“${name}”: keep the description under 300 characters.`);
    const id = typeof o.id === "string" && o.id.trim() ? o.id.trim() : categorySlug(name);
    if (!/^[a-z0-9-]{1,40}$/.test(id)) return bad(`“${name}”: id “${id}” must be 1–40 of a–z, 0–9 and -.`);
    if (id === "none") return bad("“none” is reserved.");
    if (out.some((x) => x.id === id)) return bad(`Two categories share the id “${id}”.`);
    out.push({ id, name, description });
  }
  return ok(out);
}

/** Parse a "one per line or comma-separated" text box into entries. */
export function splitEntries(text: string): string[] {
  return text
    .split(/[\s,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}
