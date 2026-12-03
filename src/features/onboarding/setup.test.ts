// SETUP-10: the one-time setup notes (PRD §10) exist where onboarding points.
import { describe, expect, it } from "vitest";
import readme from "../../../README.md?raw";
import runbook from "../../../docs/m0-runbook.md?raw";
import { GOOGLE_TESTING_CAVEAT, SETUP_DETAIL_DOC, SETUP_DOC, SETUP_STEP } from "./logic";

function setupSection(md: string): string {
  const start = md.indexOf("\n## Setup");
  expect(start).toBeGreaterThan(-1);
  const rest = md.slice(start + 1);
  const end = rest.indexOf("\n## ", 3);
  return end === -1 ? rest : rest.slice(0, end);
}

describe("one-time setup notes", () => {
  it("onboarding points at the README setup section and the runbook", () => {
    expect(SETUP_DOC).toBe("README.md");
    expect(SETUP_DETAIL_DOC).toBe("docs/m0-runbook.md");
    expect(readme).toContain(SETUP_DETAIL_DOC);
  });

  it("README is current, not the M0 spike notes", () => {
    expect(readme).not.toMatch(/Milestone \*\*M0 \(spike\)\*\*/);
    expect(readme).toContain("docs/STATUS.md");
  });

  it("README Setup has the four PRD §10 steps in order", () => {
    const s = setupSection(readme);
    const steps = ["1. **Google.**", "2. **Microsoft 365.**", "3. **AI**", "4. **Run.**"];
    const at = steps.map((t) => s.indexOf(t));
    at.forEach((i, n) => expect(i, steps[n]).toBeGreaterThan(-1));
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(s.indexOf(`${SETUP_STEP.google}. **Google.**`)).toBeGreaterThan(-1);
    expect(s.indexOf(`${SETUP_STEP.microsoft}. **Microsoft 365.**`)).toBeGreaterThan(-1);
  });

  it("Google step covers Desktop app, Internal, scopes and the 7-day Testing caveat", () => {
    const s = setupSection(readme);
    for (const t of ["Desktop app", "Internal", "https://mail.google.com/", "Testing", "seven days", "publish", "Gmail API"]) {
      expect(s, t).toContain(t);
    }
    expect(runbook).toMatch(/Testing[\s\S]{0,120}seven days/);
    expect(GOOGLE_TESTING_CAVEAT).toMatch(/Internal/);
    expect(GOOGLE_TESTING_CAVEAT).toMatch(/7 days/);
  });

  it("Microsoft step covers public client, scopes, IMAP and admin consent", () => {
    const s = setupSection(readme);
    for (const t of ["public client", "http://localhost", "IMAP.AccessAsUser.All", "SMTP.Send", "offline_access", "admin consent"]) {
      expect(s, t).toContain(t);
    }
  });

  it("Run step has the build commands", () => {
    const s = setupSection(readme);
    for (const t of ["scripts/build-app.sh --install", "scripts/install-app.sh", "build/app/Peregrine.app", "scripts/build-engine.sh", "pnpm install && pnpm tauri dev", "Settings → AI", "Claude API", "OpenRouter"]) {
      expect(s, t).toContain(t);
    }
  });
});
