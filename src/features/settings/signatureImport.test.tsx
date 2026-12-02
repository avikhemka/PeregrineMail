// Gmail signature import in Settings → Identities: status line, refresh / confirm view,
// signature size warning, the Outlook hint, and the browser mock of the commands.
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { GmailImportView, refreshFromGmail } from "./Identities";
import {
  ago,
  formatKB,
  importStatusLine,
  OUTLOOK_SIGNATURE_HINT,
  SIGNATURE_WARN_BYTES,
  signatureBytes,
  signatureSizeWarning,
  type SignatureImportStatus,
} from "./signatureImport";

const NOW = 1_800_000_000_000;
const base: SignatureImportStatus = {
  accountId: "a1",
  state: "never",
  lastImportedAt: null,
  lastAttemptAt: null,
  error: null,
  editedLocally: [],
  gmailDiffers: [],
  updated: 0,
  created: 0,
};

describe("signature size", () => {
  it("counts pasted data: images and warns above 50 KB", () => {
    expect(signatureBytes("é")).toBe(2);
    expect(signatureSizeWarning("<p>Alex</p>")).toBeNull();
    const img = `<img src="data:image/png;base64,${"A".repeat(SIGNATURE_WARN_BYTES)}">`;
    const w = signatureSizeWarning(`<p>Alex</p>${img}`);
    expect(w).toContain("sent with every email");
    expect(w).toContain("pasted image included");
    expect(w).toContain("50 KB");
    // A hosted image is only a URL: small.
    expect(signatureSizeWarning(`<img src="https://example.com/logo.png">`)).toBeNull();
    expect(formatKB(1536)).toBe("1.5 KB");
    expect(formatKB(80 * 1024)).toBe("80 KB");
  });
});

describe("import status line", () => {
  it("describes never, running, ok and error", () => {
    expect(importStatusLine(undefined).text).toBe("Not imported from Gmail yet.");
    expect(importStatusLine({ ...base, state: "running" }).text).toBe("Importing from Gmail…");
    const ok = importStatusLine({ ...base, state: "ok", lastImportedAt: NOW / 1000 - 300, updated: 1, created: 2 }, NOW);
    expect(ok).toEqual({ text: "Imported from Gmail 5 min ago · 1 signature updated, 2 aliases added.", bad: false });
    const msg = "Enable the Gmail API in your Google Cloud project (APIs & Services → Library → Gmail API), then Refresh.";
    const err = importStatusLine({ ...base, state: "error", error: { code: "gmail-api-disabled", message: msg } }, NOW);
    expect(err).toEqual({ text: msg, bad: true });
    expect(ago(NOW / 1000 - 3 * 86400, NOW)).toBe("3 days ago");
  });
});

describe("GmailImportView", () => {
  const view = (s: SignatureImportStatus | undefined, confirming: string[] | null = null) =>
    renderToStaticMarkup(<GmailImportView status={s} confirming={confirming} onRefresh={() => {}} onConfirm={() => {}} onCancel={() => {}} nowMs={NOW} />);

  it("offers Refresh from Gmail with the last import time", () => {
    const html = view({ ...base, state: "ok", lastImportedAt: NOW / 1000 - 7200 });
    expect(html).toContain("Refresh from Gmail");
    expect(html).toContain("Imported from Gmail 2 h ago.");
    expect(html).not.toContain("disabled");
  });

  it("disables the button while importing and shows errors as status", () => {
    expect(view({ ...base, state: "running" })).toMatch(/<button[^>]*disabled=""[^>]*>Importing…<\/button>/);
    const html = view({ ...base, state: "error", error: { code: "offline", message: "Offline: couldn't reach Gmail." } });
    expect(html).toContain('class="set-gmail-status is-bad"');
    expect(html).toContain("couldn&#x27;t reach Gmail");
  });

  it("confirms before replacing a signature edited here, and notes a kept one", () => {
    const html = view({ ...base, state: "ok", lastImportedAt: 1 }, ["me@example.com"]);
    expect(html).toContain("You edited the signature of me@example.com here. Replace it with Gmail’s?");
    expect(html).toContain("Keep mine");
    const kept = view({ ...base, state: "ok", lastImportedAt: 1, gmailDiffers: ["me@example.com"] });
    expect(kept).toContain("Gmail has a different signature for me@example.com; yours was kept.");
  });

  it("Refresh imports without overwriting first and asks only when Gmail's differs", async () => {
    const calls: boolean[] = [];
    const asked: string[][] = [];
    // The cached status says nothing was edited, but the core kept a just-edited signature.
    const refresh = async (overwrite: boolean) => {
      calls.push(overwrite);
      return { ...base, state: "ok" as const, gmailDiffers: overwrite ? [] : ["me@example.com"] };
    };
    await refreshFromGmail(refresh, (d) => asked.push(d));
    expect(calls).toEqual([false]);
    expect(asked).toEqual([["me@example.com"]]);
    // Nothing differs: no question, no overwrite.
    asked.length = 0;
    await refreshFromGmail(async () => ({ ...base, state: "ok" }), (d) => asked.push(d));
    expect(asked).toEqual([]);
    // A failed import (status undefined) asks nothing either.
    await refreshFromGmail(async () => undefined, (d) => asked.push(d));
    expect(asked).toEqual([]);
  });

  it("has the Outlook hint text for Microsoft 365 and IMAP accounts", () => {
    expect(OUTLOOK_SIGNATURE_HINT).toBe(
      "Paste your signature from Outlook here. If your organisation adds signatures on the server, leave this empty to avoid two.",
    );
  });
});

describe("browser mock", () => {
  it("imports, keeps a locally edited signature unless overwriting, and emits events", async () => {
    const { mockBackend, mockAccounts } = await import("../../lib/mock");
    const g = mockAccounts().find((a) => a.provider === "google")!;
    const events: SignatureImportStatus[] = [];
    const off = await mockBackend.listen<SignatureImportStatus>("signatures:import", (s) => events.push(s));
    const list = await mockBackend.invoke<SignatureImportStatus[]>("signatures_import_status");
    expect(list.map((s) => s.accountId)).toContain(g.id);
    type Ident = { id: string; accountId: string; email: string; name: string; signatureHtml: string };
    const own = async () => (await mockBackend.invoke<Ident[]>("identities_list")).find((i) => i.accountId === g.id && i.email === g.email)!;
    // The sample account already has a signature typed here: an automatic import keeps it.
    const local = (await own()).signatureHtml;
    expect(local).not.toBe("");
    const kept = await mockBackend.invoke<SignatureImportStatus>("signatures_import", { accountId: g.id, overwrite: false });
    expect(kept.state).toBe("ok");
    expect(events.map((e) => e.state)).toEqual(["running", "ok"]);
    expect(kept.gmailDiffers).toEqual([g.email]);
    expect(kept.editedLocally).toContain(g.email);
    expect((await own()).signatureHtml).toBe(local);
    // A manual refresh (overwrite) replaces it.
    const replaced = await mockBackend.invoke<SignatureImportStatus>("signatures_import", { accountId: g.id, overwrite: true });
    expect(replaced.editedLocally).not.toContain(g.email);
    expect(replaced.gmailDiffers).toEqual([]);
    expect(replaced.updated).toBe(1);
    expect((await own()).signatureHtml).toContain(g.email);
    off();
  }, 10_000);
});
