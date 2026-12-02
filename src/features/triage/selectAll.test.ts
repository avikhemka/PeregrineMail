// ACT-4: ⌘A in a view larger than the rows the list holds selects every row, and an action
// covers all of them, mute (ACT-6, features/thread/mute.ts) included.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountSummary, Mailbox, ThreadRow, View } from "../../lib/api";
import { MAX_TASK_TARGETS, type TaskPayload } from "../../lib/overlay";
import { PageCache } from "../../lib/pageCache";
import { LOOKAHEAD, MAX_PAGES, PAGE_SIZE } from "../threads/useThreadPages";
import { TriageController } from "./controller";
import { ProjectedRows } from "./projected";
import { allTargets, startSelectAll } from "./selectAll";
import { lastMute, muteStore, muteUndoPlan, rememberMute, setMuted, takeMuteOf } from "../thread/mute";
import { readingApi } from "../thread/readingApi";

const mb = (id: string, accountId: string, kind: Mailbox["kind"], role: string | null): Mailbox => ({
  id, accountId, name: id, path: id, role, kind, unread: 0, total: 0,
});
const MAILBOXES = [mb("g-inbox", "g", "label", "inbox"), mb("g-all", "g", "folder", "all"), mb("g-trash", "g", "folder", "trash")];
const INBOX: View = { kind: "role", role: "inbox" };
const row = (id: string, accountId = "g", extra: Partial<ThreadRow> = {}): ThreadRow => ({
  id, accountId, subject: id, snippet: "", participants: [], messageCount: 1, unread: true, starred: false, hasAttachments: false, lastMessageAt: 0, ...extra,
});

function controller(accounts: readonly Pick<AccountSummary, "id" | "provider">[] = [{ id: "g", provider: "google" }]) {
  const sent: TaskPayload[][] = [];
  const c = new TriageController(
    {
      send: async (tasks) => {
        sent.push(tasks);
        return tasks.map((x) => ({ id: x.id, accountId: x.aid, accepted: true, error: null }));
      },
      onTaskUpdate: async () => () => {},
      onMailChanged: async () => () => {},
      onNotice: () => {},
      setTimer: () => 0,
      clearTimer: () => {},
    },
    accounts,
    MAILBOXES,
  );
  return { c, sent };
}

const threadIdsOf = (sent: TaskPayload[][]) => sent.flat().flatMap((t) => ((t as unknown as { threadIds?: string[] }).threadIds ?? []));

describe("ACT-4 select all", () => {
  it("covers every row of a view larger than the list holds", async () => {
    const total = 2_345;
    expect(total).toBeGreaterThan(PAGE_SIZE * MAX_PAGES);
    const data = Array.from({ length: total }, (_, i) => row(`t${i}`));
    const { c, sent } = controller();
    const cache = new PageCache<ThreadRow>(async (o, l) => ({ total, rows: data.slice(o, o + l), asOf: c.overlay.version }), {
      pageSize: PAGE_SIZE,
      maxPages: MAX_PAGES,
      lookahead: LOOKAHEAD,
    });
    await cache.ensure(0, 40);
    expect(cache.heldRows()).toBeLessThanOrEqual(PAGE_SIZE * MAX_PAGES);

    // ⌘A in a search: refs for the whole view load aside (fetchRows), not into the cache.
    const refsCall = vi.fn(async () => data.map((r) => ({ ...r, subject: "" })));
    const all = startSelectAll("inbox", total, refsCall);
    const listed = new ProjectedRows(cache, c.overlay, INBOX);
    // X on one row leaves it out.
    all.excluded.add("t7");
    const loaded = new Map(listed.loadedRows().map((r) => [r.id, r]));
    const targets = allTargets(all, await all.refs, (id) => loaded.get(id));
    expect(refsCall).toHaveBeenCalledOnce();
    expect(targets).toHaveLength(total - 1);
    expect(targets[0].subject).toBe("t0"); // a loaded row keeps its full data
    expect(targets[total - 2].subject).toBe(""); // an unloaded one is a light ref

    // E: archive applies to all of them, in engine tasks of at most MAX_TASK_TARGETS.
    c.run(c.actions.archive(targets, INBOX));
    await Promise.resolve();
    const ids = threadIdsOf(sent);
    expect(new Set(ids).size).toBe(total - 1);
    expect(ids).not.toContain("t7");
    expect(sent.flat().every((t) => ((t as unknown as { threadIds?: string[] }).threadIds?.length ?? 0) <= MAX_TASK_TARGETS)).toBe(true);
    // The loaded rows leave the list at once (optimistic).
    const after = new ProjectedRows(cache, c.overlay, INBOX);
    expect(after.loadedRows().map((r) => r.id)).toEqual(["t7"].filter((id) => loaded.has(id)));
    // One undo puts every one of them back.
    expect(c.undo()?.undone.targets).toHaveLength(total - 1);
  });

  it("toggle unread across the whole view reads every row's flag", () => {
    const { c } = controller();
    const rows = [row("a", "g", { unread: true }), row("b", "g", { unread: false })];
    expect(c.actions.toggleUnread(rows, INBOX).label).toMatch(/unread/i);
  });
});

