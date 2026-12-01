// SETUP-10: the credential form shows where the setup steps are, and the Google caveat.
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { ClientSetup } from "./Onboarding";
import { GOOGLE_TESTING_CAVEAT } from "./logic";

const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, "")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");

describe("ClientSetup help text", () => {
  const out = text(renderToStaticMarkup(<ClientSetup config={null} onSaved={() => {}} />));

  it("points each provider at its README Setup step and runbook section", () => {
    expect(out).toContain("Google Cloud. Steps: README.md → Setup, step 1 (details: docs/m0-runbook.md §1).");
    expect(out).toContain("http://localhost. Steps: README.md → Setup, step 2 (details: docs/m0-runbook.md §2).");
  });

  it("shows the seven-day Testing-mode caveat with the Google fields", () => {
    expect(out).toContain(GOOGLE_TESTING_CAVEAT);
    expect(out.indexOf(GOOGLE_TESTING_CAVEAT)).toBeLessThan(out.indexOf("Microsoft 365"));
  });
});
