// Gmail signature import (src-tauri/src/gmailsig): types and pure helpers for
// Settings → Identities. The import itself runs in the core, in the background.

/** `signatures_import_status` / `signatures:import` payload, one per Google account. */
export interface SignatureImportStatus {
  accountId: string;
  state: "never" | "running" | "ok" | "error";
  /** Unix seconds of the last successful import. */
  lastImportedAt: number | null;
  lastAttemptAt: number | null;
  error: { code: string; message: string } | null;
  /** Addresses whose saved Gmail signature was edited here since the last import (a refresh would replace them). */
  editedLocally: string[];
  /** Addresses where the last import kept the edited saved signature although Gmail's differs. */
  gmailDiffers: string[];
  updated: number;
  created: number;
}

/** Above this a signature gets a warning: it is sent with every email. */
export const SIGNATURE_WARN_BYTES = 50 * 1024;

/** Bytes a signature adds to every message: its HTML, pasted (data:) images included. */
export function signatureBytes(html: string): number {
  return new TextEncoder().encode(html).length;
}

export function formatKB(bytes: number): string {
  const kb = bytes / 1024;
  return kb < 10 ? `${kb.toFixed(1)} KB` : `${Math.round(kb)} KB`;
}

/** The size warning, or null when the signature is small enough. */
export function signatureSizeWarning(html: string): string | null {
  const n = signatureBytes(html);
  if (n <= SIGNATURE_WARN_BYTES) return null;
  const images = (html.match(/src\s*=\s*["']data:image\//gi) ?? []).length;
  return `This signature is ${formatKB(n)}${images ? ` (pasted image${images > 1 ? "s" : ""} included)` : ""} and is sent with every email. Use a smaller or linked image to keep messages light.`;
}

export function ago(unixSec: number, nowMs = Date.now()): string {
  const s = Math.max(0, Math.round(nowMs / 1000 - unixSec));
  if (s < 60) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  return d === 1 ? "yesterday" : `${d} days ago`;
}

/** One line under the "Refresh from Gmail" button. */
export function importStatusLine(s: SignatureImportStatus | undefined, nowMs = Date.now()): { text: string; bad: boolean } {
  if (!s || s.state === "never") return { text: "Not imported from Gmail yet.", bad: false };
  if (s.state === "running") return { text: "Importing from Gmail…", bad: false };
  if (s.state === "error" && s.error) {
    const when = s.lastImportedAt ? ` Last imported ${ago(s.lastImportedAt, nowMs)}.` : "";
    return { text: `${s.error.message}${when}`, bad: true };
  }
  const parts: string[] = [];
  if (s.updated) parts.push(`${s.updated} signature${s.updated > 1 ? "s" : ""} saved`);
  if (s.created) parts.push(`${s.created} alias${s.created > 1 ? "es" : ""} added`);
  const when = s.lastImportedAt ? `Imported from Gmail ${ago(s.lastImportedAt, nowMs)}` : "Imported from Gmail";
  return { text: parts.length ? `${when} · ${parts.join(", ")}.` : `${when}.`, bad: false };
}

export const OUTLOOK_SIGNATURE_HINT =
  "Paste your Outlook signature into a new saved signature, or pick a saved signature (one from Gmail works too). If your organisation adds signatures on the server, leave it at No signature to avoid two.";
