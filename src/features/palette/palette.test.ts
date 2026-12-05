import { describe, expect, it } from "vitest";
import { match, rank, recencyBoost, recordUse, type UsageMap } from "./fuzzy";
import { commandItems, contactItems, looksLikeQuery, mailboxItems, recentItems, splitItems } from "./items";
import { emptyQueryRows, queryRows } from "./rows";
import { Keymap, M1_COMMANDS, M2_COMMANDS, M3_COMMANDS, M4_COMMANDS, type CommandInfo } from "../../lib/keys";
import type { AccountSummary, Mailbox } from "../../lib/api";

const NOW = 1_800_000_000_000;
const DAY = 86_400_000;

function commands(): CommandInfo[] {
  const km = new Keymap();
  for (const c of [...M1_COMMANDS, ...M2_COMMANDS, ...M3_COMMANDS]) km.define(c);
  return km.commands();
}

const titles = (q: string, usage: UsageMap = {}) =>
  rank(commandItems(commands()), q, usage, NOW).map((r) => r.item.title);

describe("Remind me: the old words still find it (docs/remind-me.md §7)", () => {
  const m4 = () => {
    const km = new Keymap();
    for (const c of [...M1_COMMANDS, ...M4_COMMANDS]) km.define(c);
    return commandItems(km.commands());
  };
  const top = (q: string, n = 1) => rank(m4(), q, {}, NOW).slice(0, n).map((r) => r.item.title);
  it("snooze finds Remind me… and Reminders; unsnooze finds Remove reminder", () => {
    expect(top("snooze", 2)).toEqual(expect.arrayContaining(["Remind me…", "Go to Reminders"]));
    expect(top("unsnooze")).toEqual(["Remove reminder (in Reminders)"]);
    expect(top("remind me")).toEqual(["Remind me…"]);
    expect(top("follow up", 3)).toContain("Remind me…");
  });
  it("the old palette-only Remind me… (remind.open) is not listed", () => {
    expect(m4().some((i) => i.title.includes("alias of H"))).toBe(false);
  });
});

describe("fuzzy match", () => {
  it("orders tiers: exact > prefix > word start > substring > initials > scattered", () => {
    const s = (q: string, t: string) => match(q, t)!.score;
    expect(s("trash", "Trash")).toBeGreaterThan(s("tra", "Trash"));
    expect(s("tra", "Trash")).toBeGreaterThan(s("tra", "Go to Trash"));
    expect(s("tra", "Go to Trash")).toBeGreaterThan(s("gtt", "Go to Trash"));
    expect(s("gtt", "Go to Trash")).toBeGreaterThan(s("ras", "Go to Trash"));
    expect(s("ras", "Go to Trash")).toBeGreaterThan(s("gotsh", "Go to Trash"));
    expect(match("xyz", "Go to Trash")).toBeNull();
  });

  it("returns highlight positions", () => {
    expect(match("dra", "Go to Drafts")!.hits).toEqual([6, 7, 8]);
    expect(match("gtd", "Go to Drafts")!.hits).toEqual([0, 3, 6]);
    expect(match("drafts go", "Go to Drafts")!.hits).toEqual([0, 1, 6, 7, 8, 9, 10, 11]);
  });
});

describe("palette ranking", () => {
  it("finds every go-to of NAV-4 by name", () => {
    for (const [q, want] of [
      ["go inbox", "Go to Inbox"],
      ["go starred", "Go to Starred"],
      ["go drafts", "Go to Drafts"],
      ["go sent", "Go to Sent"],
      ["go done", "Go to All mail (Done)"],
      ["go trash", "Go to Trash"],
      ["go spam", "Go to Spam"],
      ["inbox", "Go to Inbox"],
      ["drafts", "Go to Drafts"],
    ]) {
      expect(titles(q)[0], q).toBe(want);
    }
  });

  it("matches aliases (keywords) when the title doesn't", () => {
    expect(titles("delete")[0]).toBe("Trash");
    expect(titles("new message")[0]).toBe("Compose");
    expect(titles("find").slice(0, 3)).toContain("Search mail");
    expect(titles("filter")[0]).toBe("Search mail");
  });

  it("'done' finds both Mark done and the Done go-to", () => {
    // "Send and mark done" (⌘↵ in the composer, resolved from the setting) also matches.
    expect(titles("done").slice(0, 3)).toEqual(expect.arrayContaining(["Go to All mail (Done)", "Mark done"]));
  });

  it("initials work", () => {
    expect(titles("gti")[0]).toBe("Go to Inbox");
  });

  it("recency boost lifts a recently picked command over a slightly better match", () => {
    const base = titles("s");
    const starIdx = base.indexOf("Star or unstar");
    expect(starIdx).toBeGreaterThan(0);
    const usage = recordUse(recordUse({}, "cmd:triage.star", NOW - 1000), "cmd:triage.star", NOW - 500);
    expect(titles("s", usage)[0]).toBe("Star or unstar");
  });

  it("recency decays with age and grows with use", () => {
    expect(recencyBoost({ n: 1, at: NOW }, NOW)).toBeGreaterThan(recencyBoost({ n: 1, at: NOW - 7 * DAY }, NOW));
    expect(recencyBoost({ n: 20, at: NOW }, NOW)).toBeGreaterThan(recencyBoost({ n: 1, at: NOW }, NOW));
    expect(recencyBoost(undefined, NOW)).toBe(0);
  });

  it("usage history is bounded", () => {
    let u: UsageMap = {};
    for (let i = 0; i < 260; i++) u = recordUse(u, `k${i}`, NOW + i);
    expect(Object.keys(u).length).toBe(200);
    expect(u.k259).toBeTruthy();
    expect(u.k0).toBeUndefined();
  });

  it("never lists the palette itself, and shows shortcuts", () => {
    const items = commandItems(commands());
    expect(items.some((i) => i.key === "cmd:palette.open")).toBe(false);
    expect(items.find((i) => i.key === "cmd:go.inbox")!.keys).toEqual(["g i"]);
    expect(items.find((i) => i.key === "cmd:search.open")!.keys).toEqual(["/"]);
  });
});

