// AI-6 "write in my voice" in the UI: the Settings → AI "Your writing style" section, the
// composer bar's "Using your writing style" line + "Set up your writing style" link, and the browser mock's commands.
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { AiStarted, AiStatus } from "../../lib/api";
import type { AccountLive } from "../../app/data";

const opened: (string | undefined)[] = [];
const openedAccounts: (string | undefined)[] = [];
vi.mock("./store", async (orig) => {
  const real = await orig<typeof import("./store")>();
  return {
    ...real,
    openAiSettings: (f?: string, a?: string) => {
      opened.push(f);
      openedAccounts.push(a);
    },
  };
});

const { LEGACY_VOICE_KEY, STYLE_MAX, StyleAccount, StyleLine, StyleSettings, WriteInMyStyle, canSaveStyle, hasStyleProfile, migrateVoicePref, styleBoxId, styleLength, styleSwitchTitle } = await import("./style");
const { describeAiError } = await import("./errors");
const { DEFAULTS, validateSetting } = await import("../settings/schema");

const acc = (id: string, email: string): AccountLive =>
  ({ id, email, displayName: "Alex", provider: "google", color: 1, progress: null }) as unknown as AccountLive;
const status = (over: Partial<AiStatus> = {}): AiStatus => ({ configured: true, defaultModel: "m", perAccountEnabled: { a1: true, a2: false }, provider: "anthropic", ...over });

describe("writing style line (composer bar)", () => {
  it("says the draft uses your style and links to the setup when the account has no profile", () => {
    const html = renderToStaticMarkup(<StyleLine on hasProfile={false} />);
    expect(html).toContain("Using your writing style");
    expect(html).not.toContain("Use my writing style");
    expect(html).not.toContain('type="checkbox"'); // no switch in the bar any more
    expect(html).toContain("Set up your writing style");
    expect(html).toContain("up to 12 of your own sent emails");
    expect(html).toContain("Add writing-style notes in Settings → AI");
  });

  it("no link once a profile exists; the tooltip says the notes are sent", () => {
    const html = renderToStaticMarkup(<StyleLine on hasProfile />);
    expect(html).toContain("Using your writing style");
    expect(html).not.toContain("Set up your writing style");
    expect(html).toContain("Sends your writing-style notes from Settings → AI and up to 12");
    expect(styleSwitchTitle(true)).toContain("ones to these recipients first");
  });

  it("with the setting off: says so and links to Settings → AI", () => {
    const html = renderToStaticMarkup(<StyleLine on={false} hasProfile />);
    expect(html).toContain("Writing style off");
    expect(html).toContain("Settings → AI");
    expect(html).not.toContain("Using your writing style");
  });

  // No DOM here: find the link's onClick in the element tree and call it.
  type El = { props?: { onClick?: () => void; className?: string; children?: unknown } };
  const find = (n: unknown): El | null => {
    if (!n || typeof n !== "object") return null;
    if (Array.isArray(n)) return n.map(find).find(Boolean) ?? null;
    const e = n as El;
    if (e.props?.className === "ai-link") return e;
    return find(e.props?.children);
  };

  it("the setup link opens Settings on the composer's account", () => {
    opened.length = 0;
    openedAccounts.length = 0;
    find(StyleLine({ on: true, hasProfile: false, accountId: "a2" }))?.props?.onClick?.();
    expect(opened).toEqual(["style"]);
    expect(openedAccounts).toEqual(["a2"]);
    expect(styleBoxId("a2")).toBe("ai-style-a2");
  });

  it("the off link opens Settings → AI on the style section", () => {
    opened.length = 0;
    find(StyleLine({ on: false, hasProfile: true, accountId: "a1" }))?.props?.onClick?.();
    expect(opened).toEqual(["style"]);
  });

  it("the setting is on by default and validated as a bool", () => {
    expect(DEFAULTS["ai.useWritingStyle"]).toBe(true);
    expect(validateSetting("ai.useWritingStyle", false)).toEqual({ ok: true, value: false });
    expect(validateSetting("ai.useWritingStyle", "no").ok).toBe(false);
  });

  it("migrates the old per-bar switch's off into the setting once, then drops the key", () => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    });
    const writes: boolean[] = [];
    const w = (on: boolean) => writes.push(on);
    expect(migrateVoicePref(w)).toBeNull(); // nothing stored
    store.set(LEGACY_VOICE_KEY, "1");
    expect(migrateVoicePref(w)).toBeNull(); // the default: nothing to carry
    expect(store.has(LEGACY_VOICE_KEY)).toBe(false);
    store.set(LEGACY_VOICE_KEY, "0");
    expect(migrateVoicePref(w)).toBe(false);
    expect(writes).toEqual([false]);
    expect(store.has(LEGACY_VOICE_KEY)).toBe(false);
    expect(migrateVoicePref(w)).toBeNull(); // once
    expect(writes).toEqual([false]);
    vi.unstubAllGlobals();
  });

  it("Settings → AI shows the Write in my style switch, on by default", () => {
    const html = renderToStaticMarkup(<WriteInMyStyle />);
    expect(html).toContain("Write in my style");
    expect(html).toMatch(/type="checkbox"[^>]*checked/);
  });

  it("reads profiles from the status per account", () => {
    expect(hasStyleProfile(status({ styleProfiles: { a1: true } }), "a1")).toBe(true);
    expect(hasStyleProfile(status({ styleProfiles: { a1: true } }), "a2")).toBe(false);
    expect(hasStyleProfile(status(), "a1")).toBe(false); // older backend
    expect(hasStyleProfile(null, "a1")).toBe(false);
    expect(hasStyleProfile(status({ styleProfiles: { a1: true } }), undefined)).toBe(false);
  });
});

