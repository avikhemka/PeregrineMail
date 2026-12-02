// AppDataProvider's account merge: an account:state event seen while accounts_list was in
// flight wins over the (possibly older) state in the reply.
import { describe, expect, it } from "vitest";
import type { AccountStateEvent, AccountSummary } from "../lib/api";
import { mergeAccounts, type AccountLive } from "./data";

const acc = (id: string, state: string) => ({ id, email: `${id}@x.test`, state, detail: null }) as unknown as AccountSummary;

describe("mergeAccounts", () => {
  it("applies an event that raced the list reply, keeps held progress otherwise", () => {
    const prev = [{ ...acc("a", "running"), progress: null }, { ...acc("b", "idle"), progress: { done: 1 } }] as unknown as AccountLive[];
    const ev: AccountStateEvent = { accountId: "a", state: "syncing" as AccountStateEvent["state"], detail: "x", progress: null };
    const out = mergeAccounts([acc("a", "starting"), acc("b", "idle")], prev, new Map([["a", ev]]));
    expect(out.map((a) => [a.id, a.state, a.detail])).toEqual([["a", "syncing", "x"], ["b", "idle", null]]);
    expect(out[1].progress).toEqual({ done: 1 });
  });
});
