// READ-3 (remote images), READ-4 (attachments), READ-6 (unsubscribe) pieces of a message.

import { useEffect, useRef, useState } from "react";
import type { FileRef, MessageView, Unsubscribe } from "../../lib/api";
import { formatBytes } from "../../lib/time";
import { IconFile, IconShield } from "../../app/icons";
import { describeUnsubscribe, readingApi, type FileProgressEvent } from "./readingApi";

type P = { size?: number };
const svg = (size: number, children: React.ReactNode) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {children}
  </svg>
);
export const IconEye = ({ size = 14 }: P) => svg(size, <><path d="M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8 12.1 12.5 8 12.5 1.5 8 1.5 8z" /><circle cx="8" cy="8" r="2" /></>);
export const IconDownload = ({ size = 14 }: P) => svg(size, <><path d="M8 2.5v7.5M4.8 7 8 10.2 11.2 7" /><path d="M3 13h10" /></>);
export const IconImage = ({ size = 14 }: P) => svg(size, <><rect x="2" y="3" width="12" height="10" rx="1.5" /><circle cx="6" cy="6.5" r="1.2" /><path d="m2.5 12 3.5-3.5 2.5 2.5 2-2 3 3" /></>);
export const IconUnsub = ({ size = 14 }: P) => svg(size, <><rect x="1.8" y="3.5" width="12.4" height="9" rx="1.5" /><path d="m2.5 4.5 5.5 4 5.5-4" /><path d="M4 14.5 12 2" /></>);
export const IconMute = ({ size = 14 }: P) => svg(size, <><path d="M6.5 3.5h3a3 3 0 0 1 3 3v3l1 1.5h-11l1-1.5v-3a3 3 0 0 1 3-3z" /><path d="M6.5 13.5a1.6 1.6 0 0 0 3 0" /><path d="M2 2l12 12" /></>);

function errText(e: unknown): string {
  if (e && typeof e === "object" && "message" in e) return String((e as { message: unknown }).message);
  return String(e);
}

// ── READ-3 ────────────────────────────────────────────────────────────

const REASON_TEXT: Record<string, string> = {
  message: "Images loaded for this message",
  sender: "Images always load from this sender",
  global: "Images load for all mail (Settings → Reading)",
};

export function RemoteImages({
  m,
  sender,
  onLoadOnce,
  onAllowSender,
}: {
  m: MessageView;
  sender: string | null;
  onLoadOnce: () => Promise<unknown>;
  onAllowSender: (allow: boolean) => Promise<unknown>;
}) {
  const [busy, setBusy] = useState<null | "once" | "sender">(null);
  const [error, setError] = useState<string | null>(null);
  const run = (which: "once" | "sender", f: () => Promise<unknown>) => {
    setBusy(which);
    setError(null);
    f().then(
      () => setBusy(null),
      (e) => {
        setBusy(null);
        setError(errText(e));
      },
    );
  };
  const trackers = m.trackersBlocked ?? 0;
  if (m.remoteLoaded) {
    return (
      <div className="remote-note" role="note">
        <IconImage size={13} />
        <span>{REASON_TEXT[m.remoteReason ?? "message"] ?? REASON_TEXT.message}</span>
        {trackers > 0 && (
          <span className="remote-trackers" title="Invisible 1×1 images that report when you open a message. Peregrine never fetches them.">
            · {trackers === 1 ? "1 tracker" : `${trackers} trackers`} blocked
          </span>
        )}
        {m.remoteReason === "sender" && sender && (
          <button className="link-btn" disabled={busy !== null} onClick={() => run("sender", () => onAllowSender(false))} title={`Block remote images from ${sender} again`}>
            {busy === "sender" ? "Updating…" : "Stop"}
          </button>
        )}
        {error && <span className="remote-error">{error}</span>}
      </div>
    );
  }
  if (!m.hasRemoteContent) return null;
  return (
    <div className="remote-banner" role="note">
      <IconShield size={14} />
      <span className="remote-banner-text">Remote images are blocked to keep senders from tracking you.</span>
      <span className="remote-banner-actions">
        <button className="banner-btn" disabled={busy !== null} onClick={() => run("once", onLoadOnce)} title="Load this message's images once, through Peregrine's private image proxy (⇧I)">
          {busy === "once" ? "Loading…" : "Load images"}
          <kbd>⇧I</kbd>
        </button>
        {sender && (
          <button className="banner-btn banner-btn--quiet" disabled={busy !== null} onClick={() => run("sender", () => onAllowSender(true))} title={`Always load images in mail from ${sender}. Tracking pixels stay blocked.`}>
            {busy === "sender" ? "Saving…" : `Always from ${sender}`}
          </button>
        )}
      </span>
      {error && <span className="remote-error" role="alert">Couldn’t load images: {error}</span>}
    </div>
  );
}

// ── READ-6 ────────────────────────────────────────────────────────────

export function UnsubscribeButton({ u, onClick }: { u: Unsubscribe; onClick: () => void }) {
  const d = describeUnsubscribe(u);
  return (
    <button className="unsub-btn" onClick={(e) => { e.stopPropagation(); onClick(); }} title={`${d.title} (⇧U) — ${d.detail}`}>
      <IconUnsub size={13} />
      <span>Unsubscribe</span>
    </button>
  );
}

