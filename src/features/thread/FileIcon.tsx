// Seven small glyphs by file kind (docs/attachments.md §3.3), shared by the conversation's
// attachment chips and the composer's. Stroke icons on the 16-unit grid of the app's set.

import { fileKind, type FileKind } from "../../lib/fileKind";

const frame = "M4 1.8h5.2L12.5 5v9.2H4z";
const fold = "M9.2 1.8V5h3.3";

function glyph(kind: FileKind) {
  switch (kind) {
    case "pdf":
      return (
        <>
          <path d={frame} />
          <path d={fold} />
          <path d="M5.8 11.6c1.6-.9 3.2-3.6 3.4-5.6.1-1-1.2-1-1.1.1.2 2 2 4.3 3.2 4.8" />
        </>
      );
    case "sheet":
      return (
        <>
          <rect x="2.5" y="2.5" width="11" height="11" rx="1.5" />
          <path d="M2.5 6.2h11M2.5 9.8h11M6.5 2.5v11" />
        </>
      );
    case "doc":
      return (
        <>
          <path d={frame} />
          <path d={fold} />
          <path d="M6 8h4.5M6 10.3h4.5M6 12.4h2.8" />
        </>
      );
    case "slides":
      return (
        <>
          <rect x="1.8" y="3" width="12.4" height="8.4" rx="1.3" />
          <path d="M8 11.4v2.6M5.6 14h4.8" />
          <path d="M5 8.6l2-2.2 1.6 1.4L11 5.4" />
        </>
      );
    case "image":
      return (
        <>
          <rect x="2" y="3" width="12" height="10" rx="1.5" />
          <circle cx="6" cy="6.5" r="1.2" />
          <path d="m2.5 12 3.5-3.5 2.5 2.5 2-2 3 3" />
        </>
      );
    case "archive":
      return (
        <>
          <rect x="3" y="1.8" width="10" height="12.4" rx="1.4" />
          <path d="M8 1.8v1.4M8 4.6V6M8 7.4v1.4" />
          <rect x="6.8" y="9.4" width="2.4" height="2.6" rx=".6" />
        </>
      );
    default:
      return (
        <>
          <path d={frame} />
          <path d={fold} />
        </>
      );
  }
}

export function FileIcon({ name, contentType, size = 15 }: { name: string; contentType?: string; size?: number }) {
  const kind = fileKind(name, contentType);
  return (
    <svg className={`file-ico file-ico--${kind}`} width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {glyph(kind)}
    </svg>
  );
}

/** Not downloaded and offline: a cloud with a stroke through it. */
export function IconCloudOff({ size = 15 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4.5 12.5h7a2.6 2.6 0 0 0 .4-5.2A4 4 0 0 0 4.4 6.4 3 3 0 0 0 4.5 12.5z" />
      <path d="M2.5 2.5l11 11" />
    </svg>
  );
}

export function IconPaperclip({ size = 12 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M13 7.4 8 12.4a3.2 3.2 0 0 1-4.5-4.5l5.3-5.3a2.1 2.1 0 0 1 3 3L6.6 10.8a1 1 0 0 1-1.5-1.5L10 4.4" />
    </svg>
  );
}
