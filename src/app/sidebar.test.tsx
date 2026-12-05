// Collapsible sidebar: ⌘\ / palette "Toggle sidebar" / the footer brand button flip
// `layout.sidebarCollapsed`, which persists through settings_set, is cached for the first paint
// and drives `:root[data-sidebar="collapsed"]` (the icon rail in app.css).
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { Mailbox } from "../lib/api";
import type { AccountLive } from "./data";

const set = vi.fn(async (_k: string, v: unknown) => v);
vi.mock("../features/settings/api", async (orig) => ({
  ...(await orig<typeof import("../features/settings/api")>()),
  settingsApi: { set: (k: string, v: unknown) => set(k, v), getAll: vi.fn() },
}));

const toast = vi.fn();
vi.mock("./toasts", async (orig) => ({
  ...(await orig<typeof import("./toasts")>()),
  showToast: (spec: unknown) => toast(spec),
}));

// A minimal DOM root and localStorage (the suite runs in node).
const store = new Map<string, string>();
const root = { dataset: {} as Record<string, string | undefined> };
vi.stubGlobal("document", { documentElement: root });
vi.stubGlobal("localStorage", {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
});
afterAll(() => vi.unstubAllGlobals());

const { Sidebar, railCount, runToggleSidebar } = await import("./Sidebar");
const { applyCachedLayout, applySidebarCollapsed, isSidebarCollapsed } = await import("../features/settings/layout");
const { DEFAULTS, validateSetting } = await import("../features/settings/schema");
const { __resetSettingsStore, getSetting, loadSettings, seedSettings, sidebarCollapsedNow, toggleSidebar } = await import("../features/settings/store");
const { settingsApi } = await import("../features/settings/api");
const { chordFromEvent, displayKeys, keymap, normalizeSequence } = await import("../lib/keys");

const seed = (collapsed: boolean) =>
  seedSettings({ values: { ...DEFAULTS, "layout.sidebarCollapsed": collapsed }, defaults: { ...DEFAULTS }, path: "", warnings: [] });

const account: AccountLive = {
  id: "a1",
  provider: "google",
  email: "me@example.test",
  displayName: "Me",
  color: "account-1",
  state: "idle",
  detail: null,
  progress: null,
} as AccountLive;
const mb = (id: string, role: string | null, unread: number): Mailbox => ({ id, accountId: "a1", name: id, path: id, role, kind: "folder", unread, total: 1000 });

const render = () =>
  renderToStaticMarkup(
    <Sidebar
      view={{ kind: "role", role: "inbox" }}
      onView={() => {}}
      accounts={[account]}
      mailboxes={[mb("INBOX", "inbox", 1234), mb("Sent", "sent", 0)]}
      onAddAccount={() => {}}
      extras={[{ id: "scheduled", title: "Scheduled", cmd: "go.scheduled", group: "records", present: true, active: false, count: 3, note: "Sends at the time you picked.", onClick: () => {} }]}
    />,
  );

