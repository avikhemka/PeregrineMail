// AppDataProvider's account merge: an account:state event seen while accounts_list was in
// flight wins over the (possibly older) state in the reply.
import { describe, expect, it } from "vitest";
import type { AccountStateEvent, AccountSummary } from "../lib/api";
import { mergeAccounts, type AccountLive } from "./data";

const acc = (id: string, state: string) => ({ id, email: `${id}@x.test`, state, detail: null }) as unknown as AccountSummary;

describe("mergeAccounts", () => {
  it("carries the offline body download from events and keeps it across a list reload", () => {
    const b = { have: 5, want: 10, fraction: 0.5 };
    const ev: AccountStateEvent = { accountId: "a", state: "idle", detail: null, progress: null, bodies: b };
    let out = mergeAccounts([acc("a", "idle")], null, new Map([["a", ev]]));
    expect(out[0].state).toBe("idle");
    expect(out[0].bodies).toEqual(b);
    out = mergeAccounts([acc("a", "idle")], out, new Map());
    expect(out[0].bodies).toEqual(b);
    // An event without the field (older core) reads as none.
    const old = { accountId: "a", state: "idle", detail: null, progress: null } as AccountStateEvent;
    expect(mergeAccounts([acc("a", "idle")], out, new Map([["a", old]]))[0].bodies).toBeNull();
  });


  it("applies an event that raced the list reply, keeps held progress otherwise", () => {
    const prev = [{ ...acc("a", "running"), progress: null }, { ...acc("b", "idle"), progress: { done: 1 } }] as unknown as AccountLive[];
    const ev: AccountStateEvent = { accountId: "a", state: "syncing" as AccountStateEvent["state"], detail: "x", progress: null };
    const out = mergeAccounts([acc("a", "starting"), acc("b", "idle")], prev, new Map([["a", ev]]));
    expect(out.map((a) => [a.id, a.state, a.detail])).toEqual([["a", "syncing", "x"], ["b", "idle", null]]);
    expect(out[1].progress).toEqual({ done: 1 });
  });
});