describe("ACT-4 select all: review fixes", () => {
  it("leaves out rows a pending action or a snooze already took out of the view", async () => {
    const data = Array.from({ length: 600 }, (_, i) => row(`t${i}`));
    const { c } = controller();
    // t1 and t2 were archived a moment ago: still in the mail DB (so in the refs), gone on screen.
    c.run(c.actions.archive([data[1], data[2]], INBOX));
    const all = startSelectAll("inbox", 598, async () => data.map((r) => ({ ...r, subject: "" })), c.overlay.version);
    const hidden = new Set(["t5"]); // snoozed from this window
    const visible = (rs: readonly ThreadRow[]) => c.overlay.project(rs, INBOX, all.asOf, { offset: 0, atEnd: true }).filter((r) => !hidden.has(r.id));
    const targets = allTargets(all, await all.refs, () => undefined, visible);
    const ids = new Set(targets.map((t) => t.id));
    expect(targets).toHaveLength(597);
    for (const gone of ["t1", "t2", "t5"]) expect(ids.has(gone)).toBe(false);
    // Without the projection the stale rows would be acted on again.
    expect(allTargets(all, await all.refs, () => undefined)).toHaveLength(600);
  });

  it("knows when the refs are in (an earlier key press says it is working)", async () => {
    let release!: (rows: ThreadRow[]) => void;
    const all = startSelectAll("inbox", 2, () => new Promise<ThreadRow[]>((r) => (release = r)));
    expect(all.settled).toBe(false);
    release([row("a"), row("b")]);
    await all.refs;
    await Promise.resolve();
    expect(all.settled).toBe(true);
    const failed = startSelectAll("inbox", 2, () => Promise.reject(new Error("db gone")));
    await failed.refs.catch(() => {});
    await Promise.resolve();
    expect(failed.settled).toBe(true);
  });


});

describe("ACT-4 + ACT-6: M on the list (mute.ts)", () => {
  async function clearMutes() {
    for (const m of await readingApi.mutedList()) await readingApi.threadMute(m.accountId, [m.threadId], false);
    muteStore.reset();
  }
  beforeEach(clearMutes);
  afterEach(() => vi.restoreAllMocks());

  it("M after ⌘A mutes every row of the view, one call per account", async () => {
    const total = 1_500;
    const data = Array.from({ length: total }, (_, i) => row(`t${i}`, i % 3 ? "g" : "m"));
    const all = startSelectAll("inbox", total, async () => data);
    all.excluded.add("t4");
    const targets = allTargets(all, await all.refs, () => undefined);
    const spy = vi.spyOn(readingApi, "threadMute");
    await setMuted(targets, true);
    expect(spy.mock.calls.map((c) => c[0]).sort()).toEqual(["g", "m"]);
    expect(spy.mock.calls.reduce((n, c) => n + c[1].length, 0)).toBe(total - 1);
    expect(muteStore.isMuted("g", "t1")).toBe(true);
    expect(muteStore.isMuted("m", "t0")).toBe(true);
    expect(muteStore.isMuted("g", "t4")).toBe(false);
    expect((await readingApi.mutedList()).length).toBe(total - 1);
  });

  it("Z after a list mute unmutes with its archive; undoing anything else does not", async () => {
    const { c } = controller();
    const rows = [row("a1", "g"), row("a2", "g")];
    const archive = c.actions.archive(rows, INBOX);
    c.run(archive);
    await setMuted(rows, true);
    rememberMute(rows, 1000, archive);
    const star = c.actions.toggleStar([row("z")], INBOX);
    c.run(star);
    // Z undoes the star first: not the mute.
    expect(takeMuteOf(c.undo()!.undone)).toBeNull();
    // Z again undoes the mute's archive: these rows are to be unmuted, once.
    const undone = c.undo()!.undone;
    const back = takeMuteOf(undone)!;
    expect(back.map((r) => r.id)).toEqual(["a1", "a2"]);
    expect(takeMuteOf(undone)).toBeNull();
    await setMuted(back, false);
    expect(await readingApi.mutedList()).toEqual([]);
  });

  it("mute where archive does not apply stands alone; Z unmutes only", async () => {
    // An M365 account without an Archive folder: archive throws, the mute still happens.
    const { c, sent } = controller([{ id: "m", provider: "microsoft" }]);
    const rows = [row("m1", "m")];
    expect(() => c.run(c.actions.archive(rows, INBOX))).toThrow(); // as Shell does: make + run
    await setMuted(rows, true);
    rememberMute(rows, 0, null);
    expect(muteUndoPlan(lastMute(), 0)).toBe("mute");
    expect(sent).toEqual([]);
    // Z must not undo some unrelated earlier action: there is nothing in the triage history.
    expect(c.undo()).toBeNull();
  });
});
