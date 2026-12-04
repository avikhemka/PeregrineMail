// AI bar v3: regions that cross an element boundary (a selection over two paragraphs, over the
// edge of bold text, or a region the browser split by cloning its span on Enter). Every body
// the card writes must be balanced HTML (the parser would otherwise move the region's end and
// leave text outside it), and undo must give the original back byte for byte.
import { describe, expect, it } from "vitest";
import { selectionPlan } from "./bar";
import { cleanBody, fromModel, imbalance, markerHtml, planRegion, regionBody, regionWrap, relook, replaceRegion, sameRegion, simpleRegion, unwrapTags, wrapInitial } from "./insert";

const A = markerHtml("a");
const B = markerHtml("b");
const SIG = `<div data-peregrine-signature="me@x.io"><p>— Sam</p></div>`;
const isBalanced = (html: string) => {
  const i = imbalance(html);
  return !i.closes.length && !i.opens.length;
};
const strip = (html: string, sid: string) => unwrapTags(html, (t) => t.includes(`data-pg-ai-region="${sid}"`));

/** One session as the card runs it: open on the selection, rounds, then undo every round. */
function session(withMarkers: string, outputs: string[], handEdit?: (body: string) => string) {
  const sid = "s1";
  const p0 = selectionPlan(withMarkers)!;
  const original = p0.before + p0.inner + p0.after;
  const w0 = wrapInitial(p0.inner, sid, p0.mode, "pending");
  let body = p0.before + w0.html + p0.after;
  expect(isBalanced(body)).toBe(true);
  const rounds: { before: string; after: string; text: string }[] = [];
  for (const out of outputs) {
    const p = planRegion(body, sid)!;
    const text = p.inner;
    // What the stream writes: one wrapper (old structure merged or kept after it).
    body = replaceRegion(p, sid, out, "result");
    expect(isBalanced(body)).toBe(true);
    rounds.push({ before: p.middle!, after: planRegion(body, sid)!.middle!, text });
    if (handEdit) body = handEdit(body);
  }
  const results: string[] = [];
  for (const r of [...rounds].reverse()) {
    const p = planRegion(body, sid)!;
    body = regionBody(p, sid, r.before, "result");
    expect(isBalanced(body)).toBe(true);
    results.push(body);
  }
  return { original, body, end: strip(body, sid), rounds, results };
}

describe("a selection across two paragraphs", () => {
  const html = `<p>Alpha ${A}one two.</p><p>Beta three${B} four.</p><p>Gamma five.</p>${SIG}`;
  it("is wrapped per text run, so the region covers exactly the selection", () => {
    const p0 = selectionPlan(html)!;
    expect(p0.inner).toBe("one two.</p><p>Beta three");
    expect(simpleRegion(p0)).toBe(false);
    const w = wrapInitial(p0.inner, "s1", p0.mode, "pending");
    const body = p0.before + w.html + p0.after;
    expect(body).toBe(
      `<p>Alpha ${regionWrap("s1", "inline", "one two.", "pending")}</p><p>${regionWrap("s1", "inline", "Beta three", "pending")} four.</p><p>Gamma five.</p>${SIG}`,
    );
    const back = planRegion(body, "s1")!;
    expect(back.inner).toBe(p0.inner);
  });
  it("a round merges the boundary (like typing over the selection): no text twice", () => {
    const out = replaceRegion(planRegion(wrapAt(html), "s1")!, "s1", "ONE two.<br>Beta three", "result");
    expect(cleanBody(out)).toBe(`<p>Alpha ONE two.<br>Beta three four.</p><p>Gamma five.</p>${SIG}`);
    expect(cleanBody(out).match(/Beta three/g)).toHaveLength(1);
    const s = session(html, ["ONE two.<br>Beta three"]);
    expect(s.end).toBe(s.original);
  });
  it("refine twice, undo twice: the original body, byte for byte", () => {
    const s = session(html, ["ONE two.<br>Beta three", "ONE.<br>Beta"]);
    expect(s.end).toBe(`<p>Alpha one two.</p><p>Beta three four.</p><p>Gamma five.</p>${SIG}`);
  });
});

