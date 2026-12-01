// ACT-4: ⌘A in a view larger than the rows the list holds selects every row, and an action
// covers all of them; mute applies to the cursor row or the whole selection, per account.
import { describe, expect, it, vi } from "vitest";
import type { Mailbox, ThreadRow, View } from "../../lib/api";
import { MAX_TASK_TARGETS, type TaskPayload } from "../../lib/overlay";
import { PageCache } from "../../lib/pageCache";
import { LOOKAHEAD, MAX_PAGES, PAGE_SIZE } from "../threads/useThreadPages";
import { TriageController } from "./controller";
import { ProjectedRows } from "./projected";
import { allTargets, muteRows, startSelectAll, unmuteRows } from "./selectAll";

const mb = (id: string, accountId: string, kind: Mailbox["kind"], role: string | null): Mailbox => ({
  id, accountId, name: id, path: id, role, kind, unread: 0, total: 0,
});
const MAILBOXES = [mb("g-inbox", "g", "label", "inbox"), mb("g-all", "g", "folder", "all"), mb("g-trash", "g", "folder", "trash")];
const INBOX: View = { kind: "role", role: "inbox" };
const row = (id: string, accountId = "g", extra: Partial<ThreadRow> = {}): ThreadRow => ({
  id, accountId, subject: id, snippet: "", participants: [], messageCount: 1, unread: true, starred: false, hasAttachments: false, lastMessageAt: 0, ...extra,
});

function controller() {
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
    [{ id: "g", provider: "google" }],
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

    // ⌘A: refs for the whole view load aside (thread_refs), not into the cache.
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

describe("ACT-4 mute from the list", () => {
  it("mutes a 3-row selection with one call per account", async () => {
    const threadMute = vi.fn(async () => []);
    await muteRows({ threadMute }, [row("a1", "g"), row("m1", "m"), row("a2", "g")]);
    expect(threadMute.mock.calls).toEqual([
      ["g", ["a1", "a2"], true],
      ["m", ["m1"], true],
    ]);
  });

  it("mutes the cursor row alone", async () => {
    const threadMute = vi.fn(async () => []);
    await muteRows({ threadMute }, [row("a1", "g")]);
    expect(threadMute.mock.calls).toEqual([["g", ["a1"], true]]);
  });

  it("a failure unmutes what was muted and reports the error (nothing changed)", async () => {
    const threadMute = vi.fn(async (aid: string, _ids: string[], muted: boolean) => {
      if (aid === "m" && muted) throw new Error("app db busy");
      return [];
    });
    await expect(muteRows({ threadMute }, [row("a1", "g"), row("m1", "m")])).rejects.toThrow("app db busy");
    expect(threadMute.mock.calls).toEqual([
      ["g", ["a1"], true],
      ["m", ["m1"], true],
      ["g", ["a1"], false],
    ]);
  });

  it("undo unmutes every account", async () => {
    const threadMute = vi.fn(async () => []);
    await unmuteRows({ threadMute }, [row("a1", "g"), row("m1", "m")]);
    expect(threadMute.mock.calls).toEqual([
      ["g", ["a1"], false],
      ["m", ["m1"], false],
    ]);
  });
});
