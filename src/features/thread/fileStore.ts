// One store for what every attachment chip shows (docs/attachments.md §3.3 "States"), keyed by
// file id and fed by `file:progress`, so a chip says "Downloading…" whoever started the work
// (Space, a click, the preview's own arrows, ⌘S). Plus the actions on files: Quick Look over a
// set, open (asking first for programs), save into the save folder, Save as….
//
// No network on a key path: each action returns at once; a file that isn't local shows
// "Downloading…" after 120 ms and the action finishes when the engine has it.

import { useSyncExternalStore } from "react";
import type { FileRef } from "../../lib/api";
import { showToast } from "../../app/toasts";
import { readingApi, type PreviewItem } from "./readingApi";

export type FilePhase =
  | { phase: "idle" }
  | { phase: "downloading"; what: "open" | "save" | "look" }
  | { phase: "error"; error: string }
  | { phase: "saved" };

const IDLE: FilePhase = { phase: "idle" };
const states = new Map<string, FilePhase>();
const subs = new Set<() => void>();
let version = 0;

function set(id: string, s: FilePhase) {
  if (s.phase === "idle") states.delete(id);
  else states.set(id, s);
  version++;
  subs.forEach((f) => f());
}

let progressSub: Promise<() => void> | null = null;
function ensureProgress() {
  progressSub ??= readingApi.onFileProgress((e) => {
    const cur = states.get(e.fileId);
    if (e.phase === "error") set(e.fileId, { phase: "error", error: e.error ?? "Download failed" });
    else if (e.phase === "downloading" && cur?.phase !== "downloading") set(e.fileId, { phase: "downloading", what: "look" });
    else if (e.phase === "ready" && cur?.phase === "downloading") set(e.fileId, IDLE);
  });
}

export const fileStore = {
  get: (id: string): FilePhase => states.get(id) ?? IDLE,
  subscribe(fn: () => void) {
    ensureProgress();
    subs.add(fn);
    return () => subs.delete(fn);
  },
  version: () => version,
  /** Tests. */
  reset() {
    states.clear();
    version++;
    subs.forEach((f) => f());
  },
};

/** Re-render on any file's state change (chips are few; one subscription per strip). */
export function useFileStates(): (id: string) => FilePhase {
  useSyncExternalStore(fileStore.subscribe, fileStore.version, fileStore.version);
  return fileStore.get;
}

function errText(e: unknown): string {
  if (e && typeof e === "object" && "message" in e) return String((e as { message: unknown }).message);
  return String(e);
}

/** Run `p` for `id`: "Downloading…" only if it takes longer than 120 ms. */
function track<T>(id: string, what: "open" | "save" | "look", p: () => Promise<T>): Promise<T> {
  const cur = states.get(id);
  if (cur?.phase === "error") set(id, IDLE);
  const slow = setTimeout(() => set(id, { phase: "downloading", what }), 120);
  return p().then(
    (v) => {
      clearTimeout(slow);
      if (states.get(id)?.phase === "downloading") set(id, IDLE);
      return v;
    },
    (e) => {
      clearTimeout(slow);
      set(id, { phase: "error", error: errText(e) });
      throw e;
    },
  );
}

// ── Quick Look ─────────────────────────────────────────────────────────

let tokenSeq = 0;
/** The preview being prepared (waiting on a download), if any. */
let pending: string | null = null;
let lastPreview: { key: string; at: number } | null = null;

export const keyOf = (it: PreviewItem) => (it.kind === "file" ? it.id : `${it.draftId}/${it.attachmentId}`);