describe("Your writing style (Settings → AI)", () => {
  const accounts = [acc("a1", "alex@acme.test"), acc("a2", "alex@contoso.test")];

  it("one box per account, saved text shown, says what Generate sends and where", () => {
    const html = renderToStaticMarkup(
      <StyleSettings accounts={accounts} status={status()} provider="anthropic" initial={{ a1: "- You sign off with “Thanks, A”." }} />,
    );
    expect(html).toContain("Your writing style");
    expect(html).toContain("alex@acme.test");
    expect(html).toContain("alex@contoso.test");
    expect(html).toContain("- You sign off with “Thanks, A”.");
    expect(html.match(/<textarea/g)?.length).toBe(2);
    expect(html).toContain("Generate from my sent mail");
    expect(html).toContain("about 36 of your recent sent emails");
    expect(html).toContain("to Claude API to write the notes");
    expect(html).toContain("Nothing is saved until you press Save");
    expect(html).toContain("32 / 2,000");
  });

  it("an account with AI off cannot generate", () => {
    const html = renderToStaticMarkup(<StyleAccount account={accounts[1]} enabled={false} provider="openrouter" initial="" />);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Generate from my sent mail/);
    expect(html).toContain("AI is off for this account");
    const on = renderToStaticMarkup(<StyleAccount account={accounts[0]} enabled provider="openrouter" initial="" />);
    expect(on).not.toMatch(/disabled=""[^>]*>Generate/);
    expect(on).toContain("to OpenRouter");
  });

  it("Save (and ⌘↵) never fire mid-generate, mid-save or while loading", () => {
    expect(canSaveStyle("idle", false, true)).toBe(true);
    expect(canSaveStyle("generating", false, true)).toBe(false);
    expect(canSaveStyle("saving", false, true)).toBe(false);
    expect(canSaveStyle("loading", false, true)).toBe(false);
    expect(canSaveStyle("idle", true, true)).toBe(false);
    expect(canSaveStyle("idle", false, false)).toBe(false);
  });

  it("the disclosure says names inside the emails are sent", () => {
    const html = renderToStaticMarkup(<StyleAccount account={accounts[0]} enabled provider="anthropic" initial="" />);
    expect(html).toContain("names in the text included");
    expect(html).not.toContain("recipients removed");
    const sec = renderToStaticMarkup(<StyleSettings accounts={accounts} status={status()} provider="anthropic" initial={{}} />);
    expect(sec).toContain("names inside the emails");
    expect(sec).not.toContain("recipients removed");
  });

  it("Save is disabled until something changed; too long is flagged", () => {
    const html = renderToStaticMarkup(<StyleAccount account={accounts[0]} enabled provider="openrouter" initial="Short." />);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Save/);
    const long = "é".repeat(STYLE_MAX + 5);
    const bad = renderToStaticMarkup(<StyleAccount account={accounts[0]} enabled provider="openrouter" initial={long} />);
    expect(bad).toContain("Too long by 5 characters");
    expect(bad).toContain("is-bad");
    expect(styleLength("  é😀  ")).toBe(2);
  });

  it("the settings schema knows the key and validates like the backend", () => {
    expect(DEFAULTS["ai.styleProfiles"]).toEqual({});
    expect(validateSetting("ai.styleProfiles", { a: "  Warm. ", b: " " })).toEqual({ ok: true, value: { a: "Warm." } });
    expect(validateSetting("ai.styleProfiles", { a: "x".repeat(2001) }).ok).toBe(false);
    expect(validateSetting("ai.styleProfiles", { a: 1 }).ok).toBe(false);
    expect(validateSetting("ai.styleProfiles", ["x"]).ok).toBe(false);
  });

  it("not enough sent mail has its own calm message", () => {
    const v = describeAiError("no-samples", "");
    expect(v?.title).toBe("Not enough sent mail yet");
    expect(v?.next).toBeNull();
  });
});

describe("browser mock (pnpm dev)", () => {
  it("stores profiles, reports them in ai_status, and starts the style request", async () => {
    const handlers = new Map<string, (a: Record<string, unknown>) => Promise<unknown>>();
    const { installAiMock } = await import("./mockAi");
    installAiMock({
      register: (name: string, fn: (a: Record<string, unknown>) => Promise<unknown>) => handlers.set(name, fn),
      emit: () => {},
      params: new URLSearchParams("ai=configured&aifail=0"),
      accounts: () => [{ id: "a1", email: "alex@acme.test", displayName: "Alex Rivera" }],
      threadDetail: () => ({ id: "t", accountId: "a1", subject: "", messages: [] }),
    } as unknown as Parameters<typeof installAiMock>[0]);
    const call = (n: string, a: Record<string, unknown> = {}) => handlers.get(n)!(a);
    expect(await call("ai_style_get", { accountId: "a1" })).toBe("");
    expect(await call("ai_style_set", { accountId: "a1", text: "  Short and warm.  " })).toBe("Short and warm.");
    await expect(call("ai_style_set", { accountId: "a1", text: "x".repeat(2001) })).rejects.toMatchObject({ code: "too-long" });
    expect(((await call("ai_status")) as AiStatus).styleProfiles).toEqual({ a1: true });
    // Generating streams like any request; only the request id, model and provider come back.
    const started = (await call("ai_style_generate", { accountId: "a1" })) as AiStarted;
    expect(started.requestId).toMatch(/^ai-/);
    expect(Object.keys(started).sort()).toEqual(["model", "provider", "requestId"]);
    expect(handlers.has("ai_preview")).toBe(false);
  });
});
