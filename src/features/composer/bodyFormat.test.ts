// The composer's HTML: drafts opened again (prepareForEdit), font size steps, font stacks,
// against the golden bodies shared with src-tauri/src/compose/body_format.rs.
import { describe, expect, it } from "vitest";
import fixture from "../../../tests/fixtures/compose/body-format.json";
import { BODY_FONTS, BODY_SIZES, DEFAULT_BODY_FONT, bodyStyle, ownLines, prepareForEdit, stepSize, tailStart } from "./bodyFormat";

interface Case {
  name: string;
  editor: string;
  outgoing: string;
  reopened: string;
}
const golden = fixture as { style: string; cases: Case[] };

describe("golden bodies", () => {
  it("the wrapper style is the default font's (the same string body_format.rs writes)", () => {
    expect(bodyStyle(DEFAULT_BODY_FONT)).toBe(golden.style);
  });

  for (const c of golden.cases) {
    it(`reopens the sent form as editor lines: ${c.name}`, () => {
      const r = prepareForEdit(c.outgoing);
      expect(r).toBe(c.reopened);
      expect(r).not.toMatch(/data-pg-(body|gap)/);
      expect(r.slice(0, tailStart(r))).not.toMatch(/<p[\s>]/);
      // Idempotent: opening it again changes nothing.
      expect(prepareForEdit(r)).toBe(r);
    });
    it(`an editor body already in editor form stays (bar <p> lines): ${c.name}`, () => {
      const r = prepareForEdit(c.editor);
      expect(r.slice(0, tailStart(r))).not.toMatch(/<p[\s>]/);
      expect(r.slice(tailStart(r))).toBe(c.editor.slice(tailStart(c.editor)).trimStart());
    });
  }
});

describe("prepareForEdit", () => {
  it("leaves the signature and quote byte for byte (their <p> stays)", () => {
    const tail = `<div data-peregrine-signature="a@b.c"><p>— Sam</p></div><div class="gmail_quote" data-peregrine-quote="reply"><p>old</p></div>`;
    expect(prepareForEdit(`<p>Hi</p>${tail}`)).toBe(`<div>Hi</div>${tail}`);
  });
  it("gives a body that starts with the quote a line to type on", () => {
    expect(prepareForEdit(`<blockquote type="cite">q</blockquote>`)).toBe(`<div><br></div><blockquote type="cite">q</blockquote>`);
    expect(prepareForEdit("")).toBe("");
  });
  it("keeps dir on a <p>, drops its other attributes, makes empty lines one line high", () => {
    expect(ownLines(`<p dir="rtl" style="margin:0" class="x">a</p><p>&nbsp;</p><div></div>`)).toBe(`<div dir="rtl">a</div><div><br></div><div><br></div>`);
  });
  it("is free when there is nothing to do", () => {
    const html = `<div>hello</div><div data-peregrine-signature="a@b.c">s</div>`;
    expect(prepareForEdit(html)).toBe(html);
  });
  it("an unbalanced wrapper loses only its tag", () => {
    expect(prepareForEdit(`<div data-pg-body="" style="x"><div>a</div>`)).toBe(`<div>a</div>`);
  });
});

describe("font sizes", () => {
  it("steps through the sizes, the body size always one of them", () => {
    expect(stepSize(14, 1, 14)).toBe(16);
    expect(stepSize(16, -1, 14)).toBe(14);
    expect(stepSize(14, -1, 14)).toBe(12);
    expect(stepSize(13, 1, 13)).toBe(14);
    expect(stepSize(15, -1, 15)).toBe(14);
    expect(stepSize(15, 1, 15)).toBe(16);
    expect(stepSize(36, 1, 14)).toBe(36);
    expect(stepSize(10, -1, 14)).toBe(10);
  });
  it("offers 12–20 px and six fonts that every recipient can show", () => {
    expect(BODY_SIZES[0]).toBe(12);
    expect(BODY_SIZES[BODY_SIZES.length - 1]).toBe(20);
    expect(BODY_FONTS.map((f) => f.id)).toEqual(["arial", "helvetica", "system", "verdana", "georgia", "mono"]);
    for (const f of BODY_FONTS) expect(f.stack).toMatch(/(sans-serif|serif|monospace)$/);
    // The same stacks as FONTS in src-tauri/src/compose/body_format.rs.
    expect(bodyStyle({ family: "mono", size: 15 })).toBe("font-family:Menlo, Consolas, 'Courier New', monospace;font-size:15px;line-height:1.4");
    expect(bodyStyle({ family: "georgia", size: 16 })).toBe("font-family:Georgia, 'Times New Roman', serif;font-size:16px;line-height:1.4");
  });
});
