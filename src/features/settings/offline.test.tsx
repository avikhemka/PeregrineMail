// ACC-7: the offline window control renders its choices and saves through settings_set.
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

const set = vi.fn(async (_k: string, v: unknown) => v);
vi.mock("./api", async (orig) => ({
  ...(await orig<typeof import("./api")>()),
  settingsApi: { set: (k: string, v: unknown) => set(k, v), getAll: vi.fn() },
}));

const { OfflineWindowView, bodyWindowLabel, parseBodyWindow } = await import("./OfflineWindow");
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

  it("renders the choices with the current one selected, and help about disk space", () => {
    const html = renderToStaticMarkup(<OfflineWindowView value="all" state={{ kind: "idle" }} onChange={() => {}} />);
    for (const l of ["All mail", "1 year", "6 months", "90 days", "30 days"]) expect(html).toContain(l);
    expect(html).toMatch(/<option value="all" selected="">All mail<\/option>/);
    expect(html).toContain("saves disk space");
    const short = renderToStaticMarkup(<OfflineWindowView value={90} state={{ kind: "idle" }} onChange={() => {}} />);
    expect(short).toMatch(/<option value="90" selected="">/);
    expect(short).toContain("fetched from the server when you open them");
    // A value set in settings.json that is not a preset is still shown.
    const odd = renderToStaticMarkup(<OfflineWindowView value={45} state={{ kind: "idle" }} onChange={() => {}} />);
    expect(odd).toMatch(/<option value="45" selected="">45 days<\/option>/);
  });

  it("maps the select value and labels", () => {
    expect(parseBodyWindow("all")).toBe("all");
    expect(parseBodyWindow("365")).toBe(365);
    expect(bodyWindowLabel(180)).toBe("6 months");
    expect(bodyWindowLabel(1)).toBe("1 day");
  });

  it("saves through settings_set", async () => {
    expect(await setSetting("sync.bodyWindowDays", parseBodyWindow("30"))).toEqual({ ok: true });
    expect(set).toHaveBeenCalledWith("sync.bodyWindowDays", 30);
    expect(getSetting("sync.bodyWindowDays")).toBe(30);
    expect(await setSetting("sync.bodyWindowDays", 0)).toEqual({ ok: false, reason: expect.stringContaining("1 to 73000") });
    expect(set).toHaveBeenCalledTimes(1);
  });
});
