// The owner's brief: no narration. Every section renders without paragraphs (editors and What's
// New aside), without help blocks or native title tooltips, and with under 25 words of visible
// text that is not a label or a control.
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { AccountLive } from "../../app/data";

const accounts = [
  { id: "g", email: "sam@northwind.dev", displayName: "Sam", provider: "google", color: 1, state: "idle", progress: null },
  { id: "m", email: "s.rivera@larkhill.co", displayName: "Sam", provider: "microsoft", color: 2, state: "needs-auth", progress: null },
] as unknown as AccountLive[];
vi.mock("../../app/data", () => ({ useAppData: () => ({ accounts, reloadAccounts: async () => {} }) }));

const { SECTIONS, groupsFor } = await import("./registry");
await import("./sections");
const { DEFAULTS } = await import("./schema");
const { seedSettings } = await import("./store");

seedSettings({ values: { ...DEFAULTS }, defaults: { ...DEFAULTS }, path: "", warnings: [] });

const render = (section: (typeof SECTIONS)[number]["id"]) => {
  const ctx = { accounts, values: DEFAULTS, ai: { configured: true, provider: "openrouter" as const, chips: true } };
  return renderToStaticMarkup(
    <>
      {groupsFor(section, ctx).map((g) => (
        <div key={g.id}>
          {g.action?.(ctx)}
          {g.render(ctx)}
        </div>
      ))}
    </>,
  );
};

/** Words in the places narration could hide: values, empty lines, errors, paragraphs. */
const narration = (html: string) =>
  [...html.matchAll(/<(span|div|p)[^>]*class="(?:set-row-value|set-empty|set-row-err[^"]*|set-noresult)"[^>]*>([\s\S]*?)<\/\1>/g)]
    .map((m) => m[2].replace(/<[^>]+>/g, " "))
    .join(" ")
    .split(/\s+/)
    .filter((w) => /\w/.test(w)).length;

describe("no narration in Settings", () => {
  for (const s of SECTIONS) {
    it(`${s.title}: no paragraphs, help blocks or title=; under 25 words of non-label text`, () => {
      const html = render(s.id);
      expect(html.length).toBeGreaterThan(0);
      expect(html).not.toContain("set-help");
      expect(html).not.toMatch(/\stitle="/);
      if (s.id !== "whatsnew") expect(html).not.toMatch(/<p[\s>]/);
      expect(narration(html)).toBeLessThan(25);
    });
  }
});
