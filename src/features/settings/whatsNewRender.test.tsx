// What's New markup: links can't navigate the webview, and notes keep their place between bullets.
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { parseChangelog, parseInline } from "./changelog";
import { Bullets, Runs } from "./WhatsNew";

describe("What's New rendering", () => {
  it("renders a changelog link as a button with no href (no middle-click navigation)", () => {
    const html = renderToStaticMarkup(<Runs inl={parseInline("See [the notes](https://example.com/n) (#3)")} />);
    expect(html).toContain('<button type="button" class="wn-link" data-tip="https://example.com/n">the notes</button>');
    expect(html).not.toMatch(/<a\b|href=/);
  });
  it("renders a note between bullets as a paragraph, in order", () => {
    const [rel] = parseChangelog(["## 1.0.0 — 1 Jan 2027", "### Fixed", "- One", "", "A note:", "- Two"].join("\n"));
    const html = renderToStaticMarkup(<Bullets items={rel.groups[0].items} />);
    expect(html).toBe('<ul class="wn-list"><li>One</li></ul><p class="wn-note">A note:</p><ul class="wn-list"><li>Two</li></ul>');
  });
});
