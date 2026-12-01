// Small line-icon set, 16 px grid, 1.5 px stroke, currentColor.

import type { ReactNode } from "react";
import type { Role } from "../lib/api";
import { IconScheduled, IconSnooze } from "../features/snooze/icons";

type P = { size?: number; className?: string };

const Svg = ({ size = 16, className, children }: P & { children: ReactNode }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth={1.4}
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    aria-hidden="true"
  >
    {children}
  </svg>
);

export const IconInbox = (p: P) => (
  <Svg {...p}>
    <path d="M2.5 9.5 4.2 3.6c.1-.4.5-.6.9-.6h5.8c.4 0 .8.2.9.6l1.7 5.9" />
    <path d="M2.5 9.5V12c0 .6.4 1 1 1h9c.6 0 1-.4 1-1V9.5h-3.2a2.3 2.3 0 0 1-4.6 0H2.5Z" />
  </Svg>
);
export const IconStar = ({ filled, ...p }: P & { filled?: boolean }) => (
  <Svg {...p}>
    <path
      d="m8 2.4 1.7 3.5 3.8.5-2.8 2.7.7 3.8L8 11.1l-3.4 1.8.7-3.8-2.8-2.7 3.8-.5Z"
      fill={filled ? "currentColor" : "none"}
    />
  </Svg>
);
export const IconSent = (p: P) => (
  <Svg {...p}>
    <path d="M13.5 2.5 2.5 7l4.3 1.9L8.8 13.5Z" />
    <path d="m13.5 2.5-6.7 6.4" />
  </Svg>
);
export const IconDraft = (p: P) => (
  <Svg {...p}>
    <path d="M10.4 2.9 13 5.5l-7 7H3.5V10Z" />
    <path d="m9 4.3 2.6 2.6" />
  </Svg>
);
export const IconAll = (p: P) => (
  <Svg {...p}>
    <rect x="2.5" y="6" width="11" height="7.5" rx="1" />
    <path d="M4 4h8M5.5 2.5h5" />
  </Svg>
);
export const IconTrash = (p: P) => (
  <Svg {...p}>
    <path d="M2.8 4.2h10.4M6.2 4.2V2.8h3.6v1.4M4 4.2l.6 8.6c0 .4.4.7.8.7h5.2c.4 0 .8-.3.8-.7l.6-8.6" />
  </Svg>
);
export const IconSpam = (p: P) => (
  <Svg {...p}>
    <path d="M5.5 2.5h5l3 3v5l-3 3h-5l-3-3v-5Z" />
    <path d="M8 5.2v3.3M8 10.8v.1" />
  </Svg>
);
export const IconFolder = (p: P) => (
  <Svg {...p}>
    <path d="M2.5 4.5c0-.6.4-1 1-1h3l1.5 1.5h4.5c.6 0 1 .4 1 1v6c0 .6-.4 1-1 1h-9c-.6 0-1-.4-1-1Z" />
  </Svg>
);
export const IconLabel = (p: P) => (
  <Svg {...p}>
    <path d="M2.5 3.5v4l6 6 5-5-6-6h-4c-.6 0-1 .4-1 1Z" />
    <circle cx="5.3" cy="5.3" r=".8" />
  </Svg>
);
export const IconClip = (p: P) => (
  <Svg {...p}>
    <path d="m12.6 7.6-4.8 4.8a3 3 0 0 1-4.2-4.2l5-5a2 2 0 0 1 2.8 2.8l-4.9 4.9a1 1 0 0 1-1.4-1.4l4.4-4.4" />
  </Svg>
);
export const IconChevron = ({ open, ...p }: P & { open?: boolean }) => (
  <Svg {...p}>
    <path d={open ? "m4.5 6.5 3.5 3.5 3.5-3.5" : "m6.5 4.5 3.5 3.5-3.5 3.5"} />
  </Svg>
);
export const IconBack = (p: P) => (
  <Svg {...p}>
    <path d="M9.5 3.5 5 8l4.5 4.5" />
  </Svg>
);
export const IconPlus = (p: P) => (
  <Svg {...p}>
    <path d="M8 3v10M3 8h10" />
  </Svg>
);
export const IconShield = (p: P) => (
  <Svg {...p}>
    <path d="M8 2.2 3 4v4c0 3 2.2 5 5 5.8 2.8-.8 5-2.8 5-5.8V4Z" />
    <path d="m6.2 8 1.3 1.3 2.4-2.5" />
  </Svg>
);
export const IconFile = (p: P) => (
  <Svg {...p}>
    <path d="M4 2.5h5l3 3v8H4Z" />
    <path d="M9 2.5v3h3" />
  </Svg>
);

