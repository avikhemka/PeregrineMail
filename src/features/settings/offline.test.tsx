// ACC-7: the offline window control renders its choices and saves through settings_set.
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

const set = vi.fn(async (_k: string, v: unknown) => v);
vi.mock("./api", async (orig) => ({
  ...(await orig<typeof import("./api")>()),
  settingsApi: { set: (k: string, v: unknown) => set(k, v), getAll: vi.fn() },
}));

const { bodyWindowLabel } = await import("./sections/Accounts");
const { allGroups } = await import("./registry");
const { DEFAULTS, validateSetting } = await import("./schema");
const { getSetting, setSetting } = await import("./store");

describe("ACC-7 offline window", () => {
  it("defaults to all mail", () => {
    expect(DEFAULTS["sync.bodyWindowDays"]).toBe("all");
  });

  it("validates like the backend", () => {
    expect(validateSetting("sync.bodyWindowDays", "all")).toEqual({ ok: true, value: "all" });
    expect(validateSetting("sync.bodyWindowDays", 30)).toEqual({ ok: true, value: 30 });
    for (const bad of [0, 73001, 1.5, "foo", "30", null]) expect(validateSetting("sync.bodyWindowDays", bad).ok).toBe(false);
  });

  it("Keep mail offline: a select showing the current window, its tip says older bodies download when opened", () => {
    const g = allGroups().find((x) => x.id === "accounts.mail")!;
    expect(g.rows.find((r) => r.id === "accounts.offline")?.tip).toMatch(/download when opened/);
    const html = renderToStaticMarkup(<>{g.render({ accounts: [], values: DEFAULTS, ai: { configured: false, provider: "openrouter", chips: false } })}</>);
    expect(html).toContain('aria-label="Keep mail offline: All mail"');
  });

  it("labels windows, a value from settings.json that is not a preset included", () => {
    expect(bodyWindowLabel(180)).toBe("6 months");
    expect(bodyWindowLabel(1)).toBe("1 day");
    expect(bodyWindowLabel(45)).toBe("45 days");
  });

  it("saves through settings_set", async () => {
    expect(await setSetting("sync.bodyWindowDays", 30)).toEqual({ ok: true });
    expect(set).toHaveBeenCalledWith("sync.bodyWindowDays", 30);
    expect(getSetting("sync.bodyWindowDays")).toBe(30);
    expect(await setSetting("sync.bodyWindowDays", 0)).toEqual({ ok: false, reason: expect.stringContaining("1 to 73000") });
    expect(set).toHaveBeenCalledTimes(1);
  });
});
