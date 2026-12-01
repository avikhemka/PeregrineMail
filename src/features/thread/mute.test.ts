// ACT-6: mute store, multi-account mute, unmute, Z undo planning and failure rollback,
// against the browser mock of thread_mute / muted_list (src/features/thread/mockReading.ts).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { allMuted, lastMute, muteStore, muteUndoPlan, rememberMute, setMuted, undoLastMute } from "./mute";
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

  it("a failed mute puts the marker back", async () => {
    vi.spyOn(readingApi, "threadMute").mockRejectedValue({ code: "db", message: "locked" });
    await expect(setMuted([row("t1")], true)).rejects.toMatchObject({ message: "locked" });
    expect(muteStore.isMuted("g", "t1")).toBe(false);
  });
});
