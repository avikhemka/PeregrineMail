// READ-3 (remote images), READ-4 (attachments), READ-6 (unsubscribe) pieces of a message.

import { useEffect, useRef, useState } from "react";
import type { FileRef, MessageView, Unsubscribe } from "../../lib/api";
import { formatBytes } from "../../lib/time";
import { IconShield } from "../../app/icons";
import { isImeKey } from "../../lib/keys";
import { fileTip, kindLabel, middleTruncate } from "../../lib/fileKind";
import { describeUnsubscribe } from "./readingApi";
import { useFileStates } from "./fileStore";
import { FileIcon } from "./FileIcon";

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
  safeDefault = false,
}: {
  title: string;
  detail: string;
  confirm: string;
  busyLabel: string;
  onConfirm: () => Promise<void>;
  onClose: () => void;
  /** Cancel is the default (Enter and Esc cancel; only a click confirms): opening a program. */
  safeDefault?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const cancelBtn = useRef<HTMLButtonElement>(null);
  const safe = useRef(safeDefault);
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
    (safe.current ? cancelBtn : btn).current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Tab") return;
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") onClose();
      else if (e.key === "Enter" && !e.repeat) {
        // With Cancel as the default, Enter presses the focused button (Tab reaches the other).
        if (safe.current && document.activeElement !== btn.current) onClose();
        else goRef.current();
      }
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
          <button ref={cancelBtn} className={safeDefault ? "btn btn--primary" : "btn"} onClick={onClose} disabled={busy}>
            Cancel <kbd>Esc</kbd>
          </button>
          <button ref={btn} className={safeDefault ? "btn" : "btn btn--primary"} onClick={go} disabled={busy}>
            {busy ? busyLabel : error ? "Try again" : confirm} {!safeDefault && <kbd>↵</kbd>}
          </button>
        </div>
      </div>
    </div>
  );
}

// ── READ-4: attachments (docs/attachments.md §3.3) ───────────────────

export { listedFiles } from "./attachmentCursor";

/**
 * A message's attachment strip. Chip: type icon, name (middle-truncated, the end and extension
 * always kept), size. Click or Enter opens; Space previews (the conversation's Quick Look command
 * reads the focused chip); hover or focus shows Quick Look and Save. `target` is the chip Space
 * previews right now: the only one with a Space keycap. State comes from the shared fileStore,
 * so "Downloading…" shows whoever started the download.
 */
export function Attachments({
  files,
  target,
  onPreview,
  onOpen,
  onSave,
  onSaveAs,
  onSaveAll,
}: {
  files: FileRef[];
  /** File id of the chip that carries the Space keycap. */
  target?: string | null;
  onPreview: (f: FileRef) => void;
  onOpen: (f: FileRef) => void;
  onSave: (f: FileRef) => void;
  onSaveAs: (f: FileRef) => void;
  onSaveAll: (files: FileRef[]) => void;
}) {
  const stateOf = useFileStates();
  const total = files.reduce((n, f) => n + (f.size || 0), 0);
  return (
    <div className="files-wrap">
      <ul className="files" aria-label="Attachments">
        {files.map((f) => {
          const s = stateOf(f.id);
          const busy = s.phase === "downloading";
          const isTarget = target === f.id;
          const size = formatBytes(f.size);
          const tip = s.phase === "error" ? `${s.error} — press Space to try again` : fileTip(f.filename, f.contentType, size);
          return (
            <li key={f.id} className={`file${busy ? " file--busy" : ""}${s.phase === "error" ? " file--error" : ""}${s.phase === "saved" ? " file--saved" : ""}${isTarget ? " file--target" : ""}`}>
              <button
                className="file-main"
                data-file-id={f.id}
                data-keys-space=""
                onClick={() => onOpen(f)}
                onKeyDown={(e) => {
                  // Enter on a chip opens it (with no chip focused Enter stays Reply all).
                  if (e.key === "Enter" && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && !isImeKey(e.nativeEvent)) {
                    e.preventDefault();
                    e.stopPropagation();
                    if (!e.nativeEvent.repeat) onOpen(f);
                  }
                }}
                aria-busy={busy}
                aria-label={`${f.filename}, ${kindLabel(f.filename, f.contentType)}, ${size}`}
                data-tip={tip}
                data-cmd={isTarget && s.phase !== "error" ? "attachment.quicklook" : undefined}
              >
                {busy ? <span className="file-spinner" aria-label="Downloading" /> : s.phase === "saved" ? <IconCheck size={15} /> : <FileIcon name={f.filename} contentType={f.contentType} />}
                <span className="file-name">{middleTruncate(f.filename)}</span>
                <span className="file-size">{busy ? (s.what === "save" ? "Saving…" : "Downloading…") : s.phase === "error" ? "Retry" : size}</span>
                {isTarget && <kbd className="file-key" aria-hidden="true">Space</kbd>}
              </button>
              <span className="file-actions">
                <button className="file-act" tabIndex={-1} onClick={() => onPreview(f)} disabled={busy} data-tip="Quick Look" data-cmd="attachment.quicklook" aria-label={`Quick Look ${f.filename}`}>
                  <IconEye size={14} />
                </button>
                <button
                  className="file-act"
                  tabIndex={-1}
                  onClick={(e) => (e.altKey ? onSaveAs(f) : onSave(f))}
                  disabled={busy}
                  data-tip={"Save to your save folder\n⌥-click to choose where"}
                  data-cmd="attachment.save"
                  aria-label={`Save ${f.filename}`}
                >
                  <IconDownload size={14} />
                </button>
              </span>
            </li>
          );
        })}
      </ul>
      {files.length > 1 && (
        <div className="files-foot">
          <span>
            {files.length} attachments · {formatBytes(total)}
          </span>
          <button className="link-btn" onClick={() => onSaveAll(files)} data-tip="Save every attachment of this message">
            Save all
          </button>
        </div>
      )}
    </div>
  );
}

/** Small check for "saved". */
function IconCheck({ size = 14 }: P) {
  return svg(size, <path d="m3.5 8.5 3 3 6-7" />);
}