/** The body with the selection's initial wrappers (pending). */
function wrapAt(html: string): string {
  const p = selectionPlan(html)!;
  return p.before + wrapInitial(p.inner, "s1", p.mode, "pending").html + p.after;
}

describe("a selection across the edge of bold text", () => {
  const html = `<p>Hello <b>bo${A}ld</b> tail${B} end.</p>`;
  it("keeps the markup after the new text, closed by an empty wrapper, so the body stays valid", () => {
    const body = wrapAt(html);
    const p = planRegion(body, "s1")!;
    expect(p.inner).toBe("ld</b> tail");
    const out = replaceRegion(p, "s1", "fancy", "result");
    expect(out).toBe(`<p>Hello <b>bo${regionWrap("s1", "inline", "fancy")}</b>${regionWrap("s1", "inline", "")} end.</p>`);
    expect(cleanBody(out)).toBe("<p>Hello <b>bofancy</b> end.</p>");
    // The old tail is not left next to the new one.
    expect(cleanBody(out)).not.toContain("tail");
  });
  it("undo and discard give the original back", () => {
    expect(session(html, ["fancy"]).end).toBe(`<p>Hello <b>bold</b> tail end.</p>`);
    expect(session(html, ["one", "two", "three"]).end).toBe(`<p>Hello <b>bold</b> tail end.</p>`);
  });
  it("from plain text into bold, and across two formats and a paragraph", () => {
    expect(session(`<p>Hi ${A}there <b>bo${B}ld</b> x</p>`, ["X"]).end).toBe(`<p>Hi there <b>bold</b> x</p>`);
    expect(session(`<p>a <b>b${A}c</b></p><p><i>d${B}e</i> f</p>`, ["Q", "R"]).end).toBe(`<p>a <b>bc</b></p><p><i>de</i> f</p>`);
  });
});

describe("a region the browser split (WebKit clones the span on Enter)", () => {
  const open = `<span data-pg-ai-region="s1" class="pg-ai-region">`;
  const split = `<p>${open}We could meet on Monday</span></p><p>${open} if that works for you.</span></p>${SIG}`;
  it("is read as one region and rewritten as one, with nothing duplicated", () => {
    const p = planRegion(split, "s1")!;
    expect(p.inner).toBe("We could meet on Monday</p><p> if that works for you.");
    const out = replaceRegion(p, "s1", "We could meet on Tuesday<br> if that works for you.", "result");
    expect(isBalanced(out)).toBe(true);
    expect(cleanBody(out)).toBe(`<p>We could meet on Tuesday<br> if that works for you.</p>${SIG}`);
    expect(cleanBody(out).match(/if that works/g)).toHaveLength(1);
    // Undo puts the two paragraphs back exactly.
    const back = regionBody(planRegion(out, "s1")!, "s1", p.middle!, "result");
    expect(back).toBe(split);
  });
});

describe("relook / sameRegion", () => {
  it("re-tags every wrapper of the session and ignores attributes the browser added", () => {
    const m = `<span data-pg-ai-region="s1" class="pg-ai-region pg-ai-region--live pg-ai-region--dim" style="color: red;">a</span></p><p><span data-pg-ai-region="s1" class="pg-ai-region">b</span>`;
    expect(relook(m, "s1", "pending")).toBe(`${regionWrap("s1", "inline", "a", "pending").slice(0, -7)}</span></p><p>${regionWrap("s1", "inline", "b", "pending")}`);
    expect(sameRegion(m, relook(m, "s1", "result"), "s1")).toBe(true);
    expect(sameRegion(m, m.replace(">a<", ">x<"), "s1")).toBe(false);
  });
  it("a balanced region keeps one wrapper and its formatting", () => {
    const p0 = selectionPlan(`<p>x ${A}a <b>b</b>${B} y</p>`)!;
    expect(simpleRegion(p0)).toBe(true);
    expect(wrapInitial(p0.inner, "s1", "inline", "pending").html).toBe(regionWrap("s1", "inline", "a <b>b</b>", "pending"));
  });
});

describe("fromModel", () => {
  it("puts back a closing delimiter the backend defused, and nothing else", () => {
    expect(fromModel("a <​/text> b")).toBe("a </text> b");
    expect(fromModel("x​y <email@x.com>")).toBe("x​y <email@x.com>");
  });
});
