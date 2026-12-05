// Reading bridge (READ-3/4/6, ACT-6, CMP-11): typed wrappers for src-tauri/src/reading/commands.rs.
// Outside Tauri the calls go to ./mockReading.ts (installed by src/lib/mock.ts).

import { inTauri, type Unsubscribe } from "../../lib/api";

export interface FileProgressEvent {
  fileId: string;
  phase: "downloading" | "ready" | "error";
  path: string | null;
  error: string | null;
}

/** One file of a Quick Look set (docs/attachments.md §3.1). The webview never passes a path. */
export type PreviewItem = { kind: "file"; id: string } | { kind: "draft"; draftId: string; attachmentId: string };

/** `file_open`: a program waits for a yes (§3.4). */
export interface OpenResult {
  needsConfirm: boolean;
  filename: string;
}

/** `file_save_to`: ⌘S / ⇧⌘S into the save folder. */
export interface SavedFiles {
  folder: string;
  /** "Downloads", or the folder's name. */
  folderName: string;
  paths: string[];
  failed: { fileId: string; error: string }[];
}

export interface MutedThread {
  accountId: string;
  threadId: string;
  mutedAt: number;
}

export interface Snippet {
  id: string;
  name: string;
  /** `;trigger` in the composer body, without the `;`. */
  trigger: string;
  body: string;
}

interface Backend {
  invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T>;
  listen<T>(event: string, cb: (p: T) => void): Promise<() => void>;
}

let backendP: Promise<Backend> | null = null;
function backend(): Promise<Backend> {
  if (!backendP) {
    backendP = inTauri
      ? Promise.all([import("@tauri-apps/api/core"), import("@tauri-apps/api/event")]).then(([core, ev]) => ({
          invoke: <T,>(cmd: string, args?: Record<string, unknown>) => core.invoke<T>(cmd, args),
          listen: async <T,>(event: string, cb: (p: T) => void) => ev.listen<T>(event, (e) => cb(e.payload)),
        }))
      : import("../../lib/mock").then((m) => m.mockBackend);
  }
  return backendP;
}

const call = async <T,>(cmd: string, args?: Record<string, unknown>) => (await backend()).invoke<T>(cmd, args);

/** READ-3 `image_trust_info`: what "people you know" covers (Settings → Reading). */
export interface ImageTrustInfo {
  /** Organisation domains (account / alias domains + internalDomains, public providers removed). */
  domains: string[];
  /** Addresses sent to at least reading.trustFrequentMin times. */
  frequentCount: number;
  /** The background count of your sent mail has finished. */
  ready: boolean;
}

export const readingApi = {
  /** READ-3 "Always load from <sender>" (allow=false removes; also clears a block). Returns the allowlist. */
  imageAllowSender: (email: string, allow: boolean) => call<string[]>("image_allow_sender", { email, allow }),
  /** READ-3 "Never load images from <sender>" (block=false removes; also clears an allow). Returns the block list. */
  imageBlockSender: (email: string, block: boolean) => call<string[]>("image_block_sender", { email, block }),
  imageTrustInfo: () => call<ImageTrustInfo>("image_trust_info"),
  /** The "people you know" set or your organisation changed: re-render conversations.
   *  `narrowed`: someone stopped being trusted (drop renders that loaded images). */
  onImageTrust: async (cb: (e: { narrowed?: boolean } | null) => void) =>
    (await backend()).listen<{ narrowed?: boolean } | null>("reading:image-trust", (e) => cb(e)),
  /** One remote image through the Rust proxy, as a data: URL. */
  remoteImage: (url: string) => call<string>("remote_image", { url }),
  /** READ-4. Local path (downloads through the engine first if needed). */
  fileEnsure: (fileId: string) => call<string>("file_ensure", { fileId }),
  /** Opens a read-only, quarantined copy in its app. A program answers `needsConfirm` (and
   *  opens nothing) until `confirmed`. */
  fileOpen: (fileId: string, confirmed = false) => call<OpenResult | null>("file_open", { fileId, confirmed }),
  /** ⌘S / ⇧⌘S: into the save folder (Settings → General), never overwriting. */
  fileSaveTo: (fileIds: string[]) => call<SavedFiles>("file_save_to", { fileIds }),
  /** "Show in Finder" for a path `fileSaveTo` returned. */
  fileReveal: (path: string) => call<void>("file_reveal", { path }),
  /** Without `path` the system Save dialog asks; null = cancelled. */
  fileSave: (fileId: string, path?: string) => call<string | null>("file_save", path ? { fileId, path } : { fileId }),
  /** Quick Look over a set, opened at `index` (its own ← / → step through it). The item
   *  showing closes it (toggle). `token` ties a preview waiting on a download to whoever asked:
   *  `filePreviewClose` drops it. True while a preview is showing. */
  filePreview: (items: PreviewItem[], index: number, token: string) => call<boolean>("file_preview", { items, index, token }),
  filePreviewClose: () => call<void>("file_preview_close"),
  /** The panel moved to another item (the native panel and the mock's stub). */
  onPreviewCurrent: async (cb: (e: { key: string }) => void) => (await backend()).listen<{ key: string }>("preview:current", cb),
  onPreviewClosed: async (cb: (e: { key: string }) => void) => (await backend()).listen<{ key: string }>("preview:closed", cb),
  fileDataUrl: (fileId: string) => call<string>("file_data_url", { fileId }),
  /** READ-6 */
  unsubscribeOneClick: (messageId: string) => call<number>("unsubscribe_one_click", { messageId }),
  /** ACT-6 */
  threadMute: (accountId: string, threadIds: string[], muted: boolean) =>
    call<MutedThread[]>("thread_mute", { accountId, threadIds, muted }),
  mutedList: () => call<MutedThread[]>("muted_list"),
  /** CMP-11 */
  snippetsList: () => call<Snippet[]>("snippets_list"),
  snippetsSave: (snippets: Snippet[]) => call<Snippet[]>("snippets_save", { snippets }),
  onFileProgress: async (cb: (e: FileProgressEvent) => void) => (await backend()).listen<FileProgressEvent>("file:progress", cb),
};

export type { Unsubscribe };

/** Human description of an unsubscribe method (confirmation text, tooltips). */
export function describeUnsubscribe(u: Unsubscribe): { title: string; detail: string; confirm: string } {
  const host = (() => {
    try {
      return new URL(u.target).host;
    } catch {
      return u.target;
    }
  })();
  switch (u.method) {
    case "one-click":
      return {
        title: "Unsubscribe",
        detail: `Peregrine sends the sender's one-click unsubscribe request to ${host}. No cookies or personal data are sent.`,
        confirm: "Unsubscribe",
      };
    case "mailto":
      return {
        title: "Unsubscribe by email",
        detail: `Opens a new message to ${u.target}${u.subject ? ` (“${u.subject}”)` : ""}. Nothing is sent until you send it.`,
        confirm: "Write email",
      };
    default:
      return {
        title: "Unsubscribe on the web",
        detail: `Opens ${host} in your browser to finish unsubscribing.`,
        confirm: "Open page",
      };
  }
}
