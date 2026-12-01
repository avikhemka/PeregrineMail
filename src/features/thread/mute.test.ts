// ACT-6: mute store, multi-account mute, unmute, Z undo planning and failure rollback,
// against the browser mock of thread_mute / muted_list (src/features/thread/mockReading.ts).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { allMuted, forgetMute, lastMute, muteAloneIsNewest, muteStore, muteUndoPlan, rememberMute, setMuted, takeMuteOf, undoLastMute } from "./mute";
import { readingApi } from "./readingApi";

const row = (id: string, accountId = "g") => ({ id, accountId });

async function clear() {
  const list = await readingApi.mutedList();
  for (const m of [...list]) await readingApi.threadMute(m.accountId, [m.threadId], false);
  muteStore.reset();
}

describe("ACT-6 mute", () => {
  beforeEach(clear);
  afterEach(() => vi.restoreAllMocks());

  it("mutes a focused row and a multi-account selection; the backend list agrees", async () => {
    await setMuted([row("t1")], true);
    expect(muteStore.isMuted("g", "t1")).toBe(true);
    await setMuted([row("t2", "g"), row("t3", "m"), row("t2", "g")], true);
    const list = await readingApi.mutedList();
    expect(list.map((m) => `${m.accountId}/${m.threadId}`).sort()).toEqual(["g/t1", "g/t2", "m/t3"]);
    expect(allMuted([row("t2"), row("t3", "m")])).toBe(true);
    expect(allMuted([row("t2"), row("t9")])).toBe(false);
    // The same thread id in another account is not muted.
    expect(muteStore.isMuted("m", "t1")).toBe(false);
  });

  it("unmutes", async () => {
    await setMuted([row("t1"), row("t2")], true);
    await setMuted([row("t1")], false);
    expect(muteStore.isMuted("g", "t1")).toBe(false);
    expect(muteStore.isMuted("g", "t2")).toBe(true);
    expect((await readingApi.mutedList()).map((m) => m.threadId)).toEqual(["t2"]);
  });

  it("load() reads the persisted list and notifies subscribers", async () => {
    await readingApi.threadMute("g", ["t7"], true);
    let calls = 0;
    const un = muteStore.subscribe(() => calls++);
    await muteStore.load(true);
    un();
    expect(muteStore.isMuted("g", "t7")).toBe(true);
    expect(calls).toBeGreaterThan(0);
  });

  it("Z after a mute: unmutes and undoes the archive that went with it", async () => {
    await setMuted([row("t1")], true);
    rememberMute([row("t1")], 1000);
    const m = lastMute();
    expect(muteUndoPlan(m, 1000)).toBe("mute+archive");
    // A later triage action is newer: Z is not about the mute.
    expect(muteUndoPlan(m, m!.at + 1)).toBe("none");
    // Nothing was archived with it (e.g. not in the inbox).
    expect(muteUndoPlan({ ...m!, triageAt: 0 }, 0)).toBe("mute");
    expect(await undoLastMute()).toBe(true);
    expect(muteStore.isMuted("g", "t1")).toBe(false);
    expect(await readingApi.mutedList()).toEqual([]);
    // Once only.
    expect(await undoLastMute()).toBe(false);
    expect(muteUndoPlan(lastMute(), 0)).toBe("none");
  });

  it("a mute that archived nothing is what Z undoes when it is newer than a snooze or a held send", () => {
    rememberMute([row("t1")], 0, null);
    const m = lastMute()!;
    // An older snooze and held send, no triage since: Z unmutes rather than un-snoozing.
    expect(muteAloneIsNewest(m, 0, m.at - 5000, m.at - 2000)).toBe(true);
    expect(muteAloneIsNewest(m, 0, 0, 0)).toBe(true);
    // A snooze (or a send) after the mute is undone first.
    expect(muteAloneIsNewest(m, 0, m.at + 1, 0)).toBe(false);
    expect(muteAloneIsNewest(m, 0, 0, m.at + 1)).toBe(false);
    // A later triage action, or a mute that went with an archive, is the ordinary undo path.
    expect(muteAloneIsNewest(m, m.at + 1, 0, 0)).toBe(false);
    expect(muteAloneIsNewest({ ...m, triageAt: 1000 }, 1000, 0, 0)).toBe(false);
    expect(muteAloneIsNewest(null, 0, 0, 0)).toBe(false);
  });

  it("undoing the archive that went with a mute unmutes, however deep in the history", async () => {
    // Mute A (archived by action a1), then mute B (archived by a2), then an unrelated archive.
    const a1 = { label: "Archived 1 conversation" };
    const a2 = { label: "Archived 2 conversations" };
    await setMuted([row("t1")], true);
    rememberMute([row("t1")], 1000, a1);
    await setMuted([row("t2"), row("t3", "m")], true);
    rememberMute([row("t2"), row("t3", "m")], 2000, a2);
    // A later triage action is the newest: Z is not about a mute…
    expect(muteUndoPlan(lastMute(), Date.now() + 5)).toBe("none");
    expect(takeMuteOf({ label: "Trashed 1 conversation" })).toBeNull();
    // …the next Z undoes a2: its rows are unmuted, t1 stays muted.
    const rows2 = takeMuteOf(a2)!;
    expect(rows2.map((r) => r.id)).toEqual(["t2", "t3"]);
    expect(lastMute()).toBeNull();
    await setMuted(rows2, false);
    expect(muteStore.isMuted("g", "t1")).toBe(true);
    expect(muteStore.isMuted("m", "t3")).toBe(false);
    // Once only; then a1.
    expect(takeMuteOf(a2)).toBeNull();
    await setMuted(takeMuteOf(a1)!, false);
    expect(await readingApi.mutedList()).toEqual([]);
  });

  it("a mute that failed is forgotten: undoing its archive later does not unmute", async () => {
    const a1 = {};
    rememberMute([row("t1")], 1000, a1);
    forgetMute(a1);
    expect(lastMute()).toBeNull();
    expect(takeMuteOf(a1)).toBeNull();
  });

  it("one thread_mute per account for a 3-row selection; the cursor row alone is one call", async () => {
    const spy = vi.spyOn(readingApi, "threadMute");
    await setMuted([row("a1", "g"), row("m1", "m"), row("a2", "g")], true);
    expect(spy.mock.calls).toEqual([
      ["g", ["a1", "a2"], true],
      ["m", ["m1"], true],
    ]);
    spy.mockClear();
    await setMuted([row("a3", "g")], true);
    expect(spy.mock.calls).toEqual([["g", ["a3"], true]]);
    // Unmute (Z) covers every account too.
    spy.mockClear();
    await setMuted([row("a1", "g"), row("m1", "m")], false);
    expect(spy.mock.calls).toEqual([
      ["g", ["a1"], false],
      ["m", ["m1"], false],
    ]);
  });

  it("a mute that failed half-way across accounts reverts the accounts done (nothing changed)", async () => {
    await setMuted([row("t0", "g")], true); // already muted: a revert must leave it muted
    const real = readingApi.threadMute.bind(readingApi);
    const spy = vi.spyOn(readingApi, "threadMute").mockImplementation((aid, ids, on) => (aid === "m" && on ? Promise.reject({ code: "db", message: "locked" }) : real(aid, ids, on)));
    await expect(setMuted([row("t0", "g"), row("t1", "g"), row("t3", "m")], true)).rejects.toMatchObject({ message: "locked" });
    expect(spy.mock.calls).toEqual([
      ["g", ["t0", "t1"], true],
      ["m", ["t3"], true],
      ["g", ["t1"], false],
    ]);
    await muteStore.load();
    expect(muteStore.isMuted("g", "t0")).toBe(true);
    expect(muteStore.isMuted("g", "t1")).toBe(false);
    expect(muteStore.isMuted("m", "t3")).toBe(false);
    expect((await readingApi.mutedList()).map((m) => `${m.accountId}/${m.threadId}`)).toEqual(["g/t0"]);
  });

  it("a failed mute puts the marker back", async () => {
    vi.spyOn(readingApi, "threadMute").mockRejectedValue({ code: "db", message: "locked" });
    await expect(setMuted([row("t1")], true)).rejects.toMatchObject({ message: "locked" });
    expect(muteStore.isMuted("g", "t1")).toBe(false);
  });
});