/** Confirmation for READ-6. Enter confirms, Esc cancels; other keys are swallowed while open. */
export function ConfirmDialog({
  title,
  detail,
  confirm,
  busyLabel,
  onConfirm,
  onClose,
}: {
  title: string;
  detail: string;
  confirm: string;
  busyLabel: string;
  onConfirm: () => Promise<void>;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const go = () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    onConfirm().then(onClose, (e) => {
      setBusy(false);
      setError(errText(e));
    });
  };
  const goRef = useRef(go);
  goRef.current = go;
  useEffect(() => {
    btn.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Tab") return;
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") onClose();
      else if (e.key === "Enter") goRef.current();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);
  return (
    <div className="confirm-scrim" onMouseDown={onClose}>
      <div className="confirm" role="alertdialog" aria-modal="true" aria-labelledby="confirm-title" onMouseDown={(e) => e.stopPropagation()}>
        <h2 id="confirm-title" className="confirm-title">{title}</h2>
        <p className="confirm-detail">{detail}</p>
        {error && <p className="confirm-error" role="alert">{error}</p>}
        <div className="confirm-actions">
          <button className="btn" onClick={onClose} disabled={busy}>
            Cancel <kbd>Esc</kbd>
          </button>
          <button ref={btn} className="btn btn--primary" onClick={go} disabled={busy}>
            {busy ? busyLabel : error ? "Try again" : confirm} <kbd>↵</kbd>
          </button>
        </div>
      </div>
    </div>
  );
}

// ── READ-4 ────────────────────────────────────────────────────────────

type FileState = { phase: "idle" } | { phase: "downloading"; what: "open" | "save" | "look" } | { phase: "error"; error: string } | { phase: "saved"; path: string };

const fileListeners = new Set<(e: FileProgressEvent) => void>();
let fileSub: Promise<() => void> | null = null;
function onFileProgress(fn: (e: FileProgressEvent) => void): () => void {
  if (!fileSub) fileSub = readingApi.onFileProgress((e) => fileListeners.forEach((l) => l(e)));
  fileListeners.add(fn);
  return () => fileListeners.delete(fn);
}

/** Attachments that are not inline images shown in the body. */
export function listedFiles(m: MessageView): FileRef[] {
  return m.files.filter((f) => !(f.contentId && m.bodyHtml?.includes(`data-pg-cid="${f.contentId}"`)));
}

export function Attachments({ files, onToast }: { files: FileRef[]; onToast: (text: string, detail?: string, danger?: boolean) => void }) {
  const [state, setState] = useState<Record<string, FileState>>({});
  const set = (id: string, s: FileState) => setState((prev) => ({ ...prev, [id]: s }));
  useEffect(
    () =>
      onFileProgress((e) => {
        if (!files.some((f) => f.id === e.fileId)) return;
        if (e.phase === "error") set(e.fileId, { phase: "error", error: e.error ?? "Download failed" });
      }),
    [files],
  );
  const act = (f: FileRef, what: "open" | "save" | "look") => {
    const cur = state[f.id];
    if (cur?.phase === "downloading") return;
    const slow = setTimeout(() => set(f.id, { phase: "downloading", what }), 120);
    const p =
      what === "open"
        ? readingApi.fileOpen(f.id).then(() => set(f.id, { phase: "idle" }))
        : what === "look"
          ? readingApi.fileQuicklook(f.id).then(() => set(f.id, { phase: "idle" }))
          : readingApi.fileSave(f.id).then((path) => {
              if (path) {
                set(f.id, { phase: "saved", path });
                onToast(`Saved ${f.filename}`, path);
              } else set(f.id, { phase: "idle" });
            });
    p.catch((e) => {
      set(f.id, { phase: "error", error: errText(e) });
      onToast(`Couldn’t ${what === "save" ? "save" : "open"} ${f.filename}`, errText(e), true);
    }).finally(() => clearTimeout(slow));
  };
  return (
    <ul className="files" aria-label="Attachments">
      {files.map((f) => {
        const s = state[f.id] ?? { phase: "idle" };
        const busy = s.phase === "downloading";
        return (
          <li key={f.id} className={`file${busy ? " file--busy" : ""}${s.phase === "error" ? " file--error" : ""}`}>
            <button
              className="file-main"
              data-file-id={f.id}
              onClick={() => act(f, "open")}
              aria-busy={busy}
              title={
                s.phase === "error"
                  ? `${s.error} — click to try again`
                  : `${f.filename} · ${f.contentType} — click to open, Space for Quick Look`
              }
            >
              {busy ? <span className="file-spinner" aria-label="Downloading" /> : <IconFile size={15} />}
              <span className="file-name">{f.filename}</span>
              <span className="file-size">{busy ? (s.what === "save" ? "Saving…" : "Downloading…") : s.phase === "error" ? "Retry" : formatBytes(f.size)}</span>
            </button>
            <span className="file-actions">
              <button className="file-act" onClick={() => act(f, "look")} disabled={busy} title="Quick Look (Space)" aria-label={`Quick Look ${f.filename}`}>
                <IconEye size={14} />
              </button>
              <button className="file-act" onClick={() => act(f, "save")} disabled={busy} title="Save to…" aria-label={`Save ${f.filename}`}>
                <IconDownload size={14} />
              </button>
            </span>
          </li>
        );
      })}
    </ul>
  );
}