describe("collapsible sidebar", () => {
  beforeEach(() => {
    __resetSettingsStore();
    store.clear();
    delete root.dataset.sidebar;
    set.mockClear();
    toast.mockClear();
    vi.stubGlobal("window", { matchMedia: () => ({ matches: false }) });
  });

  it("defaults to expanded and validates like the Rust registry", () => {
    expect(DEFAULTS["layout.sidebarCollapsed"]).toBe(false);
    expect(validateSetting("layout.sidebarCollapsed", true)).toEqual({ ok: true, value: true });
    expect(validateSetting("layout.sidebarCollapsed", "yes").ok).toBe(false);
  });

  it("⌘B and ⌘\\ are the shortcuts (⌘B first, so tooltips and the menu show it); ⌘\\ is read by key or by position", () => {
    expect(keymap.keysFor("layout.toggleSidebar")).toEqual(["mod+b", "mod+backslash"]);
    expect(chordFromEvent({ key: "b", code: "KeyB", metaKey: true })).toBe("mod+b");
    // ⌘B is only the sidebar's in the keymap (the composer body's bold is Editor's own key).
    expect(keymap.commandsFor("mod+b")).toEqual(["layout.toggleSidebar"]);
    expect(chordFromEvent({ key: "\\", code: "Backslash", metaKey: true })).toBe("mod+backslash");
    // A layout where that key types another character still gives ⌘\.
    expect(chordFromEvent({ key: "#", code: "Backslash", metaKey: true })).toBe("mod+backslash");
    expect(normalizeSequence("Cmd+Backslash")).toBe("mod+backslash");
    expect(displayKeys("mod+backslash")).toEqual(["⌘", "\\"]);
    // ⌘⇧\ ("|") is its own chord, not an alias of ⌘\.
    expect(chordFromEvent({ key: "|", code: "Backslash", metaKey: true, shiftKey: true })).toBe("mod+shift+backslash");
    expect(chordFromEvent({ key: "|", code: "Backslash", ctrlKey: true, shiftKey: true })).toBe("ctrl+shift+backslash");
    expect(normalizeSequence("Cmd+Shift+Backslash")).toBe("mod+shift+backslash");
    // Unmodified, | stays the symbol it types.
    expect(chordFromEvent({ key: "|", code: "Backslash", shiftKey: true })).toBe("|");
    // Nothing else claims it.
    const others = keymap.definitions().filter((d) => d.id !== "layout.toggleSidebar" && d.keys.includes("mod+backslash"));
    expect(others).toEqual([]);
    expect(keymap.commands().find((c) => c.id === "layout.toggleSidebar")?.title).toBe("Toggle sidebar");
  });

  it("toggle flips the setting, persists it and sets the root attribute at once", async () => {
    seed(false);
    expect(root.dataset.sidebar).toBeUndefined();
    const p = toggleSidebar();
    // Optimistic: the rail shows before settings_set answers.
    expect(root.dataset.sidebar).toBe("collapsed");
    expect(await p).toEqual({ ok: true });
    expect(set).toHaveBeenCalledWith("layout.sidebarCollapsed", true);
    expect(getSetting("layout.sidebarCollapsed")).toBe(true);
    expect(store.get("pg.sidebar")).toBe("collapsed");
    await toggleSidebar();
    expect(set).toHaveBeenLastCalledWith("layout.sidebarCollapsed", false);
    expect(root.dataset.sidebar).toBeUndefined();
    expect(store.get("pg.sidebar")).toBe("expanded");
  });

  it("a failed save rolls back to the expanded sidebar", async () => {
    seed(false);
    set.mockRejectedValueOnce(new Error("disk full"));
    const r = await toggleSidebar();
    expect(r.ok).toBe(false);
    expect(getSetting("layout.sidebarCollapsed")).toBe(false);
    expect(root.dataset.sidebar).toBeUndefined();
  });

  it("survives a restart: the cached value applies before the first paint, then the setting wins", () => {
    applySidebarCollapsed(true);
    delete root.dataset.sidebar; // a fresh page
    applyCachedLayout();
    expect(root.dataset.sidebar).toBe("collapsed");
    expect(isSidebarCollapsed()).toBe(true);
    // settings.json says expanded (edited by hand): the boot snapshot corrects the cache.
    seed(false);
    expect(root.dataset.sidebar).toBeUndefined();
    expect(store.get("pg.sidebar")).toBe("expanded");
  });

  it("an empty or unreadable cache means expanded", () => {
    applyCachedLayout();
    expect(root.dataset.sidebar).toBeUndefined();
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
    });
    expect(() => applyCachedLayout()).not.toThrow();
    expect(root.dataset.sidebar).toBeUndefined();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
    });
  });

  it("the toggle button says what it will do, with its shortcut", () => {
    seed(false);
    let html = render();
    expect(html).toMatch(/<button class="sb-toggle"[^>]*data-tip="Collapse sidebar" data-cmd="layout.toggleSidebar"[^>]*aria-label="Collapse sidebar"[^>]*aria-expanded="true"/);
    seed(true);
    html = render();
    expect(html).toMatch(/<button class="sb-toggle"[^>]*data-tip="Expand sidebar" data-cmd="layout.toggleSidebar"[^>]*aria-label="Expand sidebar"[^>]*aria-expanded="false"/);
  });

  it("the rail keeps counts as short badges and names + go-to commands (their keys) as tooltips", () => {
    seed(true);
    const html = render();
    // Inbox: the full count for the expanded sidebar and its tooltip, "99+" for the rail badge.
    expect(html).toContain(`data-short="99+"`);
    expect(html).toContain(`data-tip="1,234 unread"`);
    expect(html).toContain(`data-short="3"`); // Scheduled waiting
    // The badge is not hoverable, so the item's own tooltip carries the full count.
    expect(html).toContain(`data-tip="Inbox  ·  1,234 unread" data-cmd="go.inbox" aria-label="Inbox  ·  1,234 unread"`);
    expect(html).toContain(`data-tip="Scheduled  ·  3 waiting\nSends at the time you picked." data-cmd="go.scheduled" aria-label="Scheduled  ·  3 waiting"`);
    expect(html).toContain(`data-tip="Sent" data-cmd="go.sent" aria-label="Sent"`);
    // The account is a disc with its initial, and a tooltip with the name and address, then
    // the sync status.
    expect(html).toContain("sb-acc-dot");
    expect(html).toMatch(/<span class="sb-acc-initial">E<\/span>/);
    expect(html).toContain(`data-tip="Me &lt;me@example.test&gt;\nUp to date"`);
  });

  it("when settings fail to load, the store follows the layout painted from the cache", async () => {
    applySidebarCollapsed(true); // pg.sidebar = collapsed from an earlier session
    vi.mocked(settingsApi.getAll).mockRejectedValueOnce(new Error("unreadable settings.json"));
    await loadSettings();
    expect(root.dataset.sidebar).toBe("collapsed");
    expect(getSetting("layout.sidebarCollapsed")).toBe(true);
    expect(render()).toMatch(/aria-label="Expand sidebar"[^>]*aria-expanded="false"/);
    // The first ⌘\ expands (not a dead press that writes true).
    await toggleSidebar();
    expect(set).toHaveBeenLastCalledWith("layout.sidebarCollapsed", false);
    expect(root.dataset.sidebar).toBeUndefined();
  });

  it("before settings load, the button and the toggle follow the cached paint", async () => {
    applySidebarCollapsed(true);
    expect(sidebarCollapsedNow()).toBe(true);
    expect(render()).toMatch(/aria-label="Expand sidebar"/);
    await toggleSidebar();
    expect(set).toHaveBeenLastCalledWith("layout.sidebarCollapsed", false);
    expect(root.dataset.sidebar).toBeUndefined();
  });

  it("a failed save is reported with its reason, not only rolled back", async () => {
    seed(false);
    set.mockRejectedValueOnce(new Error("disk full"));
    runToggleSidebar();
    await vi.waitFor(() => expect(toast).toHaveBeenCalled());
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ tone: "danger", text: "Couldn’t save the sidebar layout", detail: expect.stringContaining("disk full") }));
    expect(getSetting("layout.sidebarCollapsed")).toBe(false);
  });

  it("in a narrow window (automatic rail) the toggle declines and says why; the setting is unchanged", async () => {
    seed(false);
    vi.stubGlobal("window", { matchMedia: (q: string) => ({ matches: q === "(max-width: 860px)" }) });
    runToggleSidebar();
    expect(set).not.toHaveBeenCalled();
    expect(getSetting("layout.sidebarCollapsed")).toBe(false);
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ text: "The window is too narrow for the full sidebar" }));
    seed(true);
    runToggleSidebar();
    expect(set).not.toHaveBeenCalled();
    expect(getSetting("layout.sidebarCollapsed")).toBe(true);
  });

  it("a wide window toggles without a toast", async () => {
    seed(false);
    runToggleSidebar();
    await vi.waitFor(() => expect(set).toHaveBeenCalledWith("layout.sidebarCollapsed", true));
    await Promise.resolve();
    expect(toast).not.toHaveBeenCalled();
  });

  it("railCount caps at three characters", () => {
    expect(railCount(1)).toBe("1");
    expect(railCount(99)).toBe("99");
    expect(railCount(100)).toBe("99+");
    expect(railCount(12345)).toBe("99+");
  });
});
