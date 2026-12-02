import { describe, expect, it, vi } from "vitest";

// The store: search_recent answers with what was stored; search_recent_add prepends.
let stored: string[] = [];
vi.mock("../../lib/api", async (orig) => ({
  ...(await orig<typeof import("../../lib/api")>()),
  api: {
    searchRecent: async () => [...stored],
    searchRecentAdd: async (q: string) => (stored = [q, ...stored.filter((x) => x !== q)]),
    searchRecentClear: async () => void (stored = []),
  },
}));

const { addRecentSearch, loadRecentSearches, onRecentSearches } = await import("./recent");

describe("recent searches (SRC-5)", () => {
  it("a query added after the first load is in what a later load returns (the search bar mounting again)", async () => {
    expect(await loadRecentSearches()).toEqual([]);
    addRecentSearch("offer");
    // SearchBar mounts again and loads: it must not get the first load's stale [].
    expect(await loadRecentSearches()).toEqual(["offer"]);
    await Promise.resolve();
    expect(await loadRecentSearches()).toEqual(["offer"]);
  });

  it("subscribers hear about every change", () => {
    const seen: string[][] = [];
    const off = onRecentSearches((l) => seen.push(l));
    addRecentSearch("invoice");
    off();
    expect(seen[0][0]).toBe("invoice");
  });
});
