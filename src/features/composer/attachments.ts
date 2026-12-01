// CMP-6 attach by paste / drop / picker: the parts of the composer's attachment handling that
// do not need a DOM (unit-tested in attachments.test.ts).

import type { DraftAttachment, DraftState } from "./api-compose";

/** Pasted images below this go inline in the body (data: → cid: parts); larger ones attach. */
export const INLINE_IMAGE_MAX = 4_000_000;
/** Per-message attachment limit (the backend enforces the same total). */
export const MAX_ATTACH = 25 * 1024 * 1024;

export type LocalAtt = DraftAttachment & { state: "ready" | "uploading" | "error"; error?: string };

/** Files from a paste: small images go inline, everything else becomes an attachment. */
export function splitPaste(files: readonly File[]): { inline: File[]; attach: File[] } {
  const inline = files.filter((f) => f.type.startsWith("image/") && f.size < INLINE_IMAGE_MAX);
  return { inline, attach: files.filter((f) => !inline.includes(f)) };
}

const tmpId = () => `tmp-${Math.random().toString(36).slice(2)}`;

export interface UploadDeps {
  /** The draft (created on open; may still be in flight). */
  draft: Promise<DraftState>;
  attachBytes(draftId: string, filename: string, file: Blob): Promise<DraftState>;
  /** A chip appeared (uploading, or an error chip for a file over the limit). */
  add(chip: LocalAtt): void;
  /** The backend took the file: `d` is the draft with it; drop the temp chip `tempId`. */
  done(d: DraftState, tempId: string): void;
  failed(tempId: string, message: string): void;
}

/**
 * Upload pasted / chosen files by their bytes (they have no path): one uploading chip per
 * file, replaced by the backend's attachment or turned into an error chip. Files over the
 * limit never leave the webview. Resolves once every upload has settled.
 */
export function uploadFiles(files: readonly File[], deps: UploadDeps, errText: (e: unknown) => string): Promise<void> {
  const jobs: Promise<void>[] = [];
  for (const f of files) {
    const name = f.name || "Pasted file";
    if (f.size > MAX_ATTACH) {
      deps.add({ id: tmpId(), filename: name, size: f.size, contentType: f.type, path: null, contentId: null, state: "error", error: "Over the 25 MB limit" });
      continue;
    }
    const id = tmpId();
    deps.add({ id, filename: name, size: f.size, contentType: f.type, path: null, contentId: null, state: "uploading" });
    jobs.push(
      deps.draft
        .then((d) => deps.attachBytes(d.draftId, name, f))
        .then(
          (d) => deps.done(d, id),
          (e) => deps.failed(id, errText(e)),
        ),
    );
  }
  return Promise.all(jobs).then(() => undefined);
}