/** Quick Look over `items` at `index`. Resolves true when a preview is showing. */
export function preview(items: PreviewItem[], index: number, names?: (key: string) => string | undefined): Promise<boolean> {
  const cur = items[index];
  if (!cur) return Promise.resolve(false);
  const token = `p${++tokenSeq}`;
  pending = token;
  const key = keyOf(cur);
  lastPreview = { key, at: performance.now() };
  return track(key, "look", () => readingApi.filePreview(items, index, token)).then(
    (showing) => {
      if (pending === token) pending = null;
      return showing;
    },
    (e) => {
      if (pending === token) pending = null;
      const name = names?.(key);
      showToast({ text: name ? `Couldn’t preview “${name}”` : "Couldn’t preview the attachment", detail: errText(e), tone: "danger" });
      return false;
    },
  );
}

/** Leaving the conversation: the Quick Look panel (in the app, so it can outlive the
 *  conversation) closes, and a preview still waiting on a download never pops up later. */
export function closePreview(): void {
  pending = null;
  void readingApi.filePreviewClose().catch(() => {});
}

/** The key last asked for (tests and the panel-follow logic). */
export const lastPreviewKey = () => lastPreview?.key ?? null;

// ── open / save ────────────────────────────────────────────────────────

/** Open in its app. A program asks first (`confirm` resolves true to open anyway). */
export function openFile(f: FileRef, confirm: (filename: string) => Promise<boolean>): Promise<void> {
  return track(f.id, "open", () => readingApi.fileOpen(f.id)).then(
    async (r) => {
      if (r?.needsConfirm && (await confirm(r.filename || f.filename))) {
        await track(f.id, "open", () => readingApi.fileOpen(f.id, true));
      }
    },
    (e) => {
      showToast({ text: `Couldn’t open “${f.filename}”`, detail: errText(e), tone: "danger" });
    },
  );
}

/** ⌘S / ⇧⌘S / the chip's Save: into the save folder, with "Show in Finder". */
export function saveFiles(files: FileRef[]): Promise<void> {
  if (!files.length) return Promise.resolve();
  const ids = files.map((f) => f.id);
  const slow = setTimeout(() => ids.forEach((id) => set(id, { phase: "downloading", what: "save" })), 120);
  return readingApi.fileSaveTo(ids).then(
    (r) => {
      clearTimeout(slow);
      const failed = new Set(r.failed.map((x) => x.fileId));
      for (const id of ids) set(id, failed.has(id) ? { phase: "error", error: r.failed.find((x) => x.fileId === id)!.error } : { phase: "saved" });
      setTimeout(() => ids.forEach((id) => states.get(id)?.phase === "saved" && set(id, IDLE)), 1600);
      const okCount = r.paths.length;
      const reveal = r.paths[0];
      if (okCount) {
        const what = okCount === 1 ? (files.find((f) => !failed.has(f.id))?.filename ?? "the attachment") : `${okCount} attachments`;
        showToast({
          text: `Saved ${what} to ${r.folderName}`,
          detail: failed.size ? `${failed.size} couldn’t be saved: ${r.failed[0].error}` : undefined,
          tone: failed.size ? "danger" : "neutral",
          action: reveal ? { label: "Show in Finder", run: () => void readingApi.fileReveal(reveal).catch(() => {}) } : undefined,
        });
      } else if (r.failed.length) {
        const f = files.find((x) => x.id === r.failed[0].fileId);
        showToast({ text: `Couldn’t save ${f ? `“${f.filename}”` : "the attachment"}`, detail: r.failed[0].error, tone: "danger" });
      }
    },
    (e) => {
      clearTimeout(slow);
      ids.forEach((id) => set(id, { phase: "error", error: errText(e) }));
      showToast({ text: "Couldn’t save", detail: errText(e), tone: "danger" });
    },
  );
}

/** ⌥-click on Save, or the palette's "Save attachment as…": the system Save dialog. */
export function saveFileAs(f: FileRef): Promise<void> {
  return track(f.id, "save", () => readingApi.fileSave(f.id)).then(
    (path) => {
      if (path) showToast({ text: `Saved ${f.filename}`, detail: path });
    },
    (e) => {
      showToast({ text: `Couldn’t save “${f.filename}”`, detail: errText(e), tone: "danger" });
    },
  );
}