export const IconCheck = (p: P) => (
  <Svg {...p}>
    <path d="m3.5 8.5 3 3 6-7" />
  </Svg>
);
export const IconEnvelope = (p: P) => (
  <Svg {...p}>
    <rect x="2.5" y="3.5" width="11" height="9" rx="1.2" />
    <path d="m3 4.5 5 4 5-4" />
  </Svg>
);
export const IconPaperclip = IconClip;
export const IconBold = (p: P) => (
  <Svg {...p}>
    <path d="M5 3h3.6a2.4 2.4 0 0 1 0 4.8H5Zm0 4.8h4.2a2.6 2.6 0 0 1 0 5.2H5Z" strokeWidth={1.7} />
  </Svg>
);
export const IconItalic = (p: P) => (
  <Svg {...p}>
    <path d="M7 3h5M4 13h5M9.5 3l-3 10" />
  </Svg>
);
export const IconUnderline = (p: P) => (
  <Svg {...p}>
    <path d="M5 3v4.5a3 3 0 0 0 6 0V3M4 13.5h8" />
  </Svg>
);
export const IconListBullet = (p: P) => (
  <Svg {...p}>
    <path d="M6.5 4.5h7M6.5 8h7M6.5 11.5h7" />
    <circle cx="3.3" cy="4.5" r=".6" fill="currentColor" />
    <circle cx="3.3" cy="8" r=".6" fill="currentColor" />
    <circle cx="3.3" cy="11.5" r=".6" fill="currentColor" />
  </Svg>
);
export const IconListNumber = (p: P) => (
  <Svg {...p}>
    <path d="M6.5 4.5h7M6.5 8h7M6.5 11.5h7" />
    <path d="M2.6 3.4 3.5 3v3M2.5 9.4c.2-.6 1.6-.7 1.6.1 0 .6-1.6 1.2-1.6 2h1.7" strokeWidth={1.1} />
  </Svg>
);
export const IconQuote = (p: P) => (
  <Svg {...p}>
    <path d="M3.5 3.5v9M6.5 5.5h6M6.5 8h6M6.5 10.5h4" />
  </Svg>
);
export const IconLink = (p: P) => (
  <Svg {...p}>
    <path d="M7 9a2.5 2.5 0 0 0 3.6.2l2-2a2.5 2.5 0 0 0-3.6-3.6l-.8.8" />
    <path d="M9 7a2.5 2.5 0 0 0-3.6-.2l-2 2A2.5 2.5 0 0 0 7 12.4l.8-.8" />
  </Svg>
);
export const IconClose = (p: P) => (
  <Svg {...p}>
    <path d="m4 4 8 8M12 4l-8 8" />
  </Svg>
);
export const IconWarn = (p: P) => (
  <Svg {...p}>
    <path d="M8 2.8 14 13H2Z" />
    <path d="M8 6.6v3M8 11.4v.1" />
  </Svg>
);
export const IconReply = (p: P) => (
  <Svg {...p}>
    <path d="M6.5 4 3 7.5 6.5 11" />
    <path d="M3 7.5h6.5a3.5 3.5 0 0 1 3.5 3.5v1" />
  </Svg>
);

export function RoleIcon({ role, ...p }: P & { role: Role | string | null }) {
  switch (role) {
    case "inbox": return <IconInbox {...p} />;
    case "starred": return <IconStar {...p} />;
    case "sent": return <IconSent {...p} />;
    case "drafts": return <IconDraft {...p} />;
    case "all":
    case "archive": return <IconAll {...p} />;
    case "trash": return <IconTrash {...p} />;
    case "spam": return <IconSpam {...p} />;
    case "label": return <IconLabel {...p} />;
    case "snoozed": return <IconSnooze {...p} />;
    case "scheduled": return <IconScheduled {...p} />;
    default: return <IconFolder {...p} />;
  }
}

/** Peregrine mark: a stooping falcon reduced to two strokes. */
export const Mark = ({ size = 18 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 20 20" aria-hidden="true">
    <path d="M2.5 5.5c4.2-.6 7.6.6 10.2 3.6l4.8-5.6-2.1 8.4c-.8 3.2-3.6 5.2-6.9 5.2" fill="none" stroke="var(--ink)" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
    <circle cx="13.6" cy="7.2" r="1.25" fill="var(--accent)" />
  </svg>
);
