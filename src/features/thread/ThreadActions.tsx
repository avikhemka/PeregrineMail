// Conversation buttons (owner feedback, Dec 2026): small, quiet click targets for what the keys
// do. Every button runs the same keymap command as its shortcut (keymap.run), so a click and the
// key can never drift apart, and its tooltip (data-tip + data-cmd, app/tooltip.ts) shows the key
// as currently bound (remaps included).

import type { MouseEvent, ReactNode } from "react";
import type { MessageView, Participant } from "../../lib/api";
import { displayKeys, keymap } from "../../lib/keys";
import { IconCheck, IconFolder, IconForward, IconReply, IconReplyAll, IconStar, IconTrash } from "../../app/icons";
import { IconBell } from "../snooze/icons";

/** After a mouse click, hand the keyboard back to the page so the shortcuts keep working. A
 *  button pressed from the keyboard (reached with Tab, Enter/Space: see activatesFocusedControl
 *  in app/keyboard.ts; detail 0) keeps focus, so Tab carries on from it. */
function releaseAfterClick(e: MouseEvent<HTMLElement>): void {
  if (e.detail > 0) e.currentTarget.blur();
}

function runFromClick(e: MouseEvent<HTMLElement>, id: string): void {
  e.stopPropagation();
  releaseAfterClick(e);
  keymap.run(id);
}

/** Distinct people on a message other than the user (From, To, Cc). */
export function othersOn(m: Pick<MessageView, "from" | "to" | "cc">, mine: Set<string>): Participant[] {
  const seen = new Set<string>();
  const out: Participant[] = [];
  for (const p of [...m.from, ...m.to, ...m.cc]) {
    const e = p.email.toLowerCase();
    if (mine.has(e) || seen.has(e)) continue;
    seen.add(e);
    out.push(p);
  }
  return out;
}

/** Reply all is worth offering (and leading with) when more than one other person is on it. */
export const manyOn = (m: Pick<MessageView, "from" | "to" | "cc">, mine: Set<string>) => othersOn(m, mine).length > 1;

const TRIAGE: { id: string; title: string; icon: (starred: boolean) => ReactNode; label: string }[] = [
  { id: "triage.archive", title: "Mark done", label: "Done", icon: () => <IconCheck size={15} /> },
  { id: "snooze.open", title: "Remind me", label: "Remind me", icon: () => <IconBell size={15} /> },
  { id: "triage.move", title: "Move or label", label: "Move", icon: () => <IconFolder size={15} /> },
  { id: "triage.star", title: "Star", label: "Star", icon: (s) => <IconStar size={15} filled={s} /> },
  { id: "triage.trash", title: "Trash", label: "Trash", icon: () => <IconTrash size={15} /> },
];

/** The conversation header's triage row: Done, Remind me, Move, Star, Trash. */
export function ThreadActionBar({ starred }: { starred: boolean }) {
  return (
    <div className="tv-actions" role="toolbar" aria-label="Conversation actions">
      {TRIAGE.map((a) => {
        const title = a.id === "triage.star" && starred ? "Unstar" : a.title;
        return (
          <button
            key={a.id}
            type="button"
            className={`tv-act${a.id === "triage.star" && starred ? " tv-act--on" : ""}`}
            data-command={a.id}
            aria-label={title}
            aria-pressed={a.id === "triage.star" ? starred : undefined}
            data-tip={title}
            data-cmd={a.id}
            onClick={(e) => runFromClick(e, a.id)}
          >
            {a.icon(starred)}
          </button>
        );
      })}
    </div>
  );
}

type ReplyKind = "reply" | "replyAll" | "forward";
const REPLY_COMMAND: Record<ReplyKind, string> = { reply: "compose.reply", replyAll: "compose.replyAll", forward: "compose.forward" };
const REPLY_TITLE: Record<ReplyKind, string> = { reply: "Reply", replyAll: "Reply all", forward: "Forward" };
const REPLY_ICON: Record<ReplyKind, (size: number) => ReactNode> = {
  reply: (s) => <IconReply size={s} />,
  replyAll: (s) => <IconReplyAll size={s} />,
  forward: (s) => <IconForward size={s} />,
};

/** Which reply buttons a message gets, the primary first. */
export function replyKinds(m: Pick<MessageView, "from" | "to" | "cc">, mine: Set<string>): ReplyKind[] {
  return manyOn(m, mine) ? ["replyAll", "reply", "forward"] : ["reply", "forward"];
}

/**
 * Reply / Reply all / Forward for one message. `latest`: the message R / Enter / F act on (the
 * newest, or the one the message keys made current), whose buttons are exactly those keys; any
 * other's open the composer on that message.
 */
export function startReply(kind: ReplyKind, threadId: string, messageId: string, latest: boolean) {
  if (latest) {
    keymap.run(REPLY_COMMAND[kind]);
    return;
  }
  window.dispatchEvent(new CustomEvent("pg:compose", { detail: { kind, threadId, messageId } }));
}

/** Icon-only buttons in an open message's header. */
export function MessageReplyButtons({ m, threadId, latest, mine }: { m: MessageView; threadId: string; latest: boolean; mine: Set<string> }) {
  return (
    <span className="msg-acts">
      {replyKinds(m, mine).map((k) => {
        const title = latest ? REPLY_TITLE[k] : `${REPLY_TITLE[k]} to this message`;
        return (
          <button
            key={k}
            type="button"
            className="msg-act"
            data-reply={k}
            aria-label={`${REPLY_TITLE[k]}${latest ? "" : " to this message"}`}
            data-tip={title}
            data-cmd={latest ? REPLY_COMMAND[k] : undefined}
            onClick={(e) => {
              e.stopPropagation();
              releaseAfterClick(e);
              startReply(k, threadId, m.id, latest);
            }}
          >
            {REPLY_ICON[k](15)}
          </button>
        );
      })}
    </span>
  );
}

/** Under the newest message: labelled buttons with their keys. Reply all leads when several people are on it.
 *  `target` false: the keys act on another message (the current one, ⌥↑ / ⌥↓): these buttons
 *  still answer the newest message, without showing keys that would do something else. */
export function ReplyBar({ m, threadId, mine, target = true, preview = false }: { m: MessageView; threadId: string; mine: Set<string>; target?: boolean; preview?: boolean }) {
  const kinds = replyKinds(m, mine);
  // Beside the list (reading pane, list region) ↵ moves into the conversation, never replies: Reply
  // all shows no key there. R and F still reply from the list.
  const keyed = (k: ReplyKind) => target && !(preview && k === "replyAll");
  return (
    <div className="tv-replybar" role="group" aria-label="Reply">
      {kinds.map((k, i) => {
        const key = keymap.keysFor(REPLY_COMMAND[k])[0];
        return (
          <button
            key={k}
            type="button"
            className={`tv-reply${i === 0 ? " tv-reply--primary" : ""}`}
            data-reply={k}
            data-tip={REPLY_TITLE[k]}
            data-cmd={keyed(k) ? REPLY_COMMAND[k] : undefined}
            onClick={(e) => {
              releaseAfterClick(e);
              // Reply all from the preview is a click (no key): the command runs (it targets the
              // pane's conversation once the click moved the keyboard there).
              startReply(k, threadId, m.id, target);
            }}
          >
            {REPLY_ICON[k](14)}
            <span>{REPLY_TITLE[k]}</span>
            {key && keyed(k) && <kbd>{displayKeys(key).join(" ")}</kbd>}
          </button>
        );
      })}
    </div>
  );
}
