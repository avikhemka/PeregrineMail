// B10 thread-open probe against the non-remounting ThreadView (Q4/B6): a switch is seen by the
// article's data-thread-id (same subject or not), and the hidden pre-layout of the next
// thread never counts as the shown body.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SHOWN_BODY, watchThreadOpen } from "./timings";

const g = globalThis as unknown as Record<string, unknown>;
const saved = { document: g.document, requestAnimationFrame: g.requestAnimationFrame };
let frames: (() => void)[] = [];
const article = { id: "t1", head: true, shownBody: false, prerenderBody: false };
const el = {
  getAttribute: (a: string) => (a === "data-thread-id" ? article.id : a === "aria-label" ? "Same subject" : null),
  querySelector: (sel: string) => {
    if (sel === ".tv-head") return article.head ? {} : null;
    if (sel === SHOWN_BODY) return article.shownBody ? {} : null;
    if (sel === ".msg--open .mail-frame") return article.shownBody || article.prerenderBody ? {} : null;
    return null;
  },
};
const frame = () => {
  const f = frames;
  frames = [];
  for (const cb of f) cb();
};
const settle = async () => {
  for (let i = 0; i < 4; i++) {
    frame();
    await new Promise((r) => setTimeout(r, 0));
  }
};

beforeEach(() => {
  frames = [];
  Object.assign(article, { id: "t1", head: true, shownBody: false, prerenderBody: false });
  g.document = { querySelector: (s: string) => (s === "article.tv" ? el : null) };
  g.requestAnimationFrame = (cb: () => void) => frames.push(cb);
});
afterEach(() => Object.assign(g, saved));

describe("watchThreadOpen (B10)", () => {
  it("sees a switch between two threads with the same subject", async () => {
    const lines: string[] = [];
    let t = 0;
    watchThreadOpen(0, "key:j", (l) => lines.push(l), () => (t += 1));
    await settle();
    expect(lines).toEqual([]);
    article.id = "t2";
    article.shownBody = true;
    await settle();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^timing: thread_open via=key:j head_ms=[\d.]+ body_ms=[\d.]+$/);
    expect(lines[0]).not.toContain("t2");
  });

  it("does not take the hidden pre-render frame for the shown body", async () => {
    const lines: string[] = [];
    let t = 0;
    watchThreadOpen(0, "key:j", (l) => lines.push(l), () => (t += 1));
    article.id = "t2";
    article.prerenderBody = true;
    await settle();
    expect(lines).toEqual([]);
    article.shownBody = true;
    await settle();
    expect(lines).toHaveLength(1);
  });
});
