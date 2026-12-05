// The attachment cursor in a conversation (docs/attachments.md §3.2): which file Space previews,
// where A and ← / → go, and the order the preview steps through. Pure, so the rules are unit-
// tested (attachments.test.ts); ThreadView supplies focus and what is on screen.

import type { FileRef, MessageView, ThreadDetail } from "../../lib/api";

/**
 * Attachments shown as chips: not body images the body displays, not the `.ics` of an
 * invitation drawn as a card, and, until the body has loaded, not images with a Content-ID
 * (they are almost always body images: listing them would flash chips that then vanish).
 */
export function listedFiles(m: MessageView): FileRef[] {
  return m.files.filter((f) => {
    if (f.contentId) {
      if (m.bodyHtml === null) {
        if (/^image\//i.test(f.contentType)) return false;
      } else if (m.bodyHtml.includes(`data-pg-cid="${f.contentId}"`)) return false;
    }
    if (m.invite && (/\.ics$/i.test(f.filename) || /^text\/calendar/i.test(f.contentType))) return false;
    return true;
  });
}

export interface ConvFile {
  messageId: string;
  file: FileRef;
}

/** Every attachment of the conversation, in message order then file order (drafts left out). */
export function conversationFiles(d: ThreadDetail | undefined): ConvFile[] {
  if (!d) return [];
  const out: ConvFile[] = [];
  for (const m of d.messages) {
    if (m.draft) continue;
    for (const f of listedFiles(m)) out.push({ messageId: m.id, file: f });
  }
  return out;
}

/**
 * The chip Space previews when no chip has focus: the first attachment of the message the keys
 * are on (when it is open), else of the newest open message that has one. Null: none.
 */
export function spaceTarget(d: ThreadDetail | undefined, expanded: ReadonlySet<string>, current: string | null): FileRef | null {
  if (!d) return null;
  const firstOf = (m: MessageView | undefined) => (m && !m.draft && expanded.has(m.id) ? listedFiles(m)[0] ?? null : null);
  const cur = current ? firstOf(d.messages.find((m) => m.id === current)) : null;
  if (cur) return cur;
  for (let i = d.messages.length - 1; i >= 0; i--) {
    const f = firstOf(d.messages[i]);
    if (f) return f;
  }
  return null;
}

export type SpaceAction = { kind: "preview"; fileId: string; focus: boolean } | { kind: "page" };

/**
 * Space (§3.2): a focused chip previews; else the target previews (and takes focus) when its
 * chip is on screen; else the conversation pages down.
 */
export function spaceAction(focused: string | null, target: string | null, targetOnScreen: boolean): SpaceAction {
  if (focused) return { kind: "preview", fileId: focused, focus: false };
  if (target && targetOnScreen) return { kind: "preview", fileId: target, focus: true };
  return { kind: "page" };
}

/** The next / previous attachment from `fromId` (wrapping). */
export function stepFile(files: ConvFile[], fromId: string | null, dir: 1 | -1): ConvFile | null {
  if (!files.length) return null;
  const i = fromId ? files.findIndex((f) => f.file.id === fromId) : -1;
  if (i < 0) return dir === 1 ? files[0] : files[files.length - 1];
  return files[(i + dir + files.length) % files.length];
}

/**
 * Where A lands with no chip focused: the first attachment of `current`, else of the message
 * nearest to it that has one (the newer one on a tie). `current` null: the latest message.
 */
export function attachmentHome(d: ThreadDetail | undefined, current: string | null): ConvFile | null {
  const files = conversationFiles(d);
  if (!d || !files.length) return null;
  const ids = d.messages.map((m) => m.id);
  const at = current ? Math.max(0, ids.indexOf(current)) : ids.length - 1;
  let best: ConvFile | null = null;
  let bestDist = Infinity;
  for (const f of files) {
    const dist = Math.abs(ids.indexOf(f.messageId) - at);
    // Files come in message order: `<=` keeps the newer message on a tie; the first file of
    // a message wins over its later ones.
    if (dist < bestDist || (dist === bestDist && best && best.messageId !== f.messageId)) {
      best = f;
      bestDist = dist;
    }
  }
  return best;
}
