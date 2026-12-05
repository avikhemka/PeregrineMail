// CMP-6 attach by paste / drop / picker: the parts of the composer's attachment handling that
// do not need a DOM (unit-tested in attachments.test.ts).

import type { DraftAttachment, DraftState } from "./api-compose";
import { ATTACH_LIMIT, mb } from "../../lib/fileKind";

/** Pasted images below this go inline in the body (data: → cid: parts); larger ones attach. */
export const INLINE_IMAGE_MAX = 4_000_000;
/** Per-message attachment limit (the backend's MAX_ATTACHMENT_BYTES: 25 MB as providers count). */
export const MAX_ATTACH = ATTACH_LIMIT;

/** "fetching": a forwarded original still downloading (docs/attachments.md §3.5 step 3). */
export type LocalAtt = Omit<DraftAttachment, "state"> & { state: "ready" | "uploading" | "error" | "fetching"; error?: string };

/** A backend attachment as a chip. */
export const chipOf = (a: DraftAttachment): LocalAtt => ({ ...a, state: a.state === "fetching" ? "fetching" : "ready" });

/**
 * The chips after the backend answered with `server`: its attachments (inline parts left out)
 * in its order, then the local chips still uploading or failed, except the temp chips `done`
 * replaced. A failed forwarded original (an error chip with a server id) stays an error chip
 * while the server still lists it as fetching.
 */
export function mergeChips(server: readonly DraftAttachment[], local: readonly LocalAtt[], isInline: (a: DraftAttachment) => boolean, done: readonly string[] = []): LocalAtt[] {
  const failed = new Map(local.filter((x) => x.state === "error").map((x) => [x.id, x]));
  const ids = new Set(server.map((a) => a.id));
  return [
    ...server.filter((a) => !isInline(a)).map((a) => (a.state === "fetching" && failed.has(a.id) ? failed.get(a.id)! : chipOf(a))),
    ...local.filter((x) => (x.state === "uploading" || x.state === "error") && !ids.has(x.id) && !done.includes(x.id)),
  ];
}

/** What the send checks say about the chips (§3.5 steps 5 and 6), in the order they apply. */
export type AttachHold =
  | { kind: "uploading" }
  | { kind: "fetching"; name: string }
  | { kind: "pending"; gaveUp: boolean }
  | { kind: "over"; total: number }
  | { kind: "failed"; names: string[] }
  | { kind: "preview" }
  | null;

/** The rest of what the send checks look at besides the chips. */
export interface HoldExtra {
  /** The original is still downloading; `gaveUp`: for too long (the note offers Retry). */
  sourcePending?: boolean;
  gaveUp?: boolean;
  /** The original arrived after its preview quote was edited: the quote is only a preview. */
  quotePreview?: boolean;
  /** Bytes of the body's inline images (they count toward the 25 MB too). */
  inlineBytes?: number;
}

/** Bytes the message carries: the chips (failed ones left out) and the body's inline images. */
export function attachTotal(atts: readonly LocalAtt[], inlineBytes = 0): number {
  return atts.filter((a) => a.state !== "error").reduce((n, a) => n + (a.size || 0), 0) + inlineBytes;
}

export function attachHold(atts: readonly LocalAtt[], x: HoldExtra = {}): AttachHold {
  if (atts.some((a) => a.state === "uploading")) return { kind: "uploading" };
  const f = atts.find((a) => a.state === "fetching");
  if (f) return { kind: "fetching", name: f.filename };
  if (x.sourcePending) return { kind: "pending", gaveUp: !!x.gaveUp };
  const total = attachTotal(atts, x.inlineBytes);
  if (total > ATTACH_LIMIT) return { kind: "over", total };
  const bad = atts.filter((a) => a.state === "error");
  if (bad.length) return { kind: "failed", names: bad.map((a) => a.filename) };
  if (x.quotePreview) return { kind: "preview" };
  return null;
}

/** Holds the second ⌘↵ goes through (the others wait or refuse). */
export const twoStepHold = (h: NonNullable<AttachHold>) => h.kind === "failed" || h.kind === "pending" || h.kind === "preview";

/** The plain sentence for a hold (shown in the composer's problem line). */
export function holdText(h: NonNullable<AttachHold>, sendKey: string): string {
  switch (h.kind) {
    case "uploading":
      return "Still attaching a file — send again in a moment.";
    case "fetching":
      return `“${h.name}” from the original message is still downloading — send again in a moment.`;
    case "pending":
      return h.gaveUp
        ? `The original message couldn’t be downloaded, so this forward has only a preview of its text and none of its attachments. Retry, or press ${sendKey} again to send it as it is.`
        : `The original message is still downloading, so its attachments aren’t in this forward yet. Send again in a moment, or press ${sendKey} again to send without them.`;
    case "preview":
      return `You edited the quote before the original arrived, so it is only a preview. Press ${sendKey} again to send it as is.`;
    case "over":
      return `These attachments total ${mb(h.total)}. The limit is 25 MB, so remove some to send.`;
    case "failed":
      return h.names.length === 1
        ? `“${h.names[0]}” couldn’t be attached. Press ${sendKey} again to send without it, or remove it.`
        : `${h.names.length} files couldn’t be attached. Press ${sendKey} again to send without them, or remove them.`;
  }
}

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
