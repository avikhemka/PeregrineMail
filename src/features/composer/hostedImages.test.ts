// Hosted signature images: shown via the proxy, stored and sent with their URL.
import { describe, expect, it } from "vitest";
import { cleanBody } from "../ai/insert";
import { HOSTED_ATTR, toDisplay, toStored } from "./hostedImages";

const LOGO = "https://ci3.googleusercontent.com/logo.png?a=1&amp;b=2";
const sig = `<div data-peregrine-signature="me@example.com"><div><b>Me</b><img src="${LOGO}" alt="logo" width="80"></div></div>`;
const quote = `<blockquote data-peregrine-quote=""><img src="https://tracker.example/p.gif"></blockquote>`;

describe("hosted signature images", () => {
  it("marks only the signature's hosted images in a draft body, without any src", () => {
    const body = `<p>Hi</p>${sig}${quote}`;
    const shown = toDisplay(body, true);
    expect(shown).toContain(`<img ${HOSTED_ATTR}="${LOGO}" alt="logo" width="80">`);
    expect(shown).not.toContain(`src="${LOGO}"`);
    // Quoted mail keeps READ-3's rule: not proxied.
    expect(shown).toContain(quote);
    expect(toDisplay(shown, true)).toBe(shown);
    // Pasted (data:) and cid: images are left alone; no images: same string.
    const data = `<div data-peregrine-signature="x"><img src="data:image/png;base64,AAAA"></div>`;
    expect(toDisplay(data, true)).toBe(data);
    expect(toDisplay("<p>plain</p>", true)).toBe("<p>plain</p>");
  });

  it("puts the hosted URL back on every read, also once the proxied copy has loaded", () => {
    const body = `<p>Hi</p>${sig}${quote}`;
    const shown = toDisplay(body, true);
    expect(toStored(shown)).toContain(`<img src="${LOGO}" alt="logo" width="80">`);
    // After resolveHosted the DOM serialises with the proxied data: URL as src.
    const loaded = shown.replace(`<img ${HOSTED_ATTR}`, `<img src="data:image/png;base64,iVBORw0KGgo=" ${HOSTED_ATTR}`);
    const stored = toStored(loaded);
    expect(stored).not.toContain("data:image");
    expect(stored).not.toContain(HOSTED_ATTR);
    expect(stored).toBe(toStored(shown));
    // cleanBody (autosave, AI paths reading the DOM directly) does the same.
    expect(cleanBody(loaded)).toBe(stored);
    // No markers: unchanged (the per-keystroke fast path).
    expect(toStored(body)).toBe(body);
  });

  it("Settings' signature editor proxies every hosted image of the signature", () => {
    const s = `<b>Me</b><img src="${LOGO}"><img src="http://old.example/x.gif">`;
    const shown = toDisplay(s);
    expect(shown).toBe(`<b>Me</b><img ${HOSTED_ATTR}="${LOGO}"><img ${HOSTED_ATTR}="http://old.example/x.gif">`);
    expect(toStored(shown)).toBe(`<b>Me</b><img src="${LOGO}"><img src="http://old.example/x.gif">`);
  });
});
