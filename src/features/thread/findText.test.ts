// ⌘F matcher: folding, matching, mapping matches back to text nodes.
import { describe, expect, it } from "vitest";
import { buildIndex, findAll, fold, foldQuery, locate, matchSpan, type Part } from "./findText";

/** A fake text node: the index only needs `data` (for the surrogate-pair end). */
const node = (data: string) => ({ data });
type N = ReturnType<typeof node>;
const parts = (...xs: [string, number, boolean?][]): Part<N>[] => xs.map(([t, block, quoted]) => ({ node: node(t), text: t, block, quoted }));
/** Every match of `q` as the original text it covers. */
function hits(ps: Part<N>[], q: string): string[] {
  const idx = buildIndex(ps);
  const needle = foldQuery(q);
  return findAll(idx.text, needle).map((s) => {
    const sp = matchSpan(idx, s, s + needle.length)!;
    if (sp.startNode === sp.endNode) return sp.startNode.data.slice(sp.start, sp.end);
    return sp.startNode.data.slice(sp.start) + "|" + sp.endNode.data.slice(0, sp.end);
  });
}

describe("fold", () => {
  it("lower-cases ASCII one for one (no map)", () => {
    expect(fold("Hello World")).toEqual({ text: "hello world", map: null, endsSpace: false });
  });
  it("strips Latin accents and maps back to the original offsets", () => {
    const f = fold("Crème brûlée");
    expect(f.text).toBe("creme brulee");
    expect([...f.map!]).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  });
  it("handles decomposed accents (e + combining acute) as one letter", () => {
    const f = fold("Café!");
    expect(f.text).toBe("cafe!");
    expect([...f.map!]).toEqual([0, 1, 2, 3, 5]);
  });
  it("collapses whitespace runs, NBSP and newlines to one space; drops soft hyphens", () => {
    expect(fold("a \n\t  b").text).toBe("a b");
    expect(fold("re­port").text).toBe("report");
    expect(fold("  x", true).text).toBe("x");
  });
  it("matches typographic quotes as straight ones", () => {
    expect(fold("don’t “go”").text).toBe(`don't "go"`);
  });
  it("keeps Devanagari vowel signs, viramas and nuktas (they change the word)", () => {
    expect(fold("बैठक").text).toBe("बैठक".normalize("NFD"));
    expect(fold("कि").text).not.toBe(fold("क").text);
    expect(fold("क्ष").text).toContain("्");
  });
});

describe("foldQuery", () => {
  it("is empty for blank input", () => {
    expect(foldQuery("")).toBe("");
    expect(foldQuery("   ")).toBe("");
  });
  it("folds like the text", () => {
    expect(foldQuery("CRÈME  Brûlée")).toBe("creme brulee");
  });
});

describe("findAll", () => {
  it("finds every non-overlapping match, left to right", () => {
    expect(findAll("aaaa", "aa")).toEqual([0, 2]);
    expect(findAll("abcabc", "bc")).toEqual([1, 4]);
    expect(findAll("abc", "")).toEqual([]);
    expect(findAll("abc", "x")).toEqual([]);
  });
  it("respects a limit", () => {
    expect(findAll("x".repeat(100), "x", 5)).toHaveLength(5);
  });
  it("is fast on many matches", () => {
    const hay = "the quick brown fox ".repeat(20_000);
    const t0 = performance.now();
    const n = findAll(hay, "o").length;
    expect(n).toBe(40_000);
    expect(performance.now() - t0).toBeLessThan(50);
  });
});

describe("index over text nodes", () => {
  it("is case- and accent-insensitive", () => {
    expect(hits(parts(["Lunch: Crème brûlée at the Café.", 0]), "creme")).toEqual(["Crème"]);
    expect(hits(parts(["Lunch: Crème brûlée at the Café.", 0]), "CAFE")).toEqual(["Café"]);
  });
  it("matches across inline nodes of one block", () => {
    expect(hits(parts(["Photos of the ", 0], ["Kes", 0], ["trel box", 0]), "kestrel")).toEqual(["Kes|trel"]);
  });
  it("never matches across blocks", () => {
    expect(hits(parts(["end of a paragraph", 1], ["start of the next", 2]), "paragraph start")).toEqual([]);
    expect(hits(parts(["end of a paragraph", 1], ["start of the next", 2]), "paragraph")).toEqual(["paragraph"]);
  });
  it("collapses whitespace across nodes (HTML source line breaks)", () => {
    expect(hits(parts(["hello\n   ", 0], ["  world", 0]), "hello world")).toEqual(["hello\n   |  world"]);
  });
  it("finds Devanagari words, as written", () => {
    const ps = parts(["नमस्ते, भोलि बिहान बैठक छ।", 0], ["बैठक", 1]);
    expect(hits(ps, "बैठक")).toEqual(["बैठक", "बैठक"]);
    expect(hits(ps, "बैठ")).toHaveLength(2);
    expect(hits(ps, "बेठक")).toEqual([]); // a different vowel sign is a different word
  });
  it("matches precomposed against decomposed Devanagari (nukta)", () => {
    expect(hits(parts(["क़लम", 0]), "क़लम")).toHaveLength(1);
  });
  it("maps a match after folded characters back to the right offsets", () => {
    const idx = buildIndex(parts(["Ça va? Très bien, merci", 0]));
    const s = idx.text.indexOf("merci");
    const sp = matchSpan(idx, s, s + 5)!;
    expect(sp.startNode.data.slice(sp.start, sp.end)).toBe("merci");
  });
  it("ends a match after a surrogate pair", () => {
    const idx = buildIndex(parts(["go 🦅 now", 0]));
    const q = foldQuery("🦅");
    const [s] = findAll(idx.text, q);
    const sp = matchSpan(idx, s, s + q.length)!;
    expect(sp.startNode.data.slice(sp.start, sp.end)).toBe("🦅");
  });
  it("marks matches inside quoted text", () => {
    const idx = buildIndex(parts(["fresh kestrel", 0], ["old kestrel", 1, true]));
    const ms = findAll(idx.text, "kestrel").map((s) => matchSpan(idx, s, s + 7)!.quoted);
    expect(ms).toEqual([false, true]);
  });
  it("locate returns null past the end and for separators", () => {
    const idx = buildIndex(parts(["ab", 0], ["cd", 1]));
    expect(idx.text).toBe("ab\ncd");
    expect(locate(idx, 2)).toBeNull();
    expect(locate(idx, 3)!.offset).toBe(0);
    expect(locate(buildIndex<N>([]), 0)).toBeNull();
  });
  it("indexes a long thread and answers a common query quickly", () => {
    const ps: Part<N>[] = [];
    for (let i = 0; i < 6000; i++) ps.push({ node: node(`Paragraph ${i}: the delivery window moved to Thursday. `), text: `Paragraph ${i}: the delivery window moved to Thursday. `, block: i });
    const idx = buildIndex(ps);
    const t0 = performance.now();
    const all = findAll(idx.text, foldQuery("the"));
    for (const s of all.slice(0, 1500)) matchSpan(idx, s, s + 3);
    expect(all.length).toBe(6000);
    expect(performance.now() - t0).toBeLessThan(30);
  });
});