const accounts: AccountSummary[] = [
  { id: "a1", provider: "google", email: "alex@acme.test", displayName: "Alex", color: "account-1", state: "idle", detail: null },
  { id: "a2", provider: "microsoft", email: "alex@contoso.test", displayName: "Alex", color: "account-2", state: "idle", detail: null },
];
const mb = (id: string, accountId: string, path: string, role: string | null, kind: "folder" | "label" = "folder"): Mailbox => ({
  id,
  accountId,
  name: path.split("/").pop()!,
  path,
  role,
  kind,
  unread: 0,
  total: 0,
});
const mailboxes = [
  mb("m1", "a1", "INBOX", "inbox", "label"),
  mb("m2", "a1", "Receipts", null, "label"),
  mb("m3", "a1", "[Gmail]/Starred", "starred", "label"),
  mb("m4", "a2", "Inbox", "inbox"),
  mb("m5", "a2", "Projects/Kestrel", null),
  mb("m6", "a1", "Peregrine", null, "label"),
];

describe("palette items", () => {
  it("lists folders and labels per account, hiding the Gmail Starred label and Peregrine container", () => {
    const items = mailboxItems(mailboxes, accounts, () => "red");
    expect(items.map((i) => i.title)).toEqual(["INBOX", "Receipts", "Inbox", "Projects/Kestrel"]);
    expect(items.find((i) => i.title === "Receipts")).toMatchObject({ tag: "Label", detail: "alex@acme.test", action: { kind: "view", view: { kind: "mailbox", id: "m2" } } });
    expect(items.find((i) => i.title === "Projects/Kestrel")!.tag).toBe("Folder");
  });

  it("finds a nested folder by its last part", () => {
    const r = rank(mailboxItems(mailboxes, accounts, () => ""), "kes", {}, NOW);
    expect(r[0].item.title).toBe("Projects/Kestrel");
  });

  it("splits only when there are real splits", () => {
    expect(splitItems(null)).toEqual([]);
    expect(splitItems([{ id: "other", name: "Other", unread: 0, total: 0, rules: null, error: null }])).toEqual([]);
    const s = splitItems([
      { id: "s1", name: "Team", unread: 3, total: 9, rules: { from: ["acme.test"] }, error: null },
      { id: "other", name: "Other", unread: 0, total: 0, rules: null, error: null },
    ]);
    expect(s.map((x) => x.title)).toEqual(["Team", "Other"]);
    expect(s[0].action).toEqual({ kind: "view", view: { kind: "split", id: "s1" } });
  });

  it("contacts compose, recent searches search", () => {
    const c = contactItems([{ name: "Ana Pérez", email: "ana@x.test" }]);
    expect(c[0]).toMatchObject({ title: "Ana Pérez", detail: "ana@x.test", action: { kind: "compose" } });
    expect(recentItems(["from:ana"])[0].action).toEqual({ kind: "search", query: "from:ana" });
  });
});

describe("palette rows", () => {
  const all = [...commandItems(commands()), ...mailboxItems(mailboxes, accounts, () => "")];

  it("empty query: recently used, then recent searches, then commands", () => {
    const usage = recordUse({}, "mb:m2", NOW);
    const rows = emptyQueryRows(all, usage, recentItems(["invoice", "from:bob"]));
    const heads = rows.filter((r) => "header" in r).map((r) => (r as { header: string }).header);
    expect(heads).toEqual(["Recently used", "Recent searches", "Commands"]);
    expect((rows[1] as { r: { item: { title: string } } }).r.item.title).toBe("Receipts");
  });

  it("search row goes last for command-like text, first for queries or weak matches", () => {
    const last = queryRows(all, "inbox", {}, NOW);
    expect(("r" in last[last.length - 1] && last[last.length - 1]) as { r: { item: { kind: string } } }).toMatchObject({ r: { item: { kind: "search" } } });
    const op = queryRows(all, "from:ana", {}, NOW);
    expect(op[0]).toMatchObject({ r: { item: { kind: "search", action: { kind: "search", query: "from:ana" } } } });
    const weak = queryRows(all, "quarterly numbers", {}, NOW);
    expect(weak[0]).toMatchObject({ r: { item: { kind: "search" } } });
  });

  it("recognises search syntax", () => {
    expect(looksLikeQuery("is:unread")).toBe(true);
    expect(looksLikeQuery('"exact phrase"')).toBe(true);
    expect(looksLikeQuery("go to inbox")).toBe(false);
  });
});
