// The redesigned sidebar (docs/sidebar-redesign.md §10.2): groups and order, the count rule,
// Scheduled's promotion, More, the Labels tree, account short names and initials, the sync
// glyph, the attention slot, the footer brand, fold persistence and the generated chord hint.
// Rendered on the server (no DOM): markup and pure helpers.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { Mailbox } from "../lib/api";
import type { AccountLive } from "./data";

vi.mock("../features/settings/api", async (orig) => ({
  ...(await orig<typeof import("../features/settings/api")>()),
  settingsApi: { set: vi.fn(async (_k: string, v: unknown) => v), getAll: vi.fn() },
}));
vi.mock("./toasts", async (orig) => ({ ...(await orig<typeof import("./toasts")>()), showToast: () => 1 }));
vi.mock("./data", () => ({ useAppData: () => ({ reloadAccounts: async () => {} }) }));

const store = new Map<string, string>();
const root = { dataset: {} as Record<string, string | undefined> };
vi.stubGlobal("document", { documentElement: root });
const storage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
};
vi.stubGlobal("localStorage", storage);
vi.stubGlobal("window", { matchMedia: () => ({ matches: false }) });
afterAll(() => vi.unstubAllGlobals());

const { Sidebar, attentionItems, syncGlyph, SyncIndicator } = await import("./Sidebar");
const { accountShortName, accountInitials, ROLE_VIEWS } = await import("../lib/format");
const { buildLabelTree, labelKeys } = await import("../lib/labelTree");
const { readFolds, writeFolds, pruneFolds, FOLDS_KEY } = await import("./sidebarFolds");
const { chordOptions } = await import("./chordHint");
const { DEFAULTS } = await import("../features/settings/schema");
const { __resetSettingsStore, seedSettings } = await import("../features/settings/store");
const { keymap } = await import("../lib/keys");

const seed = (collapsed: boolean) =>
  seedSettings({ values: { ...DEFAULTS, "layout.sidebarCollapsed": collapsed }, defaults: { ...DEFAULTS }, path: "", warnings: [] });

const acc = (id: string, email: string, over: Partial<AccountLive> = {}): AccountLive =>
  ({ id, provider: "google", email, displayName: "Sam Rivera", color: "account-1", state: "idle", detail: null, progress: null, ...over }) as AccountLive;
let n = 0;
const mb = (accountId: string, path: string, role: string | null, unread = 0, total = 100): Mailbox => ({
  id: `${accountId}:${path}:${++n}`,
  accountId,
  name: path,
  path,
  role,
  kind: "label",
  unread,
  total,
});

const A = acc("a1", "sam@northwind.dev");
const B = acc("a2", "s.rivera@larkhill.co");
const base = [mb("a1", "INBOX", "inbox", 105), mb("a1", "[Gmail]/Sent Mail", "sent"), mb("a1", "[Gmail]/Trash", "trash"), mb("a2", "Inbox", "inbox", 7)];

type Extra = Parameters<typeof Sidebar>[0]["extras"];
const scheduled = (present: boolean, count = 0, danger = false): NonNullable<Extra>[number] => ({
  id: "scheduled",
  title: "Scheduled",
  cmd: "go.scheduled",
  group: "records",
  present,
  active: false,
  count,
  danger,
  note: "Sends at the time you picked.",
  onClick: () => {},
});

function render(p: Partial<Parameters<typeof Sidebar>[0]> = {}) {
  return renderToStaticMarkup(
    <Sidebar
      view={{ kind: "role", role: "inbox" }}
      onView={() => {}}
      accounts={[A, B]}
      mailboxes={base}
      onAddAccount={() => {}}
      extras={[scheduled(false)]}
      thinkLater={{ count: 3, parkedUnread: 0 }}
      {...p}
    />,
  );
}

/** The view ids of a group, in order. */
const group = (html: string, g: string) => {
  const m = new RegExp(`<ul class="sb-list sb-group" data-group="${g}">([^]*?)</ul>(?=<div class="sb-sep)`).exec(html);
  return [...(m?.[1] ?? "").matchAll(/data-view="([a-z]+)"/g)].map((x) => x[1]);
};

beforeEach(() => {
  __resetSettingsStore();
  store.clear();
  delete root.dataset.sidebar;
  delete root.dataset.rail;
  seed(false);
});

