// The busy glyph only animates while the indicator is shown: the hidden button stays in the
// render tree, and an infinite animation there keeps WebKit's display link running at idle
// (sync.css also scopes the animation to `.sync-ind.is-visible`).
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { Glyph } from "./SyncIndicator";

describe("sync indicator glyph", () => {
  it("spins only when visible", () => {
    expect(renderToStaticMarkup(<Glyph tone="busy" spin />)).toContain("sync-ind-spin");
    expect(renderToStaticMarkup(<Glyph tone="busy" spin={false} />)).not.toContain("sync-ind-spin");
  });
});
