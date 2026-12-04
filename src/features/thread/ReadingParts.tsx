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

/** Loaded because you know the sender ("people you know"): no note, only the header mark. */
export const isTrustReason = (r: string | null | undefined): r is "org" | "frequent" | "self" => r === "org" || r === "frequent" || r === "self";

/** Tooltip of the header mark for images loaded by trust. */
export function trustTooltip(m: MessageView, sender: string | null): string {
  const who = sender ?? "this sender";
  const why =
    m.remoteReason === "self" ? "this is mail you sent" : m.remoteReason === "org" ? `${who} is in your organisation` : `you often email ${who}`;
  const trackers = m.trackersBlocked ?? 0;
  const t = trackers ? ` ${trackers === 1 ? "1 tracker" : `${trackers} trackers`} blocked.` : " Tracking pixels stay blocked.";
  return `Images loaded because ${why}.${t}`;
}

/**
 * READ-3 header mark for images loaded by trust (organisation / frequent correspondent): a
 * faint image icon with a tooltip; opening it offers "Never load images from <sender>".
 * Nothing else is shown, so a known sender's mail looks like plain mail.
 */
export function TrustedImagesMark({ m, sender, onBlockSender }: { m: MessageView; sender: string | null; onBlockSender?: (block: boolean) => Promise<unknown> }) {
  const [busy, setBusy] = useState(false);
  if (!m.remoteLoaded || !isTrustReason(m.remoteReason)) return null;
  const tip = trustTooltip(m, sender);
  return (
    <details className="img-trust" onClick={(e) => e.stopPropagation()}>
      <summary className="img-trust-mark" data-tip={tip} aria-label={tip}>
        <IconImage size={12} />
      </summary>
      {sender && onBlockSender && (
        <div className="img-trust-menu" role="menu">
          <button
            role="menuitem"
            className="img-menu-item"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              onBlockSender(true).finally(() => setBusy(false));
            }}
          >
            {busy ? "Saving…" : `Never load images from ${sender}`}
          </button>
        </div>
      )}
    </details>
  );
}

export function RemoteImages({
  m,
  sender,
  onLoadOnce,
  onAllowSender,
  onBlockSender,
}: {
  m: MessageView;
  sender: string | null;
  onLoadOnce: () => Promise<unknown>;
  onAllowSender: (allow: boolean) => Promise<unknown>;
  /** "Never load images from <sender>" (true) or undo (false). */
  onBlockSender?: (block: boolean) => Promise<unknown>;
}) {
  const [busy, setBusy] = useState<null | "once" | "sender" | "block">(null);
  const [error, setError] = useState<string | null>(null);
  const run = (which: "once" | "sender" | "block", f: () => Promise<unknown>) => {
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
  // People you know: no note at all (TrustedImagesMark in the header carries the tooltip).
  if (m.remoteLoaded && isTrustReason(m.remoteReason)) return null;
  if (m.remoteLoaded) {
    return (
      <div className="remote-note" role="note">
        <IconImage size={13} />
        <span>{REASON_TEXT[m.remoteReason ?? "message"] ?? REASON_TEXT.message}</span>
        {trackers > 0 && (
          <span className="remote-trackers" data-tip="Invisible 1×1 images that report when you open a message. Peregrine never fetches them.">
            · {trackers === 1 ? "1 tracker" : `${trackers} trackers`} blocked
          </span>
        )}
        {m.remoteReason === "sender" && sender && (
          <button className="link-btn" disabled={busy !== null} onClick={() => run("sender", () => onAllowSender(false))} data-tip={`Block remote images from ${sender} again`}>
            {busy === "sender" ? "Updating…" : "Stop"}
          </button>
        )}
        {error && <span className="remote-error">{error}</span>}
      </div>
    );
  }
  if (!m.hasRemoteContent) return null;
  const loadBtn = (
    <button className="banner-btn" disabled={busy !== null} onClick={() => run("once", onLoadOnce)} data-tip="Load this message's images once, through Peregrine's private image proxy" data-cmd="thread.loadImages">
      {busy === "once" ? "Loading…" : "Load images"}
      <kbd>⇧I</kbd>
    </button>
  );
  if (m.remoteSenderBlocked && sender) {
    // The user said "never" for this sender: a quiet line, not the full banner.
    return (
      <div className="remote-note remote-note--blocked" role="note">
        <IconShield size={13} />
        <span>You never load images from {sender}.</span>
        <button className="link-btn" disabled={busy !== null} onClick={() => run("once", onLoadOnce)} data-tip="Load this message's images once" data-cmd="thread.loadImages">
          {busy === "once" ? "Loading…" : "Load once"}
        </button>
        {onBlockSender && (
          <button className="link-btn" disabled={busy !== null} onClick={() => run("block", () => onBlockSender(false))} data-tip={`Remove ${sender} from “Never load images from”`}>
            {busy === "block" ? "Updating…" : "Undo"}
          </button>
        )}
        {error && <span className="remote-error" role="alert">{error}</span>}
      </div>
    );
  }
  return (
    <div className="remote-banner" role="note">
      <IconShield size={14} />
      <span className="remote-banner-text">Remote images are blocked to keep senders from tracking you.</span>
      <span className="remote-banner-actions">
        {loadBtn}
        {sender && (
          <button className="banner-btn banner-btn--quiet" disabled={busy !== null} onClick={() => run("sender", () => onAllowSender(true))} data-tip={`Always load images in mail from ${sender}. Tracking pixels stay blocked.`}>
            {busy === "sender" ? "Saving…" : `Always for ${sender}`}
          </button>
        )}
        {sender && onBlockSender && (
          <details className="banner-more">
            <summary className="banner-btn banner-btn--quiet" data-tip="More image options" aria-label="More image options">
              ⋯
            </summary>
            <div className="img-trust-menu" role="menu">
              <button role="menuitem" className="img-menu-item" disabled={busy !== null} onClick={() => run("block", () => onBlockSender(true))}>
                {busy === "block" ? "Saving…" : `Never for ${sender}`}
              </button>
            </div>
          </details>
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
    <button className="unsub-btn" onClick={(e) => { e.stopPropagation(); onClick(); }} data-tip={`${d.title} — ${d.detail}`} data-cmd="thread.unsubscribe">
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
              data-keys-space=""
              onClick={() => act(f, "open")}
              aria-busy={busy}
              data-tip={
                s.phase === "error"
                  ? `${s.error} — click to try again`
                  : `${f.filename} · ${f.contentType} — click to open; Quick Look:`
              }
              data-cmd={s.phase === "error" ? undefined : "attachment.quicklook"}
            >
              {busy ? <span className="file-spinner" aria-label="Downloading" /> : <IconFile size={15} />}
              <span className="file-name">{f.filename}</span>
              <span className="file-size">{busy ? (s.what === "save" ? "Saving…" : "Downloading…") : s.phase === "error" ? "Retry" : formatBytes(f.size)}</span>
            </button>
            <span className="file-actions">
              <button className="file-act" onClick={() => act(f, "look")} disabled={busy} data-tip="Quick Look" data-cmd="attachment.quicklook" aria-label={`Quick Look ${f.filename}`}>
                <IconEye size={14} />
              </button>
              <button className="file-act" onClick={() => act(f, "save")} disabled={busy} data-tip="Save to…" aria-label={`Save ${f.filename}`}>
                <IconDownload size={14} />
              </button>
            </span>
          </li>
        );
      })}
    </ul>
  );
}