describe("groups, order and counts", () => {
  it("work, then records; Trash and Spam wait under More", () => {
    const html = render();
    expect(group(html, "work")).toEqual(["inbox", "thinklater", "snoozed"]);
    expect(group(html, "records")).toEqual(["starred", "drafts", "sent", "all"]);
    expect(html).toContain(`data-fold="more"`);
    // More is closed by default: its rows are not mounted, but its keys are named.
    expect(html).not.toContain(`data-view="trash"`);
    expect(ROLE_VIEWS.map((r) => r.group)).toEqual(["work", "work", "work", "records", "records", "records", "records", "more", "more"]);
  });

  it("only Inbox and Think later carry a count", () => {
    const html = render();
    const counted = [...html.matchAll(/data-view="([a-z]+)"[^]*?<\/button>/g)].filter((m) => m[0].includes("sb-count")).map((m) => m[1]);
    expect(counted).toEqual(["inbox", "thinklater"]);
    expect(html).toContain(`data-tip="Inbox  ·  112 unread" data-cmd="go.inbox"`);
    expect(html).toContain(`data-tip="Think later  ·  3 to think about\nParked with no date. Back when you choose." data-cmd="go.thinkLater" aria-label="Think later  ·  3 to think about"`);
    expect(html).toContain(`data-tip="Reminders\nSnoozed or reminded. Back at the time you picked." data-cmd="go.snoozed" aria-label="Reminders"`);
  });

  it("Scheduled sits in records between Drafts and Sent while present, else under More; failed sends are danger", () => {
    let html = render({ extras: [scheduled(true, 2)] });
    expect(group(html, "records")).toEqual(["starred", "drafts", "scheduled", "sent", "all"]);
    expect(html).toContain(`data-tip="Scheduled  ·  2 waiting\nSends at the time you picked."`);
    expect(html).toMatch(/class="sb-count sb-count--neutral" data-short="2"/);
    html = render({ extras: [scheduled(true, 1, true)] });
    expect(html).toMatch(/class="sb-count sb-count--danger" data-short="1"/);
    html = render({ extras: [scheduled(false)] });
    expect(group(html, "records")).not.toContain("scheduled");
    expect(html).toMatch(/<kbd class="sb-key"># ! O<\/kbd>/);
  });

  it("More closed with Trash active: the head is selected, reads More · Trash and has aria-current", () => {
    const html = render({ view: { kind: "role", role: "trash" } });
    expect(html).toMatch(/class="sb-item sb-fold-head sb-more is-active has-key"[^>]*aria-label="More, Trash"[^>]*aria-expanded="false"[^>]*aria-current="page"/);
    expect(html).toContain(`<span class="sb-fold-active"> · Trash</span>`);
  });

  it("More open: the real row carries aria-current", () => {
    store.set(FOLDS_KEY, JSON.stringify(["more"]));
    const html = render({ view: { kind: "role", role: "trash" } });
    expect(html).toMatch(/class="sb-item is-active has-key"[^>]*aria-current="page" data-view="trash"/);
    expect(html).not.toMatch(/sb-more is-active/);
  });

  it("no title= anywhere in the sidebar markup", () => {
    store.set(FOLDS_KEY, JSON.stringify(["more", "labels", "accounts", "acc:a1"]));
    const html = render({ mailboxes: [...base, mb("a1", "Receipts", null, 2), mb("a2", "Receipts", null, 1)] });
    expect(html).not.toMatch(/\stitle=/);
    seed(true);
    expect(render()).not.toMatch(/\stitle=/);
  });
});

describe("Labels tree", () => {
  const T = (paths: [string, string, number?][]) => buildLabelTree(paths.map(([a, p, u]) => mb(a, p, null, u ?? 0)));

  it("synthesises a missing parent; Projects/Atlas/Design sits under Projects, not Personal/Health", () => {
    const t = T([["a1", "Personal/Health"], ["a1", "Projects/Atlas/Design"], ["a1", "Projects/Atlas/Eng"]]);
    expect(t.map((x) => x.name)).toEqual(["Personal", "Projects"]);
    const projects = t[1];
    expect(projects.mailboxes).toEqual([]); // synthesised: folds only
    expect(projects.children[0].name).toBe("Atlas");
    expect(projects.children[0].children.map((x) => x.name)).toEqual(["Design", "Eng"]);
    expect(t[0].children.map((x) => x.name)).toEqual(["Health"]);
  });

  it("sorts numerically and case-insensitively", () => {
    const t = T([["a1", "Travel/2026"], ["a1", "Travel/2025"], ["a1", "Travel/10"], ["a1", "beta"], ["a1", "Alpha"]]);
    expect(t.map((x) => x.name)).toEqual(["Alpha", "beta", "Travel"]);
    expect(t[2].children.map((x) => x.name)).toEqual(["10", "2025", "2026"]);
  });

  it("merges a path across accounts case-insensitively, one child per account", () => {
    const t = T([["a1", "Receipts", 2], ["a2", "receipts", 3]]);
    expect(t).toHaveLength(1);
    expect(t[0].mailboxes.map((m) => m.accountId)).toEqual(["a1", "a2"]);
    expect(t[0].unread).toBe(5);
    store.set(FOLDS_KEY, JSON.stringify(["labels", "label:receipts"]));
    const html = render({ mailboxes: [...base, mb("a1", "Receipts", null, 2), mb("a2", "receipts", null, 3)] });
    expect(html).toContain(`data-tip="Receipts · 2 accounts · 5 unread"`);
    expect(html.match(/sb-labelrow--acc/g)).toHaveLength(2);
    expect(html).toMatch(/<span class="sb-label">northwind\.dev<\/span>/);
    expect(html).toMatch(/<span class="sb-label-dots" aria-hidden="true"><span class="sb-acc-dot"[^>]*><\/span><span class="sb-acc-dot"/);
  });

  it("leaves out roles, Gmail's container and provider system folders", () => {
    const t = buildLabelTree([
      mb("a1", "INBOX", "inbox"),
      mb("a1", "[Gmail]", null),
      mb("a1", "[Gmail]/Important", null),
      mb("a2", "Conversation History", null),
      mb("a2", "Sync Issues/Conflicts", null),
      mb("a2", "RSS Feeds", null),
      mb("a2", "Outbox", null),
      mb("a2", "Clients", null),
    ]);
    expect(t.map((x) => x.path)).toEqual(["Clients"]);
  });

  it("a closed parent rolls up its descendants' unread; an open one shows its own", () => {
    const t = T([["a1", "Clients", 1], ["a1", "Clients/Acme", 4], ["a1", "Clients/Globex/Old", 2]]);
    expect(t[0].unread).toBe(1);
    expect(t[0].unreadDeep).toBe(7);
    store.set(FOLDS_KEY, JSON.stringify(["labels"]));
    const mbs = [...base, mb("a1", "Clients", null, 1), mb("a1", "Clients/Acme", null, 4)];
    let html = render({ mailboxes: mbs });
    expect(html).toMatch(/data-path="Clients"[^]*?class="sb-count sb-count--deep" data-short="5"/);
    store.set(FOLDS_KEY, JSON.stringify(["labels", "label:clients"]));
    html = render({ mailboxes: mbs });
    expect(html).toMatch(/data-path="Clients"[^]*?class="sb-count" data-short="1"/);
    expect(html).toMatch(/role="treeitem" aria-level="2"/);
  });

  it("no Labels fold without labels; closed Labels with a label active reads Labels · name", () => {
    expect(render()).not.toContain(`data-fold="labels"`);
    const r = mb("a1", "Receipts", null);
    const html = render({ mailboxes: [...base, r], view: { kind: "mailbox", id: r.id } });
    expect(html).toMatch(/aria-label="Labels, Receipts"[^>]*aria-expanded="false"[^>]*aria-current="page"/);
    // A closed fold mounts nothing.
    expect(html).not.toContain("sb-tree");
  });
});

describe("accounts", () => {
  it("short names: unique domain, else unique local part, else the address", () => {
    const x = acc("x", "sam@northwind.dev");
    const y = acc("y", "ana@northwind.dev");
    const z = acc("z", "sam@larkhill.co");
    expect(accountShortName(x, [x, z])).toBe("northwind.dev");
    expect(accountShortName(x, [x, y])).toBe("sam");
    const w = acc("w", "sam@northwind.dev");
    expect(accountShortName(x, [x, w])).toBe("sam@northwind.dev");
  });

  it("rail initials: one letter, two when another account starts the same", () => {
    expect(accountInitials([A, B])).toEqual(new Map([["a1", "N"], ["a2", "L"]]));
    const C = acc("a3", "me@nimbus.io");
    expect(accountInitials([A, B, C]).get("a1")).toBe("No");
    expect(accountInitials([A, B, C]).get("a3")).toBe("Ni");
  });

  it("the + on the Accounts head with accounts; the full Add account row with none", () => {
    let html = render();
    expect(html).toMatch(/<div class="sb-fold-row"><button class="sb-item sb-fold-head"[^>]*aria-label="Accounts"[^]*?<button class="sb-add"/);
    html = render({ accounts: [], mailboxes: [] });
    expect(html).toMatch(/<button class="sb-item sb-add sb-add--row"[^>]*aria-label="Add account"/);
    expect(html).not.toContain(`data-fold="accounts"`);
  });

  it("an open account: the row is its inbox, the chevron folds its role folders under Peregrine's names", () => {
    store.set(FOLDS_KEY, JSON.stringify(["accounts", "acc:a1"]));
    const html = render({ view: { kind: "mailbox", id: base[0].id } });
    expect(html).toMatch(/class="sb-item sb-acc-head is-active"[^>]*data-tip="Sam Rivera &lt;sam@northwind\.dev&gt;\nUp to date"[^>]*aria-current="page"/);
    expect(html).toMatch(/class="sb-acc-fold"[^>]*aria-expanded="true"/);
    expect(html).toContain(`data-tip="[Gmail]/Sent Mail · 100 conversations"`);
    expect([...html.matchAll(/sb-subitem[^>]*>.*?<span class="sb-label">([^<]+)</g)].map((m) => m[1])).toEqual(["Sent", "Trash"]);
  });

  it("account counts need the per-account parked count, so they never disagree with Inbox", () => {
    store.set(FOLDS_KEY, JSON.stringify(["accounts"]));
    expect(render()).not.toMatch(/sb-acc-head[^]*?sb-count/);
    const html = render({ thinkLater: { count: 3, parkedUnread: 5, parkedUnreadBy: (id) => (id === "a1" ? 5 : 0) } });
    expect(html).toMatch(/sb-acc-name">northwind\.dev<[^]*?data-tip="100 unread">100</);
  });
});

describe("sync glyph and attention", () => {
  it("no glyph for a healthy sync; one for needs-auth, error, offline, stopped and first sync", () => {
    expect(syncGlyph("idle", false)).toBeNull();
    expect(syncGlyph("syncing", false)).toBeNull();
    expect(syncGlyph("starting", false)).toBeNull();
    expect(syncGlyph("needs-auth", false)).toBe("danger");
    expect(syncGlyph("error", false)).toBe("danger");
    expect(syncGlyph("offline", false)).toBe("ring");
    expect(syncGlyph("stopped", false)).toBe("ring");
    expect(syncGlyph("syncing", true)).toBe("spin");
    expect(renderToStaticMarkup(<SyncIndicator account={A} />)).toBe("");
    expect(renderToStaticMarkup(<SyncIndicator account={{ ...A, state: "syncing" }} />)).toBe("");
    expect(renderToStaticMarkup(<SyncIndicator account={{ ...A, state: "error" }} />)).toMatch(/role="status"/);
  });

  it("empty when healthy; most severe first; first sync only before any mail is counted", () => {
    expect(attentionItems([A, B], base)).toEqual([]);
    const first = acc("a3", "x@y.z", { state: "syncing", progress: { folder: null, fraction: 0.6 } });
    const items = attentionItems([first, { ...B, state: "error" }, { ...A, state: "needs-auth" }], base);
    expect(items.map((x) => x.kind)).toEqual(["auth", "error", "first"]);
    expect(items[2]).toMatchObject({ pct: 60 });
    expect(attentionItems([{ ...A, state: "syncing" }], base)).toEqual([]);
    expect(attentionItems([{ ...A, state: "offline" }, { ...B, state: "offline" }], base).map((x) => x.kind)).toEqual(["offline"]);
  });

  it("the slot renders nothing when healthy, the sign-in alert for needs-auth, and +N more past two", () => {
    expect(render()).not.toContain("sb-status");
    let html = render({ accounts: [A, { ...B, state: "needs-auth" }] });
    expect(html).toMatch(/<div class="sb-status"><div class="sb-acc-alert" role="alert"><span class="sb-acc-alert-text">larkhill\.co needs sign-in/);
    const C = acc("a3", "c@c.example", { state: "error" });
    const D = acc("a4", "d@d.example", { state: "stopped" });
    html = render({ accounts: [{ ...A, state: "needs-auth" }, C, D] });
    expect(html).toContain(">+2 more</button>");
    expect(html.match(/sb-acc-alert"/g)).toHaveLength(1);
  });
});

describe("footer brand", () => {
  it("expanded: mark plus wordmark in one toggle button; the narrow-window mark is there too", () => {
    const html = render();
    expect(html).toMatch(/<div class="sb-foot"><button class="sb-toggle" data-tip="Collapse sidebar" data-cmd="layout.toggleSidebar" aria-label="Collapse sidebar" aria-expanded="true"><span class="sb-brand"><svg[^]*?<\/span><span class="sb-wordmark">Peregrine<\/span><span class="sb-toggle-glyph">/);
    expect(html).toMatch(/<span class="sb-foot-mark" data-tip="Peregrine" aria-hidden="true"><svg/);
    // The brand is no longer in the title bar row.
    expect(html).toContain(`<div class="sb-top" data-tauri-drag-region="true"></div>`);
  });

  it("collapsed: the rail, account discs and flyout triggers; no sub-lists", () => {
    store.set(FOLDS_KEY, JSON.stringify(["more", "labels", "accounts", "acc:a1"]));
    seed(true);
    expect(root.dataset.rail).toBe("collapsed");
    const html = render({ mailboxes: [...base, mb("a1", "Receipts", null)] });
    expect(html).toMatch(/aria-label="Expand sidebar" aria-expanded="false"/);
    expect(html).toContain(`data-flyout="more"`);
    expect(html).toContain(`data-flyout="labels"`);
    expect(html).toContain(`data-flyout="acc:a1"`);
    expect(html).not.toContain("sb-fold-body");
    expect(html).not.toContain("sb-subitem");
    expect(html).not.toContain("sb-tree");
    expect(html.match(/class="sb-count[^"]*"/g)).toHaveLength(2); // Inbox and Think later
  });
});

describe("fold persistence", () => {
  it("round trips, prunes stale ids, and reads as all closed when storage throws", () => {
    writeFolds(new Set(["labels", "acc:a1", "label:clients"]));
    expect(readFolds()).toEqual(new Set(["labels", "acc:a1", "label:clients"]));
    expect(pruneFolds(readFolds(), new Set(["a2"]), labelKeys([mb("a1", "Travel", null)]))).toEqual(new Set(["labels"]));
    store.set(FOLDS_KEY, "{not json");
    expect(readFolds()).toEqual(new Set());
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
    });
    expect(readFolds()).toEqual(new Set());
    expect(() => writeFolds(new Set(["more"]))).not.toThrow();
    expect(render()).not.toContain("sb-fold-body");
    vi.stubGlobal("localStorage", storage);
  });

  it("caps the stored list", () => {
    writeFolds(new Set(Array.from({ length: 900 }, (_, i) => `label:x${i}`)));
    expect(readFolds().size).toBe(500);
  });
});

describe("chord hint", () => {
  it("is generated from the keymap: only Focus with the sidebar on screen, every jump in focus mode", () => {
    expect(chordOptions(true)).toEqual([{ key: "F", title: "Focus mode" }]);
    const all = chordOptions(false);
    expect(all.map((o) => o.title)).toEqual(expect.arrayContaining(["Inbox", "Trash", "Spam", "Reminders", "Think later", "Scheduled", "All mail", "Focus mode"]));
    expect(all.find((o) => o.title === "Trash")?.key).toBe("#");
    expect(all.some((o) => o.title === "Snoozed")).toBe(false);
  });

  it("follows a remap", () => {
    const before = keymap.keysFor("go.trash");
    keymap.bind("go.trash", ["g x"]);
    try {
      expect(chordOptions(false).find((o) => o.title === "Trash")?.key).toBe("X");
      const html = render();
      expect(html).toMatch(/<kbd class="sb-key">X ! O<\/kbd>/);
    } finally {
      keymap.bind("go.trash", before);
    }
  });
});

describe("budgets (§10.4)", () => {
  // The sidebar's own work per render (server-render timing in node is dominated by string
  // building and JIT noise; the in-browser numbers are measured with the screenshots).
  const many = (k: number) => ["a1", "a2", "a3"].flatMap((a) => Array.from({ length: k }, (_, i) => mb(a, `Group ${i % 20}/Label ${i}`, null, i % 7)));
  const median = (fn: () => void) => {
    const xs: number[] = [];
    for (let i = 0; i < 15; i++) {
      const t = performance.now();
      fn();
      xs.push(performance.now() - t);
    }
    return xs.sort((a, b) => a - b)[7];
  };

  it("folds closed: the label check over 3 × 300 labels costs well under a millisecond", async () => {
    const { hasLabels } = await import("../lib/labelTree");
    const mbs = [...base, ...many(300)];
    expect(median(() => hasLabels(mbs))).toBeLessThan(1);
  });

  it("Labels open: the tree of 3 × 300 labels builds in under 8 ms", () => {
    const mbs = [...base, ...many(300)];
    buildLabelTree(mbs);
    expect(median(() => buildLabelTree(mbs))).toBeLessThan(8);
  });
});
